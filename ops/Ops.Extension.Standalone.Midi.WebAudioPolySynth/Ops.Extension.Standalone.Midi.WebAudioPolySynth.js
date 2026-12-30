/**
 * Ops.Extension.Standalone.Midi.WebAudioPolySynth
 *
 * Zero-dependency polyphonic Web Audio synthesizer with presets, ADSR envelope,
 * low-pass filter, stereo panner, and algorithmic stereo reverb.
 * Designed to wire directly to Ops.Extension.Standalone.Midi.KeyAndMouseToMidiStyle.
 */

// ==========================================
// Input Ports
// ==========================================
const inNoteOn = op.inTrigger("Note On");
const inNoteOff = op.inTrigger("Note Off");
const inPanic = op.inTrigger("All Notes Off");

const inMidiNote = op.inInt("MIDI Note", 60);
const inVelocity = op.inFloat("Velocity", 90);

const inPreset = op.inSwitch("Preset", ["Warm EP", "Ambient Pad", "Kalimba", "Sine", "Triangle", "Sawtooth"], "Warm EP");
const inMasterGain = op.inFloatSlider("Master Gain", 0.45, 0, 1);
const inFilterNorm = op.inFloatSlider("Filter / LPF (0-1)", 0.65, 0, 1);
const inPanNorm = op.inFloatSlider("Pan (0-1)", 0.5, 0, 1);
const inReverbMix = op.inFloatSlider("Reverb Mix", 0.3, 0, 1);

const inAttack = op.inFloat("Attack (s)", 0.015);
const inDecay = op.inFloat("Decay (s)", 0.25);
const inSustain = op.inFloatSlider("Sustain", 0.45, 0, 1);
const inRelease = op.inFloat("Release (s)", 0.45);
const inMaxPoly = op.inInt("Max Polyphony", 16);

// ==========================================
// Output Ports
// ==========================================
const outActiveVoices = op.outNumber("Active Voices", 0);
const outStatus = op.outString("Status", "Idle");

op.setPortGroup("MIDI Triggers & Pitch", [inNoteOn, inNoteOff, inPanic, inMidiNote, inVelocity]);
op.setPortGroup("Sound & FX", [inPreset, inMasterGain, inFilterNorm, inPanNorm, inReverbMix]);
op.setPortGroup("Envelope (ADSR)", [inAttack, inDecay, inSustain, inRelease, inMaxPoly]);
op.setPortGroup("Status", [outActiveVoices, outStatus]);

// ==========================================
// Audio Graph State
// ==========================================
let audioCtx = null;
let masterGainNode = null;
let filterNode = null;
let pannerNode = null;
let dryGainNode = null;
let wetGainNode = null;
let convolverNode = null;

// Map<midiNote, { stop: Function, createdAt: number }>
const activeVoices = new Map();

function clamp(v, min, max)
{
    return Math.max(min, Math.min(max, v));
}

function midiToFreq(note)
{
    return 440 * Math.pow(2, (note - 69) / 12);
}

function normToFilterHz(norm)
{
    // Exponential mapping from 220 Hz (dark/warm) to 12000 Hz (bright)
    const n = clamp(norm, 0, 1);
    return 220 * Math.pow(12000 / 220, n);
}

function createImpulseResponse(ctx, durationSec, decay)
{
    const rate = ctx.sampleRate;
    const length = Math.floor(rate * durationSec);
    const impulse = ctx.createBuffer(2, length, rate);
    for (let ch = 0; ch < 2; ch++)
    {
        const data = impulse.getChannelData(ch);
        for (let i = 0; i < length; i++)
        {
            const env = Math.pow(1 - i / length, decay);
            data[i] = (Math.random() * 2 - 1) * env;
        }
    }
    return impulse;
}

