import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { feedbackPixel, withFeedbackControls } from "./self-feedback-oracle.mjs";

const exec = promisify(execFile);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const sentinel = `@group(0) @binding(2) var previous: texture_2d<f32>;
@fragment fn fs_main() -> @location(0) vec4f { return vec4f(1.0, 0.0, 1.0, 1.0); }`;

function checkFeedback(feedback, step, native) {
  assert.equal(feedback.enabled, true);
  assert.equal(feedback.interface_version, 1);
  assert.equal(feedback.step, step);
  assert.equal(feedback.input_step, step - 1);
  assert.equal(feedback.context_id, native.webgpu_context);
  assert.ok(feedback.width > 1 && feedback.height > 1);
  assert.match(feedback.format, /^(bgra8unorm|rgba8unorm)$/);
}

function checkPixel(actual, point, feedback, controlsByStep = []) {
  const expected = feedbackPixel({ ...point, ...feedback, controlsByStep });
  assert.equal(actual.length, 4);
  actual.forEach((channel, index) => assert.ok(Math.abs(channel - expected[index]) <= (index === 3 ? 0 : 1),
    `step ${feedback.step} at (${point.x},${point.y}): [${actual}] expected [${expected}]`));
  return expected;
}

function firstFrame(view, native, source) {
  const receipt = view.drawnReceipt;
  assert.ok(view.previewReady && receipt?.id);
  assert.equal(receipt.status, "rendered");
  const { scene, self_feedback: feedback, pixels, source_digest: digest } = receipt.result;
  checkFeedback(feedback, 1, native);
  assert.equal(feedback.commit_id, receipt.id);
  assert.equal(receipt.frame, scene.frame);
  assert.equal(receipt.revision, scene.rendered_revision);
  assert.equal(receipt.revision, view.reflected.revision);
  assert.equal(digest, hash(source));
  assert.deepEqual(scene.draft_activation.self_feedback, feedback);
  assert.deepEqual(scene.self_feedback, feedback);
  assert.equal(view.reflected.selfFeedback.commit_id, receipt.id);
  assert.equal(pixels.length, 4);
  for (const point of pixels) checkPixel(point.rgba, point, feedback);
  return receipt;
}

