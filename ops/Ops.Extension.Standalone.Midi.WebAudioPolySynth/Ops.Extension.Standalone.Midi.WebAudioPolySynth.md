# Ops.Extension.Standalone.Midi.WebAudioPolySynth

Zero-dependency polyphonic Web Audio synthesizer for Cables.gl Standalone.

## Wiring with `KeyAndMouseToMidiStyle`
- `KeyAndMouseToMidiStyle.Send Note On` → `Note On`
- `KeyAndMouseToMidiStyle.Send Note Off` → `Note Off`
- `KeyAndMouseToMidiStyle.MIDI Note` → `MIDI Note`
- `KeyAndMouseToMidiStyle.Velocity` → `Velocity`
- `KeyAndMouseToMidiStyle.Filter / LPF (0-1)` → `Filter / LPF (0-1)`
- `KeyAndMouseToMidiStyle.Pan (0-1)` → `Pan (0-1)`
