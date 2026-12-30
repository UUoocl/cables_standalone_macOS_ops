/**
 * Ops.Extension.Standalone.Magenta.KeyToGenieButton
 *
 * Maps global keyboard events (from Ops.Extension.Standalone.MacOs.Hid.KeyboardMonitor
 * or an optional Key Event object) to 8 Piano Genie buttons (0..7) with
 * held-key repeat filtering and per-button debouncing.
 */

// ==========================================
// Input Ports
// ==========================================
const inOnPress = op.inTrigger("On Press");
const inOnRelease = op.inTrigger("On Release");
const inKey = op.inString("Key", "");
const inModifiers = op.inString("Modifiers", "");
const inKeyEvent = op.inObject("Key Event");

const inMapMode = op.inSwitch("Mapping Mode", ["Column", "VowelWeight"], "Column");
const inDebounceMs = op.inInt("Debounce ms", 35);
const inIgnoreRepeats = op.inBool("Ignore Held Repeats", true);

// ==========================================
// Output Ports
// ==========================================
const outKeyId = op.outString("Key ID Out", "");
const outButton = op.outNumber("Button Index", 0);
const outDown = op.outTrigger("Button Down");
const outUp = op.outTrigger("Button Up");

op.setPortGroup("Keyboard Input", [inOnPress, inOnRelease, inKey, inModifiers, inKeyEvent]);
op.setPortGroup("Mapping & Filter", [inMapMode, inDebounceMs, inIgnoreRepeats]);
op.setPortGroup("Genie Output", [outKeyId, outButton, outDown, outUp]);

// ==========================================
// Key Maps (0..7)
// ==========================================
const COLUMN_MAP = {
    "1": 0, "q": 0, "a": 0, "z": 0,
    "2": 1, "w": 1, "s": 1, "x": 1,
    "3": 2, "e": 2, "d": 2, "c": 2,
    "4": 3, "r": 3, "f": 3, "v": 3, "5": 3, "t": 3, "g": 3, "b": 3,
    "6": 4, "y": 4, "h": 4, "n": 4, "7": 4, "u": 4, "j": 4, "m": 4,
    "8": 5, "i": 5, "k": 5, ",": 5,
    "9": 6, "o": 6, "l": 6, ".": 6,
    "0": 7, "p": 7, ";": 7, "/": 7, "[": 7, "]": 7, "'": 7
};

const VOWEL_WEIGHT_MAP = {
    "z": 0, "q": 0, "x": 0, "j": 0,
    "b": 1, "v": 1, "k": 1, "p": 1, "y": 1,
    "f": 2, "g": 2, "w": 2, "c": 2, "m": 2,
    "a": 3, "e": 3, "o": 3, "i": 3,
    "t": 4, "n": 4, "s": 4, "r": 4, "h": 4,
    "l": 5, "d": 5, "u": 5,
    "1": 6, "2": 6, "3": 6, "4": 6, "5": 6,
    "6": 7, "7": 7, "8": 7, "9": 7, "0": 7
};

const lastBtnTime = new Array(8).fill(0);
const heldKeys = new Set();

function normalizeKeyId(rawKey)
{
    if (rawKey === null || rawKey === undefined) return "";
    return String(rawKey).trim().toLowerCase();
}

function mapKeyToButton(keyId)
{
    const table = inMapMode.get() === "VowelWeight" ? VOWEL_WEIGHT_MAP : COLUMN_MAP;
    if (Object.prototype.hasOwnProperty.call(table, keyId))
    {
        return table[keyId];
    }
    return 3;
}

function handlePress(keyId)
{
    if (!keyId) return;
    if (inIgnoreRepeats.get() && heldKeys.has(keyId)) return;

    const btn = mapKeyToButton(keyId);
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const debounce = Math.max(0, inDebounceMs.get());

    if (now - lastBtnTime[btn] < debounce) return;
    lastBtnTime[btn] = now;
    heldKeys.add(keyId);

    outKeyId.set(keyId);
    outButton.set(btn);
    outDown.trigger();
}

function handleRelease(keyId)
{
    if (!keyId) return;
    heldKeys.delete(keyId);

    const btn = mapKeyToButton(keyId);
    outKeyId.set(keyId);
    outButton.set(btn);
    outUp.trigger();
}

inOnPress.onTriggered = () =>
{
    handlePress(normalizeKeyId(inKey.get()));
};

inOnRelease.onTriggered = () =>
{
    handleRelease(normalizeKeyId(inKey.get()));
};

inKeyEvent.onChange = () =>
{
    const ev = inKeyEvent.get();
    if (!ev || ev.isRepeat) return;

    const keyId = normalizeKeyId(ev.key !== undefined ? ev.key : (ev.char !== undefined ? ev.char : ev.keyCode));
    if (!keyId) return;

    if (ev.isDown === false || ev.type === "up")
    {
        handleRelease(keyId);
    }
    else
    {
        handlePress(keyId);
    }
};

op.onDelete = () =>
{
    heldKeys.clear();
};
