#!/usr/bin/env python3
"""Verify ownership of a delayed live copy on a separate recovery renderer."""

import argparse
import base64
from contextlib import ExitStack
import json
import os
from pathlib import Path
import tempfile
import time
import uuid

from verify_draft_snapshot import (
    GLSL, WGSL, activate, own, png_pixels, require, stage_validation_assets, update, write_json,
)


def wait_record(path):
    deadline = time.monotonic() + 0.9
    while time.monotonic() < deadline:
        try:
            return json.loads(path.read_bytes())
        except (FileNotFoundError, json.JSONDecodeError):
            time.sleep(0.002)
    raise TimeoutError(f"Recovery renderer did not write {path.name}")


def hold_credit(renderer, client, lease, receipt):
    directory = renderer.runtime
    (directory / "live-copy-submitted").unlink(missing_ok=True)
    (directory / "hold-live-readback").touch()
    credit = str(uuid.uuid4())
    params = {"credit": credit, "lease": lease, "commit_id": receipt["id"], "revision": receipt["revision"]}
    pending = client.call("draft_frame_next", params)
    require(pending["ok"] and pending["result"]["state"] == "pending", pending)
    submitted = wait_record(directory / "live-copy-submitted")
    require(submitted["credit"] == credit and submitted["frame"] > receipt["frame"], submitted)
    return params, submitted, directory / f"preview-{credit}.json"


def verify(binary, output, evidence):
    with tempfile.TemporaryDirectory(prefix="vosc-live-ownership-", dir="/tmp") as assets, ExitStack() as stack:
        stock = Path(assets) / "data"
        stage_validation_assets(binary, stock)
        renderer, client = own(stack, evidence, binary, output, "live-ownership", [
            "--draft-data-root", stock, "--draft-preview", "--size", "316x240", "--fps", "30",
        ])
        directory = renderer.runtime
        lease = str(uuid.uuid4())
        configured = update(client, "configure_layers", {"count": 1, "layout": "stack"})
        dawn = activate(client, lease, configured["revision"], "webgpu", WGSL)
        params, submitted, record = hold_credit(renderer, client, lease, dawn)
        contender = client.call("draft_frame_next", {**params, "credit": str(uuid.uuid4())})
        require(not contender["ok"] and contender["error"]["code"] == "busy", contender)
        deadline = time.monotonic() + 0.4
        while time.monotonic() < deadline:
            frames = client.call("draft_frame_timing", {"after": submitted["frame"]})["result"]["draws"]
            if len(frames) >= 2:
                break
        require(len(frames) >= 2 and not record.exists(), frames)
        (directory / "hold-live-readback").unlink()
        held = wait_record(record)
        require(held["state"] == "frame" and held["frame"] == submitted["frame"] and
                held["credit"] == params["credit"] and held["commit_id"] == params["commit_id"], params)
        png = base64.b64decode(held.pop("data_base64"), validate=True)
        width, height, pixels = png_pixels(png, include_alpha=True)
        require((width, height) == (158, 120), (width, height))
        points = [pixels[(y * height // 4) * width + x * width // 4] for y in (1, 3) for x in (1, 3)]
        require(points == [(255, 0, 255, 255), (0, 0, 255, 255), (0, 255, 255, 255), (0, 255, 0, 255)], points)
        (output / "held-dawn.png").write_bytes(png)
        evidence["delayed_dawn"] = {"submitted": submitted, "later_draws": frames,
                                     "record": held, "marker_samples": points, "contender": contender}

        params, submitted, record = hold_credit(renderer, client, lease, dawn)
        client.call("draft_fence", {"lease": lease})
        next_lease = str(uuid.uuid4())
        gl = activate(client, next_lease, dawn["revision"], "opengl", GLSL)
        drained = wait_record(directory / "live-copy-drained")
        require(drained["backend"] == "webgpu" and drained["frame"] <= gl["frame"], drained)
        require(not record.exists() or wait_record(record)["state"] == "omitted", "Retired Dawn pixels became available")
        stale = client.call("draft_frame_next", params)
        require(not stale["ok"] and stale["error"]["code"] == "stale_frame", stale)
        evidence["switched_and_released_lease"] = {"submitted": submitted, "drained": drained,
                                                   "gl_commit": gl["id"], "stale_credit": stale}

        (directory / "live-copy-drained").unlink()
        _, submitted, record = hold_credit(renderer, client, next_lease, gl)
        request = {"id": uuid.uuid4().hex, "method": "draft_live_test_exit", "params": {}}
        client.socket.sendall(json.dumps(request).encode() + b"\n")
        drained = wait_record(directory / "live-copy-drained")
        require(drained["backend"] == "opengl" and drained["shutdown"] and not record.exists(), drained)
        evidence["gl_shutdown"] = {"submitted": submitted, "drained": drained,
                                   "exit_code": renderer.process.wait(timeout=5)}
        require(evidence["gl_shutdown"]["exit_code"] == 0, evidence["gl_shutdown"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False)
    epoch = str(uuid.uuid4())
    os.environ["VOSC_DRAFT_RENDERER_EPOCH"] = epoch
    evidence = {"epoch": epoch}
    try:
        verify(args.binary.resolve(strict=True), args.output.resolve(), evidence)
    finally:
        write_json(args.output / "evidence.json", evidence)


if __name__ == "__main__":
    main()
