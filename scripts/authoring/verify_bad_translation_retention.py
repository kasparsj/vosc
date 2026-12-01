#!/usr/bin/env python3
"""Verify native Dawn retention when an advertised GLSL translator fails verification."""

import argparse
import base64
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from control_client import Client, PENDING_STATES
from test_scene_recipe import wait_socket


WGSL = b"""@fragment fn fs_main() -> @location(0) vec4f {
    return vec4f(0.2, 0.4, 0.8, 1.0);
}
"""
INVALID_WGSL = b"""// VOSC Hydra defaults:
@fragment fn fs_main() -> @location(0) vec4f {
    return;
}
"""
GLSL = b"""#version 330
out vec4 color;
void main() { color = vec4(1.0, 0.0, 0.0, 1.0); }
"""


def require(condition, evidence):
    if not condition:
        raise RuntimeError(evidence)


def digest(value):
    return hashlib.sha256(value).hexdigest()


def query(client, method):
    result = client.call(method)
    require(result["ok"], result)
    return result["result"]


def mutate(client, method, params):
    result = client.call(method, params)
    return client.wait(result["id"]) if result["status"] in PENDING_STATES else result


def prepare(client, revision, source, language, backend, **profile):
    identity = {"revision": revision, "lease": uuid.uuid4().hex, "token": uuid.uuid4().hex}
    response = mutate(client, "draft_prepare", {**identity, "source_base64": base64.b64encode(source).decode(),
                      "source_digest": digest(source), "language": language, "backend": backend,
                      "slots": {}, "bindings": {}, **profile})
    return identity, response


def run(binary, assets, output, runtime, backend):
    data = runtime / "data"
    data.mkdir(mode=0o700)
    for asset in ("shaders/passthru.vert", "shaders/include/of_default_uniforms.glsl",
                  "shaders/include/of_default_vertex_in_attributes.glsl"):
        (data / asset).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(assets / asset, data / asset)
    tools = output / "invalid-tools"
    tools.mkdir()
    # The directory is provisioned, so capability discovery advertises tools.
    # The native translator must reject its manifest when asked to compile.
    (tools / "manifest.json").write_text('{"format":"wrong","version":1}\n')
    socket = runtime / "preview.sock"
    log = output / "renderer.log"
    env = dict(os.environ, VOSC_CONTROL_SOCKET=str(socket), VOSC_DRAFT_SHADER_TOOLS=str(tools), VOSC_OSC_PORT="0")
    with log.open("wb") as stream:
        child = subprocess.Popen([binary, "--draft-data-root", data, "--draft-preview", "--size", "320x240"],
                                 cwd=binary.parent, env=env, stdout=stream, stderr=subprocess.STDOUT)
        facts = {"binary_sha256": digest(binary.read_bytes()), "pid": child.pid}
        try:
            wait_socket(child, socket, log)
            with closing(Client(socket)) as client:
                caps = query(client, "get_capabilities")
                require(caps["features"]["draft_webgpu_translation"] is True, caps)
                configured = mutate(client, "configure_layers", {"count": 1, "layout": "stack"})
                require(configured["ok"], configured)
                revision = query(client, "get_scene")["revision"]
                identity, fallback = prepare(client, revision, GLSL, "glsl", "auto")
                require(fallback["status"] == "prepared" and fallback["result"]["backend"] == "opengl", fallback)
                cold = mutate(client, "draft_commit", {**identity, "control_digest": digest(b"{}")})
                require(cold["status"] == "rendered" and cold["result"]["backend"] == "opengl", cold)
                facts["cold_opengl"] = cold
                revision = query(client, "get_scene")["revision"]
                identity, prepared = prepare(client, revision, WGSL, "wgsl", "webgpu")
                require(prepared["status"] == "prepared", prepared)
                drawn = mutate(client, "draft_commit", {**identity, "control_digest": digest(b"{}")})
                require(drawn["status"] == "rendered" and drawn["result"]["backend"] == "webgpu", drawn)
                native = query(client, "draft_m1_status")
                require(native["pid"] == child.pid and native["backend"] == backend and native["webgpu_visible"], native)
                before = query(client, "get_scene")
                require(before["backend"] == "webgpu" and before["draft_activation"]["first_frame"], before)
                facts.update({"active": native, "before": before})

                _, rejected = prepare(client, before["revision"], GLSL, "glsl", "auto")
                facts["invalid_translator"] = rejected
                require(not rejected["ok"] and rejected["error"]["code"] == "wgsl_translation_unavailable", rejected)
                require("translator" in json.dumps(rejected).lower() or "manifest" in json.dumps(rejected).lower(), rejected)

                # The echoed source puts a multi-byte character at the diagnostic buffer boundary.
                unicode_wgsl = INVALID_WGSL.replace(b"return;", ("return; //" + "a" * 27 + "ē" * 8).encode())
                for label, source in (("invalid_wgsl", INVALID_WGSL), ("invalid_unicode_wgsl", unicode_wgsl)):
                    _, invalid_module = prepare(client, before["revision"], source, "wgsl", "webgpu",
                                                shader_profile="hydra-tsl-wgsl-v1")
                    facts[label] = invalid_module
                    require(not invalid_module["ok"] and invalid_module["error"]["code"] == "shader_failed", invalid_module)
                    require(any(re.search(r":3:[0-9]+\s+error:", diagnostic["message"], re.I)
                                for diagnostic in invalid_module["error"]["diagnostics"]), invalid_module)

                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    after = query(client, "get_scene")
                    if after["frame"] > before["frame"]:
                        break
                    time.sleep(.025)
                facts["after"] = after
                kept = query(client, "draft_m1_status")
                require(after["frame"] > before["frame"] and after["backend"] == "webgpu" and
                        after["rendered_revision"] == before["rendered_revision"] and
                        after["draft_activation"] == before["draft_activation"], after)
                require(kept["pid"] == child.pid and kept["backend"] == backend and kept["webgpu_visible"] and
                        kept["webgpu_context"] == native["webgpu_context"], kept)
                facts["retained"] = kept
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=5)
            (output / "evidence.json").write_text(json.dumps(facts, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--renderer", type=Path, required=True)
    parser.add_argument("--data", type=Path, help="Renderer data directory, if it is staged separately")
    parser.add_argument("--output", type=Path, required=True, help="New evidence directory")
    parser.add_argument("--backend", choices=("Vulkan", "Metal"), required=True)
    args = parser.parse_args()
    binary = args.renderer.resolve(strict=True)
    candidates = (binary.parent / "data", binary.parent.parent / "Resources" / "data")
    assets = args.data or next((path for path in candidates if path.is_dir()), candidates[0])
    output = args.output.resolve()
    output.mkdir(mode=0o700)
    with tempfile.TemporaryDirectory(prefix="vosc-translation-", dir="/tmp") as directory:
        run(binary, assets, output, Path(directory), args.backend)
    print(f"Verified invalid translator retains the active {args.backend} preview. Evidence in {output}")


if __name__ == "__main__":
    main()
