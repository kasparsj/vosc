#!/usr/bin/env python3
"""Qualify depth, layer composition and telemetry through the stock VOSC replay CLI."""

import argparse
from contextlib import contextmanager
from copy import deepcopy
import json
import math
import os
from pathlib import Path
import platform
import signal
import struct
import subprocess
import time
import zlib

from verify_webgpu_layer_scene import descriptor, events, png_chunk, replace_scene, sha256, wait_output


REPLAY = "VOSC_WEBGPU_REPLAY "
RELOAD = "VOSC_WEBGPU_RELOAD "
TIMING = "VOSC_WEBGPU_TELEMETRY "
SIZE = [96, 64]
SAMPLES = ((24, 16), (72, 16), (24, 48), (72, 48))
LIMIT = 4356
CLEAR = (0, 0, 0, 0)
RED = (255, 0, 0, 255)
BLUE = (0, 0, 255, 255)
BACKGROUND = ((32, 64, 96, 255), (40, 80, 120, 255), (128, 42, 64, 255), (64, 128, 32, 255))
COMPOSED = ((144, 32, 48, 191), (20, 40, 188, 191), (192, 42, 96, 255), (10, 255, 64, 255))
REPLACED = ((16, 160, 176, 191), *COMPOSED[1:])


def require(condition, evidence):
    if not condition:
        raise RuntimeError(evidence)


def box(center, color, size=0.36):
    return {"center": center, "color": color, "size": size}


def box_source(instances, size=SIZE):
    return {"kind": "boxes", "size": size, "instances": instances}


def layer(source, rect=(0, 0, *SIZE), blend="replace", opacity=1):
    return {"rect": list(rect), "rotation": 0, "opacity": opacity, "blend": blend, "source": source}


def scene(layers):
    return {"version": 3, "title": f"VOSC scene coverage {os.getpid()}", "size": SIZE,
            "backend": "webgpu", "layers": layers}


def shader(folder, name, size, source, feedback="none"):
    (folder / name).write_text(source, encoding="utf-8")
    asset = descriptor(folder, name)
    return {"kind": "shader", "size": size, "feedback": feedback, "replay": {
        "shader": asset, "original": {**asset, "language": "wgsl"}, "profile": "wgsl-v1",
        "slots": [], "bindings": [],
    }}


def image_fixture(folder):
    # Blocks keep the quarter samples away from the linear filtering boundary.
    rows = bytearray()
    for y in range(8):
        rows.append(0)
        for x in range(8):
            rows.extend(BACKGROUND[2 * (y >= 4) + (x >= 4)])
    (folder / "orientation.png").write_bytes(b"\x89PNG\r\n\x1a\n" +
        png_chunk(b"IHDR", struct.pack(">2I5B", 8, 8, 8, 6, 0, 0, 0)) +
        png_chunk(b"IDAT", zlib.compress(rows)) + png_chunk(b"IEND", b""))
    return descriptor(folder, "orientation.png", kind="image")


def fixtures(folder):
    # Facing +Z with vertical focal scale 1, the near faces center at NDC (+/-0.5, 0.5).
    # Omitting the 3:2 aspect correction moves them far enough to miss the quarter samples.
    nearer = box([-1.365, .91, 2], [1, 0, 0])
    farther = box([-2.34, 1.56, 3.3], [0, 1, 0])
    right = box([1.365, .91, 2], [0, 0, 1])
    instances = [nearer, farther, right]
    image = image_fixture(folder)
    additive = shader(folder, "additive.wgsl", [16, 16], """\
@fragment fn fs_main() -> @location(0) vec4f { return vec4f(0.5, 0, 0.25, 0.5); }
""")
    feedback = shader(folder, "feedback.wgsl", [16, 16], """\
@group(0) @binding(2) var previous: texture_2d<f32>;

@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {
    let prior = textureLoad(previous, vec2i(position.xy), 0);
    let red = (u32(round(prior.r * 255.0)) + 11u) % 256u;
    return vec4f(f32(red) / 255.0, prior.g, 0.25, 1.0);
}
""", feedback="continuous")
    layered = scene([
        layer(image),
        layer(box_source(instances), blend="alpha", opacity=.5),
        layer(additive, (8, 36, 32, 24), blend="add"),
        layer(feedback, (57, 36, 32, 24)),
    ])
    return instances, image, layered


@contextmanager
def renderer(executable, path, log_path, telemetry=False):
    env = dict(os.environ, VOSC_OSC_PORT="0")
    for name in ("VOSC_DRAFT_SHADER_TOOLS", "VOSC_CONTROL_SOCKET", "VOSC_WEBGPU_REPLAY_TELEMETRY"):
        env.pop(name, None)
    if telemetry:
        env["VOSC_WEBGPU_REPLAY_TELEMETRY"] = "1"
    with log_path.open("wb") as stream:
        process = subprocess.Popen([executable, "--scene", path, "--fps", "30"], cwd=executable.parent,
                                   env=env, stdout=stream, stderr=subprocess.STDOUT)
        try:
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