function ensureAudio()
{
    if (!audioCtx)
    {
        if (typeof CABLES !== "undefined" && CABLES.WEBAUDIO && typeof CABLES.WEBAUDIO.createAudioContext === "function")
        {
            audioCtx = CABLES.WEBAUDIO.createAudioContext(op);
        }
        else
        {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            audioCtx = new Ctx();
        }
    }

    if (audioCtx.state === "suspended")
    {
        audioCtx.resume().catch(() => {});
    }

    if (!masterGainNode)
    {
        filterNode = audioCtx.createBiquadFilter();
        filterNode.type = "lowpass";
        filterNode.Q.value = 0.9;
        filterNode.frequency.value = normToFilterHz(inFilterNorm.get());

        pannerNode = audioCtx.createStereoPanner();
        pannerNode.pan.value = clamp(inPanNorm.get(), 0, 1) * 2 - 1;

        dryGainNode = audioCtx.createGain();
        wetGainNode = audioCtx.createGain();

        convolverNode = audioCtx.createConvolver();
        convolverNode.buffer = createImpulseResponse(audioCtx, 2.2, 2.6);

        masterGainNode = audioCtx.createGain();
        masterGainNode.gain.value = clamp(inMasterGain.get(), 0, 1);

        filterNode.connect(pannerNode);
        pannerNode.connect(dryGainNode);
        pannerNode.connect(convolverNode);
        convolverNode.connect(wetGainNode);

        dryGainNode.connect(masterGainNode);
        wetGainNode.connect(masterGainNode);
        masterGainNode.connect(audioCtx.destination);

        updateMix();
        outStatus.set("Ready");
    }

    return audioCtx;
}

function updateMix()
{
    if (!audioCtx || !masterGainNode) return;
    const now = audioCtx.currentTime;
    const wet = clamp(inReverbMix.get(), 0, 1);
    dryGainNode.gain.setTargetAtTime(1 - wet * 0.45, now, 0.02);
    wetGainNode.gain.setTargetAtTime(wet * 0.75, now, 0.02);
    masterGainNode.gain.setTargetAtTime(clamp(inMasterGain.get(), 0, 1), now, 0.02);
}

inMasterGain.onChange = updateMix;
inReverbMix.onChange = updateMix;

inFilterNorm.onChange = () =>
{
    if (!filterNode || !audioCtx) return;
    filterNode.frequency.setTargetAtTime(normToFilterHz(inFilterNorm.get()), audioCtx.currentTime, 0.02);
};

inPanNorm.onChange = () =>
{
    if (!pannerNode || !audioCtx) return;
    const pan = clamp(inPanNorm.get(), 0, 1) * 2 - 1;
    pannerNode.pan.setTargetAtTime(pan, audioCtx.currentTime, 0.02);
};

function stopVoice(note, immediate)
{
    const voice = activeVoices.get(note);
    if (!voice) return;
    activeVoices.delete(note);
    voice.stop(immediate);
    outActiveVoices.set(activeVoices.size);
}

function enforcePolyphony()
{
    const maxP = Math.max(1, inMaxPoly.get() || 16);
    while (activeVoices.size >= maxP)
    {
        const oldestKey = activeVoices.keys().next().value;
        if (oldestKey === undefined) break;
        stopVoice(oldestKey, true);
    }
}

