#!/usr/bin/env python3
"""Qualify legacy Camera, Buffer and Video through VOSC's native OpenGL CLI."""

from __future__ import annotations

import argparse
from collections import Counter
from contextlib import closing, contextmanager
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import re
import signal
import subprocess
import sys
import time

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))
from test_native_scene_cli import read_state, require
from test_native_scene_v2 import await_ready, sha256
from test_scene_recipe import (ROOT, OwnedRenderer, RendererCleanupError, arm_recovery_hook,
                               capture, free_udp_port)
from test_scene_reset import send

SIZE = (320, 240)


def query(client, method):
    reply = client.call(method)
    require(reply.get("ok"), f"{method} failed: {reply}")
    return reply["result"]


def occupied(pixels):
    return sum(max(pixel[:3]) > 8 for pixel in pixels)


def changed(first, second, *, tolerance=2):
    return sum(max(abs(a - b) for a, b in zip(left[:3], right[:3])) > tolerance
               for left, right in zip(first, second, strict=True))


def dominant(pixels):
    color, count = Counter(pixel[:3] for pixel in pixels).most_common(1)[0]
    return {"rgb": color, "pixels": count, "fraction": count / len(pixels)}


class Scene:
    def __init__(self, client, renderer, output, evidence):
        self.client = client
        self.renderer = renderer
        self.output = output
        self.evidence = evidence

    def frame(self, label):
        path = self.output / f"{label}.png"
        width, height, pixels, receipt = capture(self.client, path, max_width=SIZE[0])
        require((width, height) == SIZE, f"{label} unexpected capture size {width}x{height}")
        receipt.pop("data_base64", None)
        state = read_state(self.client)
        self.evidence["captures"][label] = {
            "file": str(path), "sha256": sha256(path), "frame_observed_after_capture": state["frame"],
            "external_epoch": state["external_epoch"], "receipt": receipt,
            "occupied_pixels": occupied(pixels), "unique_rgb": len({pixel[:3] for pixel in pixels}),
            "dominant": dominant(pixels),
        }
        return pixels

    def cue(self, *commands):
        settled = send(self.renderer, commands)
        self.evidence["cues"].append({"commands": commands, "frame": settled["frame"],
                                      "external_epoch": settled["external_epoch"]})

    def wait_frame(self, label, predicate, *, seconds=5):
        deadline = time.monotonic() + seconds
        attempts = 0
        while time.monotonic() < deadline:
            pixels = self.frame(label)
            attempts += 1
            if predicate(pixels):
                self.evidence["captures"][label]["attempts"] = attempts
                return pixels
        raise RuntimeError(f"{label}: expected pixels did not arrive; last capture is {self.output / (label + '.png')}")


def dispose(renderer):
    if renderer.hooks_enabled and renderer.process.poll() is None:
        arm_recovery_hook(renderer, {"id": "scene-coverage-gl-shutdown", "operation": "shutdown"})
        renderer.process.wait(timeout=5)
    live_before_cleanup = renderer.process.poll() is None
    try:
        return renderer.stop()
    except RendererCleanupError as error:
        receipt = error.receipt
        # Stock builds have no shutdown hook. Treat only the requested SIGTERM
        # from OwnedRenderer as success, including removal of its private socket.
        return_code = receipt["return_code"]
        expected = [f"owned renderer exited nonzero: {return_code!r}"]
        if (not live_before_cleanup or return_code not in (signal.SIGTERM, -signal.SIGTERM)
                or receipt["identity"] != str(renderer.binary) or receipt["forced_kill"]
                or receipt["cleanup_errors"] != expected or not receipt["socket_removed"]):
            raise
        receipt["stock_shutdown"] = "owned SIGTERM; private runtime removed"
        return receipt


