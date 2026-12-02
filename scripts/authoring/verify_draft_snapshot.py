#!/usr/bin/env python3
"""Verify ordinary private GL and Dawn stills against asymmetric native markers."""

import argparse
import base64
from contextlib import ExitStack, closing
import hashlib
import json
import os
from pathlib import Path
import tempfile
import time
import uuid

from native_validation import stage_validation_assets
from verify_draft_controls import own, png_pixels, require, update, write_json


GLSL = b"""#version 330
uniform vec2 resolution;
out vec4 fragColor;
void main() {
    bool left = gl_FragCoord.x < resolution.x * 0.5;
    bool top = gl_FragCoord.y >= resolution.y * 0.5;
    fragColor = vec4(top ? (left ? vec3(1, 0, 0) : vec3(0, 1, 0))
                         : (left ? vec3(0, 0, 1) : vec3(1, 1, 0)), 1);
}
"""

WGSL = b"""struct Frame { resolution: vec2f, time: f32 }
@group(0) @binding(0) var<uniform> frame: Frame;
@fragment fn fs_main(@builtin(position) pixel: vec4f) -> @location(0) vec4f {
    let left = pixel.x < frame.resolution.x * 0.5;
    let top = pixel.y < frame.resolution.y * 0.5;
    let upper = select(vec3f(0, 0, 1), vec3f(1, 0, 1), left);
    let lower = select(vec3f(0, 1, 0), vec3f(0, 1, 1), left);
    return vec4f(select(lower, upper, top), 1);
}
"""


NOISE = b"""#version 330
out vec4 fragColor;
void main() {
    uint x = uint(gl_FragCoord.x) + 3989u * uint(gl_FragCoord.y);
    x = (x ^ (x >> 16u)) * 0x7feb352du;
    x = (x ^ (x >> 15u)) * 0x846ca68bu;
    x = x ^ (x >> 16u);
    fragColor = vec4(vec3(float(x & 255u), float((x >> 8u) & 255u),
                         float((x >> 16u) & 255u)) / 255.0, 1.0);
}
"""


def digest(data):
    return hashlib.sha256(data).hexdigest()


def prepare_request(lease, revision, backend, source):
    token = str(uuid.uuid4())
    params = {"lease": lease, "revision": revision, "token": token}
    return {
        **params, "source_base64": base64.b64encode(source).decode(),
        "source_digest": digest(source), "slots": {}, "bindings": {},
        "language": "glsl" if backend == "opengl" else "wgsl", "backend": backend,
    }


def commit(client, params, request):
    prepared = client.wait(request["id"]) if request["status"] == "queued" else request
    require(prepared["ok"] and prepared["status"] == "prepared", prepared)
    controls = {"bindings": prepared["result"]["bindings"], "slots": {}}
    receipt = update(client, "draft_commit", {
        **{key: params[key] for key in ("lease", "revision", "token")},
        "control_digest": digest(json.dumps(controls, sort_keys=True).encode()),
    })
    require(receipt["result"]["backend"] == params["backend"] and receipt["result"]["commit_id"] == receipt["id"], receipt)
    return receipt


def activate(client, lease, revision, backend, source):
    params = prepare_request(lease, revision, backend, source)
    return commit(client, params, client.call("draft_prepare", params))


def snapshot(client, params):
    start = time.monotonic()
    while time.monotonic() - start < 0.9:
        response = client.call("draft_snapshot", params)
        require(response["ok"], response)
        result = response["result"]
        if result["state"] != "pending":
            return result, len(json.dumps(response, separators=(",", ":")).encode())
    raise TimeoutError("Snapshot did not settle")


