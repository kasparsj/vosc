import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Draft } from "../draft";
import { NativeRenderer } from "../native-renderer";
import { previewFrameLimit } from "../transport";

const rendererEpoch = "d5ee0aaa-5a50-4fdc-9dc9-e5d15fed7044";
const fixture = `
const fs = require("node:fs");
const net = require("node:net");
const receipts = new Map();
const calls = [];
const operations = ["configure_layers", "publish_shader", "get_scene", "get_request",
  "draft_prepare", "draft_commit", "draft_cancel", "draft_fence",
  "draft_sample", "draft_callback", "draft_configure_slot", "draft_bind_uniform", "draft_snapshot", "draft_frame_next"];
const preview = process.argv.includes("--draft-preview");
const socket = process.env.VOSC_CONTROL_SOCKET;
if (process.env.DISPLAY === "ignore-sigterm") process.on("SIGTERM", () => {});
const server = net.createServer(connection => {
  connection.on("error", () => {});
  let buffered = "";
  connection.on("data", chunk => {
    buffered += chunk;
    const end = buffered.indexOf("\\n");
    if (end === -1) return;
    const { id, method, params } = JSON.parse(buffered.slice(0, end));
    calls.push({ id, method, params });
    const reply = body => connection.end(JSON.stringify({ id, ok: true, ...body }) + "\\n");
    const drawn = value => ({ id: value, ok: true, status: "rendered", revision: 2, frame: 6 });
    switch (method) {
      case "get_capabilities":
        reply({ result: { version: 1, transport: "unix-ndjson", operations:
          process.env.DISPLAY === "missing-live" ? operations.filter(operation => operation !== "draft_frame_next") :
          process.env.DISPLAY === "missing-snapshot" ? operations.filter(operation => operation !== "draft_snapshot") :
          process.env.DISPLAY === "missing-callback" ? operations.filter(operation => operation !== "draft_callback") : operations,
          ...(translatorOnly ? { features: { draft_wgsl: true, draft_webgpu_auto: true,
            draft_webgpu_translation: true, draft_webgpu_hydra_self_feedback: true } } : {}) } });
        break;
      case "get_scene":
        reply({ result: { revision: 2, backend: "opengl" } });
        break;
      case "draft_prepare":
        if (!translatorOnly || params.language !== undefined || params.backend !== "auto" ||
            params.shader_profile !== undefined || params.translation_profile !== "hydra-self-feedback-v1") {
          reply({ ok: false, error: { code: "fixture_unexpected", message: "Expected older translated GLSL" } });
          break;
        }
        reply({ status: "prepared", result: { token: id, bindings: {}, conflicts: [], backend: "webgpu",
          artifact_digest: "a".repeat(64), compiler_identity: "b".repeat(64),
          self_feedback: { enabled: true, interface_version: 1, context_id: 1,
            width: 640, height: 480, format: "rgba8unorm" } } });
        break;
      case "configure_layers":
      case "draft_commit":
        receipts.set(id, { ...drawn(id), status: "queued" });
        reply({ status: "queued" });
        break;
      case "draft_lost_reply":
        receipts.set(id, drawn(id));
        connection.destroy();
        break;
      case "get_request": {
        const receipt = receipts.get(params.request_id);
        if (receipt?.status === "queued") {
          receipt.status = "rolling_back";
          reply({ result: receipt });
        } else if (receipt) {
          reply({ result: drawn(receipt.id) });
        } else {
          reply({ ok: false, error: { code: "request_not_found", message: "receipt unknown or evicted" } });
        }
        break;
      }
      case "describe":
        reply({ result: {
          preview, pid: process.pid, root: process.cwd(), args: process.argv.slice(2),
          osc: process.env.VOSC_OSC_PORT ?? null, preload: process.env.LD_PRELOAD ?? null,
          library: process.env.LD_LIBRARY_PATH, shaderTools: process.env.VOSC_DRAFT_SHADER_TOOLS,
          testTime: process.env.VOSC_DRAFT_WEBGPU_TEST_TIME ?? null,
          testHold: process.env.VOSC_DRAFT_WEBGPU_TEST_HOLD ?? null,
          epoch: process.env.VOSC_DRAFT_RENDERER_EPOCH ?? null, calls,
        } });
        break;
      case "wrong-id":
        reply({ id: "wrong", result: {} });
        break;
      case "native-error":
        reply({ ok: false, error: { code: "draft_rolled_back", message: "retained",
          diagnostics: Array.from({ length: 20 }, () => ({ line: 1 })) } });
        break;
      case "too-big":
        connection.end(" ".repeat(1024 * 1024 + 1) + "\\n");
        break;
      case "stall":
        break;
      case "quit":
        process.exit(0);
        break;
    }
  });
});
server.listen(socket, () => fs.chmodSync(socket, 0o600));
`;