@contextmanager
def open_scene(binary, output, name, node, *, cwd=None, clip=None):
    manifest_path = ROOT / "examples" / name / "scene.vosc.json"
    manifest = json.loads(manifest_path.read_text())
    arguments = ["--scene", manifest_path, "--size", f"{SIZE[0]}x{SIZE[1]}", "--fps", "30"]
    if clip:
        arguments.extend(("--scene-input", f"clip={clip}"))
    renderer = OwnedRenderer(binary, output, name, free_udp_port(), [], arguments=arguments, cwd=cwd)
    try:
        node.update(owner=renderer.owner, log=str(renderer.log), manifest=str(manifest_path),
                    manifest_sha256=sha256(manifest_path))
        node["ready_frame"] = await_ready(renderer, manifest["title"])
        log = renderer.log.read_text(errors="replace")
        adapter = re.search(r"^\[notice \] GPU\s*:\s*(.+)$", log, re.MULTILINE)
        version = re.search(r"^\[notice \] OpenGL ver\.\s*(.+)$", log, re.MULTILINE)
        require(adapter and version, f"{name} did not report its actual OpenGL adapter and version")
        node["renderer"] = {"backend": "OpenGL", "adapter": adapter[1], "version": version[1]}
        require(node["ready_frame"] >= 1, f"{name} never composed a frame")
        with closing(renderer.client()) as client:
            node["startup_state"] = read_state(client)
            node.update(captures={}, cues=[])
            yield Scene(client, renderer, output, node), manifest
    finally:
        node["cleanup"] = dispose(renderer)


def verify_camera(scene):
    state = scene.evidence["startup_state"]
    require(state["camera_enabled"] and state["layers"][0]["geometry_loaded"], "Camera model not loaded")
    base = scene.frame("camera-baseline")
    require(len({pixel[:3] for pixel in base}) > 128 and base == scene.frame("camera-static-repeat"),
            "Camera did not provide a stable, nontrivial image")

    scene.cue(("/shading/passes", ("contrast",)))
    contrast = scene.frame("camera-contrast")
    contrast_delta = changed(base, contrast)
    # ContrastPass at its default settings multiplies each RGB channel by
    # the source luminance. Compare corresponding pixels across the image.
    matching = 0
    for (r, g, b, _), actual in zip(base, contrast, strict=True):
        luminance = (0.59 * r + 0.30 * g + 0.11 * b) / 255
        if all(abs(result - channel * luminance) <= 3
               for channel, result in zip((r, g, b), actual[:3], strict=True)):
            matching += 1
    require(contrast_delta > len(base) // 10 and matching >= 0.98 * len(base),
            f"Contrast did not match the visible luminance transform ({matching}/{len(base)} pixels)")
    scene.cue(("/shading/passes", ()))
    require(base == scene.frame("camera-contrast-cleared"), "Clearing contrast did not restore Camera pixels")
    scene.evidence["contrast_changed_pixels"] = contrast_delta
    scene.evidence["contrast_matching_pixels"] = matching

    scene.cue(("/shading/passes", ("fxaa",)))
    fxaa = scene.frame("camera-fxaa")
    scene.cue(("/shading/passes", ()))
    require(base == scene.frame("camera-fxaa-cleared"), "Clearing FXAA did not restore Camera pixels")
    # Record the observed regression separately. A visibly flattened frame must
    # never satisfy the contrast or effect gate.
    scene.evidence["fxaa_probe"] = {
        "changed_pixels": changed(base, fxaa), "unique_rgb": len({pixel[:3] for pixel in fxaa}),
        "dominant": dominant(fxaa), "baseline_unique_rgb": len({pixel[:3] for pixel in base}),
    }

    scene.cue(("/cam/pos", (250., 0., 750.)), ("/cam/look", (0., 0., 0.)))
    moved = scene.frame("camera-moved")
    delta = changed(base, moved)
    occupied_moved = occupied(moved)
    require(delta > len(base) // 10 and 1000 < occupied_moved < len(moved) // 2,
            "Camera cue did not reveal a distinct model silhouette")
    scene.evidence["camera_changed_pixels"] = delta


