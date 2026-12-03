import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { promisify } from "node:util";
import {
  arithmeticPixel, echoPoints, echoSize, echoTime, oracleSelfTest, rgbTolerance,
  spatialFrame, spatialPixel, spatialTolerance,
} from "./feedback-echo-oracle.mjs";

const exec = promisify(execFile);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const hexDigest = /^[a-f0-9]{64}$/;

function frameFrom(scene) {
  return { revision: scene.rendered_revision, frame: scene.frame,
    activation: scene.draft_activation, feedback: scene.self_feedback, sequence: scene.draft_sample_sequence };
}

function assertStep(current, expected, native) {
  const { feedback, activation } = current;
  assert.equal(feedback.enabled, true);
  assert.equal(feedback.interface_version, 1);
  assert.equal(feedback.context_id, native.webgpu_context);
  assert.equal(feedback.commit_id, activation.commit_id);
  assert.equal(feedback.step, expected);
  assert.equal(feedback.input_step, expected - 1);
  assert.deepEqual([feedback.width, feedback.height], echoSize);
  assert.match(feedback.format, /^(?:bgra8unorm|rgba8unorm)$/);
}

function stepParams(current) {
  return { revision: current.revision, commit_id: current.activation.commit_id, step: current.feedback.step };
}

async function selectLibrary(editor, h) {
  const before = (await editor.view()).document?.id;
  const drawer = await editor.evaluate("!!document.querySelector('button[aria-controls=workspace-library][aria-expanded=false]')");
  if (drawer) await editor.click("Library", "button[aria-controls=workspace-library]");
  await editor.click("Feedback Echo", "#workspace-library button");
  const selected = await h.after(editor, "Feedback Echo Library document", view =>
    view.document?.id !== before && view.document?.source.name === "Feedback Echo" && view.document.language === "hydra-js");
  assert.equal(selected.document.source.digest, hash(selected.document.source.text));
  return selected.document.source;
}

