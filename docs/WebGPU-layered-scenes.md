# Layered WebGPU scenes

Run a V3 WebGPU scene with `vosc --scene path/to/scene.vosc.json`. A layered
scene uses the same `version`, `title`, `size`, and `backend` fields as a
[single-shader V3 scene](WebGPU-Replay.md) and supplies a `layers` array in place
of `replay`. VOSC prepares every layer before showing the window. It renders all
layers on one Dawn device and draws the array from bottom to top.

Each layer has these fields.

| Field | Value |
| --- | --- |
| `rect` | `[x, y, width, height]` in framebuffer pixels from the top left. Width and height must be positive. |
| `rotation` | Clockwise degrees about the rectangle's center, from −360 to 360. Use `0` for an unrotated layer. |
| `opacity` | A multiplier for the source alpha, from 0 to 1. |
| `blend` | `replace`, `alpha`, or `add`. Alpha and additive blending use the same source and destination factors as the OpenGL layer modes. |
| `source` | An image, shader, or box layer descriptor. |

An image source uses `{"kind":"image","path":"image.png","sha256":"..."}`.
VOSC supports scene-local PNG and JPEG files and samples them with linear
clamp-to-edge filtering. It preserves top-left orientation and RGBA channels.

A box layer draws one to 4,356 opaque cubes in one depth-tested instanced
draw. The layer has a transparent background. Use `alpha` to composite it
over lower layers. Depth orders cubes within the layer. The `layers` array
still sets the order between layers.

```json
{
  "kind": "boxes",
  "size": [640, 480],
  "instances": [
    {"center": [-0.5, 0, 2], "size": 1, "color": [1, 0, 0]},
    {"center": [0.5, 0, 3], "size": 1.25, "color": [0, 1, 0]}
  ]
}
```

The fixed perspective camera is at the origin and looks along positive Z.
Positive X points right and positive Y points up. Center X and Y range from
−16 to 16, and center Z from 1 to 16. The edge length is greater than 0 and
at most 1.5. Each RGB component ranges from 0 to 1. The source `size` sets
the projection’s aspect ratio. The layer rectangle can scale or rotate the
result. The color and depth textures both count toward the texture budget.

A shader source uses the V3 replay descriptor for its accepted WGSL and
original source. It can use raw WGSL, supported GLSL compiled for Dawn, or
Hydra compiled through the pinned Triode TSL path. Replay uses the recorded
WGSL bytes and does not need translation tools. Layer controls use shader
defaults and fixed bindings. A layer cannot declare OSC input slots.

```json
{
  "kind": "shader",
  "size": [640, 480],
  "feedback": "none",
  "replay": {
    "shader": {"path": "gradient.wgsl", "sha256": "<64 lowercase hex characters>"},
    "original": {"path": "gradient.wgsl", "sha256": "<same SHA-256>", "language": "wgsl"},
    "profile": "wgsl-v1",
    "slots": [],
    "bindings": []
  }
}
```

The shader renders at its own `size`, then VOSC places the resulting RGBA8
image in the layer rectangle. A scene supports up to eight layers and a
64 MB texture budget, including the two final composition buffers.

One shader layer may select `static` or `continuous` feedback, with a texture
pair up to 800×600. That shader must declare the previous frame at group 0,
binding 2 as `texture_2d<f32>`. A raw WGSL layer may also declare a `sampler`
at group 0, binding 3 for linear clamp-to-edge sampling. Feedback starts with
white history. A static layer updates once. A continuous layer reads its
previous accepted update every frame. Fresh replay starts from white again.

VOSC rejects an unsupported layer, digest mismatch, or shader pipeline before
presenting a new scene. A failed presentation before the swap leaves the prior
accepted frame and its feedback history available to the renderer.

Replace the layered manifest and send `kill -HUP <pid>` to reload it. The new
manifest must declare the same scene size. A `--size` override stays in effect.
VOSC keeps presenting the previous scene
while it prepares the new layers. `VOSC_WEBGPU_RELOAD` reports `applied` with the
first accepted frame and four pixel samples, or `rejected` with the failure
reason and retained frame and feedback step. Applying a replacement starts
its feedback from white on the existing Dawn device.

Set `VOSC_WEBGPU_REPLAY_TELEMETRY=1` to emit `VOSC_WEBGPU_TELEMETRY` JSON on
standard output. It names the backend, adapter, context, and latest accepted
frame. `frame_interval_ms` gives the minimum, mean, and maximum monotonic
wall-clock interval across up to 120 recent frame intervals. Startup and
accepted reloads report `sample_count: 0` with null statistics. Subsequent
reports occur at most once per second until the next accepted reload. Rejected
reloads preserve the window. GPU execution timing remains available through
the [OpenGL control API](Performance-telemetry.md).

The [native composition test](../tests/webgpu/LayerCompositionTests.cpp) checks
fixed-time pixels, the feedback sequence, and rollback on a real Dawn adapter.
It can write the exact shader fixtures for the
[scene replay check](../scripts/authoring/verify_webgpu_layer_scene.py), which
verifies replay and reload through `vosc --scene` without translator tools.
