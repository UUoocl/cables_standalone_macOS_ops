# Ops.Extension.Standalone.MacOs.KeynoteCli

Controls Apple Keynote on macOS via `osascript -l JavaScript` (JXA) using direct Cables op inputs instead of HTTP request/response ports.

## Commands

- **Playback**: `Start`, `Stop`, `Play`, `Next Slide`, `Previous Slide`
- **Navigation**: `Slide Number` + `Go To Slide`
- **Scene Metadata**: `Slide Number` + `Scene Name` + `Scene UUID` + `Set Scene` (writes JSON metadata before `|||` in presenter notes)
- **Query**: `Get Active Index`, `Get Slides`
