# Ops.Extension.Standalone.Magenta.KeyToGenieButton

Maps keyboard press/release events from `Ops.Extension.Standalone.MacOs.Hid.KeyboardMonitor` (or an optional `Key Event` object) into 8 Piano Genie button indices (`0..7`).

## Wiring
1. Connect `KeyboardMonitor`:
   - `On Press` → `On Press`
   - `On Release` → `On Release`
   - `Key` → `Key`
   - `Modifiers` → `Modifiers`
2. Connect to `Ops.Extension.Standalone.Magenta.PianoGenie`:
   - `Key ID Out` → `Key ID In`
   - `Button Index` → `Button Index`
   - `Button Down` → `Button Down`
   - `Button Up` → `Button Up`

## Mapping Modes
- **Column**: QWERTY columns left-to-right (`0..7`)
- **VowelWeight**: Consonants/vowels/numbers distributed by frequency