async function installation(translatorOnly = false) {
  const root = await mkdtemp(join(tmpdir(), "vosc-native-fixture-"));
  const renderer = join(root, "renderer");
  await mkdir(renderer);
  const executable = join(renderer, "vosc");
  await writeFile(executable, `#!${process.execPath}\nconst translatorOnly = ${translatorOnly};\n${fixture}`);
  await chmod(executable, 0o700);
  for (const asset of [
    "shaders/passthru.vert",
    "shaders/include/of_default_uniforms.glsl",
    "shaders/include/of_default_vertex_in_attributes.glsl",
  ]) {
    const path = join(renderer, "data", asset);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, asset);
  }
  return root;
}

test("Linux host exposes an older OpenGL child's real capabilities and forwards automatic Hydra translation", async () => {
  const installDirectory = await installation(true);
  const target = "old-private-renderer";
  const draft = new Draft(target, installDirectory);
  const request = (method: string, id: string, params = {}, state?: Record<string, unknown>) => ({
    id, method, params, target, version: 1, epoch: state?.epoch as string, revision: state?.revision as number,
  });
  const source = (text: string) => ({ source: Buffer.from(text).toString("base64"),
    sha256: createHash("sha256").update(text).digest("hex") });
  const identity = { lease: "d5ee0aaa-5a50-4fdc-9dc9-e5d15fed7044", documentId: "ef0a9cc5-5cd9-4725-9c96-682f370b74b3",
    generation: 0, editSequence: 0, runSequence: 1, slots: [], bindings: {} };
  try {
    const cold = await draft.execute(request("reflect", "cold"));
    assert.equal(cold.hydraTslWgsl, true);
    await assert.rejects(draft.execute(request("run.prepare", "probe", { ...identity,
      ...source("@fragment fn fs_main() -> @location(0) vec4f { return vec4f(1.0); }"),
      language: "wgsl", shaderProfile: "hydra-tsl-wgsl-v1" }, cold)),
    { code: "hydra_tsl_unavailable" });
    const active = await draft.execute(request("reflect", "older"));
    assert.equal(active.backend, "opengl");
    assert.equal(active.hydraTslWgsl, false);
    assert.equal(active.webgpuAuto, true);
    assert.equal(active.webgpuTranslation, true);
    assert.equal(active.hydraSelfFeedback, true);
    const prepared = await draft.execute(request("run.prepare", "translated", { ...identity,
      ...source("#version 330\nout vec4 color; void main(){ color = vec4(1); }\n"),
      backend: "auto", translationProfile: "hydra-self-feedback-v1" }, active));
    assert.equal(prepared.backend, "webgpu");
    assert.equal(prepared.artifactDigest, "a".repeat(64));
  } finally {
    await draft.reset();
    await rm(installDirectory, { recursive: true, force: true });
  }
});

