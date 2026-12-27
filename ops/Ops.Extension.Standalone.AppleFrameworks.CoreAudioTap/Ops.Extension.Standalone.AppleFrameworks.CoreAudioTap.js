/**
 * Ops.Extension.Standalone.AppleFrameworks.CoreAudioTap
 *
 * High-performance macOS system/process audio loopback capture & analysis
 * using CoreAudio Process Taps (macOS 14.2+) + Accelerate vDSP FFT.
 */
const fs = op.require("fs");
const path = op.require("path");

const
    inUpdate = op.inTrigger("Update"),
    inActive = op.inBool("Active", false),
    inType = op.inString("Capture Type", "System Audio Capture"),
    inSource = op.inString("Source", "None"),
    inVolume = op.inFloat("Volume", 1.0),
    inFftSize = op.inValueSelect("FFT Size", ["128", "256", "512", "1024", "2048"], "512"),
    inSmoothing = op.inFloatSlider("Smoothing", 0.7),
    inRefresh = op.inTriggerButton("Refresh"),

    outAudioNode = op.outObject("Audio Node"),
    outRms = op.outNumber("RMS", 0),
    outPeak = op.outNumber("Peak", 0),
    outBass = op.outNumber("Bass", 0),
    outMid = op.outNumber("Mid", 0),
    outHigh = op.outNumber("High", 0),
    outFft = op.outArray("FFT Spectrum"),
    outWaveform = op.outArray("Waveform"),
    outStatus = op.outString("Status", "Stopped");

op.setPortGroup("Controls", [inUpdate, inActive, inRefresh]);
op.setPortGroup("Source Settings", [inType, inSource]);
op.setPortGroup("Analysis", [inVolume, inFftSize, inSmoothing]);

inType.setUiAttribs({ "display": "dropdown", "values": ["System Audio Capture", "Window Audio Capture"] });
inSource.setUiAttribs({ "display": "dropdown", "values": ["None"] });

let addon = null;
let isCapturing = false;
let isDeleted = false;

// WebAudio nodes
let audioCtx = null;
let scriptNode = null;
let gainNode = null;
let silentSink = null;

// Smoothed analysis state
let smoothRms = 0;
let smoothPeak = 0;
let smoothBass = 0;
let smoothMid = 0;
let smoothHigh = 0;
let smoothFft = [];

// Shareable source mapping lists
let windows = [];
let sourceNames = [];
let sourceMap = {};

function getAddonPath() {
    const addonRelPath = "ops/Ops.Extension.Standalone.AppleFrameworks/Ops.Extension.Standalone.AppleFrameworks.CoreAudioTap/coreaudio_tap.node";
    const buildRelPath = "ops/Ops.Extension.Standalone.AppleFrameworks/Ops.Extension.Standalone.AppleFrameworks.CoreAudioTap/build/Release/coreaudio_tap.node";
    const candidatePaths = [addonRelPath, buildRelPath];

    if (op.patch && op.patch.config && op.patch.config.prefixAssetPath) {
        candidatePaths.unshift(path.join(op.patch.config.prefixAssetPath, buildRelPath));
        candidatePaths.unshift(path.join(op.patch.config.prefixAssetPath, addonRelPath));
    }
    if (typeof __dirname !== "undefined" && __dirname) {
        candidatePaths.push(path.join(__dirname, "coreaudio_tap.node"));
        candidatePaths.push(path.join(__dirname, "build/Release/coreaudio_tap.node"));
        candidatePaths.push(path.join(__dirname, addonRelPath));
    }
    try {
        const nodeProcess = op.require("process");
        if (nodeProcess && typeof nodeProcess.cwd === "function") {
            candidatePaths.push(path.join(nodeProcess.cwd(), addonRelPath));
            candidatePaths.push(path.join(nodeProcess.cwd(), buildRelPath));
        }
    } catch (e) {}
    candidatePaths.push(path.resolve(addonRelPath));

    for (const candidate of candidatePaths) {
        if (!candidate) continue;
        if (op.patch && typeof op.patch.filePath === "function") {
            const mapped = op.patch.filePath(candidate);
            if (mapped && fs.existsSync(mapped)) return mapped;
        }
        if (fs.existsSync(candidate)) return candidate;
    }

    return candidatePaths[0];
}