def wait_events(process, log, prefix, predicate):
    output = wait_output(process, log, lambda out: predicate(events(out, prefix)))
    return events(output, prefix)


def verify_identity(receipt, backend, adapter):
    require(receipt["backend"] == backend and adapter.casefold() in receipt["adapter"].casefold(), receipt)


def verify_pixels(receipt, expected, tolerance=0):
    observed = {(p["x"], p["y"]): tuple(p["rgba"]) for p in receipt["pixels"]}
    require(set(observed) == set(SAMPLES), receipt)
    for position, channels in zip(SAMPLES, expected):
        actual = observed[position]
        require(len(actual) == 4 and all(abs(a - b) <= tolerance for a, b in zip(actual, channels)),
                f"Pixel {position}: expected {channels} ± {tolerance}, observed {actual}")


def check_replay(args, label, manifest, expected=None, diagnostic=()):
    path = args.output / f"{label}.vosc.json"
    log = args.output / f"{label}.log"
    replace_scene(path, manifest)
    with renderer(args.renderer, path, log) as process:
        if diagnostic:
            output = wait_output(process, log, lambda out: "VOSC_SCENE_READY " not in out and
                                 all(part.casefold() in out.casefold() for part in diagnostic), expected_exit=True)
            require(process.returncode == 1, f"{label}: expected exit 1, got {process.returncode}. See {log}")
            return {"exit": process.returncode, "diagnostic": output.strip()}
        output = wait_output(process, log, lambda out: "VOSC_SCENE_READY " in out)
        receipt, = events(output, REPLAY)
        verify_identity(receipt, args.backend, args.adapter)
        require((receipt["size"], receipt["frame"], receipt["layers"]) == (SIZE, 1, len(manifest["layers"])), receipt)
        verify_pixels(receipt, expected)
        require(not events(output, TIMING), "Replay printed telemetry while disabled")
        return receipt


def window_pixels(title, path):
    # The optional X11 lane captures the window that Dawn presented. XWD stores
    # its header in network byte order and describes the image's own byte order.
    subprocess.run(["xwd", "-silent", "-name", title, "-out", path], check=True, timeout=5)
    data = path.read_bytes()
    header = struct.unpack_from(">25I", data)
    header_size, version, pixmap_format, _, width, height, xoffset, byte_order = header[:8]
    bits_per_pixel, stride, visual, red, green, blue, _, _, colors = header[11:20]
    require(version == 7 and pixmap_format == 2 and visual == 4 and xoffset == 0 and
            (width, height) == tuple(SIZE) and bits_per_pixel in (24, 32) and byte_order in (0, 1),
            f"Unexpected XWD format in {path}: {header}")
    byte_size = bits_per_pixel // 8
    order = "big" if byte_order else "little"
    image = memoryview(data)[header_size + 12 * colors:]
    require(len(image) == stride * height, f"Truncated XWD capture in {path}")

    def channel(pixel, mask):
        shift = (mask & -mask).bit_length() - 1
        return round(((pixel & mask) >> shift) * 255 / (mask >> shift))

    result = []
    for x, y in SAMPLES:
        offset = y * stride + x * byte_size
        pixel = int.from_bytes(image[offset:offset + byte_size], order)
        result.append(tuple(channel(pixel, mask) for mask in (red, green, blue)))
    return result


def verify_timing(entry, initial, sample_count=None):
    require(all(entry[key] == initial[key] for key in ("adapter", "backend", "context")), entry)
    require(entry["frame"] >= initial["frame"] and 0 <= entry["sample_count"] <= 120, entry)
    if sample_count is not None:
        require(entry["sample_count"] == sample_count, entry)
    span = entry["frame_interval_ms"]
    shortest, mean, longest = (span[key] for key in ("min", "mean", "max"))
    if entry["sample_count"]:
        require(all(math.isfinite(value) for value in (shortest, mean, longest)), entry)
        require(0 < shortest <= mean <= longest, entry)
    else:
        require(shortest is mean is longest is None, entry)