export async function verifySelfFeedback(editor, host, h, mode) {
  const { authoring, output, records, rpc, log, until, connectNative, newDraft, run, save, openDraft, restore } = h;
  const source = await readFile(resolve(authoring, "tests/fixtures/webgpu/self-feedback.wgsl"), "utf8");
  const fixture = { language: "wgsl", button: "WGSL fragment", source, path: resolve(output, "feedback.vosc-draft") };
  records.feedback = { captures: {}, rejected: {} };
  let native;
  let controls = [];

  async function request(method, params, socket = native.socket) {
    const response = await rpc(socket, method, params);
    assert.ok(response.ok, JSON.stringify(response.error));
    return response.result;
  }

  async function settle(socket, method, params, id) {
    const first = await rpc(socket, method, params, id);
    if (first.status !== "queued") return first;
    return until(method + " receipt", async () => {
      const receipt = await request("get_request", { request_id: first.id }, socket);
      if (!["queued", "applied"].includes(receipt.status)) return receipt;
    });
  }

  function expectedFrame(receipt) {
    const result = receipt.result;
    return { frame: receipt.frame, revision: receipt.revision, feedback: result.self_feedback };
  }

  function frameParams(frame) {
    return { revision: frame.revision, commit_id: frame.feedback.commit_id, step: frame.feedback.step };
  }

  async function capture(label, frame, sourceText = source, readback) {
    const capture = readback ?? await request("draft_webgpu_test_frame", frameParams(frame));
    const { width, height, pixels, self_feedback: feedback, data_base64: encoded, ...identity } = capture;
    assert.deepEqual(feedback, frame.feedback);
    assert.equal(identity.frame, frame.frame);
    assert.equal(identity.revision, frame.revision);
    assert.equal(identity.draft_activation.commit_id, feedback.commit_id);
    assert.equal(identity.draft_activation.source_digest, hash(sourceText));
    assert.equal(width, feedback.width);
    assert.equal(height, feedback.height);
    assert.equal(pixels.length, 4);
    const bounds = (size) => [0, Math.floor(size / 4), Math.floor(size / 2) - 1,
      Math.ceil(size / 2), Math.floor(3 * size / 4), size - 1];
    const points = bounds(height).flatMap(y => bounds(width).map(x => ({ x, y })));
    points.push(...pixels.map(({ x, y }) => ({ x, y })));
    const path = resolve(output, label + ".png");
    const png = Buffer.from(encoded, "base64");
    await writeFile(path, png);
    const { stdout } = await exec("python3", ["-B", "-c", [
      "import json,sys",
      "from pathlib import Path",
      "sys.path.insert(0,sys.argv[1])",
      "from test_engine_api import png_pixels",
      "w,h,rgba=png_pixels(Path(sys.argv[2]).read_bytes(),include_alpha=True)",
      "print(json.dumps([w,h,[rgba[p['y']*w+p['x']] for p in json.loads(sys.argv[3])]]))",
    ].join("\n"), resolve(authoring, "../../scripts"), path, JSON.stringify(points)]);
    const [decodedWidth, decodedHeight, rgba] = JSON.parse(stdout);
    assert.deepEqual([decodedWidth, decodedHeight], [width, height]);
    const oracle = points.map((point, i) => ({ ...point, actual: rgba[i], expected: checkPixel(rgba[i], point, feedback, controls) }));
    pixels.forEach((point, i) => assert.deepEqual(point.rgba, rgba[points.length - pixels.length + i]));
    records.feedback.captures[label] = { ...identity, self_feedback: feedback, pixels, oracle, png: label + ".png", pngSha256: hash(png) };
    return records.feedback.captures[label];
  }

  async function advance(frame) {
    const next = await request("draft_webgpu_test_step", frameParams(frame));
    checkFeedback(next.self_feedback, frame.feedback.step + 1, native);
    assert.deepEqual(next.self_feedback, { ...frame.feedback, step: frame.feedback.step + 1, input_step: frame.feedback.step });
    assert.equal(next.revision, frame.revision);
    assert.ok(next.frame >= frame.frame);
    return { frame: next.frame, revision: next.revision, feedback: next.self_feedback };
  }

  async function runFirst(label, sourceText = source) {
    const view = await run(editor);
    const observed = await connectNative(host, editor);
    if (native) assert.deepEqual([observed.pid, observed.webgpu_context], [native.pid, native.webgpu_context]);
    native = observed;
    const receipt = firstFrame(view, native, sourceText);
    records.draws[label] = receipt;
    return expectedFrame(receipt);
  }

  const initialSource = mode === "live" ? withFeedbackControls(source) : source;
  if (mode === "held") {
    log("Reject first WGSL activation over OpenGL");
    await newDraft(editor, { language: "glsl", button: "GLSL fragment", source:
      "#version 330\n#define BASE vec4(0.0, 1.0, 0.0, 1.0)\nout vec4 frag;\nvoid main() { frag = BASE; }\n" });
    await run(editor);
    const gl = await connectNative(host, editor, "opengl");
    const grab = async label => {
      const receipt = await settle(gl.socket, "capture_preview", { max_width: 160 });
      assert.ok(receipt.ok, JSON.stringify(receipt.error));
      const { data_base64: encoded, ...rest } = receipt.result;
      const png = Buffer.from(encoded, "base64");
      const file = label + ".png";
      await writeFile(resolve(output, file), png);
      return { receipt: { ...receipt, result: rest }, png: file, pngSha256: hash(png) };
    };
    const before = await grab("before-first-wgsl");
    await newDraft(editor, { ...fixture, source: sentinel });
    await request("draft_webgpu_test_reject_next", { stage: "late" }, gl.socket);
    await run(editor, "failed");
    const trace = await request("draft_webgpu_test_trace", {}, gl.socket);
    const receipt = await request("get_request", { request_id: trace.attempt_id }, gl.socket);
    const state = await request("draft_m1_status", {}, gl.socket);
    const retained = await grab("after-first-wgsl-rejected");
    assert.equal(trace.overflow, false);
    assert.equal(trace.source_digest, hash(sentinel));
    assert.deepEqual(trace.records.map(({ owner, event }) => [owner, event]), [
      ["candidate", "render_complete"], ["candidate", "surface_copy_complete"], ["candidate", "injected_late"],
    ]);
    assert.equal(receipt.error.code, "draft_rolled_back");
    assert.equal(receipt.result.restored_previous, true);
    assert.equal(state.pid, gl.pid);
    assert.ok(state.opengl_visible && !state.webgpu_visible);
    assert.equal(retained.pngSha256, before.pngSha256);
    records.feedback.rejected["first-over-opengl"] = { before, trace, receipt, state, retained };
    await editor.edit(source);
  } else {
    await newDraft(editor, { ...fixture, source: initialSource });
  }
  let frame = await runFirst("initial", initialSource);
  if (mode === "live") {
    const lease = records.draws.initial.result.lease;
    const slot = "feedback_live_sample";
    const configured = await settle(native.socket, "draft_configure_slot",
      { lease, revision: frame.revision, slot, initial: 0 });
    assert.equal(configured.status, "rendered");
    const sampled = await settle(native.socket, "draft_sample",
      { lease, revision: configured.revision, slot, sequence: 1, value: 0.75 });
    assert.equal(sampled.status, "rendered");
    assert.equal(sampled.result.sequence, 1);
    frame = expectedFrame(sampled);
    const accepted = sampled.result.scene;
    assert.equal(accepted.draft_slots[slot], 0.75);
    assert.equal(accepted.draft_sample_sequence, 1);
    const binding = { lease, revision: frame.revision, layer: 0,
      name: "u_gain", components: [{ fixed: 0.9 }] };

    function checkRetained(receipt, code) {
      assert.equal(receipt.ok, false);
      assert.equal(receipt.error.code, code);
      assert.equal(receipt.revision, frame.revision);
      assert.equal(receipt.result.restored_previous, true);
      assert.equal(receipt.result.publication, "rejected_before_present");
      const { scene, self_feedback: feedback } = receipt.result;
      assert.equal(scene.frame, receipt.frame - 1);
      assert.equal(scene.revision, frame.revision);
      assert.equal(scene.rendered_revision, frame.revision);
      assert.equal(scene.draft_sample_sequence, accepted.draft_sample_sequence);
      assert.deepEqual(scene.draft_slots, accepted.draft_slots);
      assert.deepEqual(scene.draft_activation, accepted.draft_activation);
      assert.deepEqual(scene.draft_controls.u_gain, accepted.draft_controls.u_gain);
      assert.deepEqual(scene.self_feedback, feedback);
      assert.equal(feedback.commit_id, frame.feedback.commit_id);
      checkFeedback(feedback, feedback.step, native);
      return feedback.step;
    }

    async function captureResumed(label, rejected, retainedStep) {
      const resumed = await until("free-running feedback after " + label, async () => {
        const readback = await request("draft_webgpu_test_frame", { revision: frame.revision });
        return readback.frame > rejected.frame ? readback : null;
      });
      assert.equal(resumed.self_feedback.step, retainedStep + resumed.frame - rejected.frame,
        "automatic drawing advanced during the rejected tick");
      assert.deepEqual(resumed.draft_activation, accepted.draft_activation);
      assert.equal(resumed.sample_sequence, accepted.draft_sample_sequence);
      return capture(label + "-resumed", { frame: resumed.frame, revision: resumed.revision,
        feedback: resumed.self_feedback }, initialSource, resumed);
    }

    await request("draft_webgpu_test_reject_next", { target: "control", stage: "late" });
    const rejected = await settle(native.socket, "draft_bind_uniform", binding);
    const trace = await request("draft_webgpu_test_trace", {});
    const retainedStep = checkRetained(rejected, "draft_rolled_back");
    assert.equal(trace.attempt_id, rejected.id);
    assert.equal(trace.overflow, false);
    assert.equal(trace.retained_step, retainedStep);
    assert.equal(rejected.frame, trace.frame);
    assert.deepEqual(trace.records.map(({ owner, event }) => [owner, event]), [
      ["next", "render_complete"], ["next", "surface_copy_complete"], ["next", "injected_late"],
      ["retained", "surface_copy_complete"], ["retained", "present_enter"], ["retained", "present_accepted"], ["retained", "restored"],
    ]);
    await captureResumed("live-control", rejected, retainedStep);

    const admissions = {};
    for (const [label, changes, code] of [
      ["stale-lease", { lease: randomUUID() }, "stale_lease"],
      ["stale-revision", { revision: frame.revision - 1 }, "stale_revision"],
      ["invalid-control", { name: "unknown_uniform" }, "invalid_uniform"],
      ["out-of-range-control", { components: [{ fixed: 2_000_000 }] }, "invalid_params"],
    ]) {
      const denied = await settle(native.socket, "draft_bind_uniform", { ...binding, ...changes });
      const step = checkRetained(denied, code);
      const resumed = await captureResumed("live-" + label, denied, step);
      admissions[label] = { rejected: denied, resumed: resumed.png };
    }
    records.feedback.liveControl = { rejected, trace, configured, sampled, admissions };
    log("PASS " + h.expectedBackend + " free-running feedback control rejection and rollback");
    return;
  }
  if (mode === "normal") {
    const first = frame;
    const continued = await until("production feedback progression", async () => {
      const scene = await request("get_scene", {});
      if (scene.self_feedback.step > first.feedback.step + 1) return scene;
    });
    checkFeedback(continued.self_feedback, continued.self_feedback.step, native);
    assert.equal(continued.self_feedback.commit_id, first.feedback.commit_id);
    assert.equal(continued.rendered_revision, first.revision);
    assert.ok(continued.frame > first.frame);
    const hook = await rpc(native.socket, "draft_webgpu_test_frame", frameParams(first));
    assert.equal(hook.ok, false);
    assert.ok(["unknown_method", "wgsl_operation_unsupported"].includes(hook.error.code), JSON.stringify(hook));
    records.feedback.production = { continued, hook };
    log("PASS " + h.expectedBackend + " production Editor feedback recurrence");
    return;
  }

  await capture("initial", frame);
  for (let step = 2; step <= 11; ++step) {
    frame = await advance(frame);
    if ([2, 3, 7, 11].includes(step)) await capture("step-" + step, frame);
  }
  const baseline = records.feedback.captures["step-11"];
  const active = baseline.draft_activation;
  const forgotten = sentinel + "\n// unfinished candidate";
  const prepareRaw = async (lease, token) => {
    const receipt = await settle(native.socket, "draft_prepare", {
      language: "wgsl", lease, token, revision: frame.revision, slots: {}, bindings: {},
      source_base64: Buffer.from(forgotten).toString("base64"), source_digest: hash(forgotten),
    });
    assert.equal(receipt.status, "prepared", JSON.stringify(receipt));
    return receipt;
  };
  const commitRaw = (lease, token) => settle(native.socket, "draft_commit", {
    lease, token, revision: frame.revision, control_digest: active.control_digest,
  });
  const cancelledToken = randomUUID();
  await prepareRaw(active.lease, cancelledToken);
  await settle(native.socket, "draft_cancel", { lease: active.lease, token: cancelledToken });
  const cancelled = await commitRaw(active.lease, cancelledToken);
  assert.equal(cancelled.error.code, "stale_candidate");

  const supersededToken = randomUUID();
  const fencedToken = randomUUID();
  const fencedLease = randomUUID();
  await prepareRaw(fencedLease, supersededToken);
  await prepareRaw(fencedLease, fencedToken);
  const superseded = await commitRaw(fencedLease, supersededToken);
  assert.equal(superseded.error.code, "stale_candidate");
  await settle(native.socket, "draft_fence", { lease: fencedLease });
  const fenced = await commitRaw(fencedLease, fencedToken);
  assert.equal(fenced.error.code, "stale_lease");
  const initial = records.draws.initial;
  const duplicate = await rpc(native.socket, "draft_commit", {
    lease: active.lease, token: active.token, revision: initial.revision - 1, control_digest: active.control_digest,
  }, active.commit_id);
  assert.deepEqual(duplicate, initial);
  const staleCapture = await rpc(native.socket, "draft_webgpu_test_frame", { ...frameParams(frame), step: 10 });
  assert.equal(staleCapture.error.code, "stale_step");
  const retained = await capture("transaction-retained", frame);
  assert.equal(retained.pngSha256, baseline.pngSha256);
  log("Wait for the prepared WGSL candidate to expire");
  const expiringToken = randomUUID();
  const prepared = await prepareRaw(active.lease, expiringToken);
  const preparedAt = performance.now();
  await delay(31_000);
  const expired = await commitRaw(active.lease, expiringToken);
  assert.equal(expired.error.code, "stale_candidate");
  assert.match(expired.error.message, /expired/i);
  const retainedAfterExpiry = await capture("expired-retained", frame);
  assert.equal(retainedAfterExpiry.pngSha256, baseline.pngSha256);
  records.feedback.transactions = { cancelled, superseded, fenced, duplicate, staleCapture,
    expiry: { prepared, expired, elapsedMs: performance.now() - preparedAt, step: frame.feedback.step } };

  for (const wrongStep of [1, 10, 21]) {
    assert.ok(baseline.oracle.some(point => feedbackPixel({
      ...point, ...frame.feedback, step: wrongStep,
    }).some((channel, index) => Math.abs(channel - point.actual[index]) > 1)), `oracle accepted wrong step ${wrongStep}`);
  }

  async function rejectedRun(label, candidate, fault) {
    await editor.edit(candidate);
    if (fault) await request("draft_webgpu_test_reject_next", { stage: fault });
    const failed = await run(editor, "failed");
    assert.equal(failed.reflected.revision, frame.revision);
    assert.equal(failed.drawnReceipt.id, frame.feedback.commit_id);
    const retained = await capture(label + "-retained", frame);
    assert.equal(retained.pngSha256, beforeRejected.pngSha256);
    const scene = await request("get_scene", {});
    assert.equal(scene.draft_activation.commit_id, frame.feedback.commit_id);
    assert.deepEqual(scene.self_feedback, frame.feedback);
    const trace = fault ? await request("draft_webgpu_test_trace", {}) : undefined;
    if (trace) {
      const receipt = await request("get_request", { request_id: trace.attempt_id });
      assert.equal(receipt.error.code, "draft_rolled_back");
      assert.equal(receipt.result.restored_previous, true);
      assert.equal(trace.overflow, false);
      assert.equal(trace.retained_commit_id, frame.feedback.commit_id);
      assert.equal(trace.retained_step, frame.feedback.step);
      assert.equal(trace.source_digest, hash(candidate));
      const entries = trace.records.map(({ owner, event }) => owner + ":" + event);
      const candidateEntries = entries.filter(entry => entry.startsWith("candidate:"));
      assert.deepEqual(candidateEntries, fault === "late"
        ? ["candidate:render_complete", "candidate:surface_copy_complete", "candidate:injected_late"]
        : ["candidate:render_complete", "candidate:injected_early"]);
      assert.deepEqual(entries.filter(entry => entry.startsWith("retained:")), [
        "retained:surface_copy_complete", "retained:present_enter", "retained:present_accepted", "retained:restored",
      ]);
      assert.deepEqual(receipt.result.self_feedback, frame.feedback);
      records.feedback.rejected[label] = { trace, receipt, priorPngSha256: beforeRejected.pngSha256 };
    } else {
      records.feedback.rejected[label] = { run: failed.run, priorPngSha256: beforeRejected.pngSha256 };
    }
    frame = await advance(frame);
    beforeRejected = await capture(label + "-next", frame);
  }

  let beforeRejected = baseline;
  await rejectedRun("invalid", source + "\nINVALID_WGSL");
  await rejectedRun("early", sentinel, "early");
  await rejectedRun("late", sentinel, "late");
  const originalCommit = frame.feedback.commit_id;
  await editor.edit(source);
  frame = await runFirst("rerun-same");
  assert.notEqual(frame.feedback.commit_id, originalCommit);
  await capture("rerun-same", frame);

  const changedSource = source + "\n// New source identity\n";
  await editor.edit(changedSource);
  const sameCommit = frame.feedback.commit_id;
  frame = await runFirst("rerun-new", changedSource);
  assert.notEqual(frame.feedback.commit_id, sameCommit);
  await capture("rerun-new", frame, changedSource);
  fixture.saved = await save(editor, fixture.path);
  const restoredFrom = frame.feedback.commit_id;
  await editor.edit(changedSource + "\nINVALID_WGSL");
  await run(editor, "failed");
  const opened = await openDraft(editor, fixture);
  assert.equal(opened.previewReady, false);
  const restored = await restore(editor, fixture);
  native = await connectNative(host, editor);
  const restoredReceipt = firstFrame(restored, native, changedSource);
  assert.notEqual(restoredReceipt.id, restoredFrom);
  records.draws.restored = restoredReceipt;
  await capture("restored", expectedFrame(restoredReceipt), changedSource);

  log("Restore from a cold native renderer");
  const retired = await request("draft_m1_status", {});
  assert.equal(retired.pid, native.pid);
  assert.equal(retired.webgpu_context, native.webgpu_context);
  // connectNative verified this PID is the disposable Host's child and owns this socket.
  process.kill(retired.pid, "SIGTERM");
  await until("retired native renderer", async () => {
    try { process.kill(retired.pid, 0); }
    catch (error) {
      if (error.code !== "ESRCH") throw error;
      return true;
    }
    return false;
  });
  editor = await h.restartEditor();
  assert.equal((await openDraft(editor, fixture)).previewReady, false);
  const cold = await restore(editor, fixture);
  native = await connectNative(host, editor);
  assert.notEqual(native.pid, retired.pid);
  records.feedback.coldRestore = { retiredPid: retired.pid, restartedPid: native.pid };
  const coldReceipt = firstFrame(cold, native, changedSource);
  assert.notEqual(coldReceipt.id, restoredReceipt.id);
  records.draws["cold-restored"] = coldReceipt;
  await capture("cold-restored", expectedFrame(coldReceipt), changedSource);
  log("Verify feedback Inspector, OSC, and rejected control publication");
  const controlledSource = withFeedbackControls(source);
  await editor.edit(controlledSource);
  frame = await runFirst("controls-initial", controlledSource);
  controls = [];
  await capture("controls-initial", frame, controlledSource);

  async function acceptControl(label, view, value) {
    const receipt = view.drawnReceipt;
    assert.equal(receipt.status, "rendered");
    const next = expectedFrame(receipt);
    assert.equal(next.feedback.commit_id, frame.feedback.commit_id);
    assert.equal(next.frame, receipt.result.scene.frame);
    assert.equal(next.revision, receipt.result.scene.rendered_revision);
    checkFeedback(next.feedback, frame.feedback.step + 1, native);
    assert.deepEqual(view.reflected.selfFeedback, next.feedback);
    controls[next.feedback.step - 1] = value;
    frame = next;
    records.draws[label] = receipt;
    return capture(label, frame, controlledSource);
  }

  await acceptControl("inspector-scalar", await h.applyFixed(editor, "u_gain", 0, 0.25), { gain: 0.25 });
  await acceptControl("inspector-vector", await h.applyFixed(editor, "u_offset", 0, 0.5),
    { gain: 0.25, offset: [0.5, 0] });
  const slot = await h.map(editor, "u_offset", 1, "feedback offset Y", 0, 1);
  const mapped = await editor.view();
  controls[frame.feedback.step] = { gain: 0.25, offset: [0.5, 0] };
  const mapping = expectedFrame(mapped.drawnReceipt);
  assert.equal(mapping.feedback.step, frame.feedback.step + 2, "slot configuration and mapping each draw once");
  frame = { ...frame, feedback: { ...frame.feedback, step: frame.feedback.step + 1 } };
  await acceptControl("inspector-mapping", mapped, { gain: 0.25, offset: [0.5, mapped.reflected.samples[slot]] });
  const held = { gain: 0.25, offset: [0.5, 0.75] };
  const sampled = await h.sample(editor, { slot }, 0.75, 0.75, "u_offset", 1);
  const osc = await acceptControl("osc-sample", sampled, held);
  assert.equal(osc.sample_sequence, sampled.drawnReceipt.result.sequence);
  assert.ok(osc.sample_sequence > 0);
  await editor.screenshot("feedback-inspector");

  const binding = {
    lease: osc.draft_activation.lease, revision: frame.revision, layer: 0, name: "u_gain",
    components: [{ fixed: 0.9 }],
  };
  const staleLease = await settle(native.socket, "draft_bind_uniform", { ...binding, lease: randomUUID() });
  assert.equal(staleLease.error.code, "stale_lease");
  const staleRevision = await settle(native.socket, "draft_bind_uniform", { ...binding, revision: frame.revision - 1 });
  assert.equal(staleRevision.error.code, "stale_revision");
  await request("draft_webgpu_test_reject_next", { target: "control", stage: "late" });
  const controlFailure = await settle(native.socket, "draft_bind_uniform", binding);
  const controlTrace = await request("draft_webgpu_test_trace", {});
  assert.equal(controlFailure.error.code, "draft_rolled_back");
  assert.equal(controlFailure.result.restored_previous, true);
  assert.equal(controlTrace.attempt_id, controlFailure.id);
  assert.equal(controlTrace.overflow, false);
  assert.equal(controlTrace.retained_step, frame.feedback.step);
  assert.deepEqual(controlTrace.records.map(({ owner, event }) => [owner, event]), [
    ["next", "render_complete"], ["next", "surface_copy_complete"], ["next", "injected_late"],
    ["retained", "surface_copy_complete"], ["retained", "present_enter"], ["retained", "present_accepted"], ["retained", "restored"],
  ]);
  const heldAfterFault = await capture("control-late-retained", frame, controlledSource);
  assert.equal(heldAfterFault.pngSha256, osc.pngSha256);
  assert.equal(heldAfterFault.sample_sequence, osc.sample_sequence);
  controls[frame.feedback.step] = held;
  frame = await advance(frame);
  await capture("control-late-next", frame, controlledSource);

  await request("draft_webgpu_test_reject_next", { target: "control", stage: "after_present" });
  const stateLoss = await settle(native.socket, "draft_bind_uniform", binding);
  assert.equal(stateLoss.error.code, "draft_state_lost");
  assert.equal(stateLoss.result.restored_previous, false);
  assert.equal(stateLoss.result.publication, "presentation_indeterminate");
  const postTrace = await request("draft_webgpu_test_trace", {});
  assert.equal(postTrace.attempt_id, stateLoss.id);
  assert.equal(postTrace.overflow, false);
  assert.deepEqual(postTrace.records.map(({ owner, event }) => [owner, event]), [
    ["next", "render_complete"], ["next", "surface_copy_complete"], ["next", "present_enter"], ["next", "present_indeterminate"],
  ]);
  records.feedback.controls = { staleLease, staleRevision, controlFailure, controlTrace, stateLoss, postTrace };
  log("PASS " + h.expectedBackend + " paired Editor feedback (" + Object.keys(records.feedback.captures).length + " exact captures)");
}