function initAddon() {
    if (addon) return true;

    const resolvedPath = getAddonPath();
    if (!fs.existsSync(resolvedPath)) {
        op.logError("[CoreAudioTap] Native addon binary not found at: " + resolvedPath);
        outStatus.set("Binary Not Found");
        return false;
    }

    try {
        addon = op.require(resolvedPath);
        return true;
    } catch (e) {
        op.logError("[CoreAudioTap] Failed to load native addon: " + String(e));
        outStatus.set("Initialization Error");
        return false;
    }
}

function resetAnalysisOutputs() {
    smoothRms = 0;
    smoothPeak = 0;
    smoothBass = 0;
    smoothMid = 0;
    smoothHigh = 0;
    smoothFft = [];
    outRms.set(0);
    outPeak.set(0);
    outBass.set(0);
    outMid.set(0);
    outHigh.set(0);
    outFft.set([]);
    outWaveform.set([]);
}

function refreshSources() {
    if (!initAddon()) return;

    const type = inType.get();
    if (type === "System Audio Capture") {
        sourceNames = ["Default System Output"];
        sourceMap = { "Default System Output": { type: "system", pid: 0 } };
        inSource.setUiAttribs({ "values": sourceNames });
        inSource.set("Default System Output");
        outStatus.set(isCapturing ? "Capturing" : "Sources Updated");
        return;
    }

    outStatus.set("Querying active windows...");

    addon.getShareableContent((err, content) => {
        if (isDeleted) return;
        if (err || !content) {
            op.logError("[CoreAudioTap] Failed to query windows list: " + String(err));
            outStatus.set("Query Failed");
            return;
        }

        windows = content.windows || [];
        sourceNames = ["None"];
        sourceMap = {};

        windows.forEach((win) => {
            const label = `${win.appName} - ${win.title.substring(0, 40)} (PID: ${win.pid})`;
            sourceNames.push(label);
            sourceMap[label] = { type: "window", pid: win.pid };
        });

        inSource.setUiAttribs({ "values": sourceNames });
        outStatus.set(isCapturing ? "Capturing" : "Sources Updated");
    });
}

function cleanupAudioNodes() {
    outAudioNode.set(null);

    if (scriptNode) {
        scriptNode.onaudioprocess = null;
        try { scriptNode.disconnect(); } catch (e) {}
        scriptNode = null;
    }

    if (gainNode) {
        try { gainNode.disconnect(); } catch (e) {}
        gainNode = null;
    }

    if (silentSink) {
        try { silentSink.disconnect(); } catch (e) {}
        silentSink = null;
    }

    audioCtx = null;
}

function stopCapture() {
    cleanupAudioNodes();
    resetAnalysisOutputs();

    if (addon && isCapturing) {
        try {
            addon.stopCapture();
        } catch (e) {
            op.logWarn("[CoreAudioTap] Error stopping capture: " + e);
        }
    }
    isCapturing = false;
    outStatus.set("Stopped");
}

function startCapture() {
    stopCapture();

    if (!inActive.get()) return;
    if (!initAddon()) return;

    const sourceLabel = inSource.get();
    if (sourceLabel === "None" || !sourceMap[sourceLabel]) {
        outStatus.set("Select a valid source");
        return;
    }

    const target = sourceMap[sourceLabel];
    outStatus.set("Starting CoreAudio tap...");

    try {
        addon.startCapture({
            type: target.type,
            pid: target.pid
        });

        isCapturing = true;
        outStatus.set("Capturing");
        setupAudioContext();
    } catch (e) {
        op.logError("[CoreAudioTap] Failed to start capture: " + (e && e.message ? e.message : e));
        outStatus.set("Capture Start Failed");
        stopCapture();
    }
}