def verify_reload(args, layered):
    path = args.output / "live.vosc.json"
    log = args.output / "live.log"
    replace_scene(path, layered)
    manifest_hashes = {"initial": sha256(path.read_bytes())}
    with renderer(args.renderer, path, log, telemetry=True) as process:
        initial = wait_events(process, log, REPLAY, bool)[0]
        verify_identity(initial, args.backend, args.adapter)
        require((initial["size"], initial["frame"], initial["feedback_step"], initial["layers"]) == (SIZE, 1, 1, 4), initial)
        verify_pixels(initial, COMPOSED, 1)
        first = wait_events(process, log, TIMING, bool)[0]
        first_observed_at = time.monotonic()
        require(first["frame"] == initial["frame"], first)
        verify_timing(first, initial, 0)
        active = wait_events(process, log, TIMING, lambda entries: len(entries) >= 2)[1]
        observed_seconds = time.monotonic() - first_observed_at
        verify_timing(active, initial, active["frame"] - first["frame"])
        reported_seconds = active["sample_count"] * active["frame_interval_ms"]["mean"] / 1000
        require(abs(reported_seconds - observed_seconds) <= max(.3, observed_seconds * .3),
                f"Frame interval units mismatch: reported {reported_seconds}s, observed {observed_seconds}s")
        full = wait_events(process, log, TIMING, lambda entries: entries and entries[-1]["sample_count"] == 120)[-1]
        require(full["frame"] >= 121, full)
        verify_timing(full, initial, 120)

        captures = {}
        if args.x11:
            captures["initial"] = window_pixels(layered["title"], args.output / "initial.xwd")
            require(captures["initial"][0][0] > captures["initial"][0][2], captures)

        def reload(label, candidate, count):
            replace_scene(args.output / f"{label}.vosc.json", candidate)
            replace_scene(path, candidate)
            manifest_hashes[label] = sha256(path.read_bytes())
            process.send_signal(signal.SIGHUP)
            update = wait_events(process, log, RELOAD, lambda entries: len(entries) >= count)[count - 1]
            require(update["context"] == initial["context"], update)
            return update

        bad_image = deepcopy(layered)
        bad_image["layers"][0]["source"]["sha256"] = "0" * 64
        bad_geometry = deepcopy(layered)
        bad_geometry["layers"][1]["source"]["instances"][0]["size"] = 1.50000001
        bad_pipeline = deepcopy(layered)
        bad_pipeline["layers"][2]["source"] = shader(args.output, "wrong-entry.wgsl", [16, 16],
            "@fragment fn wrong_entry() -> @location(0) vec4f { return vec4f(1.0); }\n")
        rejected_cases = (
            ("bad-image", bad_image, "does not match SHA-256"),
            ("bad-geometry", bad_geometry, "box"),
            ("bad-pipeline", bad_pipeline, "layer shader pipeline failed"),
        )
        previous_frame = full["frame"]
        for count, (label, candidate, diagnostic) in enumerate(rejected_cases, 1):
            rejected = reload(label, candidate, count)
            require(rejected["status"] == "rejected" and diagnostic.casefold() in rejected["reason"].casefold(), rejected)
            require(rejected["frame"] >= previous_frame and rejected["feedback_step"] == rejected["frame"], rejected)
            continued = wait_events(process, log, TIMING,
                                    lambda entries: entries[-1]["frame"] > rejected["frame"])[-1]
            verify_timing(continued, initial, 120)
            previous_frame = continued["frame"]
            if args.x11:
                captures[label] = window_pixels(layered["title"], args.output / f"{label}.xwd")
                # Feedback advances in the fourth sample. The other three samples are fixed.
                require(captures[label][:3] == captures["initial"][:3], captures)
        if args.x11:
            feedback_reds = {capture[3][0] for capture in captures.values()}
            require(len(feedback_reds) > 1, f"Feedback did not visibly advance: {captures}")

        replacement = deepcopy(layered)
        replacement["layers"][1]["source"]["instances"][0]["color"] = [0, 1, 1]
        applied = reload("replacement", replacement, 4)
        require(applied["status"] == "applied" and applied["frame"] > previous_frame and applied["feedback_step"] == 1, applied)
        verify_pixels(applied, REPLACED, 1)
        reports = wait_events(process, log, TIMING, lambda entries: entries[-1]["frame"] > applied["frame"])
        reset, = [report for report in reports if report["frame"] == applied["frame"]]
        verify_timing(reset, initial, 0)
        verify_timing(reports[-1], initial)
        require(reports[-1]["sample_count"] > 0, reports[-1])
        require(all(a["frame"] < b["frame"] for a, b in zip(reports, reports[1:])), reports)
        if args.x11:
            captures["replacement"] = window_pixels(layered["title"], args.output / "replacement.xwd")
            require(captures["replacement"][0][0] < captures["replacement"][0][2], captures)
            require(captures["replacement"][1:3] == captures["initial"][1:3], captures)
        return {"pid": process.pid, "initial": initial, "updates": events(log.read_text(), RELOAD),
                "timing": reports, "timing_initial_wall_seconds": observed_seconds,
                "x11_rgb": captures, "manifest_sha256": manifest_hashes}


