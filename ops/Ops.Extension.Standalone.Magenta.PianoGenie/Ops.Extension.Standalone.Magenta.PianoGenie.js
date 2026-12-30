/**
 * Ops.Extension.Standalone.Magenta.PianoGenie
 *
 * Runs Google Magenta's Piano Genie ML model (@magenta/music) completely offline
 * using a local bundled runtime (piano-genie-offline.cjs) and local checkpoint weights.
 * Maps 8 button inputs (0..7) to expressive 88-key piano MIDI notes (21..108).
 */

const fs = op.require("fs");
const path = op.require("path");

// ==========================================
// Input Ports
// ==========================================
const inCheckpoint = op.inString("Checkpoint Folder", "local");
const inKeyId = op.inString("Key ID In", "");
const inBtn = op.inInt("Button Index", 0);
const inDown = op.inTrigger("Button Down");
const inUp = op.inTrigger("Button Up");
const inTemp = op.inFloatSlider("Temperature", 0.25, 0.0, 1.0);
const inVelocity = op.inInt("Velocity", 100);
const inReset = op.inTriggerButton("Reset State");
const inAllNotesOff = op.inTriggerButton("All Notes Off");

// ==========================================
// Output Ports
// ==========================================
const outNote = op.outNumber("MIDI Note Out", 60);
const outVelocity = op.outNumber("Velocity Out", 100);
const outNoteOn = op.outTrigger("Note On");
const outNoteOff = op.outTrigger("Note Off");
const outReady = op.outBool("Ready", false);
const outStatus = op.outString("Status", "Not Initialized");

op.setPortGroup("Genie Input", [inKeyId, inBtn, inDown, inUp]);
op.setPortGroup("Model & Expression", [inCheckpoint, inTemp, inVelocity, inReset, inAllNotesOff]);
op.setPortGroup("MIDI Output", [outNote, outVelocity, outNoteOn, outNoteOff]);
op.setPortGroup("Status", [outReady, outStatus]);

// ==========================================
// State
// ==========================================
const OP_DIR_REL = "ops/Ops.Extension.Standalone.Magenta.PianoGenie";
let magentaMod = null;
let genie = null;
let initGeneration = 0;
const activeNotes = new Map(); // keyId -> midiNote

