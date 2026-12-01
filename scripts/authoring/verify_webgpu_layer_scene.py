#!/usr/bin/env python3
"""Exercise native layered V3 replay with the exact compiler outputs used by the Dawn test."""

import argparse
import contextlib
import copy
import hashlib
import json
import math
import os
from pathlib import Path
import shutil
import signal
import struct
import subprocess
import time
import zlib


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def descriptor(folder, name, **extra):
    return {"path": name, "sha256": sha256((folder / name).read_bytes()), **extra}


def png_chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def fixture(folder, compiler_fixtures):
    for name in ("background.wgsl", "feedback.wgsl", "hydra-osc.wgsl", "translated.wgsl", "translated.frag"):
        shutil.copyfile(compiler_fixtures / name, folder / name)
    (folder / "hydra-osc.js").write_text("osc(1,0,0).out()\n")
    rgba = bytes([0, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 255])
    (folder / "image.png").write_bytes(b"\x89PNG\r\n\x1a\n" +
        png_chunk(b"IHDR", struct.pack(">2I5B", 2, 2, 8, 6, 0, 0, 0)) +
        png_chunk(b"IDAT", zlib.compress(rgba)) + png_chunk(b"IEND", b""))

    def layer(rect, source, blend="replace", rotation=0, opacity=1):
        return {"rect": rect, "rotation": rotation, "opacity": opacity, "blend": blend, "source": source}

    def shader(name, size, feedback="none", original=None, language="wgsl", profile="wgsl-v1"):
        return {"kind": "shader", "size": size, "feedback": feedback, "replay": {
            "shader": descriptor(folder, name), "original": descriptor(folder, original or name, language=language),
            "profile": profile, "slots": [], "bindings": [],
        }}

    translated = shader("translated.wgsl", [20, 20], original="translated.frag", language="glsl",
                        profile="glsl-translated-wgsl-v1")
    return {"version": 3, "title": "WebGPU mixed layers", "size": [64, 64], "backend": "webgpu", "layers": [
        layer([0, 0, 64, 64], shader("background.wgsl", [64, 64])),
        layer([3, 3, 16, 16], descriptor(folder, "image.png", kind="image"), rotation=90),
        layer([40, 2, 20, 20], translated, blend="alpha", opacity=.5),
        layer([40, 40, 20, 20], shader("hydra-osc.wgsl", [20, 20], original="hydra-osc.js", language="hydra-js",
              profile="hydra-tsl-wgsl-v1")),
        layer([8, 40, 16, 16], shader("feedback.wgsl", [16, 16], "continuous")),
    ]}, translated


@contextlib.contextmanager
def renderer(executable, path, log_path, size=None):
    environment = dict(os.environ)
    environment.pop("VOSC_DRAFT_SHADER_TOOLS", None)
    with log_path.open("w") as log:
        arguments = [executable, "--scene", path, "--fps", "10"]
        if size:
            arguments.extend(["--size", f"{size[0]}x{size[1]}"])
        process = subprocess.Popen(arguments, env=environment,
                                   stdout=log, stderr=subprocess.STDOUT)
        try:
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=3)


def wait_output(process, log_path, predicate, expected_exit=False):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        output = log_path.read_text(errors="replace")
        if expected_exit:
            if process.poll() is not None:
                assert process.returncode != 0 and predicate(output), output
                return output
        elif predicate(output):
            assert process.poll() is None, output
            return output
        elif process.poll() is not None:
            raise RuntimeError(output)
        time.sleep(.05)
    raise RuntimeError(f"Timed out waiting for output in {log_path}")


def events(output, prefix):
    return [json.loads(line.removeprefix(prefix)) for line in output.splitlines() if line.startswith(prefix)]


def replace_scene(path, manifest):
    pending = path.with_suffix(".pending")
    pending.write_text(json.dumps(manifest))
    pending.replace(path)


def replay(executable, folder, name, manifest, expected_error=None):
    path = folder / f"{name}.vosc.json"
    log_path = folder / f"{name}.log"
    replace_scene(path, manifest)
    with renderer(executable, path, log_path) as process:
        if expected_error:
            wait_output(process, log_path, lambda output: expected_error in output and "VOSC_SCENE_READY " not in output,
                        expected_exit=True)
            return None
        output = wait_output(process, log_path, lambda output: "VOSC_SCENE_READY " in output)
        return events(output, "VOSC_WEBGPU_REPLAY ")[0]