function playNote(note, vel)
{
    const ctx = ensureAudio();
    const now = ctx.currentTime;

    if (activeVoices.has(note))
    {
        stopVoice(note, true);
    }
    enforcePolyphony();

    const freq = midiToFreq(note);
    const amp = clamp(vel / 127, 0.01, 1) * 0.35;
    const preset = inPreset.get();

    let attack = Math.max(0.004, inAttack.get() || 0.015);
    let decay = Math.max(0.02, inDecay.get() || 0.25);
    let sustain = clamp(inSustain.get(), 0.001, 1);
    let release = Math.max(0.03, inRelease.get() || 0.45);

    const oscs = [];
    const voiceGain = ctx.createGain();
    voiceGain.gain.setValueAtTime(0.0001, now);

    if (preset === "Warm EP")
    {
        const osc1 = ctx.createOscillator();
        const osc2 = ctx.createOscillator();
        const g2 = ctx.createGain();
        osc1.type = "triangle";
        osc1.frequency.setValueAtTime(freq, now);
        osc2.type = "sine";
        osc2.frequency.setValueAtTime(freq * 2, now);
        osc2.detune.setValueAtTime(4, now);
        g2.gain.setValueAtTime(0.22, now);
        osc1.connect(voiceGain);
        osc2.connect(g2);
        g2.connect(voiceGain);
        oscs.push(osc1, osc2);
    }
    else if (preset === "Ambient Pad")
    {
        attack = Math.max(attack, 0.14);
        release = Math.max(release, 0.8);
        const osc1 = ctx.createOscillator();
        const osc2 = ctx.createOscillator();
        osc1.type = "sawtooth";
        osc1.frequency.setValueAtTime(freq, now);
        osc1.detune.setValueAtTime(-7, now);
        osc2.type = "triangle";
        osc2.frequency.setValueAtTime(freq, now);
        osc2.detune.setValueAtTime(7, now);
        osc1.connect(voiceGain);
        osc2.connect(voiceGain);
        oscs.push(osc1, osc2);
    }
    else if (preset === "Kalimba")
    {
        attack = 0.004;
        decay = 0.22;
        sustain = 0.05;
        const osc1 = ctx.createOscillator();
        const osc2 = ctx.createOscillator();
        const g2 = ctx.createGain();
        osc1.type = "sine";
        osc1.frequency.setValueAtTime(freq, now);
        osc2.type = "triangle";
        osc2.frequency.setValueAtTime(freq * 3.01, now);
        g2.gain.setValueAtTime(0.18, now);
        g2.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
        osc1.connect(voiceGain);
        osc2.connect(g2);
        g2.connect(voiceGain);
        oscs.push(osc1, osc2);
    }
    else
    {
        const osc = ctx.createOscillator();
        osc.type = preset.toLowerCase();
        osc.frequency.setValueAtTime(freq, now);
        osc.connect(voiceGain);
        oscs.push(osc);
    }

    voiceGain.connect(filterNode);

    // ADSR attack -> decay -> sustain
    voiceGain.gain.linearRampToValueAtTime(amp, now + attack);
    voiceGain.gain.exponentialRampToValueAtTime(Math.max(0.0001, amp * sustain), now + attack + decay);

    for (let i = 0; i < oscs.length; i++) oscs[i].start(now);

    let stopped = false;
    const stop = (immediate) =>
    {
        if (stopped) return;
        stopped = true;
        const t = ctx.currentTime;
        const rel = immediate ? 0.04 : release;
        try
        {
            voiceGain.gain.cancelScheduledValues(t);
            voiceGain.gain.setValueAtTime(Math.max(0.0001, voiceGain.gain.value), t);
            voiceGain.gain.exponentialRampToValueAtTime(0.0001, t + rel);
            for (let i = 0; i < oscs.length; i++) oscs[i].stop(t + rel + 0.02);
        }
        catch (e) {}
    };

    activeVoices.set(note, { "stop": stop, "createdAt": now });
    outActiveVoices.set(activeVoices.size);
}

inNoteOn.onTriggered = () =>
{
    const note = clamp(Math.round(inMidiNote.get()), 0, 127);
    const vel = clamp(inVelocity.get(), 0, 127);
    if (vel <= 0)
    {
        stopVoice(note, false);
        return;
    }
    playNote(note, vel);
};

inNoteOff.onTriggered = () =>
{
    const note = clamp(Math.round(inMidiNote.get()), 0, 127);
    stopVoice(note, false);
};

inPanic.onTriggered = () =>
{
    Array.from(activeVoices.keys()).forEach((n) => stopVoice(n, true));
};

op.onDelete = () =>
{
    Array.from(activeVoices.keys()).forEach((n) => stopVoice(n, true));
    if (masterGainNode)
    {
        try { masterGainNode.disconnect(); } catch (e) {}
    }
};