function resolveCandidatePaths(relativePath)
{
    const candidates = [];
    if (op.patch && typeof op.patch.filePath === "function")
    {
        candidates.push(op.patch.filePath(relativePath));
    }
    const prefix = (op.patch && op.patch.config && op.patch.config.prefixAssetPath) || "";
    if (prefix)
    {
        candidates.push(path.join(prefix.replace(/^file:\/\//, ""), relativePath));
    }
    if (typeof process !== "undefined" && typeof process.cwd === "function")
    {
        candidates.push(path.join(process.cwd(), relativePath));
    }
    return candidates.filter(Boolean).map((p) => p.replace(/^file:\/\//, ""));
}

function loadMagentaBundle()
{
    if (magentaMod) return magentaMod;

    const candidates = resolveCandidatePaths(path.join(OP_DIR_REL, "piano-genie-offline.cjs"));
    for (const bundlePath of candidates)
    {
        if (fs.existsSync(bundlePath))
        {
            magentaMod = op.require(bundlePath);
            if (magentaMod && magentaMod.tf && typeof magentaMod.tf.disableDeprecationWarnings === "function")
            {
                magentaMod.tf.disableDeprecationWarnings();
            }
            return magentaMod;
        }
    }
    throw new Error("Local piano-genie-offline.cjs not found");
}

function resolveCheckpointDir(rawInput)
{
    const raw = (rawInput || "").trim();
    if (!raw || raw.toLowerCase() === "local")
    {
        const candidates = resolveCandidatePaths(path.join(OP_DIR_REL, "checkpoint"));
        for (const dir of candidates)
        {
            if (fs.existsSync(path.join(dir, "weights_manifest.json"))) return { type: "fs", dir };
        }
        return null;
    }

    if (/^https?:\/\//i.test(raw))
    {
        return { type: "url", url: raw.replace(/\/+$/, "") };
    }

    const stripped = raw.replace(/^file:\/\//i, "");
    if (path.isAbsolute(stripped) && fs.existsSync(path.join(stripped, "weights_manifest.json")))
    {
        return { type: "fs", dir: stripped };
    }

    const candidates = resolveCandidatePaths(stripped);
    for (const dir of candidates)
    {
        if (fs.existsSync(path.join(dir, "weights_manifest.json"))) return { type: "fs", dir };
    }

    return null;
}

function loadWeightsFromFs(tf, dir)
{
    const manifestPath = path.join(dir, "weights_manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const specs = [];
    const buffers = [];

    for (const group of manifest)
    {
        if (Array.isArray(group.weights)) specs.push(...group.weights);
        if (Array.isArray(group.paths))
        {
            for (const rel of group.paths)
            {
                buffers.push(fs.readFileSync(path.join(dir, rel)));
            }
        }
    }

    const combined = Buffer.concat(buffers);
    const ab = combined.buffer.slice(combined.byteOffset, combined.byteOffset + combined.byteLength);
    return tf.io.decodeWeights(ab, specs);
}

function flushAllNotes()
{
    for (const [, midiNote] of activeNotes.entries())
    {
        outNote.set(midiNote);
        outNoteOff.trigger();
    }
    activeNotes.clear();
}

async function initGenie()
{
    const myGen = ++initGeneration;
    outReady.set(false);
    outStatus.set("Loading...");

    flushAllNotes();

    if (genie)
    {
        try { genie.dispose(); } catch (e) {}
        genie = null;
    }

    try
    {
        const mod = loadMagentaBundle();
        const { PianoGenie, tf } = mod;
        if (!PianoGenie) throw new Error("PianoGenie export missing from bundle");

        const target = resolveCheckpointDir(inCheckpoint.get());
        if (!target)
        {
            outStatus.set("Checkpoint Not Found");
            op.logError("[Magenta.PianoGenie] Checkpoint not found for:", inCheckpoint.get());
            return;
        }

        let nextGenie = null;
        if (target.type === "fs")
        {
            const weights = loadWeightsFromFs(tf, target.dir);
            nextGenie = new PianoGenie(undefined);
            await nextGenie.initialize(weights);
        }
        else
        {
            nextGenie = new PianoGenie(target.url);
            await nextGenie.initialize();
        }

        if (myGen !== initGeneration)
        {
            try { nextGenie.dispose(); } catch (e) {}
            return;
        }

        nextGenie.resetState();
        genie = nextGenie;
        outReady.set(true);
        outStatus.set(target.type === "fs" ? "Ready (Offline)" : "Ready (URL)");
    }
    catch (err)
    {
        if (myGen !== initGeneration) return;
        outReady.set(false);
        outStatus.set("Error: " + (err && err.message ? err.message : String(err)));
        op.logError("[Magenta.PianoGenie] Init failed:", err);
    }
}

inCheckpoint.onChange = initGenie;

inReset.onTriggered = () =>
{
    if (genie && genie.isInitialized())
    {
        genie.resetState();
        outStatus.set("State Reset");
    }
};

inAllNotesOff.onTriggered = flushAllNotes;

inDown.onTriggered = () =>
{
    if (!genie || !genie.isInitialized()) return;

    const keyId = String(inKeyId.get() || "__default__");
    if (activeNotes.has(keyId))
    {
        outNote.set(activeNotes.get(keyId));
        outNoteOff.trigger();
        activeNotes.delete(keyId);
    }

    const btn = Math.max(0, Math.min(7, Math.floor(inBtn.get())));
    const temp = Math.max(0, Math.min(2, inTemp.get()));
    const vel = Math.max(1, Math.min(127, Math.floor(inVelocity.get())));
    const midiNote = Math.max(21, Math.min(108, genie.next(btn, temp) + 21));

    activeNotes.set(keyId, midiNote);
    outNote.set(midiNote);
    outVelocity.set(vel);
    outNoteOn.trigger();
};

inUp.onTriggered = () =>
{
    const keyId = String(inKeyId.get() || "__default__");
    if (!activeNotes.has(keyId)) return;

    const midiNote = activeNotes.get(keyId);
    activeNotes.delete(keyId);
    outNote.set(midiNote);
    outNoteOff.trigger();
};

op.onDelete = () =>
{
    initGeneration++;
    flushAllNotes();
    if (genie)
    {
        try { genie.dispose(); } catch (e) {}
        genie = null;
    }
};

initGenie();