def verify_reload(executable, folder, scene, size=None):
    name = "reload-override" if size else "reload"
    path = folder / f"{name}.vosc.json"
    log_path = folder / f"{name}.log"
    replace_scene(path, scene)
    with renderer(executable, path, log_path, size) as process:
        output = wait_output(process, log_path, lambda output: "VOSC_SCENE_READY " in output)
        initial = events(output, "VOSC_WEBGPU_REPLAY ")[0]
        assert initial["size"] == (size or scene["size"]), initial
        prefix = "VOSC_WEBGPU_RELOAD "

        def reload(candidate, count):
            replace_scene(path, candidate)
            process.send_signal(signal.SIGHUP)
            result = wait_output(process, log_path, lambda output: output.count(prefix) == count)
            entry = events(result, prefix)[-1]
            assert entry["context"] == initial["context"], entry
            return entry

        incompatible = copy.deepcopy(scene)
        incompatible["layers"].append(copy.deepcopy(incompatible["layers"][-1]))
        rejected = reload(incompatible, 1)
        assert rejected["status"] == "rejected" and "one feedback pair" in rejected["reason"], rejected
        assert rejected["feedback_step"] >= initial["feedback_step"], rejected

        (folder / "bad-pipeline.wgsl").write_text("@fragment fn missing_entry() -> @location(0) vec4f { return vec4f(0); }\n")
        incompatible = copy.deepcopy(scene)
        replay_layer = incompatible["layers"][0]["source"]["replay"]
        replay_layer["shader"] = descriptor(folder, "bad-pipeline.wgsl")
        replay_layer["original"] = descriptor(folder, "bad-pipeline.wgsl", language="wgsl")
        rejected_gpu = reload(incompatible, 2)
        assert rejected_gpu["status"] == "rejected" and "layer shader pipeline failed" in rejected_gpu["reason"], rejected_gpu
        assert rejected_gpu["frame"] > rejected["frame"] and rejected_gpu["feedback_step"] > rejected["feedback_step"], rejected_gpu
        assert rejected_gpu["frame"] == rejected_gpu["feedback_step"], rejected_gpu

        # A long Unicode comment tests the byte boundary of the native error receipt.
        (folder / "bad-module.wgsl").write_text(
            "@fragment fn fs_main() -> @location(0) vec4f {\n"
            f"    return; //{'a' * 27}{'ē' * 8}\n"
            "}\n", encoding="utf-8")
        malformed = copy.deepcopy(scene)
        malformed_replay = malformed["layers"][0]["source"]["replay"]
        malformed_replay["shader"] = descriptor(folder, "bad-module.wgsl")
        malformed_replay["original"] = descriptor(folder, "bad-module.wgsl", language="wgsl")
        rejected_module = reload(malformed, 3)
        assert rejected_module["status"] == "rejected" and "layer resource setup" in rejected_module["reason"], rejected_module
        assert rejected_module["frame"] > rejected_gpu["frame"], rejected_module
        assert rejected_module["frame"] == rejected_module["feedback_step"], rejected_module

        count = 4
        drain_deadline = time.monotonic() + 5
        while True:
            applied = reload(scene, count)
            if applied["status"] == "applied":
                break
            assert applied["reason"] == "A canceled WebGPU scene reload is still draining", applied
            assert time.monotonic() < drain_deadline, applied
            count += 1
        assert applied["status"] == "applied" and applied["feedback_step"] == 1, applied
        assert applied["frame"] > rejected_module["frame"], applied
        return events(log_path.read_text(), prefix)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--renderer", type=Path, required=True)
    parser.add_argument("--compiler-fixtures", type=Path, required=True)
    parser.add_argument("--compiler-identity", required=True, help="Compiler identity printed by LayerCompositionTests")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.mkdir()
    scene, translated = fixture(args.output, args.compiler_fixtures)
    translated["replay"]["translation"] = {
        "compiler_sha256": args.compiler_identity, "layout": descriptor(args.output, "translated.frag"),
    }
    first = replay(args.renderer, args.output, "mixed", scene)
    assert first["backend"] in ("Vulkan", "Metal") and first["adapter"], first
    assert (first["size"], first["frame"], first["feedback_step"], first["layers"]) == ([64, 64], 1, 1, 5), first
    hydra = round((.5 + .5 * math.sin(8.5 / 20)) * 255)
    expected = {(16, 16): [0, 255, 0, 255], (48, 16): [48, 160, 144, 207],
                (16, 48): [153, 128, 64, 255], (48, 48): [hydra, hydra, hydra, 255]}
    for pixel in first["pixels"]:
        assert all(abs(a - b) <= 1 for a, b in zip(pixel["rgba"], expected[(pixel["x"], pixel["y"])])), pixel
    assert replay(args.renderer, args.output, "reset", scene) == first

    invalid = copy.deepcopy(scene)
    invalid["layers"][1]["source"]["sha256"] = "0" * 64
    replay(args.renderer, args.output, "bad-image", invalid, "image does not match SHA-256")
    invalid = copy.deepcopy(scene)
    invalid["layers"].append(copy.deepcopy(invalid["layers"][-1]))
    replay(args.renderer, args.output, "two-histories", invalid, "one feedback pair")
    invalid = copy.deepcopy(scene)
    invalid["layers"][-1]["source"]["feedback"] = "none"
    replay(args.renderer, args.output, "unmatched-history", invalid, "feedback mode does not match")
    reloads = verify_reload(args.renderer, args.output, scene)
    override_reloads = verify_reload(args.renderer, args.output, scene, [80, 80])
    print(json.dumps({"initial": first, "reloads": reloads, "override_reloads": override_reloads}, sort_keys=True))


if __name__ == "__main__":
    main()
