# VOSC production-show rehearsal

**Pending as of 2 December 2026.** The VOSC checkouts, qualification records,
and mission brief identify checked-in examples and generated fixtures. The
production set, assets, cue sheet, and equipment requirements are still needed.
Production coverage remains untested.

**Recommendation.** Keep openFrameworks/OpenGL for V1/V2 scenes, imported
models, legacy shaders and effects, live media, and the interactive inspector.
Use Dawn for supported paired previews and V3 replay, including layered 2D,
feedback, and bounded box instancing. Rehearse the actual set before choosing a
port. A cue that already works on OpenGL identifies a dependency. A specific
failure on the target rig or a measurable operator cost during that cue would
justify investigating the smallest change that addresses it.

## Revision, build, and hardware

GitHub `main` resolved to `cd06f6c8141d2528cffbc7eef2cc958d4e42047a` on
2 December 2026. The rehearsal has no build or runtime capture yet. The
starting machine was an arm64 MacBook Pro with Apple M3 Pro, macOS 27.2.1
(26B131), and 5.4 GiB free before any build. Select the target machine once
the show's inputs and equipment are known.

The earlier M5 Mac qualification built `69f3bd0c96cb0fd2d1f2b20db0ca1ecb89f855fa`
as an arm64 Debug renderer with openFrameworks 0.12.1, Dawn, and the operator UI.
Both fixture lanes recorded binary SHA-256
`a8f35eebdf25af190a77a596b77671be5ca09eacd9787a64e6501980464c9879`.
The adapter reported Apple M3 Pro on Dawn/Metal and on OpenGL 4.1
(`Metal - 91.7`). The Linux qualification used GTX 1080 for Dawn/Vulkan and
Mesa llvmpipe for OpenGL. The Mac fixture evidence includes the Camera model,
legacy post effects, generated video decoding, and two Performance cues with
Overview visible. The Dawn fixtures cover V3 rendering, feedback, and reload.
[M5 qualification](https://github.com/kasparsj/vosc/pull/25)

Earlier runs also exercised paired backend switching, failed-switch rollback,
and standalone replay. The typed emitter qualification at `fe38e87` exercised
Feedback Echo separately on Mac OpenGL and Dawn/Metal.
[Switching and replay](https://github.com/kasparsj/vosc/pull/24) ·
[Typed emitter](https://github.com/kasparsj/vosc/pull/27)

## Cue-by-cue results

Add one row per actual cue in show order once the cue sheet is available.

| Cue in show order | Actual backend and adapter | Visible output | Operator action and outcome | Evidence and any reason to port |
| --- | --- | --- | --- | --- |
| Pending cue sheet | Untested | Untested | Untested | Awaiting the cleared production set and cue sheet |

Imported models, legacy shaders and post effects, show media and live capture,
interactive inspector actions, and any Dawn cues are untested in the production
set. Which workflows the set uses remains unknown.

## Reproduce the qualification and run the set

To reproduce the fixture checks, use the source revision, build profile, and
adapter recorded in the M5 report. Use the project’s Dawn-enabled macOS build
instructions with `VOSC_OPERATOR_UI=1` for the desktop lane. From the matching
checkout, pass the staged renderer and fresh evidence directories to the
[Dawn verifier](../scripts/authoring/verify_webgpu_scene_coverage.py) and
[OpenGL verifier](../scripts/authoring/verify_webgpu_scene_coverage_gl.py).
The OpenGL verifier covers Camera, Buffer, and Video. Use the
[Performance example’s cue companion](../examples/performance/scene.scd)
and [operator guide](Render-machine-ui.md) for the UI checks. See the
[macOS Dawn build commands](WebGPU-M1.md#macos-build).

For the show, confirm the renderer, scene, media and models, cue order and
timing, OSC routes, and any capture, controller, audio, or display setup.
Recheck `main` and free space, build from the exact selected revision in an
isolated output directory, and record the build command, configuration, binary
SHA-256, OS, and adapter. Start each scene through its normal project entry
point. Run the cues in order and record the renderer's reported backend, the
visible output, the operator result, and any missed timing or recovery action.
Publish cleared evidence or reproduction instructions here and summarize any
private evidence here without exposing the underlying show material.