def verify_buffer(scene, manifest):
    full_count = next(command["args"][2]["value"] for command in manifest["commands"]
                      if command["address"] == "/geom/set" and command["args"][1]["value"] == "drawInstanced")
    require(full_count == 4356, f"Buffer example expected 4,356 instances, found {full_count}")
    state = scene.evidence["startup_state"]
    require(state["camera_enabled"] and state["layers"][0]["geometry_loaded"]
            and state["layers"][0]["shader"]["loaded"], "Buffer did not load its native instancing shader and geometry")
    original = scene.frame("buffer-original")
    require(occupied(original) > 4000, "The original Buffer scene did not render visible instances")

    # Freeze the original grid's rotation via its normal live buffer commands.
    # The first 64 instances remain in the clipped top row at both sample times.
    translate = '["(-66/2+(i%66))*(10+5)","(66/2-(i/66))*(10+5)","0"]'
    scene.cue(("/var", ("fixedNodes", translate, "[0,0,0]", "0.1", full_count)),
              ("/shader/buffer", (0, "tex", "fixedNodes")))
    full = scene.frame("buffer-frozen-full")
    full_occupied = occupied(full)
    require(full_occupied > 4000 and full == scene.frame("buffer-frozen-repeat"),
            "Buffer did not install the fixed grid for the instance count test")

    scene.cue(("/geom/set", (0, "drawInstanced", 64)))
    reduced = scene.frame("buffer-first-row")
    reduced_occupied = occupied(reduced)
    require(reduced_occupied < full_occupied // 10, "The first clipped row unexpectedly fills the scene")
    scene.cue(("/geom/set", (0, "drawInstanced", full_count)))
    restored = scene.frame("buffer-restored")
    require(full == restored, "Reapplying the full count did not restore the frozen Buffer grid")
    scene.evidence["instances"] = {"declared": full_count, "reduced": 64,
                                   "full_occupied_pixels": full_occupied, "reduced_occupied_pixels": reduced_occupied}


def verify_timing(scene):
    node = scene.evidence["timing"] = []
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        state = read_state(scene.client)
        timing = query(scene.client, "get_performance")
        require(timing["version"] == 1 and timing["scope"] == "composed_scene" and timing["window_frames"] == 120,
                "OpenGL telemetry reported the wrong version, scope or sample cap")
        require(timing["target_fps"] == 30, "OpenGL telemetry did not retain the requested rate")
        for stream in ("frame_interval_ms", "cpu_submit_ms", "gpu_ms"):
            stats = timing[stream]
            require(0 <= stats["samples"] <= 120, f"{stream} exceeded the recent-frame window")
            if stats["samples"]:
                require(all(math.isfinite(stats[key]) and stats[key] >= 0 for key in ("mean", "p50", "p95", "max")),
                        f"{stream} produced invalid millisecond statistics")
        gpu = timing["gpu_ms"]
        require(0 <= gpu["pending_queries"] <= 8, "OpenGL timer query pool exceeded its bound")
        context = timing["context"]
        matches = (context["external_epoch"] == state["external_epoch"] and timing["matches_current_context"])
        if matches and timing["frame_interval_ms"]["samples"] >= 5 and timing["cpu_submit_ms"]["samples"] >= 5:
            if gpu["supported"] and gpu["state"] == "available" and gpu["samples"] >= 3:
                node.append({"scene_frame": state["frame"], "sample": timing})
                if gpu["last_frame"] > node[0]["sample"]["gpu_ms"]["last_frame"]:
                    return
            elif not gpu["supported"]:
                require(gpu["state"] == "unsupported" and gpu["reason"] and gpu["samples"] == 0
                        and all(gpu[key] is None for key in ("mean", "p50", "p95", "max")),
                        "Unsupported OpenGL timer lacked a concrete reason and null statistics")
                node.append({"scene_frame": state["frame"], "sample": timing})
                if state["frame"] > node[0]["scene_frame"]:
                    return
        time.sleep(0.1)
    raise RuntimeError("OpenGL timing did not produce advancing observations in the current context")


def make_video(ffmpeg, path):
    command = [ffmpeg, "-hide_banner", "-loglevel", "error"]
    for color in ("0xff0000", "0x00ff00", "0x0000ff"):
        command.extend(("-f", "lavfi", "-i", f"color=c={color}:size=128x96:rate=12:duration=4"))
    command.extend(("-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0", "-c:v", "mjpeg", "-threads", "1",
                    "-pix_fmt", "yuvj420p", str(path)))
    subprocess.run(command, check=True, timeout=30)
    return {"path": str(path), "sha256": sha256(path), "command": command,
            "epochs_seconds": {"red": [0, 4], "green": [4, 8], "blue": [8, 12]}}


def verify_video(scene):
    def expected_color(pixels, channel):
        sample = dominant(pixels)
        rgb = sample["rgb"]
        return sample["fraction"] >= 0.75 and rgb[channel] >= 220 and all(
            value <= 25 for index, value in enumerate(rgb) if index != channel)

    red = scene.wait_frame("video-red", lambda pixels: expected_color(pixels, 0), seconds=3)
    scene.cue(("/tex/seek", (0, 0.42)), ("/tex/var", (0, "onset", 1)))
    green = scene.wait_frame("video-green", lambda pixels: expected_color(pixels, 1))
    scene.cue(("/tex/var", (0, "onset", 0)),
              ("/tex/seek", (0, 0.76)), ("/tex/var", (0, "onset", 1)))
    blue = scene.wait_frame("video-blue", lambda pixels: expected_color(pixels, 2))
    scene.cue(("/tex/var", (0, "onset", 0)))
    deltas = [changed(red, green), changed(green, blue)]
    require(all(delta > len(red) * 0.75 for delta in deltas), "The decoded video did not progress between color epochs")
    scene.evidence["changed_pixels_between_epochs"] = deltas


def reject_video(binary, output, label, overrides, *, cwd=None):
    manifest = ROOT / "examples/video/scene.vosc.json"
    argv = [str(binary), "--scene", str(manifest), *overrides]
    env = {**os.environ, "VOSC_OSC_PORT": "0"}
    env.pop("VOSC_CONTROL_SOCKET", None)
    run = subprocess.run(argv, cwd=cwd or binary.parent, env=env, capture_output=True, text=True, timeout=20)
    log = output / f"video-{label}.log"
    log.write_text(run.stdout + run.stderr)
    require(run.returncode > 0 and "scene input clip:" in run.stderr and "VOSC_SCENE_READY" not in run.stdout,
            f"{label} video input did not fail before readiness. See {log}")
    return {"argv": argv, "exit": run.returncode, "log": str(log), "diagnostic": run.stderr.strip()}


def git(*args):
    return subprocess.check_output(("git", "-C", str(ROOT), *args), text=True).strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--source-revision", required=True, help="exact Git revision from which the binary was built")
    parser.add_argument("--output", type=Path, required=True, help="new evidence directory")
    parser.add_argument("--cwd", type=Path, help="renderer working directory when using a custom native stage")
    parser.add_argument("--ffmpeg", default="ffmpeg", help="ffmpeg executable for the generated fixture")
    args = parser.parse_args()

    binary = args.binary.resolve(strict=True)
    output = args.output.resolve()
    output.mkdir(parents=True)
    source_revision = git("rev-parse", "--verify", f"{args.source_revision}^{{commit}}")
    for name in ("camera", "buffer", "video"):
        tracked = f"examples/{name}"
        require(not git("diff", "--name-only", source_revision, "--", tracked),
                f"The tested {tracked} differs from the declared binary revision")
    evidence = {"status": "failed", "source_revision": source_revision, "harness_revision": git("rev-parse", "HEAD"),
                "harness_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
                "host": platform.node(), "platform": platform.platform(), "binary": str(binary),
                "binary_sha256": sha256(binary), "scenes": {}}
    try:
        for name, verify in (("camera", verify_camera), ("buffer", verify_buffer)):
            node = evidence["scenes"][name] = {}
            with open_scene(binary, output, name, node, cwd=args.cwd) as (scene, manifest):
                if name == "buffer":
                    verify(scene, manifest)
                else:
                    verify(scene)
                    verify_timing(scene)

        clip = output / "color-epochs.mov"
        evidence["fixture"] = make_video(args.ffmpeg, clip)
        node = evidence["scenes"]["video"] = {}
        with open_scene(binary, output, "video", node, cwd=args.cwd, clip=clip) as (scene, _):
            verify_video(scene)

        corrupt = output / "corrupt.mov"
        corrupt.write_bytes(b"not a movie container\n")
        evidence["video_rejections"] = {
            "missing": reject_video(binary, output, "missing", [], cwd=args.cwd),
            "corrupt": reject_video(binary, output, "corrupt", ["--scene-input", f"clip={corrupt}"], cwd=args.cwd),
        }
        evidence["status"] = "passed"
    except Exception as error:
        evidence["error"] = str(error)
        raise
    finally:
        (output / "evidence.json").write_text(json.dumps(evidence, indent=2) + "\n")
    print(f"PASS Camera, Buffer and Video on {evidence['scenes']['camera']['renderer']['adapter']}. {output / 'evidence.json'}")


if __name__ == "__main__":
    main()
