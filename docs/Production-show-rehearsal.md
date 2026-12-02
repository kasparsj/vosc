# VOSC examples rehearsal and backend recommendation

**Keep the current OpenGL/Dawn split.** The 2 December 2026 rehearsal used
Camera, Buffer, Video, and Performance in that order, followed by the generated
V3 replay fixture. The legacy examples exercised OpenGL model import, effects,
shader buffers, video decoding, and the operator UI. Dawn rendered and reloaded
its V3 fixture on the same build. The examples exposed two operator gaps in the
OpenGL workflows. A Dawn port would leave those gaps to solve separately.

After the rehearsal, VOSC #29 fixed both stock Performance crossfades. The
cue results below record the behavior observed during the rehearsal.
[Crossfade fix and verification](https://github.com/kasparsj/vosc/pull/29) ·
[Native WebGPU roadmap closeout](archive/WebGPU-roadmap.md)

## Revision, build, and hardware

- Source and verifier checkout matched `kasparsj/vosc` main at
  `cd06f6c8141d2528cffbc7eef2cc958d4e42047a`, confirmed before the build and
  after the run. [Source revision](https://github.com/kasparsj/vosc/commit/cd06f6c8141d2528cffbc7eef2cc958d4e42047a)
- Apple M3 Pro MacBook Pro, macOS 27.2.1 (26B131), 7.7 GiB free before
  building. Xcode 27.2 (27B52) built Debug arm64 with openFrameworks 0.12.1,
  `VOSC_OPERATOR_UI=1`, and Dawn `e4775a0d00343d02d32daecd45e1eb683224214b`.
  The build completed from 12:52:16 to 12:53:57 UTC.
- Both lanes ran the staged executable with SHA-256
  `82ef18c583f19f7bc572c41226368f5022ea9688c25265f579dbe2aea6d2e39d`.
  OpenGL reported Apple M3 Pro, `4.1 Metal - 91.7`. Dawn reported Metal on
  Apple M3 Pro with macOS build 26B131.

## Cue results in run order

| Cue | Actual backend | Expected output and action | Observed output and operator result |
| --- | --- | --- | --- |
| 1. Camera model, contrast, FXAA, and camera move | OpenGL | Render the imported penguin and respond to OSC effect and position cues. | The camera move changed 76,798 of 76,800 captured pixels. Contrast matched its pixel check and clearing it restored the baseline. FXAA reduced distinct colors from 2,580 to 3 in this scene. Clearing it restored the baseline. |
| 2. Buffer instance count | OpenGL | Load the legacy shader and position buffer, then reduce and restore the draw count. | With the position buffer frozen, 4,356 instances filled 9,542 sampled pixels. The first 64 instances fell outside the visible area. Restoring 4,356 recovered the exact previous capture. |
| 3. Video seek and trigger | OpenGL | Play and seek through a generated red, green, and blue MJPEG MOV. | Each decoded color covered all 76,800 captured pixels. Missing and malformed input exited with code 1 and a clip diagnostic before scene-ready. |
| 4. Camera Inspector | OpenGL | Open Inspector, identify Layer 0 geometry, view its wireframe, then return to output. | The desktop view identified `penguin.dae` and reported **Geometry preview unavailable**. Escape restored clean output. Engine PNGs taken before, during, and after inspection were byte-identical. The scene-state polls after capture reported frames 622, 2053, and 2475. |
| 5. Performance cue 1 | OpenGL | Crossfade NoisySpirals into WaveClock over 10 seconds while Overview is visible. | The outgoing layer dropped to zero. The first poll at full WaveClock opacity came 10.20 s after the cue. The desktop showed the orange WaveClock pattern behind Overview. No overlap appeared in 56 polls. |
| 6. Performance cue 2 | OpenGL | Crossfade WaveClock into the legacy `pulse-rings.frag` output over 10 seconds. | The outgoing layer dropped to zero. The first poll at full opacity came after 10.18 s, and the purple rings were visible behind Overview. No overlap appeared in 53 polls. |
| 7. Standalone V3 replay | Dawn/Metal | Cold-start a V3 fixture, draw depth-tested boxes and layered feedback, reject bad changes, then accept a valid reload. | The desktop showed the red and blue boxes. Frame 1 pixel receipts confirmed the output, including the 4,356th box in the larger fixture. The layered fixture drew four layers, rejected three bad reloads while feedback advanced, and accepted the replacement in the same context at feedback step 1. Ten invalid startups exited with diagnostics. |
| 8. Performance cue 1 diagnostic | OpenGL | Repeat cue 1 in a fresh renderer with an explicit outgoing ramp. | Changing the outgoing expression to `line(1,0,10)` produced overlap, with alphas near 0.6/0.4 after 4.1 s. The first poll at full incoming opacity came after 10.14 s. |

Camera, Buffer, and Video use the committed verifier's engine PNGs and state
readbacks. Camera Inspector and both stock Performance cues also have desktop
window observations. The Dawn fixture uses pixel and reload receipts plus a
visible box replay. The GL and Dawn segments started separate renderers. The
rehearsal leaves physical capture, projection, a live cross-backend stage
handoff, and production timing and reliability untested.

## Backend decision

- Keep openFrameworks/OpenGL for V1/V2, imported models, legacy shaders and
  effects, shader-buffer scenes, media sources, and the operator UI. Camera's
  wireframe preview limitation and Performance's missing overlap are concrete
  operator costs in the existing workflows. The explicit outgoing ramp fixed
  the overlap in the diagnostic replay. Qualify or clear Camera FXAA when
  color fidelity matters in this scene.
- Use Dawn for supported paired previews and V3 replay. This run exercised
  standalone replay. V3 single-shader replay supports named OSC controls, while
  layered replay uses fixed bindings and allows up to eight layers, a 64 MB
  texture budget, and one feedback layer up to 800×600. Depth-tested boxes
  demonstrate bounded instancing. Buffer's OSC-driven shader buffers and the live
  Performance fades remain OpenGL workflows. [Single-shader controls](WebGPU-Replay.md#inputs-and-feedback) · [Layered scene limits](WebGPU-layered-scenes.md)

Revisit a port when a cue on the intended rig exposes a reproducible failure
or operator cost that requires Dawn. This run supports keeping openFrameworks.
Earlier coverage includes paired switching and recovery, Apple Metal and
GTX 1080 Vulkan fixtures, and typed emitter comparisons. [Backend switching](https://github.com/kasparsj/vosc/pull/24) · [M5 qualification](https://github.com/kasparsj/vosc/pull/25) · [Typed emitter](https://github.com/kasparsj/vosc/pull/27)

## Reproduce the rehearsal

Use a separate checkout of the recorded revision on an Apple M3 Pro desktop.
Use Python 3.10 or later for the verifiers and have `ffmpeg` available. Set
`of_sdk` and `addon_sdk` to the prepared SDK directories.
[macOS SDK setup](../README.md#building-with-xcode-on-macos)

```bash
scratch=$(mktemp -d /tmp/vosc-rehearsal.XXXXXX)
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
```

Run the desktop steps separately with `--scene examples/<name>/scene.vosc.json`
and `--fps 30`. Use a free `VOSC_OSC_PORT` and a private `VOSC_CONTROL_SOCKET`
under `$scratch`. Dismiss the welcome overlay if shown. In Camera use **Tab**,
Layers → Layer 0 → Wireframe, and **Escape**, saving engine and window captures.
In Performance use **O**, then send the two OSC cue pairs from the companion to
the owned renderer in order, waiting for each to settle. Poll `get_scene` for
both layer alphas throughout each cue. The rehearsal sent the companion's OSC
messages directly and did the diagnostic in a fresh Performance process.
[Performance cues](../examples/performance/scene.scd) · [Engine control API](Engine-api.md) · [Operator guide](Render-machine-ui.md)

```bash
python3 scripts/authoring/verify_webgpu_scene_coverage.py \
  --renderer "$renderer" --output "$scratch/native-metal" \
  --backend Metal --adapter 'Apple M3 Pro'
"$renderer" --scene "$scratch/native-metal/geometry.vosc.json"
```

Compare the emitted `evidence.json` files with the cue results. Keep the build's
`commands.json`, renderer hash, and per-cue engine traces with the captures.
