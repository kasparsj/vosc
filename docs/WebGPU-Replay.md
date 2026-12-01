# Standalone WebGPU replay

Export the accepted preview with **Export replay** in the [Editor](../desktop/authoring/README.md#save-and-reopen).
Keep the manifest and all its assets together. Run the package with a Dawn-enabled
VOSC build on a machine with a supported WebGPU adapter.

```sh
vosc --scene "/path/to/scene.vosc.json"
```

Version 3 replays the accepted WGSL directly. It starts without an Editor session,
Render Host, or GLSL translator. Version 1 and 2 scene files use their existing
OpenGL startup path.

## Single shader manifest

The root contains `version: 3`, a single-line `title`, `size: [width, height]`,
`backend: "webgpu"`, and a `replay` object. The initial dimensions are 64 to
2048 pixels per axis. The replay has these fields.

| Field | Contents |
| --- | --- |
| `shader` | `{path, sha256}` for the exact accepted WGSL. |
| `original` | `{path, sha256, language}` for the accepted editable source. The language is `wgsl`, `glsl`, or `hydra-js`. |
| `profile` | `wgsl-v1` for WGSL drafts or `hydra-tsl-wgsl-v1` for direct Triode Hydra. These shaders expose `fs_main`. Translations use `glsl-translated-wgsl-v1` or `hydra-translated-wgsl-v1` and expose `main`. The recorded GLSL determines whether a translated Hydra shader uses feedback. |
| `translation` | For translated shaders, `{compiler_sha256, layout: {path, sha256}}`. The recorded GLSL supplies the shader's control layout and defaults. VOSC loads the already translated WGSL. |
| `slots` | Up to 16 slot IDs from the accepted draft. |
| `bindings` | Control component records `{name, component, binding}`. Numbers use zero-based component indexes. Each binding is `{mode: "fixed", value}` or `{mode: "range", slot, low, high}`. |

Asset paths are relative to the manifest. Each shader or original-source file is
limited to 128 KiB and checked against its lowercase SHA-256 digest.

## Inputs and feedback

Replay uses the accepted fixed controls and OSC ranges. Each range starts at its
low value. Send `/input/data` to `VOSC_OSC_PORT` (default 33333) with one slot
ID string and a normalized float from 0 to 1. Set the port to zero to disable
OSC for the process.

Every launch starts feedback from transparent black. Inputs update control
values while the existing history continues to advance. The ready output reports
the native backend, adapter, first frame, and shader SHA-256.
