#!/usr/bin/env python3
"""Verify standalone replay on a Dawn Linux build with an available X11 display."""

import argparse
import ctypes
import ctypes.util
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import time

from test_scene_recipe import free_udp_port, osc


SHADER = b"""struct Controls { @align(16) level: f32, };
@group(0) @binding(1) var<uniform> controls: Controls;
@group(0) @binding(2) var history: texture_2d<f32>;
@fragment fn fs_main(@location(0) uv: vec2f, @builtin(position) position: vec4f)
    -> @location(0) vec4f {
    let previous = textureLoad(history, vec2i(position.xy), 0);
    return vec4f(controls.level, uv.x, 0.1 + 0.9 * previous.b, 1.0);
}
"""
SLOT = "s0123456789ab"


def require(condition, detail):
    if not condition:
        raise RuntimeError(detail)


def env_for(port):
    env = dict(os.environ, VOSC_OSC_PORT=str(port))
    for key in ("VOSC_DRAFT_SHADER_TOOLS", "VOSC_CONTROL_SOCKET"):
        env.pop(key, None)
    return env


def wait_ready(child, log):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        text = log.read_text(errors="replace")
        for line in text.splitlines():
            if line.startswith("VOSC_WEBGPU_REPLAY "):
                return json.loads(line.removeprefix("VOSC_WEBGPU_REPLAY "))
        require(child.poll() is None, text)
        time.sleep(0.01)
    raise RuntimeError(log.read_text(errors="replace") or "timeout waiting for WebGPU replay")


def observe_screen(title, expect_red, sample=None):
    x11 = ctypes.CDLL(ctypes.util.find_library("X11"))
    pointer = ctypes.c_void_p
    xid = ctypes.c_ulong
    signatures = [
        ("XOpenDisplay", [ctypes.c_char_p], pointer),
        ("XCloseDisplay", [pointer], ctypes.c_int),
        ("XGetImage", [pointer, xid, ctypes.c_int, ctypes.c_int, ctypes.c_uint, ctypes.c_uint, xid, ctypes.c_int],
         pointer),
        ("XGetPixel", [pointer, ctypes.c_int, ctypes.c_int], xid),
        ("XDestroyImage", [pointer], ctypes.c_int),
    ]
    for name, arguments, result in signatures:
        function = getattr(x11, name)
        function.argtypes, function.restype = arguments, result
    display = x11.XOpenDisplay(None)
    require(display, "no X11 display")
    try:
        deadline = time.monotonic() + 5
        rgb = None
        while time.monotonic() < deadline:
            if sample:
                sample()
            info = subprocess.run(["xwininfo", "-name", title], capture_output=True, text=True, timeout=1)
            match = re.search(r"Window id: (0x[0-9a-f]+)", info.stdout)
            if match and "Map State: IsViewable" in info.stdout:
                image = x11.XGetImage(display, int(match[1], 16), 40, 40, 1, 1, -1, 2)
                require(image, "could not capture the WebGPU window")
                pixel = x11.XGetPixel(image, 0, 0)
                x11.XDestroyImage(image)
                rgb = [(pixel >> shift) & 255 for shift in (16, 8, 0)]
                if abs(rgb[0] - expect_red) <= 1:
                    return rgb
            time.sleep(0.04)
        raise RuntimeError(f"window pixel did not reach red={expect_red}, observed {rgb}")
    finally:
        x11.XCloseDisplay(display)


def replay(binary, manifest, output, label, check_samples=False):
    document = json.loads(manifest.read_text())
    port = free_udp_port()
    log = output / f"{label}.log"
    with log.open("wb") as stream:
        child = subprocess.Popen([binary, "--scene", manifest, "--fps", "30"], cwd=binary.parent,
                                 env=env_for(port), stdout=stream, stderr=subprocess.STDOUT)
        try:
            ready = wait_ready(child, log)
            require(ready["backend"] == "Vulkan" and ready["adapter"], ready)
            require(ready["frame"] == 1, ready)
            require(ready["shader_sha256"] == document["replay"]["shader"]["sha256"], ready)
            result = {"ready": ready, "pid": child.pid}
            if check_samples:
                require(ready["feedback_step"] == 1 and ready["size"] == [160, 128], ready)
                require(all(abs(pixel["rgba"][2] - 26) <= 1 for pixel in ready["pixels"]), ready)
                title = document["title"]
                result["initial"] = observe_screen(title, 51)
                result["maximum"] = observe_screen(title, 204, lambda: osc(port, "/input/data", SLOT, 1.0))
                result["minimum"] = observe_screen(title, 51, lambda: osc(port, "/input/data", SLOT, 0.0))
                require(result["minimum"][2] > 26, result)
            return result
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=5)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--accepted-scene", action="append", default=[], type=Path)
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir()
    binary = args.binary.resolve(strict=True)
    shader = output / "draft.wgsl"
    shader.write_bytes(SHADER)
    digest = hashlib.sha256(SHADER).hexdigest()
    asset = {"path": "draft.wgsl", "sha256": digest}
    document = {
        "version": 3, "backend": "webgpu", "size": [160, 128], "title": f"VOSC replay {os.getpid()}",
        "replay": {
            "profile": "wgsl-v1", "shader": asset, "original": {**asset, "language": "wgsl"},
            "slots": [SLOT], "bindings": [{"name": "level", "component": 0, "binding": {
                "mode": "range", "slot": SLOT, "low": 0.2, "high": 0.8,
            }}],
        },
    }
    manifest = output / "scene.vosc.json"
    manifest.write_text(json.dumps(document))
    observations = {label: replay(binary, manifest, output, label, check_samples=True)
                    for label in ("first", "restart")}
    require(observations["first"]["ready"] == observations["restart"]["ready"], observations)
    for index, file in enumerate(args.accepted_scene):
        label = f"accepted-{index}"
        observations[label] = replay(binary, file.resolve(strict=True), output, label)

    shader.write_bytes(SHADER + b"\n")
    env = env_for(0)
    env.pop("DISPLAY", None)
    bad = subprocess.run([binary, "--scene", manifest], cwd=binary.parent, env=env,
                         capture_output=True, text=True, timeout=5)
    shader.write_bytes(SHADER)
    require(bad.returncode != 0 and "does not match SHA-256" in bad.stderr, bad.stderr)
    observations["changed_source"] = bad.stderr.strip()
    (output / "evidence.json").write_text(json.dumps(observations, indent=2) + "\n")
    print(f"PASS standalone Vulkan WebGPU replay, OSC range, reset and digest check. Evidence in {output}")


if __name__ == "__main__":
    main()