def verify_timing_disabled(args, manifest):
    path = args.output / "timing-disabled.vosc.json"
    log = args.output / "timing-disabled.log"
    replace_scene(path, manifest)
    with renderer(args.renderer, path, log) as process:
        startup = wait_events(process, log, REPLAY, bool)[0]
        verify_identity(startup, args.backend, args.adapter)
        # Allow several normal report periods before exercising the reload path.
        time.sleep(2.2)
        process.send_signal(signal.SIGHUP)
        applied = wait_events(process, log, RELOAD, bool)[0]
        require(applied["status"] == "applied" and applied["frame"] > startup["frame"] + 2, applied)
        require(not events(log.read_text(), TIMING), "Replay printed telemetry while disabled")
        return {"initial": startup, "reload": applied}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--renderer", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True, help="New evidence directory")
    parser.add_argument("--backend", choices=("Vulkan", "Metal"), required=True)
    parser.add_argument("--adapter", required=True, help="Expected substring of the real adapter name")
    parser.add_argument("--x11", action="store_true", help="Require native XWD capture of the visible replay window")
    args = parser.parse_args()
    args.renderer = args.renderer.resolve(strict=True)
    args.output = args.output.resolve()
    args.output.mkdir()
    require(bool(args.adapter.strip()), "Specify a nonempty adapter name")
    source = Path(__file__).resolve().parents[2]
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip()
    identity = sha256(args.renderer.read_bytes())

    instances, image, layered = fixtures(args.output)
    geometry = scene([layer(box_source(instances))])
    reverse = scene([layer(box_source(list(reversed(instances))))])
    hidden = box([16, -16, 1], [1, 0, 1], 1.5)
    near_limit = instances + [hidden] * (LIMIT - len(instances) - 1)
    largest = near_limit + [box([1.365, -.91, 2], [1, 1, 0])]
    expected = (RED, BLUE, CLEAR, CLEAR)
    results = {
        "geometry": check_replay(args, "geometry", geometry, expected),
        "reversed": check_replay(args, "reversed", reverse, expected),
        "without_last_instance": check_replay(args, "without-last-instance", scene([layer(box_source(near_limit))]), expected),
        "max_instances": check_replay(args, "max-instances", scene([layer(box_source(largest))]),
                                      (RED, BLUE, CLEAR, (255, 255, 0, 255))),
        "image_orientation": check_replay(args, "orientation", scene([layer(image)]), BACKGROUND),
    }
    upper_count = scene([layer(box_source(largest + [hidden]))])
    invalid_scenes = [
        ("empty", scene([layer(box_source([]))]), ("box", "instance")),
        ("count", upper_count, ("box", "instance")),
        ("extent", scene([layer(box_source(instances, [0, 64]))]), ("expected integer in 1..4096",)),
        ("center-z", scene([layer(box_source([box([0, 0, 0], [1, 0, 0])]))]), ("box",)),
        ("center-x", scene([layer(box_source([box([16.0000001, 0, 2], [1, 0, 0])]))]), ("box",)),
        ("size", scene([layer(box_source([box([0, 0, 2], [1, 0, 0], 1.50000001)]))]), ("box",)),
        ("size-underflow", scene([layer(box_source([box([0, 0, 2], [1, 0, 0], 1e-100)]))]), ("box",)),
        ("color-high", scene([layer(box_source([box([0, 0, 2], [1.00000001, 0, 0])]))]), ("box",)),
        ("color-low", scene([layer(box_source([box([0, 0, 2], [-1e-100, 0, 0])]))]), ("box",)),
        ("budget", scene([layer(box_source(instances, [2048, 2048])) for _ in range(2)]), ("64 MB texture budget",)),
    ]
    results["rejected"] = {label: check_replay(args, f"invalid-{label}", manifest, diagnostic=diagnostic)
                           for label, manifest, diagnostic in invalid_scenes}
    results["live"] = verify_reload(args, layered)
    results["timing_disabled"] = verify_timing_disabled(args, geometry)
    require(sha256(args.renderer.read_bytes()) == identity, "The renderer changed during verification")
    require(subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip() == revision,
            "The source revision changed during verification")
    results["renderer"] = str(args.renderer)
    results["binary_sha256"] = identity
    results["revision"] = revision
    results["host"] = {"name": platform.node(), "system": platform.platform()}
    results["fixture_sha256"] = {path.name: sha256(path.read_bytes()) for path in sorted(args.output.iterdir())
                                 if path.suffix in (".json", ".png", ".wgsl")}
    (args.output / "evidence.json").write_text(json.dumps(results, indent=2, sort_keys=True) + "\n")
    print(f"Verified scene coverage on {args.backend}, {results['geometry']['adapter']}. Evidence: {args.output}")


if __name__ == "__main__":
    main()