test("private native startup, exact receipt recovery and owned cleanup", async () => {
  const installDirectory = await installation();
  const priorPort = process.env.VOSC_OSC_PORT;
  process.env.VOSC_OSC_PORT = "1337";
  const priorTools = process.env.VOSC_DRAFT_SHADER_TOOLS;
  process.env.VOSC_DRAFT_SHADER_TOOLS = "/untrusted/tools";
  const priorTestTime = process.env.VOSC_DRAFT_WEBGPU_TEST_TIME;
  process.env.VOSC_DRAFT_WEBGPU_TEST_TIME = "0.25";
  const priorTestHold = process.env.VOSC_DRAFT_WEBGPU_TEST_HOLD;
  process.env.VOSC_DRAFT_WEBGPU_TEST_HOLD = "1";
  const priorEpoch = process.env.VOSC_DRAFT_RENDERER_EPOCH;
  process.env.VOSC_DRAFT_RENDERER_EPOCH = "untrusted";
  let renderer: NativeRenderer | undefined;
  let runtime: string | undefined;
  try {
    renderer = await NativeRenderer.start({ installDirectory, validation: false, rendererEpoch });
    const state = await renderer.query("describe");
    runtime = String(state.root);
    assert.equal((await stat(runtime)).mode & 0o777, 0o700);
    assert.equal((await stat(join(runtime, "control.sock"))).mode & 0o777, 0o600);
    assert.equal((await stat(join(runtime, "renderer.log"))).mode & 0o777, 0o600);
    assert.ok(Array.isArray(state.args));
    assert.equal(await realpath(state.args[1]), join(runtime, "data"));
    assert.deepEqual(state.args, ["--draft-data-root", state.args[1], "--size", "640x480",
      "--fps", "30", "--draft-preview"]);
    assert.equal(state.preload, null);
    assert.equal(state.osc, null);
    assert.equal(state.library, join(installDirectory, "runtime-libs"));
    assert.equal(state.shaderTools, join(installDirectory, "renderer", "webgpu-tools"));
    assert.equal(state.testTime, "0.25");
    assert.equal(state.testHold, "1");
    assert.equal(state.epoch, rendererEpoch);
    const receipt = await renderer.mutate("draft_commit", {}, "exact");
    assert.equal(receipt.id, "exact");
    assert.equal(receipt.status, "rendered");
    await assert.rejects(renderer.mutate("draft_lost_reply", {}, "lost"), { code: "renderer_transport" });
    const recovered = await renderer.recover("lost", "rendered");
    assert.equal(recovered.id, "lost");
    const after = await renderer.query("describe");
    assert.ok(Array.isArray(after.calls));
    assert.equal(after.calls.filter(call => call.method === "draft_lost_reply").length, 1);
    assert.equal(after.calls.filter(call => call.method === "get_request" && call.params.request_id === "lost").length, 1);
    await Promise.all([renderer.stop(), renderer.stop()]);
    assert.equal(renderer.running, false);
    await assert.rejects(stat(runtime), { code: "ENOENT" });
  } finally {
    if (priorPort === undefined) delete process.env.VOSC_OSC_PORT;
    else process.env.VOSC_OSC_PORT = priorPort;
    if (priorTools === undefined) delete process.env.VOSC_DRAFT_SHADER_TOOLS;
    else process.env.VOSC_DRAFT_SHADER_TOOLS = priorTools;
    if (priorTestTime === undefined) delete process.env.VOSC_DRAFT_WEBGPU_TEST_TIME;
    else process.env.VOSC_DRAFT_WEBGPU_TEST_TIME = priorTestTime;
    if (priorTestHold === undefined) delete process.env.VOSC_DRAFT_WEBGPU_TEST_HOLD;
    else process.env.VOSC_DRAFT_WEBGPU_TEST_HOLD = priorTestHold;
    if (priorEpoch === undefined) delete process.env.VOSC_DRAFT_RENDERER_EPOCH;
    else process.env.VOSC_DRAFT_RENDERER_EPOCH = priorEpoch;
    await renderer?.stop();
    await rm(installDirectory, { recursive: true, force: true });
  }
});

test("validator mode, response budget, exact correlation and child exit notification", async () => {
  const installDirectory = await installation();
  let renderer: NativeRenderer | undefined;
  try {
    let notified: (value: NativeRenderer) => void = () => {};
    const dead = new Promise<NativeRenderer>(resolve => { notified = resolve; });
    renderer = await NativeRenderer.start({ installDirectory, validation: true, onExit: notified });
    const state = await renderer.query("describe");
    assert.equal(state.preview, false);
    assert.equal(state.epoch, null);
    assert.ok(Array.isArray(state.args) && state.args.includes("160x120"));
    await assert.rejects(renderer.query("wrong-id"), { code: "renderer_protocol" });
    await assert.rejects(renderer.query("native-error"), error => {
      assert.ok(error instanceof Error && "code" in error && error.code === "draft_rolled_back");
      assert.ok("diagnostics" in error && Array.isArray(error.diagnostics) && error.diagnostics.length === 12);
      return true;
    });
    await assert.rejects(renderer.query("too-big"), { code: "renderer_transport" });
    await assert.rejects(renderer.query("stall", {}, performance.now() + 40), { code: "renderer_timeout" });
    await assert.rejects(renderer.query("quit"), { code: "renderer_transport" });
    assert.equal(await dead, renderer);
    assert.equal(renderer.running, false);
  } finally {
    await renderer?.stop();
    await rm(installDirectory, { recursive: true, force: true });
  }
});