def witness(result, response_size, params, backend, epoch, expected, output, label):
    require(result["state"] == "frame", result)
    require(all(result[name] == value for name, value in params.items()), params)
    require(result["epoch"] == epoch and result["backend"] == backend and result["format"] == "png",
            {name: result[name] for name in ("epoch", "backend", "format")})
    png = base64.b64decode(result.pop("data_base64"), validate=True)
    width, height, pixels = png_pixels(png, include_alpha=True)
    require((width, height) == (240, 180) == (result["width"], result["height"]), (width, height))
    require(response_size <= 240 * 1024, response_size)
    points = [(x * width // 4, y * height // 4) for y in (1, 3) for x in (1, 3)]
    samples = [pixels[y * width + x] for x, y in points]
    require(all(abs(a - b) <= 2 for actual, wanted in zip(samples, expected, strict=True)
                for a, b in zip(actual, wanted, strict=True)), samples)
    (output / f"{label}.png").write_bytes(png)
    return {**result, "record_bytes": response_size, "png_sha256": digest(png),
            "samples": samples, "coordinates": points}


def wait_gate(gate, marker):
    end = time.monotonic() + 0.9
    while time.monotonic() < end:
        if (gate / marker).is_file():
            return
        time.sleep(0.002)
    raise TimeoutError(f"Dawn readback did not report {marker}")


def fault_cases(renderer, client, gate, retained, evidence):
    start = time.monotonic()
    (gate / "arm").touch()
    require(client.call("draft_snapshot", retained)["result"]["state"] == "pending", retained)
    wait_gate(gate, "submitted")
    wait_gate(gate, "cancelled")
    omitted, size = snapshot(client, retained)
    require(omitted["state"] == "omitted", omitted)
    elapsed_ms = round((time.monotonic() - start) * 1000)
    after_timeout = client.call("get_scene")["result"]
    require(after_timeout["rendered_revision"] == retained["revision"] and
            after_timeout["draft_activation"]["commit_id"] == retained["commit_id"], after_timeout)
    evidence["readback_timeout"] = {"copy_and_map_submitted": True, "map_cancelled": True,
                                   "elapsed_ms": elapsed_ms, "omission_record_bytes": size,
                                   "retained_revision": retained["revision"]}

    (gate / "submitted").unlink()
    (gate / "arm").touch()
    with closing(renderer.client()) as abandoned, closing(renderer.client()) as writer:
        require(abandoned.call("draft_snapshot", retained)["result"]["state"] == "pending", retained)
        wait_gate(gate, "submitted")
        abandoned.close()
        params = prepare_request(retained["lease"], retained["revision"], "opengl", NOISE)
        request = {"id": uuid.uuid4().hex, "method": "draft_prepare", "params": params}
        writer.socket.sendall(json.dumps(request).encode() + b"\n")
        require(not (gate / "drained").exists(), "Recovery gate let the map drain before the switch was queued")
        (gate / "release").touch()
        wait_gate(gate, "drained")
        drawn = commit(writer, params, json.loads(writer.stream.readline()))
    stale = client.call("draft_snapshot", retained)
    require(not stale["ok"] and stale["error"]["code"] == "stale_frame", stale)
    evidence["readback_switch"] = {"copy_and_map_submitted": True, "consumer_disconnected": True,
                                   "map_drained_before_switch": True, "switched_backend": drawn["result"]["backend"],
                                   "switch_commit": drawn["id"], "retired_frame": stale}
    return drawn


def verify(binary, output, epoch, evidence, gate):
    lease = str(uuid.uuid4())
    with tempfile.TemporaryDirectory(prefix="vosc-snapshot-assets-") as assets, ExitStack() as stack:
        stock = Path(assets) / "data"
        stage_validation_assets(binary, stock)
        renderer, client = own(stack, evidence, binary, output, "draft", [
            "--draft-data-root", stock, "--draft-preview", "--size", "320x240", "--fps", "30",
        ])
        capabilities = client.call("get_capabilities")["result"]
        require("draft_snapshot" in capabilities["operations"], capabilities)
        evidence["initial_gpu"] = capabilities["draft_renderer"]
        revision = update(client, "configure_layers", {"count": 1, "layout": "stack"})["revision"]
        previous = None
        variants = [
            ("opengl", GLSL, [(255, 0, 0, 255), (0, 255, 0, 255), (0, 0, 255, 255), (255, 255, 0, 255)]),
            ("webgpu", WGSL, [(255, 0, 255, 255), (0, 0, 255, 255), (0, 255, 255, 255), (0, 255, 0, 255)]),
        ]
        for backend, source, expected in variants:
            receipt = activate(client, lease, revision, backend, source)
            revision = receipt["revision"]
            params = {"lease": lease, "commit_id": receipt["id"], "revision": revision}
            if previous:
                rejected = client.call("draft_snapshot", previous)
                require(not rejected["ok"] and rejected["error"]["code"] == "stale_frame", rejected)
                evidence["old_activation_rejected"] = rejected
            previous = params
            first, first_size = snapshot(client, params)
            second, second_size = snapshot(client, params)
            require(second["frame"] > first["frame"] >= receipt["frame"], receipt["frame"])
            evidence[backend] = {
                "accepted_frame": receipt["frame"],
                "gpu": client.call("get_capabilities")["result"]["draft_renderer"],
                "first": witness(first, first_size, params, backend, epoch, expected, output, f"{backend}-first"),
                "second": witness(second, second_size, params, backend, epoch, expected, output, f"{backend}-second"),
            }
        noisy = fault_cases(renderer, client, gate, previous, evidence) if gate else activate(client, lease, revision, "opengl", NOISE)
        params = {"lease": lease, "commit_id": noisy["id"], "revision": noisy["revision"]}
        result, size = snapshot(client, params)
        require(result["state"] == "frame" and 50 * 1024 <= size <= 240 * 1024, size)
        png = base64.b64decode(result.pop("data_base64"), validate=True)
        (output / "noisy.png").write_bytes(png)
        evidence["noisy"] = {**result, "record_bytes": size, "png_sha256": digest(png)}

        # A fenced lease cannot get an already encoded still back.
        client.call("draft_fence", {"lease": lease})
        rejected = client.call("draft_snapshot", params)
        require(not rejected["ok"] and rejected["error"]["code"] == "stale_frame", rejected)
        evidence["fenced_lease_rejected"] = rejected


def verify_oversized(binary, output, evidence):
    with tempfile.TemporaryDirectory(prefix="vosc-snapshot-assets-") as assets, ExitStack() as stack:
        stock = Path(assets) / "data"
        stage_validation_assets(binary, stock)
        _, client = own(stack, evidence, binary, output, "oversized", [
            "--draft-data-root", stock, "--draft-preview", "--size", "1280x960", "--fps", "30",
        ])
        revision = update(client, "configure_layers", {"count": 1, "layout": "stack"})["revision"]
        lease = str(uuid.uuid4())
        receipt = activate(client, lease, revision, "opengl", GLSL)
        params = {"lease": lease, "commit_id": receipt["id"], "revision": receipt["revision"]}
        result, size = snapshot(client, params)
        require(result["state"] == "omitted", result["state"])
        rendered = client.call("get_scene")["result"]
        require(rendered["rendered_revision"] == params["revision"] and
                rendered["draft_activation"]["commit_id"] == params["commit_id"], params)
        evidence["oversized_frame"] = {**params, "capture": result, "record_bytes": size,
                                       "render_size": [rendered["width"], rendered["height"]]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    lane = parser.add_mutually_exclusive_group()
    lane.add_argument("--fault-gate", action="store_true", help="Exercise a separately built recovery renderer")
    lane.add_argument("--oversized", action="store_true", help="Verify a bounded omission from a large drawable")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    epoch = str(uuid.uuid4())
    os.environ["VOSC_DRAFT_RENDERER_EPOCH"] = epoch
    evidence = {"epoch": epoch}
    with tempfile.TemporaryDirectory(prefix="vosc-snapshot-gate-", dir="/tmp") as directory:
        gate = Path(directory) if args.fault_gate else None
        if gate:
            os.environ["VOSC_SNAPSHOT_TEST_GATE"] = str(gate)
        try:
            binary, output = args.binary.resolve(strict=True), args.output.resolve()
            if args.oversized:
                verify_oversized(binary, output, evidence)
            else:
                verify(binary, output, epoch, evidence, gate)
        finally:
            write_json(args.output / "evidence.json", evidence)


if __name__ == "__main__":
    main()
