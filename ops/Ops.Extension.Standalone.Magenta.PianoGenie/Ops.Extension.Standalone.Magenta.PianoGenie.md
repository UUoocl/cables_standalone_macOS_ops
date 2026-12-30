# Ops.Extension.Standalone.Magenta.PianoGenie

Runs Google Magenta's Piano Genie RNN (`@magenta/music`) completely offline using a bundled runtime (`piano-genie-offline.cjs`) and local checkpoint weights (`checkpoint/`).

## Offline Default
- `Checkpoint Folder` defaults to `"local"`, which loads the bundled `stp_iq_auto_contour_dt_166006` checkpoint from `ops/Ops.Extension.Standalone.Magenta.PianoGenie/checkpoint/` directly via Node `fs` + `tf.io.decodeWeights`.
- You can also pass a patch-relative folder path or an `http(s)://` URL.

## Wiring
1. From `Ops.Extension.Standalone.Magenta.KeyToGenieButton`:
   - `Key ID Out` → `Key ID In`
   - `Button Index` → `Button Index`
   - `Button Down` → `Button Down`
   - `Button Up` → `Button Up`
2. To `Ops.Extension.Standalone.Midi.WebAudioPolySynth` or `Ops.Extension.Standalone.Midi.StrudelSuperdoughSynth`:
   - `MIDI Note Out` → `MIDI Note`
   - `Velocity Out` → `Velocity`
   - `Note On` → `Note On`
   - `Note Off` → `Note Off`
