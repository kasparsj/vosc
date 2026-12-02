# Run WGSL in VOSC Editor

Create a **WGSL fragment** from **New**, or use **Open…** to open a
`.wgsl` file. Connect to a paired Render Host with a Dawn-enabled VOSC
renderer and press **Run**. The Inspector shows **WebGPU** and the first
frame after the shader presents. A failed Run keeps the previous preview
while its device is healthy.

Save the working source as a `.vosc-draft` file. If you save after editing
a working shader, the draft also keeps the last accepted source. Use
**Restore preview** to run that accepted source when you reopen the draft.
Standalone replay export is available for OpenGL drafts.

The [optional GLSL and Hydra compiler package](WebGPU-M2b.md) lets
supported shaders use the same WebGPU preview as WGSL. When the renderer
advertises `draft_backend_handoff`, OpenGL runs switch the existing preview
after the OpenGL window has drawn and swapped its first frame. The process
and socket stay in place, and the same draft lease keeps live values for
shared control slots. If the OpenGL candidate fails, Dawn keeps its window
and feedback history.
On older hosts, close the WebGPU preview window before running a shader that
requires OpenGL. Closing that window ends the private renderer session.

## Shader interface

VOSC supplies a full-screen triangle. Write the fragment entry point as
follows. The UV origin is the top left and both coordinates run from 0 to 1.

```wgsl
@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {
    return vec4f(uv.x, uv.y, 0.6, 1.0);
}
```

A shader can also declare this optional uniform buffer.

```wgsl
struct Renderer {
    resolution: vec2f,
    time: f32,
}

@group(0) @binding(0) var<uniform> renderer: Renderer;
```

VOSC uses a fragment-visible layout with a 16-byte buffer. The framebuffer
resolution in pixels starts at byte 0. Elapsed preview time in seconds
starts at byte 8. The final four bytes are padding. WGSL previews use one
fragment pass. Add an optional second block for
[Inspector and OSC controls](WebGPU-M2b.md#edit-webgpu-controls).

### Read the previous frame

In a native WGSL Editor preview, declare one optional
`texture_2d<f32>` at group 0 binding 2. Read it with `textureLoad` at mip 0
using integer framebuffer pixels from the top left. The texture dimensions
match the preview framebuffer. Its format is linear BGRA8Unorm or
RGBA8Unorm, with normalized RGBA values in the shader. The preview supplies
only this history texture at binding 2.

```wgsl
@group(0) @binding(2) var previous: texture_2d<f32>;

@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
    let old = textureLoad(previous, vec2i(position.xy), 0);
    return vec4f(fract(old.rgb + vec3f(0.03, 0.02, 0.01)), 1.0);
}
```

Each successful **Run** or **Restore preview** starts from transparent black,
even with unchanged source in the same renderer. Each accepted frame reads
its activation's previous completed image and writes to a separate image.
Inspector and OSC updates apply to the next accepted frame. Capture and
re-presentation leave the history step unchanged. A candidate that fails
before presentation retains the accepted pipeline, image and history.
When the renderer detects an error after entering presentation, the Host
reports state loss and a fresh preview is required.

The installed renderer advertises `draft_wgsl_self_feedback` when built with
Dawn. Prepare receipts include a `self_feedback` descriptor with the interface
version, WebGPU context, framebuffer dimensions and format. Draw receipts
associate the activation's commit ID with `input_step` and `step`. The first
accepted frame records input step 0 and output step 1. Frame acceptance
requires completed GPU image work and a presentation request without an
observable error. This measures renderer acceptance and native image
contents. Compositor delivery is outside the renderer acknowledgement.

The [single-output Hydra Feedback Echo preview](WebGPU-M2b.md#run-feedback-echo)
uses the same texture, frame ownership, and receipts. VOSC supplies its
translated binding through the Hydra compiler. The native WGSL interface
above remains available for direct integer pixel loads.

## Verify the packaged renderer

Follow the [Dawn SDK and build instructions](WebGPU-M1.md) for Linux x86-64
or Apple Silicon macOS. Use an active desktop session. Keep the original M1
smoke as a check of the experimental OpenGL → WebGPU → OpenGL path.

On Linux, use the existing Render Host staging command with your built
renderer. From the repository root, run the native transaction check with
the staged host directory in `host_install` and a writable absolute evidence
directory in `scratch`.

```bash
desktop/authoring/node_modules/.bin/esbuild \
  desktop/authoring/tests/verify-webgpu-m2a.ts --bundle --platform=node \
  --target=node22 --format=esm --outfile="$scratch/verify-webgpu-m2a.mjs"
node "$scratch/verify-webgpu-m2a.mjs" "$host_install" "$scratch/m2a-vulkan.json"
```

For macOS, stage the renderer and test host bundle as in the
[M1 macOS smoke](WebGPU-M1.md#macos-build). Compile the verifier with the
Swift host transaction code.

```bash
xcrun swiftc -o "$host/MacOS/verify-webgpu-m2a" \
  desktop/authoring/host/{Wire,HostIdentity,DraftRenderer,DraftFrameSource,Draft}.swift \
  desktop/authoring/tests/webgpu-m2a/main.swift
"$host/MacOS/verify-webgpu-m2a" \
  "$PWD/desktop/authoring/tests/fixtures/webgpu" "$scratch/m2a-metal.json"
```

Both verifiers exercise the normal native prepare, commit, cancel, and fence
operations over the private socket. They check quadrant colors, framebuffer
resolution, elapsed time, and that replacing a shader keeps the same process
and WebGPU window and device. They also call the host's normal
`run.prepare` and `run.commit` methods. When the renderer supports handoff,
both verifiers exercise WebGPU → OpenGL → WebGPU with one renderer process.
With a Dawn-free renderer, both check that the host rejects WGSL and can
still run GLSL.

To test rollback after preparing and drawing a valid candidate, build the
renderer with `VOSC_RECOVERY_TESTING=1` and pass `--recovery` to the verifier.
On Linux, add `PROJECT_CFLAGS=-DVOSC_RECOVERY_TESTING=1` to the inner Make
command in `VOSC_PROFILE_MAKE`. On macOS, pass
`'GCC_PREPROCESSOR_DEFINITIONS=$(inherited) VOSC_RECOVERY_TESTING=1'` to the
Xcode build. The injection fails the first-frame path before displaying the
candidate. The verifier checks that the previous revision can still present.

For the self-feedback witness, the private recovery build can hold automatic
feedback advancement with `VOSC_DRAFT_WEBGPU_TEST_HOLD=1` and a fixed
`VOSC_DRAFT_WEBGPU_TEST_TIME`. The harness draws explicit steps through the
native preview renderer and ties PNGs to the requested revision, activation
and history step. The late test fault occurs after the candidate surface copy
completes and before presentation. Its trace records a retained-image copy
and presentation without running the retained shader again.