test("startup rejects incompatible capabilities and a confirmed cleanup permits retry", async () => {
  const installDirectory = await installation();
  const priorDisplay = process.env.DISPLAY;
  process.env.DISPLAY = "missing-callback";
  let renderer: NativeRenderer | undefined;
  try {
    await assert.rejects(NativeRenderer.start({ installDirectory, validation: false, rendererEpoch }), { code: "renderer_capabilities" });
    process.env.DISPLAY = "missing-snapshot";
    await assert.rejects(NativeRenderer.start({ installDirectory, validation: false, rendererEpoch }), { code: "renderer_capabilities" });
    process.env.DISPLAY = "missing-live";
    await assert.rejects(NativeRenderer.start({ installDirectory, validation: false, rendererEpoch }), { code: "renderer_capabilities" });
    process.env.DISPLAY = ":retry";
    renderer = await NativeRenderer.start({ installDirectory, validation: false, rendererEpoch });
    assert.equal((await renderer.query("describe")).preview, true);
  } finally {
    if (priorDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = priorDisplay;
    await renderer?.stop();
    await rm(installDirectory, { recursive: true, force: true });
  }
});

test("live frame reads only bounded regular files after atomic publication", async () => {
  const installDirectory = await installation();
  let renderer: NativeRenderer | undefined;
  try {
    renderer = await NativeRenderer.start({ installDirectory, validation: false, rendererEpoch });
    const root = String((await renderer.query("describe")).root);
    const credit = "3a394b34-566d-4c79-b7fe-ed573f4684e1";
    const path = join(root, "preview-" + credit + ".json");
    const staging = join(root, "preview-staging");
    const receipt = { state: "omitted", credit };
    const reader = renderer.waitLiveFrame(credit, performance.now() + 500, () => true);
    await writeFile(staging, JSON.stringify(receipt), { mode: 0o600 });
    await rename(staging, path);
    assert.deepEqual(await reader, receipt);
    await assert.rejects(stat(path), { code: "ENOENT" });

    await writeFile(path, " ".repeat(previewFrameLimit + 1), { mode: 0o600 });
    await assert.rejects(renderer.waitLiveFrame(credit, performance.now() + 500, () => true), { code: "frame_omitted" });
    await assert.rejects(stat(path), { code: "ENOENT" });

    await writeFile(staging, JSON.stringify(receipt), { mode: 0o600 });
    await symlink(staging, path);
    await assert.rejects(renderer.waitLiveFrame(credit, performance.now() + 500, () => true), { code: "renderer_protocol" });
    assert.equal(await readFile(staging, "utf8"), JSON.stringify(receipt));
    await unlink(path);

    await assert.rejects(renderer.waitLiveFrame(credit, performance.now() + 10, () => true), { code: "renderer_timeout" });
    await assert.rejects(renderer.waitLiveFrame(credit, performance.now() + 500, () => false), { code: "stale_frame" });
  } finally {
    await renderer?.stop();
    await rm(installDirectory, { recursive: true, force: true });
  }
});

test("cleanup reaps a renderer that ignores SIGTERM", async () => {
  const installDirectory = await installation();
  const priorDisplay = process.env.DISPLAY;
  process.env.DISPLAY = "ignore-sigterm";
  let renderer: NativeRenderer | undefined;
  try {
    renderer = await NativeRenderer.start({ installDirectory, validation: true });
    const { root, pid } = await renderer.query("describe");
    await renderer.stop();
    assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" });
    await assert.rejects(stat(String(root)), { code: "ENOENT" });
  } finally {
    if (priorDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = priorDisplay;
    await renderer?.stop();
    await rm(installDirectory, { recursive: true, force: true });
  }
});