function setupAudioContext() {
    if (CABLES.WEBAUDIO) {
        audioCtx = CABLES.WEBAUDIO.createAudioContext(op);
    } else {
        window.AudioContext = window.AudioContext || window.webkitAudioContext;
        if (window.AudioContext) {
            if (!window.audioContext) window.audioContext = new AudioContext();
            audioCtx = window.audioContext;
        }
    }

    if (!audioCtx) {
        return;
    }

    if (audioCtx.state === "suspended") {
        audioCtx.resume().catch(() => {});
    }

    scriptNode = audioCtx.createScriptProcessor(2048, 0, 2);
    scriptNode.onaudioprocess = (audioProcessingEvent) => {
        if (!addon || !isCapturing) return;

        const outputBuffer = audioProcessingEvent.outputBuffer;
        const leftChannel = outputBuffer.getChannelData(0);
        const rightChannel = outputBuffer.getChannelData(1);

        const len = outputBuffer.length;
        const samples = addon.getLatestAudioSamples(len);

        if (samples && samples.left && samples.left.length > 0) {
            const count = samples.left.length;
            leftChannel.set(samples.left);
            rightChannel.set(samples.right);

            if (count < len) {
                leftChannel.fill(0, count);
                rightChannel.fill(0, count);
            }
        } else {
            leftChannel.fill(0);
            rightChannel.fill(0);
        }
    };

    gainNode = audioCtx.createGain();
    gainNode.gain.value = inVolume.get();

    // Silent sink pulls ScriptProcessorNode without echoing system audio to speakers
    silentSink = audioCtx.createGain();
    silentSink.gain.value = 0;

    scriptNode.connect(gainNode);
    gainNode.connect(silentSink);
    silentSink.connect(audioCtx.destination);

    outAudioNode.set(gainNode);
}

inUpdate.onTriggered = () => {
    if (!addon || !isCapturing || typeof addon.getAnalysisData !== "function") return;

    const fftSize = parseInt(inFftSize.get(), 10) || 512;
    const s = Math.max(0, Math.min(0.99, parseFloat(inSmoothing.get()) || 0));
    const vol = Math.max(0, parseFloat(inVolume.get()) || 0);

    const data = addon.getAnalysisData(fftSize);
    if (!data) return;

    const snapZero = (v) => (v < 1e-6 ? 0 : v);
    const oneMinusS = 1.0 - s;
    smoothRms = snapZero(smoothRms * s + Math.min(1, data.rms * vol) * oneMinusS);
    smoothPeak = snapZero(smoothPeak * s + Math.min(1, data.peak * vol) * oneMinusS);
    smoothBass = snapZero(smoothBass * s + Math.min(1, data.bass * vol) * oneMinusS);
    smoothMid = snapZero(smoothMid * s + Math.min(1, data.mid * vol) * oneMinusS);
    smoothHigh = snapZero(smoothHigh * s + Math.min(1, data.high * vol) * oneMinusS);

    outRms.set(smoothRms);
    outPeak.set(smoothPeak);
    outBass.set(smoothBass);
    outMid.set(smoothMid);
    outHigh.set(smoothHigh);

    if (data.fft && data.fft.length > 0) {
        const len = data.fft.length;
        if (smoothFft.length !== len) {
            smoothFft = new Array(len).fill(0);
        }
        for (let i = 0; i < len; i++) {
            smoothFft[i] = snapZero(smoothFft[i] * s + Math.min(1, data.fft[i] * vol) * oneMinusS);
        }
        outFft.set(smoothFft);
    }

    if (data.waveform && data.waveform.length > 0) {
        const wave = new Array(data.waveform.length);
        for (let i = 0; i < data.waveform.length; i++) {
            wave[i] = data.waveform[i] * vol;
        }
        outWaveform.set(wave);
    }
};

inActive.onChange = () => {
    if (inActive.get()) {
        startCapture();
    } else {
        stopCapture();
    }
};

inType.onChange = () => {
    refreshSources();
    stopCapture();
    if (inType.get() !== "System Audio Capture") {
        inSource.set("None");
    }
};

inSource.onChange = () => {
    if (inActive.get()) {
        startCapture();
    }
};

inVolume.onChange = () => {
    if (gainNode && gainNode.gain) {
        gainNode.gain.value = inVolume.get();
    }
};

inRefresh.onTriggered = () => {
    refreshSources();
};

op.onDelete = () => {
    isDeleted = true;
    stopCapture();
};

// Initial query on startup
setTimeout(() => {
    if (!isDeleted) refreshSources();
}, 500);