export async function verifyFeedbackEcho(editor, host, h, mode) {
  const { authoring, output, rpc, until, records, log, newDraft, run, save, openDraft, restore } = h;
  const evidence = records.echo = { mode, inputs: {}, draws: {}, captures: {}, rejected: {} };
  let native;

  const request = async (method, params = {}) => {
    const response = await rpc(native.socket, method, params);
    assert.ok(response.ok, JSON.stringify(response.error));
    return response.result;
  };

  async function settle(method, params) {
    const response = await rpc(native.socket, method, params);
    if (!["queued", "applied"].includes(response.status)) return response;
    return until(method + " receipt", async () => {
      const final = await request("get_request", { request_id: response.id });
      return ["queued", "applied"].includes(final.status) ? null : final;
    });
  }

  async function input(label, source) {
    const file = label + ".js";
    await writeFile(resolve(output, file), source);
    evidence.inputs[label] = { file, sha256: hash(source) };
  }

  async function generated(label, view, source) {
    const emitted = view.run.attempt?.generated;
    assert.equal(view.run.attempt.sourceDigest, hash(source));
    assert.equal(emitted?.digest, hash(emitted?.source ?? ""));
    assert.match(emitted.source, /^#version 330\n#ifndef VOSC_SELF_FEEDBACK\n#error VOSC self-feedback requires a matching renderer\n#endif\nuniform sampler2D u_vosc_previous;\n/);
    assert.equal([...emitted.source.matchAll(/\buniform sampler2D u_vosc_previous\b/g)].length, 1);
    assert.equal([...emitted.source.matchAll(/\bvec4 voscPrevious\s*\(/g)].length, 1);
    assert.doesNotMatch(emitted.source, /\bu_vosc_current\b/);
    const file = label + ".frag";
    await writeFile(resolve(output, file), emitted.source);
    evidence.inputs[label].generated = { file, sha256: emitted.digest };
    return emitted;
  }

  async function verifyDirectOpenGl(label, emitted, receipt) {
    const saved = await save(editor, resolve(output, `${label}-accepted.vosc-draft`));
    const artifact = saved.accepted;
    assert.equal(artifact.hydra.version, 3, "Expected direct Triode GLSL provenance");
    assert.deepEqual(artifact.rendering, { backend: "opengl" });
    assert.equal(artifact.hydra.generatedDigest, emitted.digest);
    assert.equal(hash(Buffer.from(artifact.project.source.base64, "base64")), emitted.digest);
    assert.equal(receipt.result.scene.draft_activation.source_digest, emitted.digest);
  }

  async function accepted(label, view, digest, first = true, direct = false) {
    const receipt = view.drawnReceipt;
    assert.equal(receipt.status, "rendered");
    const { scene, self_feedback: feedback } = receipt.result;
    const current = frameFrom(scene);
    assert.equal(scene.backend, "webgpu");
    assert.equal(current.activation.source_digest, digest);
    assert.equal(current.frame, receipt.frame);
    assert.equal(current.revision, receipt.revision);
    assert.equal(view.reflected.revision, receipt.revision);
    assert.deepEqual(current.feedback, feedback);
    assertStep(current, first ? 1 : feedback.step, native);
    assert.equal(view.reflected.selfFeedback.commit_id, feedback.commit_id);
    assert.ok(view.reflected.selfFeedback.step >= feedback.step);
    for (const [nativeKey, editorKey] of [["artifact_digest", "artifactDigest"], ["compiler_identity", "compilerIdentity"]]) {
      if (direct) assert.equal(current.activation[nativeKey], undefined);
      else assert.match(current.activation[nativeKey], hexDigest);
      assert.equal(view.reflected[editorKey], current.activation[nativeKey]);
    }
    assert.deepEqual(await request("get_request", { request_id: receipt.id }), receipt);
    const draw = { receipt, editor: view.reflected };
    if (first) {
      assert.equal(current.activation.first_frame, receipt.frame);
      assert.equal(current.feedback.commit_id, receipt.id);
      assert.deepEqual(current.activation.self_feedback, feedback);
      const prepared = await request("get_request", { request_id: current.activation.token });
      assert.equal(prepared.status, "prepared");
      assert.equal(prepared.result.token, current.activation.token);
      for (const key of ["artifact_digest", "compiler_identity"]) {
        assert.equal(prepared.result[key], current.activation[key]);
      }
      const { step, input_step, commit_id, ...descriptor } = feedback;
      assert.deepEqual(prepared.result.self_feedback, descriptor);
      draw.prepare = prepared;
    }
    evidence.draws[label] = draw;
    return current;
  }

  async function runFirst(label, source, { sameContext = true, direct = false } = {}) {
    await input(label, source);
    const view = await run(editor);
    const emitted = await generated(label, view, source);
    const observed = await h.connectNative(host, editor);
    if (native && sameContext) {
      assert.deepEqual([observed.pid, observed.webgpu_context], [native.pid, native.webgpu_context]);
    }
    native = observed;
    if (!direct) return accepted(label, view, emitted.digest);
    const saved = await save(editor, resolve(output, `${label}-accepted.vosc-draft`));
    const artifact = saved.accepted;
    assert.equal(artifact.language, "wgsl");
    assert.deepEqual(artifact.rendering, { backend: "webgpu" });
    assert.equal(artifact.hydra.version, 3);
    assert.equal(artifact.hydra.glslCompanion.digest, emitted.digest);
    const wgsl = Buffer.from(artifact.project.source.base64, "base64");
    assert.equal(hash(wgsl), artifact.project.source.digest);
    assert.equal(artifact.hydra.generatedDigest, artifact.project.source.digest);
    assert.match(wgsl.toString(), /^\/\/ VOSC Hydra defaults: u_hydra_trail=/);
    assert.match(wgsl.toString(), /@fragment fn fs_main\(/);
    const file = `${label}.wgsl`;
    await writeFile(resolve(output, file), wgsl);
    evidence.inputs[label].direct = { file, sha256: artifact.project.source.digest };
    return accepted(label, view, artifact.project.source.digest, true, true);
  }

  async function png(label, encoded) {
    const bytes = Buffer.from(encoded, "base64");
    const file = label + ".png";
    const path = resolve(output, file);
    await writeFile(path, bytes);
    return { filename: basename(path), sha256: hash(bytes) };
  }

  async function comparePixels(file, label, expected, tolerance, pixels = []) {
    const points = [...echoPoints(), ...pixels.map(({ x, y }) => ({ x, y }))];
    const { stdout } = await exec("python3", ["-B", "-c", [
      "import json,sys",
      "from pathlib import Path",
      "sys.path.insert(0,sys.argv[1])",
      "from test_engine_api import png_pixels",
      "w,h,rgba=png_pixels(Path(sys.argv[2]).read_bytes(),include_alpha=True)",
      "print(json.dumps([w,h,[rgba[p['y']*w+p['x']] for p in json.loads(sys.argv[3])]]))",
    ].join("\n"), resolve(authoring, "../../scripts"), resolve(output, file.filename), JSON.stringify(points)]);
    const [width, height, rgba] = JSON.parse(stdout);
    assert.deepEqual([width, height], echoSize);
    pixels.forEach((point, i) => assert.deepEqual(point.rgba, rgba[points.length - pixels.length + i]));
    return points.map((point, index) => {
      const target = expected(point);
      const actual = rgba[index];
      actual.forEach((value, channel) => {
        assert.ok(Math.abs(value - target[channel]) <= tolerance[channel],
          label + " at " + JSON.stringify(point) + ": " + actual + " expected " + target);
      });
      return { ...point, actual, expected: target };
    });
  }

  async function capture(label, current, expected, tolerance = [rgbTolerance, rgbTolerance, rgbTolerance, 0]) {
    const params = { ...stepParams(current), sample_sequence: current.sequence };
    const readback = await request("draft_webgpu_test_frame", params);
    const { width, height, frame, revision, sample_sequence: sequence, self_feedback: feedback,
      draft_activation: activation, data_base64: encoded, pixels } = readback;
    assert.deepEqual([width, height], echoSize);
    assert.deepEqual({ revision, frame, activation, feedback, sequence }, current);
    const scene = await request("get_scene");
    assert.deepEqual(frameFrom(scene), current);
    const file = await png(label, encoded);
    const comparisons = expected ? await comparePixels(file, label, expected, tolerance, pixels) : [];
    const saved = { ...file, status: native, ...current, width, height, pixels, comparisons, tolerance };
    if (mode === "direct-held") {
      const snapshot = await until("still of held Feedback Echo", async () => {
        const result = await request("draft_snapshot", {
          lease: current.activation.lease, commit_id: current.activation.commit_id, revision: current.revision,
        });
        return result.state === "pending" ? null : result;
      });
      assert.equal(snapshot.state, "frame");
      assert.deepEqual([snapshot.lease, snapshot.commit_id, snapshot.revision, snapshot.frame, snapshot.backend],
        [current.activation.lease, current.activation.commit_id, current.revision, current.frame, "webgpu"]);
      assert.deepEqual([snapshot.width, snapshot.height], [240, 180]);
      assert.deepEqual(frameFrom(await request("get_scene")), current);
      const { data_base64: snapshotPng, ...identity } = snapshot;
      saved.snapshot = { ...identity, ...await png(label + "-still", snapshotPng) };
    }
    evidence.captures[label] = saved;
    return saved;
  }

  async function advance(label, current) {
    const result = await request("draft_webgpu_test_step", stepParams(current));
    const next = frameFrom(result.scene);
    assert.equal(next.frame, result.frame);
    assert.equal(next.revision, current.revision);
    assert.equal(next.sequence, current.sequence);
    assert.deepEqual(next.activation, current.activation);
    assert.deepEqual(next.feedback, result.self_feedback);
    assertStep(next, current.feedback.step + 1, native);
    evidence.draws[label] = result;
    return next;
  }

  async function verifyLibrary() {
    const source = await selectLibrary(editor, h);
    if (mode === "opengl") {
      await input("library", source.text);
      const view = await run(editor);
      const emitted = await generated("library", view, source.text);
      native = await h.connectNative(host, editor, "opengl");
      assert.ok(native.adapter);
      assert.ok(view.reflected.uniforms.some(row => row.name === "u_hydra_trail" && row.writable));
      const receipt = view.drawnReceipt;
      assert.equal(receipt.status, "rendered");
      const drawn = await request("get_request", { request_id: receipt.id });
      assert.deepEqual(receipt, drawn);
      await verifyDirectOpenGl("library", emitted, receipt);
      const image = await settle("capture_preview", { minimum_revision: receipt.revision });
      assert.equal(image.status, "captured");
      assert.ok(image.frame >= receipt.frame);
      const { data_base64: encoded, ...result } = image.result;
      assert.equal(result.self_feedback?.frame, image.frame);
      evidence.library = { status: native, receipt, capture: { ...image, result, ...await png("library-opengl", encoded) } };
      const name = "u_hydra_trail";
      const slot = await h.map(editor, name, 0, "OpenGL trail", 0.15, 0.85);
      for (const [amplitude, value] of [[0, 0.15], [1, 0.85]]) {
        const prior = frameFrom(await request("get_scene"));
        const { samplePort } = await editor.view();
        let lastSent = 0;
        const { next, observedValue, reflected } = await until(`OpenGL OSC amplitude ${amplitude}`, async () => {
          const scene = await request("get_scene");
          const { reflected } = await editor.view();
          const next = frameFrom(scene);
          const observedValue = Number(scene.layers[0].shader.uniforms[name]?.rendered_value);
          // The OpenGL relay publishes reflected state without the WebGPU sample receipt.
          if (next.sequence > prior.sequence && scene.draft_slots[slot] === amplitude &&
              reflected.samples?.[slot] === amplitude && Math.abs(observedValue - Math.fround(value)) < 1e-6) {
            return { next, observedValue, reflected };
          }
          if (Date.now() - lastSent >= 300) {
            await h.sendSample(samplePort, slot, amplitude);
            lastSent = Date.now();
          }
          return null;
        });
        assert.equal(next.activation.commit_id, receipt.result.scene.draft_activation.commit_id);
        assert.equal(next.activation.source_digest, emitted.digest);
        assert.ok(next.frame > prior.frame && next.feedback.step > prior.feedback.step);
        evidence.draws[`opengl-osc-${amplitude}`] = { native: next, observedValue, editor: reflected };
      }
      return;
    }

    const first = await runFirst("library", source.text, { direct: mode !== "normal" });
    const editorView = await editor.view();
    assert.ok(editorView.reflected.uniforms.some(row => row.name === "u_hydra_trail" && row.writable));
    if (mode === "normal" || mode === "direct") {
      const continued = await until("free-running Feedback Echo progression", async () => {
        const second = frameFrom(await request("get_scene"));
        return second.feedback.step > first.feedback.step + 1 && second.frame > first.frame ? second : null;
      });
      assertStep(continued, continued.feedback.step, native);
      assert.deepEqual(continued.activation, first.activation);
      assert.equal(continued.revision, first.revision);
      const observed = await request("draft_m1_status");
      assert.deepEqual([observed.pid, observed.webgpu_context], [native.pid, native.webgpu_context]);
      const denied = {};
      for (const [method, params] of [
        ["draft_webgpu_test_frame", stepParams(continued)],
        ["draft_webgpu_test_step", stepParams(continued)],
        ["draft_webgpu_test_reject_next", { stage: "late" }],
      ]) {
        const result = await rpc(native.socket, method, params);
        assert.equal(result.ok, false);
        assert.ok(["unknown_method", "wgsl_operation_unsupported"].includes(result.error.code), JSON.stringify(result));
        denied[method] = result;
      }
      evidence.library = { first, continued, status: native, denied };
      if (mode === "direct") {
        const trail = editorView.reflected.uniforms.find(row => row.name === "u_hydra_trail");
        assert.deepEqual(trail?.values, [Math.fround(0.91)]);
        const capabilities = await request("get_capabilities");
        assert.equal(capabilities.features.draft_hydra_tsl_wgsl, true);
        assert.equal(capabilities.features.draft_webgpu_translation, false);
        assert.equal(capabilities.features.draft_webgpu_hydra_self_feedback, false);
        evidence.library.features = capabilities.features;
        await editor.edit("let broken = ;\n");
        const rejected = await run(editor, "failed");
        assert.equal(rejected.drawnReceipt.id, first.activation.commit_id);
        const retained = frameFrom(await request("get_scene"));
        assert.deepEqual(retained.activation, first.activation);
        assert.ok(retained.feedback.step > continued.feedback.step);
        evidence.rejected.syntax = { run: rejected.run, retained };
      }
      return;
    }
    const initial = await capture("library-first", first);
    const next = await advance("library-next", first);
    const result = await capture("library-next", next);
    assert.notEqual(result.sha256, initial.sha256);
    assert.notDeepEqual(result.pixels, initial.pixels);
    await editor.screenshot("library-inspector");
  }

  if (mode === "opengl-held") {
    const source = await readFile(resolve(authoring, "tests/fixtures/hydra/feedback-echo-spatial.js"), "utf8");
    const label = "spatial-direct";
    await input(label, source);
    await newDraft(editor, { language: "hydra-js", button: "Hydra patch", source });
    const view = await run(editor);
    const emitted = await generated(label, view, source);
    native = await h.connectNative(host, editor, "opengl");
    assert.equal(view.drawnReceipt.status, "rendered");
    const initial = frameFrom(view.drawnReceipt.result.scene);
    await verifyDirectOpenGl(label, emitted, view.drawnReceipt);
    assert.equal(initial.feedback.step, 1);
    const trail = view.reflected.uniforms.find(row => row.name === "u_hydra_trail");
    assert.deepEqual(trail?.values.map(Math.fround), [Math.fround(0.55)]);
    evidence.oracle = { size: echoSize, fixedTime: echoTime };
    evidence.draws[label] = { receipt: view.drawnReceipt, editor: view.reflected };
    const control = resolve(dirname(native.socket), "qualify-opengl-history-step");
    async function heldOpenGl(name, step) {
      const temporary = control + ".tmp";
      await writeFile(temporary, `${step}\n`, { flag: "wx", mode: 0o600 });
      await rename(temporary, control);
      await until(`OpenGL history step ${step}`, async () => {
        const scene = frameFrom(await request("get_scene"));
        assert.deepEqual(scene.activation, initial.activation);
        assert.equal(scene.revision, initial.revision);
        return scene.feedback.step === step;
      });
      const image = await settle("capture_preview", { minimum_revision: initial.revision, max_width: echoSize[0] });
      assert.equal(image.status, "captured");
      const { width, height, self_feedback: feedback, data_base64: encoded } = image.result;
      assert.deepEqual([width, height], echoSize);
      assert.deepEqual([feedback.commit_id, feedback.frame, feedback.step], [initial.activation.commit_id, image.frame, step]);
      const history = await readFile(resolve(dirname(native.socket), `opengl-history-${step}.png`));
      const presentation = await png(`${name}-presented`, encoded);
      const file = await png(name, history.toString("base64"));
      const expected = spatialFrame(step);
      const comparisons = await comparePixels(file, name, point => spatialPixel(expected, point), Array(4).fill(spatialTolerance));
      const result = { ...file, presentation, status: native, feedback, frame: image.frame, width, height, comparisons };
      evidence.captures[name] = result;
      return result;
    }
    let active;
    for (let step = 1; step <= 4; step++) active = await heldOpenGl(`${label}-step-${step}`, step);
    await editor.edit("let broken = ;\n");
    const rejected = await run(editor, "failed");
    assert.equal(rejected.drawnReceipt.id, view.drawnReceipt.id);
    const retained = await heldOpenGl("opengl-invalid-retained", 4);
    assert.equal(retained.sha256, active.sha256);
    assert.equal(retained.presentation.sha256, active.presentation.sha256);
    assert.ok(retained.frame > active.frame);
    const next = await heldOpenGl("opengl-invalid-next", 5);
    assert.ok(next.frame > retained.frame);
    evidence.rejected.syntax = { run: rejected.run, retained, next };
    log("PASS Triode GLSL Feedback Echo fixed-clock captures and rollback on " + native.backend + " " + native.adapter);
    return;
  }

  if (mode === "direct-held") {
    const source = await readFile(resolve(authoring, "tests/fixtures/hydra/feedback-echo-spatial.js"), "utf8");
    const label = "spatial-direct";
    const fixture = { language: "hydra-js", button: "Hydra patch", path: resolve(output, `${label}-accepted.vosc-draft`), source };
    await newDraft(editor, fixture);
    let active = await runFirst(label, source, { direct: true });
    const capabilities = await request("get_capabilities");
    assert.equal(capabilities.features.draft_hydra_tsl_wgsl, true);
    assert.equal(capabilities.features.draft_webgpu_translation, false);
    assert.equal(active.activation.fixed_time, echoTime);
    assert.deepEqual((await editor.view()).reflected.uniforms.find(row => row.name === "u_hydra_trail")?.values,
      [Math.fround(0.55)]);
    evidence.oracle = { size: echoSize, fixedTime: echoTime, spatialTolerance, mutants: oracleSelfTest() };
    const controls = [];
    const spatialCapture = (label, frame) => {
      const expected = spatialFrame(frame.feedback.step, undefined, controls);
      return capture(label, frame, point => spatialPixel(expected, point), Array(4).fill(spatialTolerance));
    };
    let observed;
    for (let step = 1; step <= 4; step++) {
      if (step > 1) active = await advance(`spatial-direct-step-${step}`, active);
      observed = await spatialCapture(`spatial-direct-step-${step}`, active);
    }
    await editor.edit(source.replace("osc(80", "osc(71"));
    await request("draft_webgpu_test_reject_next", { stage: "late" });
    const failed = await run(editor, "failed");
    assert.equal(failed.drawnReceipt.id, active.activation.commit_id);
    const retained = await spatialCapture("direct-late-retained", active);
    assert.equal(retained.sha256, observed.sha256);
    evidence.rejected.late = await request("draft_webgpu_test_trace");
    assert.equal(evidence.rejected.late.retained_commit_id, active.activation.commit_id);
    active = await advance("direct-late-next", active);
    await spatialCapture("direct-late-next", active);

    fixture.saved = await save(editor, fixture.path);
    assert.equal(fixture.saved.source.digest, hash(source.replace("osc(80", "osc(71")));
    assert.equal(fixture.saved.accepted.hydra.patch.digest, hash(source));
    assert.equal((await openDraft(editor, fixture)).previewReady, false);
    const restored = await restore(editor, fixture);
    active = await accepted("direct-reset", restored, fixture.saved.accepted.project.source.digest, true, true);
    await spatialCapture("direct-reset", active);
    const name = "u_hydra_trail";
    const record = async (label, view, stepDelta, value) => {
      const next = await accepted(label, view, active.activation.source_digest, false, true);
      assert.equal(next.feedback.step, active.feedback.step + stepDelta);
      assert.equal(next.activation.commit_id, active.activation.commit_id);
      controls[next.feedback.step - 1] = value;
      active = next;
      await spatialCapture(label, active);
    };
    await record("direct-fixed", await h.applyFixed(editor, name, 0, 0.43), 1, 0.43);
    const slot = await h.map(editor, name, 0, "direct trail", 0.15, 0.85);
    const mapped = await editor.view();
    controls[active.feedback.step] = 0.43;
    await record("direct-osc-map", mapped, 2, 0.15 + 0.7 * mapped.reflected.samples[slot]);
    for (const [amplitude, value] of [[0, 0.15], [1, 0.85]]) {
      await record(`direct-osc-${amplitude}`, await h.sample(editor, { slot }, amplitude, value, name), 1, value);
    }
    log("PASS direct Feedback Echo spatial oracle, rollback, restore and OSC on " + native.backend + " " + native.adapter);
    return;
  }

  if (mode === "normal") {
    const seed = { language: "wgsl", button: "WGSL fragment", path: resolve(output, "live.vosc-draft"),
      source: "@fragment fn fs_main() -> @location(0) vec4f { return vec4f(0.25, 0.5, 0.75, 1.0); }\n" };
    await newDraft(editor, seed);
    const seeded = await run(editor);
    const active = await h.connectNative(host, editor);
    await save(editor, seed.path);
    evidence.live = { status: active, receipt: seeded.drawnReceipt };
    const fixture = { language: "hydra-js", button: "Hydra patch", path: resolve(output, "ordinary.vosc-draft"),
      source: "osc(1, 0, 0).out();\n" };
    await newDraft(editor, fixture);
    const view = await run(editor);
    native = await h.connectNative(host, editor);
    assert.deepEqual([native.pid, native.socket, native.webgpu_context], [active.pid, active.socket, active.webgpu_context]);
    const scene = view.drawnReceipt.result.scene;
    assert.equal(scene.backend, "webgpu");
    assert.match(scene.draft_activation.artifact_digest, hexDigest);
    assert.equal((await request("get_capabilities")).features.draft_hydra_tsl_wgsl, undefined);
    fixture.saved = await save(editor, fixture.path);
    assert.equal(fixture.saved.accepted.hydra.version, 2);
    evidence.ordinary = { status: native, receipt: view.drawnReceipt };
  }

  if (mode === "older-opengl") {
    const seed = { language: "glsl", button: "GLSL fragment", path: resolve(output, "live.vosc-draft"),
      source: "#version 410\nout vec4 color;\nvoid main() { color = vec4(0.25, 0.5, 0.75, 1.0); }\n" };
    await newDraft(editor, seed);
    const seeded = await run(editor);
    const openGl = await h.connectNative(host, editor, "opengl");
    const old = await rpc(openGl.socket, "get_capabilities");
    assert.ok(old.ok);
    const { features } = old.result;
    assert.equal(features.draft_webgpu_auto, true);
    assert.equal(features.draft_webgpu_translation, true);
    assert.notEqual(features.draft_hydra_tsl_wgsl, true);
    assert.equal(seeded.drawnReceipt.result.scene.backend, "opengl");
    const source = await selectLibrary(editor, h);
    const active = await runFirst("older-opengl-echo", source.text);
    assert.deepEqual([native.pid, native.socket], [openGl.pid, openGl.socket]);
    assert.match(active.activation.artifact_digest, hexDigest);
    assert.match(active.activation.compiler_identity, hexDigest);
    evidence.live = { status: openGl, features, receipt: seeded.drawnReceipt };
    log("PASS older OpenGL child translated Feedback Echo on " + native.backend + " " + native.adapter);
    return;
  }

  if (mode !== "held") {
    await verifyLibrary();
    log("PASS Feedback Echo Library " + native.backend + " " + native.adapter);
    return;
  }

  evidence.oracle = { size: echoSize, fixedTime: echoTime, rgbTolerance, spatialTolerance, mutants: oracleSelfTest() };
  const fixtureDirectory = resolve(authoring, "tests/fixtures/hydra");
  const source = await readFile(resolve(fixtureDirectory, "feedback-echo-arithmetic.js"), "utf8");
  const fixture = { language: "hydra-js", button: "Hydra patch", path: resolve(output, "arithmetic.vosc-draft"), source };

  function arithmeticCapture(label, frame, controls = [], green = 31) {
    return capture(label, frame, () => arithmeticPixel(frame.feedback.step, controls, 0, green));
  }

  log("Feedback Echo arithmetic Run and completed-frame recurrence");
  await newDraft(editor, fixture);
  let current = await runFirst("initial", source);
  assert.equal(current.activation.fixed_time, echoTime);
  let baseline = await arithmeticCapture("initial", current);
  for (let step = 2; step <= 3; step++) {
    current = await advance("arithmetic-step-" + step, current);
    baseline = await arithmeticCapture("arithmetic-step-" + step, current);
  }

  const invalid = source.replace("return vec4(", "return vec3(");
  assert.notEqual(invalid, source);
  await input("invalid", invalid);
  await editor.edit(invalid);
  const rejected = await run(editor, "failed");
  assert.equal(rejected.drawnReceipt.id, current.activation.commit_id);
  assert.equal(rejected.reflected.revision, current.revision);
  const invalidGlsl = await generated("invalid", rejected, invalid);
  // Replay the same generated input on the private socket to retain the precise compiler rejection code.
  const invalidReceipt = await settle("draft_prepare", {
    source_base64: Buffer.from(invalidGlsl.source).toString("base64"), source_digest: invalidGlsl.digest,
    lease: current.activation.lease, token: randomUUID(), revision: current.revision, slots: {}, bindings: {},
    backend: "auto", translation_profile: "hydra-self-feedback-v1",
  });
  assert.equal(invalidReceipt.error.code, "shader_failed");
  const retained = await arithmeticCapture("invalid-retained", current);
  assert.equal(retained.sha256, baseline.sha256);
  evidence.rejected.invalid = { run: rejected.run, nativeReplay: invalidReceipt, priorPng: baseline.sha256 };
  current = await advance("invalid-next", current);
  baseline = await arithmeticCapture("invalid-next", current);

  log("Feedback Echo late rejection retains history through the following draw");
  const sentinelGreen = 201;
  const sentinel = source.replace("31.0", sentinelGreen + ".0");
  assert.notDeepEqual(arithmeticPixel(1, [], 0, sentinelGreen), arithmeticPixel(current.feedback.step));
  await input("late-candidate", sentinel);
  await editor.edit(sentinel);
  await request("draft_webgpu_test_reject_next", { stage: "late" });
  const failed = await run(editor, "failed");
  const candidate = await generated("late-candidate", failed, sentinel);
  assert.equal(failed.drawnReceipt.id, current.activation.commit_id);
  assert.equal(failed.reflected.revision, current.revision);
  const trace = await request("draft_webgpu_test_trace");
  assert.equal(trace.overflow, false);
  assert.equal(trace.source_digest, candidate.digest);
  assert.equal(trace.retained_commit_id, current.activation.commit_id);
  assert.equal(trace.retained_step, current.feedback.step);
  assert.deepEqual(trace.records.map(({ owner, event }) => [owner, event]), [
    ["candidate", "render_complete"], ["candidate", "surface_copy_complete"], ["candidate", "injected_late"],
    ["retained", "surface_copy_complete"], ["retained", "present_enter"], ["retained", "present_accepted"], ["retained", "restored"],
  ]);
  const lateReceipt = await request("get_request", { request_id: trace.attempt_id });
  assert.equal(lateReceipt.error.code, "draft_rolled_back");
  assert.equal(lateReceipt.result.restored_previous, true);
  assert.deepEqual(lateReceipt.result.self_feedback, current.feedback);
  const lateRetained = await arithmeticCapture("late-retained", current);
  assert.equal(lateRetained.sha256, baseline.sha256);
  evidence.rejected.late = { trace, receipt: lateReceipt, priorPng: baseline.sha256 };
  current = await advance("late-next", current);
  await arithmeticCapture("late-next", current);

  log("Feedback Echo resets on unchanged and edited Run");
  const initialCommit = current.activation.commit_id;
  await editor.edit(source);
  current = await runFirst("rerun-same", source);
  assert.notEqual(current.activation.commit_id, initialCommit);
  await arithmeticCapture("rerun-same", current);
  current = await advance("rerun-same-next", current);
  await arithmeticCapture("rerun-same-next", current);

  const editedGreen = 59;
  const edited = source.replace("31.0", editedGreen + ".0");
  const priorCommit = current.activation.commit_id;
  await editor.edit(edited);
  current = await runFirst("rerun-edited", edited);
  assert.notEqual(current.activation.commit_id, priorCommit);
  await arithmeticCapture("rerun-edited", current, [], editedGreen);
  current = await advance("rerun-edited-next", current);
  await arithmeticCapture("rerun-edited-next", current, [], editedGreen);

  log("Feedback Echo Restore binds the accepted artifact behind a rejected working edit");
  const badWorking = edited.replace("return vec4(", "return vec3(");
  await input("bad-working", badWorking);
  await editor.edit(badWorking);
  await run(editor, "failed");
  fixture.saved = await save(editor, fixture.path);
  assert.equal(fixture.saved.source.digest, hash(badWorking));
  assert.equal(fixture.saved.accepted.hydra.patch.digest, hash(edited));
  assert.equal(fixture.saved.accepted.project.source.digest, current.activation.source_digest);
  assert.equal(fixture.saved.accepted.rendering.artifactDigest, current.activation.artifact_digest);
  assert.equal(fixture.saved.accepted.rendering.compilerIdentity, current.activation.compiler_identity);
  assert.equal((await openDraft(editor, fixture)).previewReady, false);
  const restored = await restore(editor, fixture);
  const restoreCommit = current.activation.commit_id;
  const restoredNative = await h.connectNative(host, editor);
  assert.deepEqual([restoredNative.pid, restoredNative.webgpu_context], [native.pid, native.webgpu_context]);
  current = await accepted("restored", restored, fixture.saved.accepted.project.source.digest);
  assert.notEqual(current.activation.commit_id, restoreCommit);
  const restoredImage = await arithmeticCapture("restored", current, [], editedGreen);

  const corrupted = structuredClone(fixture.saved);
  // Older saves held the activation digest without the exact translated text.
  delete corrupted.accepted.translatedWgsl;
  corrupted.accepted.rendering.artifactDigest = "0".repeat(64);
  const mismatch = { ...fixture, path: resolve(output, "arithmetic-corrupt.vosc-draft"), saved: corrupted };
  await writeFile(mismatch.path, JSON.stringify(corrupted) + "\n");
  await openDraft(editor, mismatch);
  await editor.click("Restore preview");
  const mismatchView = await h.after(editor, "mismatched artifact Restore rejection", view => view.run.phase === "failed");
  assert.match(mismatchView.run.message, /artifact could not be reproduced/i);
  const mismatchImage = await arithmeticCapture("mismatch-retained", current, [], editedGreen);
  assert.equal(mismatchImage.sha256, restoredImage.sha256);
  evidence.rejected.restore = { run: mismatchView.run, priorPng: restoredImage.sha256, claimedDigest: corrupted.accepted.rendering.artifactDigest };

  log("Feedback Echo cold Restore on a fresh renderer");
  const retiredPid = native.pid;
  const status = await request("draft_m1_status");
  assert.equal(status.pid, retiredPid);
  assert.equal(status.webgpu_context, native.webgpu_context);
  // connectNative proved this is the child of the disposable Render Host.
  process.kill(retiredPid, "SIGTERM");
  await until("retired Feedback Echo renderer", () => {
    try { process.kill(retiredPid, 0); }
    catch (error) {
      if (error.code !== "ESRCH") throw error;
      return true;
    }
    return false;
  });
  editor = await h.restartEditor();
  assert.equal((await openDraft(editor, fixture)).previewReady, false);
  const coldView = await restore(editor, fixture);
  native = await h.connectNative(host, editor);
  assert.notEqual(native.pid, retiredPid);
  evidence.coldRestore = { retiredPid, restartedPid: native.pid };
  const warmCommit = current.activation.commit_id;
  current = await accepted("restored-cold", coldView, fixture.saved.accepted.project.source.digest);
  assert.notEqual(current.activation.commit_id, warmCommit);
  await arithmeticCapture("restored-cold", current, [], editedGreen);

  log("Feedback Echo Inspector and OSC control receipts");
  await newDraft(editor, fixture);
  current = await runFirst("controls-initial", source);
  await arithmeticCapture("controls-initial", current);
  const name = "u_hydra_red";
  const controls = [];
  async function controlFrame(label, view, stepDelta, value) {
    const next = await accepted(label, view, current.activation.source_digest, false);
    assert.equal(next.feedback.step, current.feedback.step + stepDelta);
    assert.equal(next.activation.commit_id, current.activation.commit_id);
    assert.deepEqual(view.reflected.selfFeedback, next.feedback);
    controls[next.feedback.step - 1] = value;
    current = next;
    return arithmeticCapture(label, current, controls);
  }
  await controlFrame("inspector-fixed", await h.applyFixed(editor, name, 0, 0.25), 1, 0.25);
  const slot = await h.map(editor, name, 0, "echo red mix", 0, 1);
  const mapped = await editor.view();
  controls[current.feedback.step] = 0.25; // Slot configuration itself also publishes a completed frame.
  await controlFrame("inspector-range", mapped, 2, mapped.reflected.samples[slot]);
  const sampled = await h.sample(editor, { slot }, 0.75, 0.75, name);
  const sample = await controlFrame("osc-sample", sampled, 1, 0.75);
  assert.equal(sample.sequence, sampled.drawnReceipt.result.sequence);
  assert.ok(sample.sequence > 0);
  current = await advance("osc-next", current);
  controls[current.feedback.step - 1] = 0.75;
  await arithmeticCapture("osc-next", current, controls);

  log("Feedback Echo spatial oracle checks rotated, filtered and clamped history");
  const spatialSource = await readFile(resolve(fixtureDirectory, "feedback-echo-spatial.js"), "utf8");
  await newDraft(editor, { ...fixture, source: spatialSource });
  current = await runFirst("spatial", spatialSource, { direct: true });
  for (let step = 1; step <= 3; step++) {
    if (step > 1) current = await advance("spatial-step-" + step, current);
    const expected = spatialFrame(step);
    await capture("spatial-step-" + step, current, point => spatialPixel(expected, point), Array(4).fill(spatialTolerance));
  }

  log("Feedback Echo built-in Library patch");
  // The spatial source is dirty. Save it here so selecting another Library item opens directly.
  await save(editor, resolve(output, "spatial-accepted.vosc-draft"));
  await verifyLibrary();
  log("PASS Feedback Echo held journey " + native.backend + " " + native.adapter);
}
