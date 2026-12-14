# Native WebGPU roadmap

Proposed workflow and implementation order, based on VOSC commit `c3ac6c0`.
See the [GPU backend research](GPU-backend-research.md) for the earlier
comparison of libraries and openFrameworks integrations.

## Goal

Add Dawn as a second backend inside the existing `vosc` executable. The Editor
keeps its current Render Host pairing and **Run** workflow. VOSC selects one
backend for the whole preview or scene. Each layer can use GLSL, WGSL, or Hydra
within the selected backend's supported shader profile.

Start with single-pass Editor previews, then add standalone WebGPU replay,
layered 2D scenes, and feedback. Existing OpenGL scenes remain available during
the migration. Replacing openFrameworks is a later decision based on the show
workflows and platform features that still need it.

## Editor workflow

1. Pair with the usual Render Host. Create or open a GLSL, WGSL, or Hydra draft
   and press **Run**. The host starts the usual private `vosc` child if needed.
   The Editor evaluates Hydra in its existing isolated worker and sends the
   generated shader with its source locations retained for diagnostics.
2. VOSC selects a backend and prepares the candidate. When you edit a draft,
   a control with the same name and type keeps its fixed value or OSC range
   and slot. A removed, retyped, or inactive control follows the existing
   mapping review workflow. Each draft owns its controls.
3. Commit the shader and controls together. The Editor marks a revision live
   after VOSC draws a frame with it and reports the actual backend. A failed
   edit or backend change keeps the last working preview drawing while its
   device is healthy. **Problems** refers to the attempted source.
4. **Save** keeps the working text, including edits with errors. **Restore
   preview** uses the last accepted shader and controls. **Export replay**
   packages the accepted artifact and its backend requirement for
   `vosc --scene`. Exported Hydra drafts run with the Editor closed.

