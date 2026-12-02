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

Check live control when assigning cues. V3 single-shader replay accepts named
OSC inputs. Layered replay uses fixed controls, with up to eight layers, a
64 MB texture budget, and one feedback layer up to 800×600.
[Single-shader controls](WebGPU-Replay.md#inputs-and-feedback) ·
[Layered scene limits](WebGPU-layered-scenes.md)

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

| Cue in show order | Expected output and timing | Actual backend and adapter | Visible output and timing | Operator action and outcome | Engine evidence | Operator evidence | Reason to port |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Pending cue sheet | Awaiting set | Untested | Untested | Untested | Pending | Pending | Undetermined |

Imported models, legacy shaders and post effects, show media and live capture,
interactive inspector actions, and any Dawn cues are untested in the production
set. Which workflows the set uses remains unknown.

## Reproduce the qualification and run the set

To reproduce the Mac fixture checks, run the following from a separate checkout
of the historical M5 revision above, in a logged-in Apple M3 Pro desktop
session with `ffmpeg` available. Set `of_sdk` and `addon_sdk` to the prepared
openFrameworks and addon SDK directories. The build records its Xcode command
in `commands.json`. [macOS SDK setup](../README.md#building-with-xcode-on-macos)

```bash
scratch=$(mktemp -d /tmp/vosc-qualification.XXXXXX)
bash scripts/fetch_webgpu_m1_dawn.sh "$scratch/dawn"
python3 scripts/build_macos_profile.py --configuration Debug \
  --of-root "$of_sdk" --addon-sdk "$addon_sdk" --output "$scratch/mac-build" -- \
  VOSC_WEBGPU_M1=1 "VOSC_DAWN_SDK=$scratch/dawn" \
  VOSC_OPERATOR_UI=1 ARCHS=arm64 CODE_SIGNING_ALLOWED=NO

products="$scratch/mac-build/of-0.12.1/Debug/products"
app="$scratch/voscDebug.app"
ditto "$products/voscDebug.app" "$app"
ditto "$products/data" "$app/Contents/Resources/data"
codesign --force --deep --sign - "$app"
renderer="$app/Contents/MacOS/voscDebug"
shasum -a 256 "$renderer"

python3 scripts/authoring/verify_webgpu_scene_coverage_gl.py \
  --binary "$renderer" --source-revision "$(git rev-parse HEAD)" \
  --output "$scratch/native-gl" --cwd "$scratch"
python3 scripts/authoring/verify_webgpu_scene_coverage.py \
  --renderer "$renderer" --output "$scratch/native-metal" \
  --backend Metal --adapter 'Apple M3 Pro'
```

The OpenGL verifier covers Camera, Buffer, and Video. For the desktop checks,
launch Camera and then Performance separately with the staged renderer and
`--scene examples/<name>/scene.vosc.json --fps 30`. Use a free OSC port set through
`VOSC_OSC_PORT` and set `VOSC_CONTROL_SOCKET` to a private socket path under
`$scratch` for engine capture. In Camera, press **O** to open Overview, then
**Escape** to return to clean output. Capture the window and engine output at
each step. In Performance, leave Overview open, attach the OSC sender to the
port, and run the crossfades in order, waiting for each to settle. Capture the
window, engine output, and layer state for each cue.
[Performance cues](../examples/performance/scene.scd) ·
[Engine capture](Engine-api.md) · [Operator guide](Render-machine-ui.md)

For the show, confirm the renderer, scene, media and models, cue order and
timing, OSC routes, and any capture, controller, audio, or display setup.
Recheck `main` and free space, build from the exact selected revision in an
isolated output directory, and record the build command, configuration, binary
SHA-256, OS, and adapter. Start each scene through its normal project entry
point. Run the cues in order and compare visible output and timing with the cue
sheet. Record the renderer's reported backend, the operator result, and any
missed timing or recovery action. Log engine readbacks and visible operator
evidence in their respective columns.
Publish cleared evidence or reproduction instructions here and summarize any
private evidence here without exposing the underlying show material.
