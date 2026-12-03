# Run GLSL and Hydra in the WebGPU draft preview

Pair VOSC Editor with a Render Host that has Dawn and the optional shader
compilers. Open a GLSL fragment, WGSL fragment, or Hydra patch and press
**Run**. The Inspector names the backend after the first frame appears.
Supported GLSL and single-pass Hydra reuse the same WebGPU preview window
and device as WGSL. A rejected Run leaves the previous shader drawing.

A shader outside the WebGPU profile can run on the OpenGL path while that
preview is active. If WebGPU is active, close the preview window before
running that shader. Older hosts keep their existing OpenGL behavior.

Save working edits and the last accepted source in a `.vosc-draft` file. Use
**Restore preview** to run the accepted source after reopening the file.
For translated GLSL or Hydra, the host checks the saved compiler identity
and compiled WGSL digest. Press **Run** to accept a fresh result if either
has changed. Standalone replay export remains available for OpenGL drafts.

## Translation profile

The supported GLSL profile is desktop GLSL 330 with one fragment entry point
and one `out vec4`. VOSC supplies `time`, `resolution`, and
`gl_FragCoord.xy` with the GLSL lower-left origin. Float and vector uniforms
support scalar and vector numeric defaults. VOSC fills omitted defaults with
zero. Each uniform uses a 16-byte lane in the second uniform buffer.
[Native WGSL interface](WebGPU-M2a.md#shader-interface)

General GLSL texture bindings, extra passes, Editor callbacks, layer-owned
uniforms, and other unsupported GLSL features use the OpenGL path. The
WebGPU Inspector shows the accepted backend, frame, and control values.

### Run Feedback Echo

Open **Feedback Echo** in the Editor Library and press **Run** on a paired
Host with Dawn and the shader compiler tools. The Inspector shows
**WebGPU** and exposes the **trail** parameter. Change the trail value or
map it to OSC to adjust how much of the previous output is mixed in.
Press **Run** again to restart the echo from transparent black. **Restore
preview** also starts fresh from the last accepted source and saved controls.

Single-output Hydra patches can read their own previous completed image
with `src(o0)`. VOSC's Hydra compiler supplies the history lookup and
translates it to four clamped mip-zero loads from the existing WebGPU
history texture at group 0, binding 2. This preserves lower-left normalized
coordinates and linear clamp-to-edge sampling. History advances after
each accepted frame and stays on the previous activation if a replacement
fails before presentation. [History receipts](WebGPU-M2a.md#read-the-previous-frame)

The **Feedback Relay (OpenGL)** two-output example uses OpenGL. Feedback
Echo also runs on the OpenGL path when the matching translator is
unavailable and no WebGPU preview is active.

## Edit WebGPU controls

Run a draft, then use the Inspector to set a fixed value or map a component
to an OSC slot and range. GLSL supports `float` and `vec2` through `vec4`.
Hydra exposes scalar `param` values. Native WGSL can add a uniform struct
at group 0, binding 1. Give each field `@align(16)` and use `f32` or
`vec2f` through `vec4f`. The fields start at zero. The renderer supplies
time and resolution through binding 0.

```wgsl
struct Controls {
    @align(16) gain: f32,
}
@group(0) @binding(1) var<uniform> controls: Controls;

@fragment fn fs_main() -> @location(0) vec4f {
    return vec4f(controls.gain, 0.0, 0.0, 1.0);
}
```

Each draft keeps its own slots and bindings. A successful Run keeps
compatible mappings and the latest sample in the active draft. When a
mapped control disappears or changes type, the Editor shows the mapping
review before the replacement can draw. GLSL uses the compiler's active
uniforms. A native WGSL control is available if the shader references its
field or uses the whole control struct. Save keeps the working source and
the last accepted source and controls. Restore uses the saved fixed
values and slot defaults. Send a new OSC message to update the restored slot.
[Send OSC to the Editor](../desktop/authoring/README.md#map-osc-input)

## Package the compiler tools

Build the renderer with the [pinned Dawn SDK](WebGPU-M1.md#dawn-sdk).
Build glslang 15.1.0 for your target platform, or use the pinned Ubuntu
24.04 x86-64 glslang package described in the M1 translation probe.
On Linux, use the `tint` executable from the pinned Dawn SDK. For Apple
Silicon macOS, build Tint from the same Dawn source revision with the
SPIR-V reader enabled. The macOS SDK binary omits that reader.

In a clean Dawn source checkout at
`e4775a0d00343d02d32daecd45e1eb683224214b`, run the following commands.
The source can remain outside the VOSC repository.

```bash
python3 "$dawn_source/tools/fetch_dawn_dependencies.py" --directory "$dawn_source" --shallow
cmake -S "$dawn_source" -B "$tint_build" -G Ninja \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_OSX_ARCHITECTURES=arm64 \
  -DCMAKE_OSX_DEPLOYMENT_TARGET=15.0 -DBUILD_SHARED_LIBS=OFF \
  -DDAWN_BUILD_SAMPLES=OFF -DDAWN_BUILD_TESTS=OFF -DDAWN_BUILD_PROTOBUF=OFF \
  -DDAWN_USE_GLFW=OFF -DDAWN_BUILD_MONOLITHIC_LIBRARY=OFF \
  -DDAWN_ENABLE_METAL=OFF -DDAWN_ENABLE_VULKAN=OFF \
  -DDAWN_ENABLE_OPENGLES=OFF -DDAWN_ENABLE_DESKTOP_GL=OFF -DDAWN_ENABLE_NULL=OFF \
  -DTINT_BUILD_TESTS=OFF -DTINT_BUILD_CMD_TOOLS=ON \
  -DTINT_BUILD_SPV_READER=ON -DTINT_BUILD_WGSL_WRITER=ON
cmake --build "$tint_build" --target tint_cmd_tint_cmd
```

Set `tint` to the resulting executable. Stage both tools with the same
script on Linux and Apple Silicon macOS.

```bash
python3 desktop/authoring/scripts/stage_webgpu_tools.py prepare \
  --glslang "$glslang" --tint "$tint" --output "$scratch/webgpu-tools"
```

Pass `--webgpu-tools "$scratch/webgpu-tools"` to the Linux Render Host
stager or the macOS packager. The package includes the tool versions,
binary hashes, and license notices. VOSC launches the packaged compiler
paths. A package with missing or invalid compiler tools can still run
native WGSL when Dawn is available.

## Verify on hardware

Run the [M1 and M2a smoke checks](WebGPU-M2a.md#verify-the-packaged-renderer).
Build with `VOSC_RECOVERY_TESTING=1` for pixel verification. In a desktop
session, start a private preview at 640 × 480. Use a private writable
`draft_data` directory with the packaged renderer shader assets. Set
`shader_tools` to the absolute path of the installed `webgpu-tools`
directory. On Linux, set `LD_LIBRARY_PATH` to the packaged runtime
libraries before starting the renderer.

```bash
VOSC_DRAFT_SHADER_TOOLS="$shader_tools" VOSC_CONTROL_SOCKET="$draft_socket" \
  "$renderer" --draft-data-root "$draft_data" --draft-preview --size 640x480 --fps 30
```

In a second terminal, run the verifier.

```bash
node desktop/authoring/tests/emit-webgpu-m2b-fixture.mjs "$scratch/animated.frag"
python3 scripts/authoring/verify_webgpu_m2b.py \
  --socket "$draft_socket" --hydra "$scratch/animated.frag" --output "$scratch/parity"
```

The emitter uses the Editor's staged pinned Triode build. The verifier
requires Pillow. It records the device and process, rendered revisions,
PNG readbacks, and rejection receipts. It compares interior pixels at
0.25 s and checks the coordinate and uniform defaults with two deliberately
different reference shaders. The standalone compiler tests use the
`nlohmann-json3-dev` headers on Ubuntu.

## Hardware results

The 640 × 480 readbacks used the same private socket, renderer process,
window, and WebGPU device across WGSL, GLSL, Hydra, and WGSL. Both
platforms passed the negative controls, rejected-run checks, and the
original M1 and M2a smokes.

| Backend and device | Glow Ribbons max RGBA difference | Hydra max RGBA difference |
| --- | --- | --- |
| Vulkan on NVIDIA GeForce GTX 1080, Ubuntu 24.04 | 0, 0, 0, 0 | 1, 1, 1, 0 |
| Metal on Apple M3 Pro, macOS arm64 | 0, 0, 0, 0 | 1, 1, 1, 0 |

The Linux renderer used Release with `-fno-tree-dce` to work around the
local GCC build failure. The macOS renderer used Xcode Debug with the
package and tools ad hoc signed. Both builds enabled recovery testing.

## Verify paired controls

Build the Editor with the pinned Triode inputs. Stage a Dawn Render Host
with `VOSC_RECOVERY_TESTING=1` in its renderer and the pinned shader tools.
In a logged-in desktop session on each platform, run the Editor verifier
with the path to that host's launcher and a new evidence directory.

```bash
node desktop/authoring/tests/verify-webgpu-m2b2.mjs \
  --host "$host_launcher" --output "$scratch/paired-controls"
```

On Linux, use the staged `vosc-render-host` launcher. On macOS, use the
following commands to build the helper app beside the staged `vosc.app`.
The helper uses the Swift pairing and draft services with a separate test
identity and preference domain.

```bash
test_host="$host_install/TestHost.app"
test_identity="$scratch/QualificationHostIdentity.swift"
mkdir -p "$test_host/Contents/MacOS"
cp desktop/authoring/tests/webgpu-m2b2/Info.plist "$test_host/Contents/Info.plist"
sed -e 's/com\.vosc\.render-host\.identity\.p256\.v1/org.vosc.webgpu-m2b2-qualification.identity.p256.v1/' \
    -e 's/com\.vosc\.render-host\.certificate\.v1/org.vosc.webgpu-m2b2-qualification.certificate.v1/' \
    desktop/authoring/host/HostIdentity.swift > "$test_identity"
host_launcher="$test_host/Contents/MacOS/verify-webgpu-m2b2-host"
xcrun swiftc -o "$host_launcher" \
  desktop/authoring/host/{Wire,HostService,DraftRenderer,DraftFrameSource,Draft}.swift \
  "$test_identity" desktop/authoring/tests/webgpu-m2b2/main.swift
codesign --force --sign - "$test_host"
```

The verifier opens a real Electron Editor, pairs it with the host, and
sends OSC packets to the Editor's UDP relay. It saves pixel readbacks and
drawn receipts for live controls, mapping review, rollback, and restored
drafts. It also checks mixed vector lanes and their component order in
GLSL and WGSL.

## Verify paired Feedback Echo

Use the paired setup above with the same pinned compiler inputs. Run the
following in a logged-in desktop session on each platform. Use a fresh
output directory for each invocation.

```bash
node desktop/authoring/tests/verify-webgpu-m2b2.mjs --echo \
  --host "$recovery_host_launcher" --output "$scratch/echo-held"
node desktop/authoring/tests/verify-webgpu-m2b2.mjs --echo-normal \
  --host "$normal_host_launcher" --output "$scratch/echo-normal"
node desktop/authoring/tests/verify-webgpu-m2b2.mjs --echo-opengl \
  --host "$host_without_shader_tools" --output "$scratch/echo-opengl"
```

The recovery-build run checks exact history steps, captures native pixels,
and ties prepares, draws, control updates, rejected Runs and Restore to
their corresponding activations. It also selects the built-in patch from the Library.
The normal-build run checks that the same Library activation advances
without recovery hooks. Stage the OpenGL comparison with Dawn and no
translation tools so the existing OpenGL fallback is selected. The
verifier records the reported adapter for each run.

Emit the arithmetic fixture for the standalone translation checks with
the same pinned Triode build.

```bash
node desktop/authoring/tests/emit-webgpu-m2b-fixture.mjs "$scratch/echo.frag" \
  desktop/authoring/tests/fixtures/hydra/feedback-echo-arithmetic.js
bash scripts/run_glsl_translation_tests.sh "$glslang" "$tint" "" "$scratch/echo.frag"
```