[Current Editor workflow](../desktop/authoring/README.md#run-and-recover-a-native-preview)
· [Draft run implementation](../desktop/authoring/src/workspace.ts)
· [Native draft transaction](../src/control/EngineControl.cpp)

A proposed conversion action opens generated shader text as a new editable
draft. Start with Hydra → GLSL, then convert supported GLSL to WGSL so both
steps can be combined for Hydra → WGSL. After WebGPU controls work, the
conversion can offer to copy compatible mappings into the new draft.

## Automatic backend selection

| Input | Proposed choice |
| --- | --- |
| WGSL draft or scene containing WGSL | Require WebGPU. Every layer and scene feature must fit the WebGPU profile. |
| GLSL or Hydra Editor draft within the WebGPU profile | Prefer WebGPU on a WebGPU-enabled host. Switching between supported languages reuses the same WebGPU window and device. |
| GLSL or Hydra Editor draft with a known OpenGL-only requirement | Use OpenGL if the complete draft prepares there. Show the backend change in the Editor. |
| GLSL or Hydra Editor draft on an OpenGL-only host | Use the existing OpenGL draft path. |
| Existing V1 or V2 scene without a backend requirement | Use OpenGL, preserving the existing replay behavior. |
| Replay exported from a WebGPU preview | Require WebGPU, including when the editable source originated as GLSL or Hydra. |

Select the backend at draft or scene activation. Preflight the complete scene
and name the layer, asset, or feature that blocks WebGPU. A live layer edit
must fit the active backend. Syntax errors, translation failures, and
unavailable adapters are reported to the caller. Automatic routing to OpenGL
requires a recognized OpenGL-only feature and a successful preparation there.

All layers in a scene share its device, textures, and render passes. A mixed
WGSL, GLSL, and Hydra scene can run on Dawn once all its shaders compile to
WGSL. Layer-by-layer OpenGL and WebGPU compositing would require texture
transfer and synchronization across the APIs and is outside this roadmap.

## Implementation seams

### Dawn integration

Build a VOSC-owned WebGPU renderer against Dawn's C++ API and link it into
the existing `vosc` executable. Pin the Dawn revision and use a CMake build
to produce the library for the existing macOS Xcode and Linux Make builds.
Use the same GLFW runtime for both renderers. Start with Dawn's GLFW surface
helper for Metal on macOS and Vulkan on Ubuntu. Keep Dawn objects inside the
WebGPU renderer and keep preview controls and receipts in VOSC.

Use openFrameworks PR #8577 as a macOS reference for attaching a
`CAMetalLayer`, sizing the framebuffer on Retina displays, and staging a
hidden window. At reviewed revision `5c65ce5`, the PR's window factory
selects Dawn at compile time, its Dawn renderer targets Apple platforms,
and `ofShader` and `ofFbo` still use OpenGL. VOSC needs runtime selection
and its own shader and feedback paths. The build depends on Dawn directly.
The Apothecary Dawn recipe is a separate reference for packaging the static
library on macOS and Linux.

[Dawn CMake integration](https://dawn.googlesource.com/dawn/+/refs/heads/main/docs/quickstart-cmake.md)
· [Dawn GLFW surface helper](https://dawn.googlesource.com/dawn/+/e4775a0d00343d02d32daecd45e1eb683224214b/src/dawn/glfw/utils.cpp#77)
· [PR #8577](https://github.com/openframeworks/openFrameworks/pull/8577)
· [PR macOS window](https://github.com/openframeworks/openFrameworks/blob/5c65ce5d1cd0872e537d4ddaabd1bfc771227ffe/libs/openFrameworks/app/ofAppDawnWindow.mm#L56)
· [PR window factory](https://github.com/openframeworks/openFrameworks/blob/5c65ce5d1cd0872e537d4ddaabd1bfc771227ffe/libs/openFrameworks/app/ofMainLoop.cpp#L50)
· [Apothecary Dawn recipe](https://github.com/openframeworks/apothecary/blob/59a67c20cc48b01f72a161a192850123cd0117db/apothecary/formulas/dawn/dawn.sh#L109)

### Application and renderer lifetime

`main.cpp` currently creates an OpenGL window before entering the
openFrameworks loop. A WebGPU-enabled draft session needs to start the local
control socket before creating its first graphics window. Keep request IDs,
leases, OSC values, frame revisions, and the accepted artifact in the preview
session so they can survive a renderer replacement. Share the existing socket
transport and draft transaction semantics. Keep legacy scene startup on its
current path while the preview is being qualified.

Prepare a new pipeline while the current preview draws. On a backend change,
stage the new device, pipeline, and output surface before retiring the old
one. Keep the process and socket. The native window may need replacement
because GLFW chooses the client API at window creation. Test whether the
replacement can be prepared while hidden. Preserve size and placement where
the platform supports it. Confirm the revision only after the new output
draws successfully. Fence late results from canceled or superseded
attempts. If the active device is lost, report that the preview is no longer
live and let **Restore preview** recreate it from the accepted artifact.

Prototype window and event-loop ownership early on macOS and Linux. Qualify
packaged startup, GPU selection, resize, and shutdown on both targets.

[VOSC startup](../src/main.cpp) · [Socket transport](../src/control/LocalControlServer.hpp)
· [GLFW context settings](https://www.glfw.org/docs/latest/window_guide.html#window_hints_ctx)

### Shader interface

| Editor source | Compilation path on Dawn |
| --- | --- |
| WGSL | Validate the fragment entry point and bindings. VOSC supplies the full-screen vertex shader. |
| GLSL | Adapt a documented subset of VOSC fragment GLSL to explicit locations and bindings. Compile with glslang to SPIR-V and use Tint to produce WGSL. |
| Hydra | Reuse the existing GLSL emitter and send the generated shader through the same GLSL path. |

Define a common shader interface for `time`, `resolution`, fragment
coordinates, one color output, and writable float and vector controls. Use
control names, types, defaults, and GPU binding layout to reconcile Inspector
controls across languages. Add images, samplers, and feedback inputs when
their passes enter scope. Test GLSL uniform defaults and coordinate origin
against existing output.

Keep the editable language and source digest separate from the accepted
artifact's backend, shader profile, digest, and compiler version. Map
diagnostics back to the edited source where possible and report generated
locations when a mapping is unavailable. Validate the pipeline on the host
before accepting it. Use asynchronous pipeline creation and the existing
bounded request model.

[Hydra emitter](../desktop/authoring/src/hydra-compiler.ts)
· [glslang](https://github.com/KhronosGroup/glslang)
· [Dawn and Tint](https://dawn.googlesource.com/dawn/+/refs/heads/main/README.md)
· [WGSL resource interface](https://www.w3.org/TR/WGSL/#resource-interface)
· [WebGPU pipeline creation](https://www.w3.org/TR/webgpu/#dom-gpudevice-createrenderpipelineasync)

### Control and file compatibility

- Extend the Editor and both host protocols with WGSL source and backend
  capabilities. Preserve existing GLSL requests and the prepare, commit,
  cancel, fence, and drawn-receipt flow. Report unsupported capabilities
  before disturbing the live preview.
- Read existing V1 and V2 Editor drafts. Version the draft format if needed
  for the new accepted artifact. Keep the accepted shader separately from
  working text and retain the original source and bindings.
- Use a versioned scene format for WebGPU replay. Record the backend
  requirement and package the exact accepted WGSL and the corresponding
  original source. VOSC uses the WGSL for replay without the Editor or
  retranslation. Keep the original for editing and provenance. The current
  exporter writes V1 and `draft.frag`. Keep that path for legacy replay.
- Keep the OSC wire format. Carry input slots and latest values across a
  backend change and resolve them to GPU bindings when drawing. Rebuild
  backend-owned resources from scene data. Define feedback reset and history
  preservation when that feature enters scope.

[Draft format and exporter](../desktop/authoring/src/draft-project.ts)
· [Native scene V2](Native-scene-v2.md)
· [Engine control and frame receipts](Engine-api.md#binding-protocol-rules-and-limits)

## Milestones and exit checks

| Milestone | Work | Exit evidence |
| --- | --- | --- |
| 1. Native WebGPU feasibility | Link a pinned Dawn build into `vosc`. Run a full-screen WGSL shader through Render Host, then prototype the OpenGL → WebGPU → OpenGL handoff in one process. Try representative GLSL and Hydra-generated shaders through the intended translator. | On macOS Metal and Ubuntu Vulkan, record the adapter, backend, process ID, and frames on both sides of each handoff. Compare a fixed-time WebGPU capture with expected pixels. Check that failed candidate initialization reports the error and leaves the healthy preview drawing. |
| 2. Three Editor languages | Add WGSL editing and import, bounded GLSL translation, shared controls, and transactional shader swaps. Negotiate capabilities on both hosts. | Run equivalent GLSL, WGSL, and Hydra drafts on one paired host in one WebGPU window. Compare frames with the reference and exercise both OSC range endpoints. Check retyped controls, broken edits, and canceled or superseded runs. |
| 3. Backend switching and replay | Switch between OpenGL and WebGPU in one `vosc` process. Ship backend status, save and restore, and standalone WebGPU replay. | Switch WebGPU → OpenGL → WebGPU with the same process and socket, retained controls, and a frame for each confirmed backend. Confirm a failed switch leaves the prior preview running. Save a broken working edit, reopen it, and replay the accepted export with the Editor closed. Exercise legacy drafts and V1/V2 scene replay. |
| 4. Layered 2D and feedback | Add image uploads, transforms, blending, and the bounded RGBA8 ping-pong path. | Composite all three languages on one WebGPU device. Compare orientation, alpha, and blend output. Verify previous-frame reads, initial clear, static and continuous updates, retention after failure, and reset on fresh replay. Reject an incompatible mixed scene before replacing the active scene. |
| 5. Broader scene coverage | Qualify 3D, instancing, effects, media, overlay, and telemetry in the order required by existing shows. | Use the relevant scene corpus and target hardware for each feature. Decide when to retire openFrameworks from the results of those checks. |

### Validation setup

- Use the existing [Hydra fixture](../desktop/authoring/tests/fixtures/hydra/animated.js)
  and [pixel oracle](../desktop/authoring/tests/fixtures/hydra/oracle.py).
  Add equivalent GLSL and WGSL fixtures and compare captures at the same
  time, resolution, and control values. Include asymmetric output to catch
  flips. Tie captures to the reported backend and drawn revision.
- Extend the [host transport](../scripts/authoring/verify_host_transport.py)
  and [export and replay](../scripts/authoring/verify_26_round_trip.py)
  checks. Run the Editor and Linux host suites for mappings, draft files,
  and late replies. Use real paired, packaged hosts on both platforms to
  verify native output and window behavior. Replay the export with live OSC
  input and compare the resulting frames. Mock receipts establish protocol
  behavior. GPU captures establish rendering behavior.
- Use the [native scene tests](../scripts/test_native_scene_cli.py) and
  [examples](../examples/README.md) as the OpenGL baseline. Use the
  [feedback tests](../scripts/test_feedback_composition.py) and
  [feedback contract](Feedback-composition-contract.md) for the ping-pong
  port. Compare output for the specific features WebGPU claims to support.
  Exercise a running OpenGL show during a private WebGPU preview.

## Scope and open decisions

The first implementation target is one supported full-screen fragment draft
on Apple Silicon macOS and x86-64 Ubuntu. Qualify Intel Macs and Linux ARM64
separately. The initial scope excludes arbitrary GLSL compatibility, automatic
conversion between editable languages, WebGPU compute authoring, and browser
delivery.

Use the feasibility checks to set the GLSL compatibility profile and confirm
what window continuity can be promised across backends. Advertise protected
shader trials on WebGPU only after GPU timing and rollback have been verified.
This roadmap records proposed behavior. It has no native WebGPU build or
runtime measurements behind it yet.
