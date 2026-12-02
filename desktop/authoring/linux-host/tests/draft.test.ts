import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Draft } from "../draft";
import { NativeCleanupError, NativeRenderer, type NativeObject } from "../native-renderer";
import { WireError, type WireRequest } from "../transport";

const target = "test-renderer";
const lease = "d5ee0aaa-5a50-4fdc-9dc9-e5d15fed7044";
const documentId = "ef0a9cc5-5cd9-4725-9c96-682f370b74b3";
const slot = { id: "sTest", label: "Test", default: 0.25 };
const source = Buffer.from("#version 330\nout vec4 color; void main(){ color = vec4(1); }\n");
const intent = {
  source: source.toString("base64"),
  sha256: createHash("sha256").update(source).digest("hex"),
  lease, documentId, generation: 0, editSequence: 0, runSequence: 1,
  slots: [slot], bindings: {},
};

function request(method: string, state: NativeObject = {}, params: NativeObject = {}, id = method.replace(".", "-")): WireRequest {
  return { version: 1, target, method, id, params, epoch: state.epoch as string,
    revision: state.revision as number };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function nativeScene(revision: number, frame: number, gain: number, sample = slot.default) {
  return {
    revision, rendered_revision: revision, external_epoch: 0, frame,
    draft_slots: { [slot.id]: sample }, draft_activation: { lease },
    layers: [{ shader: { loaded: true, program: 1, uniforms: {
      gain: { gl_type: 0x1406, writable: true, rendered_value: JSON.stringify(gain) },
    } } }],
  };
}

test("snapshot polls a matching accepted native frame and discards malformed or retired pixels", async t => {
  const draft = new Draft(target, "/unused");
  const cold = await draft.execute(request("health"));
  const commitID = "snapshot-commit";
  const credit = "3a394b34-566d-4c79-b7fe-ed573f4684e1";
  const dataBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDNsAAAAASUVORK5CYII=";
  const body: NativeObject = {
    state: "frame", epoch: cold.epoch, lease, commit_id: commitID, backend: "opengl",
    revision: 3, frame: 17, width: 1, height: 1, format: "png", data_base64: dataBase64,
  };
  let captures = 0;
  let capture = async () => ++captures === 1 ? { state: "pending" } : body;
  let liveDeadline = 0;
  let frameStatus = async (): Promise<NativeObject> => ({ state: "delivery_failed", credit });
  const methods: string[] = [];
  t.mock.method(NativeRenderer, "start", async options => {
    assert.equal(options.rendererEpoch, cold.epoch);
    return {
      running: true,
      stop: async () => {},
      async query(method: string, params: NativeObject, until: number) {
        methods.push(method);
        if (method === "get_scene") return { ...nativeScene(2, 8, 0), backend: "opengl" };
        assert.ok(["draft_snapshot", "draft_frame_next", "draft_frame_status"].includes(method));
        assert.deepEqual(params, { lease, commit_id: commitID, revision: 3,
          ...(method === "draft_snapshot" ? {} : { credit }),
        });
        if (method === "draft_frame_next") {
          liveDeadline = until;
          return { state: "pending" };
        }
        if (method === "draft_frame_status") {
          assert.equal(until, liveDeadline + 50, "One probe may use only the fixed deadline extension");
          return frameStatus();
        }
        return capture();
      },
      async waitLiveFrame(id: string) {
        assert.equal(id, credit);
        methods.push("sidecar");
        return capture();
      },
      async mutate(method: string, params: NativeObject, id: string) {
        methods.push(method);
        if (method === "draft_prepare") {
          return { result: { token: params.token, bindings: {}, conflicts: [] } };
        }
        assert.equal(method, "draft_commit");
        assert.equal(id, commitID);
        return { id, revision: 3, frame: 15, result: {
          scene: { ...nativeScene(3, 15, 0), backend: "opengl" }, lease, token: params.token,
          source_digest: intent.sha256, control_digest: params.control_digest, commit_id: id,
        } };
      },
    } as unknown as NativeRenderer;
  });
  const snapshot = (state: NativeObject, id = commitID) =>
    draft.captureFrame(request("frame.snapshot", state, { lease, commitID: id }));
  assert.equal(cold.inlinePreview, true);
  assert.equal(cold.livePreview, true);
  await assert.rejects(snapshot(cold), { code: "stale_frame" });
  assert.deepEqual(methods, []);
  await draft.execute(request("run.prepare", cold, intent, "snapshot-prepare"));
  const active = await draft.execute(request("run.commit", cold, { lease, token: "snapshot-prepare" }, commitID));
  await assert.rejects(snapshot(active, "wrong-activation"), { code: "stale_frame" });
  await assert.rejects(snapshot({ ...active, revision: 2 }), { code: "stale_revision" });
  assert.equal(captures, 0);
  const accepted = await snapshot(active);
  assert.deepEqual(accepted.frame, {
    target, epoch: cold.epoch, lease, commitID, backend: "opengl",
    revision: 3, frame: 17, width: 1, height: 1, format: "png", dataBase64,
  });
  assert.equal(accepted.isCurrent(), true);
  assert.equal(captures, 2);
  assert.deepEqual(methods, ["get_scene", "draft_prepare", "draft_commit", "draft_snapshot", "draft_snapshot"]);
  const live = (id = credit) => draft.captureFrame(request("frame.next", active, { lease, commitID, credit: id }));
  const nativeTiming = { admittedMs: 200, drawMs: 209, readbackMs: 215, encodedMs: 222 };
  capture = async () => ({ ...body, frame: 18, credit, native_timing: nativeTiming });
  assert.deepEqual((await live()).frame, { ...accepted.frame, frame: 18, credit, nativeTiming });
  assert.deepEqual(methods.slice(-2), ["draft_frame_next", "sidecar"]);
  await assert.rejects(live("invalid-credit"), { code: "invalid_request" });
  capture = async () => ({ ...body, frame: 18, credit: "retired-credit", native_timing: nativeTiming });
  await assert.rejects(live(), { code: "stale_frame" });
  capture = async () => ({ ...body, credit, native_timing: { ...nativeTiming, drawMs: 200 } });
  await assert.rejects(live(), { code: "renderer_protocol" });
  capture = async () => ({ ...body, credit, native_timing: { ...nativeTiming, encodedMs: NaN } });
  await assert.rejects(live(), { code: "renderer_protocol" });
  capture = async () => ({ state: "omitted", credit });
  await assert.rejects(live(), { code: "frame_omitted" });
  capture = async () => { throw new WireError("renderer_timeout", "Missing sidecar"); };
  await assert.rejects(live(), { code: "frame_delivery_failed" });
  assert.deepEqual(methods.slice(-3), ["draft_frame_next", "sidecar", "draft_frame_status"]);
  frameStatus = async () => ({ state: "delivery_failed", credit: "retired-credit" });
  await assert.rejects(live(), { code: "stale_frame" });
  frameStatus = async () => ({ state: "pending", credit });
  await assert.rejects(live(), { code: "renderer_timeout", message: "Missing sidecar" });
  for (const code of ["unknown_method", "renderer_timeout", "frame_unavailable"]) {
    frameStatus = async () => { throw new WireError(code, "Native status failure"); };
    const expected = code === "frame_unavailable" ?
      { code, message: "Native status failure" } : { code: "renderer_timeout", message: "Missing sidecar" };
    await assert.rejects(live(), expected);
  }
  capture = async () => { throw new WireError("renderer_protocol", "Malformed sidecar"); };
  await assert.rejects(live(), { code: "renderer_protocol" });
  assert.deepEqual(methods.slice(-2), ["draft_frame_next", "sidecar"]);
  capture = async () => ({ ...body, epoch: "retired-epoch" });
  await assert.rejects(snapshot(active), { code: "stale_frame" });
  capture = async () => ({ ...body, frame: 14 });
  await assert.rejects(snapshot(active), { code: "stale_frame" });
  capture = async () => ({ ...body, width: 2 });
  await assert.rejects(snapshot(active), { code: "renderer_protocol" });
  capture = async () => ({ state: "omitted" });
  await assert.rejects(snapshot(active), { code: "frame_omitted" });
  const pending = deferred<NativeObject>();
  capture = () => pending.promise;
  const reading = snapshot(active);
  await draft.reset();
  pending.resolve(body);
  await assert.rejects(reading, { code: "stale_frame" });
  assert.equal(accepted.isCurrent(), false);
  await assert.rejects(snapshot(active), { code: "stale_epoch" });
});

for (const validation of [false, true]) {
  test(`unconfirmed ${validation ? "validator" : "preview"} startup cleanup blocks both starts and reset`, async t => {
    const draft = new Draft(target, "/unused");
    const cold = await draft.execute(request("health"));
    const prepare = () => draft.execute(request("run.prepare", cold, intent));
    const validate = () => draft.execute(request("validate", {}, { source: intent.source, sha256: intent.sha256 }));
    const start = validation ? validate : prepare;
    const cleanupFailure = new NativeCleanupError();
    let starts = 0;
    const startup = t.mock.method(NativeRenderer, "start", async (options: Parameters<typeof NativeRenderer.start>[0]) => {
      assert.equal(options.validation, validation);
      if (++starts === 1) throw new WireError("renderer_capabilities", "Unsupported renderer");
      throw cleanupFailure;
    });

    await assert.rejects(start(), { code: "renderer_capabilities" });
    assert.equal((await draft.execute(request("health"))).epoch, cold.epoch);
    const sameCleanupFailure = (error: unknown) => error === cleanupFailure;
    await assert.rejects(start(), sameCleanupFailure);
    await assert.rejects(prepare(), sameCleanupFailure);
    await assert.rejects(validate(), sameCleanupFailure);
    await assert.rejects(draft.fence(request("run.fence", cold, { lease })), sameCleanupFailure);
    await assert.rejects(draft.reset(), sameCleanupFailure);
    assert.equal(startup.mock.callCount(), 2);
  });
}

test("reset waits for a starting child and refuses to confirm its failed cleanup", async t => {
  const draft = new Draft(target, "/unused");
  const started = deferred<NativeRenderer>();
  const entered = deferred<void>();
  const cleanupFailure = new NativeCleanupError();
  t.mock.method(NativeRenderer, "start", () => {
    entered.resolve();
    return started.promise;
  });
  const validation = draft.execute(request("validate", {}, { source: intent.source, sha256: intent.sha256 }));
  await entered.promise;
  const reset = draft.reset();
  let resetSettled = false;
  void reset.finally(() => { resetSettled = true; }).catch(() => {});
  await Promise.resolve();
  assert.equal(resetSettled, false);
  const stop = t.mock.fn(async () => { throw cleanupFailure; });
  started.resolve({ running: true, stop } as unknown as NativeRenderer);
  const sameCleanupFailure = (error: unknown) => error === cleanupFailure;
  await Promise.all([assert.rejects(validation, sameCleanupFailure), assert.rejects(reset, sameCleanupFailure)]);
  assert.equal(stop.mock.callCount(), 1);
});

test("real v1 request fields correlate the original draw and recover a lost reply without committing again", async t => {
  const draft = new Draft(target, "/unused");
  let scene = nativeScene(6, 100, 0);
  let commitReceipt: NativeObject | undefined;
  let recoveries = 0;
  let commits = 0;
  const native = {
    running: true,
    stop: async () => {},
    query: async () => scene,
    async mutate(method: string, params: NativeObject, id: string) {
      if (method === "draft_prepare") {
        assert.equal(params.revision, 6);
        assert.deepEqual(params.slots, { [slot.id]: slot.default });
        return { id, result: { token: params.token, bindings: {}, conflicts: [] } };
      }
      if (method === "draft_commit") {
        commits++;
        scene = nativeScene(7, 101, 0);
        commitReceipt = { id, revision: 7, frame: 101, result: {
          scene, lease, token: params.token, source_digest: intent.sha256,
          control_digest: params.control_digest, commit_id: id,
        } };
        scene = nativeScene(7, 150, 0);
        throw new WireError("renderer_timeout", "Lost terminal reply");
      }
      if (method === "draft_bind_uniform") {
        assert.deepEqual(params.components, [{ fixed: 0.625 }]);
        scene = nativeScene(8, 151, 0.625);
        return { id, revision: 8, frame: 151, result: { scene, lease } };
      }
      if (method === "draft_sample") {
        scene = nativeScene(8, 152, 0.625, 0.75);
        return { id, revision: 8, frame: 152, result: { scene, lease, sequence: params.sequence } };
      }
      if (method === "draft_callback") {
        assert.deepEqual(params, { lease, revision: 8, sequence: id === "callback" ? 2 : 3, value: 0.5 });
        const base = nativeScene(8, id === "callback" ? 153 : 154, 0.625, 0.75);
        const callbackScene = {
          ...base, draft_activation: { lease, callback_uniform: "u_vosc_callback" },
          layers: [{ shader: { uniforms: {
            u_vosc_callback: { gl_type: 0x1406, writable: true, rendered_value: id === "callback" ? "0.5" : "0.75" },
          } } }],
        };
        return { id, revision: 8, frame: callbackScene.frame, status: "rendered",
          result: { scene: callbackScene, lease, sequence: params.sequence } };
      }
      throw new Error("Unexpected native method " + method);
    },
    async recover(id: string, terminal: string) {
      assert.equal(id, "commit-1");
      assert.equal(terminal, "rendered");
      recoveries++;
      if (recoveries === 1) throw new WireError("request_not_found", "Draw not yet published");
      return commitReceipt!;
    },
  };
  t.mock.method(NativeRenderer, "start", async () => native as unknown as NativeRenderer);
  try {
    const cold = await draft.execute(request("health"));
    assert.equal(cold.needsRestore, true);
    const prepared = await draft.execute(request("run.prepare", cold, intent, "prepare-1"));
    assert.equal(prepared.revision, 0);
    assert.match(prepared.controlDigest as string, /^[a-f0-9]{64}$/);
    await assert.rejects(draft.execute(request("run.commit", cold, { lease, token: "prepare-1" }, "commit-1")),
      { code: "renderer_uncertain" });
    assert.equal(draft.completedMutation("commit-1"), undefined);
    const recovered = await draft.recoverMutation("commit-1");
    assert.equal(recovered?.receipt, commitReceipt);
    assert.equal(recovered?.frame, 101);
    assert.equal(recovered?.revision, 7);
    assert.equal(recovered?.commitID, "commit-1");
    assert.equal((await draft.execute(request("reflect"))).frame, 150);
    assert.equal(commits, 1);

    await assert.rejects(draft.execute(request("uniform.set", cold,
      { mode: "fixed", name: "gain", component: 0, value: 0.625 })), { code: "stale_revision" });
    const bound = await draft.execute(request("uniform.set", recovered,
      { mode: "fixed", name: "gain", component: 0, value: 0.625 }));
    assert.equal(bound.frame, 151);
    assert.deepEqual(bound.uniforms, [{ name: "gain", owner: "layer", type: "float", writable: true, values: [0.625] }]);
    const sampled = await draft.execute(request("sample", bound, { lease, sequence: 1, slot: slot.id, value: 0.75 }));
    assert.deepEqual(sampled.samples, { [slot.id]: 0.75 });
    const sampleReceipt = sampled.receipt as NativeObject;
    assert.equal(sampleReceipt.id, "sample");
    assert.equal(sampleReceipt.frame, 152);
    assert.equal(sampleReceipt.revision, 8);
    assert.equal(sampled.revision, 8);
    await delay(20);
    await assert.rejects(draft.execute(request("callback.sample", { ...sampled, epoch: cold.epoch + "-stale" },
      { lease, sequence: 2, value: 0.5 })), { code: "stale_epoch" });
    const callback = await draft.execute(request("callback.sample", sampled, { lease, sequence: 2, value: 0.5 }, "callback"));
    assert.equal(callback.callbackUniform, "u_vosc_callback");
    assert.equal(callback.revision, 8);
    assert.deepEqual(callback.uniforms, [{ name: "u_vosc_callback", owner: "layer", writable: false, type: "float", values: [0.5] }]);
    assert.equal((callback.receipt as NativeObject).id, "callback");
    await delay(20);
    await assert.rejects(draft.execute(request("callback.sample", sampled, { lease, sequence: 3, value: 0.5 }, "wrong-value")),
      { code: "sample_unobserved" });
    await draft.reset();
    const restarted = await draft.execute(request("health"));
    assert.notEqual(restarted.epoch, cold.epoch);
    assert.equal(restarted.needsRestore, true);
    assert.equal(draft.completedMutation("commit-1"), undefined);
  } finally {
    await draft.reset();
  }
});

test("the native fence enters during prepare and refuses the prepared token once the reply arrives", async t => {
  const draft = new Draft(target, "/unused");
  const entered = deferred<void>();
  const finish = deferred<NativeObject>();
  const methods: string[] = [];
  const native = {
    running: true,
    stop: async () => {},
    query: async () => nativeScene(1, 10, 0),
    async mutate(method: string, params: NativeObject) {
      methods.push(method);
      if (method === "draft_prepare") {
        entered.resolve();
        return finish.promise;
      }
      assert.equal(params.lease, lease);
      return { result: { lease } };
    },
  };
  t.mock.method(NativeRenderer, "start", async () => native as unknown as NativeRenderer);
  try {
    const cold = await draft.execute(request("health"));
    const prepare = draft.execute(request("run.prepare", cold, intent, "prepare-1"));
    await entered.promise;
    const fence = await draft.fence(request("run.fence", cold, { lease }));
    assert.equal(fence.lease, lease);
    finish.resolve({ result: { token: "prepare-1", bindings: {}, conflicts: [] } });
    await assert.rejects(prepare, { code: "stale_lease" });
    await assert.rejects(draft.execute(request("run.commit", cold, { lease, token: "prepare-1" })),
      { code: "stale_candidate" });
    assert.deepEqual(methods, ["draft_prepare", "draft_fence", "draft_cancel"]);
  } finally {
    await draft.reset();
  }
});

test("validate uses a separate child, checks exact source digest, and requires correlated shader readback", async t => {
  const draft = new Draft(target, "/unused");
  let allocated = 0;
  let stops = 0;
  let shaderFails = false;
  let frame = 20;
  const native = {
    running: true,
    stop: async () => { stops++; },
    query: async () => nativeScene(2, frame, 0.5),
    async mutate(method: string, params: NativeObject) {
      assert.equal(method, "publish_shader");
      assert.equal(params.source_base64, intent.source);
      if (shaderFails) throw new WireError("shader_failed", "Compiler rejected the source");
      return { status: "rendered", revision: 2, frame: 20, external_epoch: 0 };
    },
  };
  t.mock.method(NativeRenderer, "start", async ({ validation }: Parameters<typeof NativeRenderer.start>[0]) => {
    assert.equal(validation, true);
    allocated++;
    return native as unknown as NativeRenderer;
  });
  try {
    await assert.rejects(draft.execute(request("validate", {}, { source: intent.source, sha256: "wrong" })),
      { code: "invalid_source" });
    const dependency = Buffer.from("#pragma include \"external.glsl\"\n");
    await assert.rejects(draft.execute(request("validate", {}, { source: dependency.toString("base64"),
      sha256: createHash("sha256").update(dependency).digest("hex") })), { code: "unsupported_dependency" });
    assert.equal(allocated, 0);
    const params = { source: intent.source, sha256: intent.sha256 };
    const valid = await draft.execute(request("validate", {}, params));
    assert.equal(valid.sourceDigest, intent.sha256);
    assert.equal((await draft.execute(request("health"))).needsRestore, true);
    assert.equal(allocated, 1);
    shaderFails = true;
    await assert.rejects(draft.execute(request("validate", {}, params)), { code: "shader_failed" });
    assert.equal(stops, 0);
    shaderFails = false;
    frame = 19;
    await assert.rejects(draft.execute(request("validate", {}, params)), { code: "renderer_protocol" });
    assert.equal(stops, 1);
  } finally {
    await draft.reset();
  }
});

for (const stopFails of [false, true]) {
  test(`idle validator teardown ${stopFails ? "blocks replacement after failure" : "finishes before replacement"}`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const draft = new Draft(target, "/unused");
    const stopEntered = deferred<void>();
    const stopFinished = deferred<void>();
    const stoppingError = new WireError("renderer_stop", "The owned child did not exit");
    let starts = 0;
    let stops = 0;
    const validate = () => draft.execute(request("validate", {}, { source: intent.source, sha256: intent.sha256 }));
    t.mock.method(NativeRenderer, "start", async () => {
      const first = ++starts === 1;
      return {
        running: true,
        stop: async () => {
          stops++;
          if (!first) return;
          stopEntered.resolve();
          await stopFinished.promise;
          if (stopFails) throw stoppingError;
        },
        query: async () => nativeScene(2, 20, 0.5),
        mutate: async () => ({ status: "rendered", revision: 2, frame: 20, external_epoch: 0 }),
      } as unknown as NativeRenderer;
    });

    await validate();
    t.mock.timers.tick(2000);
    await stopEntered.promise;
    const second = validate();
    let settled = false;
    void second.finally(() => { settled = true; }).catch(() => {});
    await Promise.resolve();
    assert.equal(starts, 1);
    assert.equal(settled, false);
    stopFinished.resolve();

    if (stopFails) {
      await assert.rejects(second, { code: "renderer_stop" });
      const cold = await draft.execute(request("health"));
      await assert.rejects(draft.execute(request("run.prepare", cold, intent)), { code: "renderer_stop" });
      await assert.rejects(draft.reset(), { code: "renderer_stop" });
      assert.equal(starts, 1);
      assert.equal(stops, 1);
    } else {
      await second;
      assert.equal(starts, 2);
      assert.equal(stops, 1);
      await draft.reset();
      assert.equal(stops, 2);
    }
  });
}

const wgslBytes = Buffer.from("// shader bytes\r\n@fragment fn fs_main() -> @location(0) vec4f { return vec4f(1.0); }\r\n");
const wgslIntent = { ...intent, language: "wgsl", slots: [], source: wgslBytes.toString("base64"),
  sha256: createHash("sha256").update(wgslBytes).digest("hex") };
const directHydraProfile = "hydra-tsl-wgsl-v1";

test("Dawn-free host rejects WGSL before draft_prepare", async t => {
  const draft = new Draft(target, "/unused");
  const mutate = t.mock.fn();
  const stop = async () => {};
  t.mock.method(NativeRenderer, "start", async () =>
    ({ running: true, supportsDraftWgsl: false, mutate, stop } as unknown as NativeRenderer));
  try {
    const cold = await draft.execute(request("health"));
    await assert.rejects(draft.execute(request("run.prepare", cold, wgslIntent)), { code: "wgsl_unavailable" });
    assert.equal(mutate.mock.callCount(), 0);
  } finally {
    await draft.reset();
  }
});

test("Linux host rejects invalid Hydra TSL profiles before starting the private renderer", async t => {
  const draft = new Draft(target, "/unused");
  const start = t.mock.method(NativeRenderer, "start", async () => {
    throw new Error("Unexpected renderer startup");
  });
  const cold = await draft.execute(request("reflect"));
  assert.equal(cold.hydraTslWgsl, true);
  for (const params of [
    { ...intent, shaderProfile: directHydraProfile },
    { ...wgslIntent, shaderProfile: "hydra-tsl-wgsl-v2" },
    { ...wgslIntent, shaderProfile: null },
    { ...wgslIntent, shaderProfile: directHydraProfile, backend: "opengl" },
  ]) {
    await assert.rejects(draft.execute(request("run.prepare", cold, params)), { code: "invalid_request" });
  }
  assert.equal(start.mock.callCount(), 0);
});

for (const supportsDraftWgsl of [false, true]) {
  test(`Linux host preserves the staged draft when direct Hydra capability is absent (WGSL ${supportsDraftWgsl})`, async t => {
    const draft = new Draft(target, "/unused");
    const mutate = t.mock.fn(async (method: string, params: NativeObject) => {
      assert.equal(Object.hasOwn(params, "shader_profile"), false);
      if (method === "draft_prepare") return { result: { token: params.token, bindings: {}, conflicts: [] } };
      assert.equal(method, "draft_cancel");
      assert.equal(params.token, "legacy");
      return {};
    });
    t.mock.method(NativeRenderer, "start", async () => ({ running: true, supportsDraftWgsl,
      // Exercise each missing capability independently.
      supportsDraftHydraTslWgsl: !supportsDraftWgsl, mutate,
      query: async () => ({ revision: 7 }), stop: async () => {},
    } as unknown as NativeRenderer));
    try {
      const cold = await draft.execute(request("reflect"));
      await draft.execute(request("run.prepare", cold, intent, "legacy"));
      await assert.rejects(draft.execute(request("run.prepare", cold,
        { ...wgslIntent, shaderProfile: directHydraProfile }, "direct")), { code: "hydra_tsl_unavailable" });
      assert.equal(mutate.mock.callCount(), 1);
      await draft.execute(request("run.cancel", cold, { lease, token: "legacy" }));
      assert.equal(mutate.mock.callCount(), 2);
    } finally {
      await draft.reset();
    }
  });
}

test("Linux host forwards the direct Hydra WGSL profile and confirms the exact submitted source", async t => {
  const draft = new Draft(target, "/unused");
  const native = {
    running: true, supportsDraftWgsl: true, supportsDraftHydraTslWgsl: true, stop: async () => {},
    query: async () => ({ revision: 7 }),
    async mutate(method: string, params: NativeObject, id: string) {
      if (method === "draft_prepare") {
        assert.deepEqual(params, { source_base64: wgslIntent.source, source_digest: wgslIntent.sha256,
          language: "wgsl", backend: "webgpu", shader_profile: directHydraProfile,
          lease, token: id, revision: 7, slots: {}, bindings: {} });
        return { result: { token: id, bindings: {}, conflicts: [], backend: "webgpu" } };
      }
      assert.equal(method, "draft_commit");
      const identity = { lease, token: params.token, source_digest: wgslIntent.sha256,
        control_digest: params.control_digest, commit_id: id, backend: "webgpu", first_frame: 101 };
      const scene = { backend: "webgpu", revision: 8, rendered_revision: 8, frame: 101, draft_activation: identity };
      return { id, revision: 8, frame: 101, result: { ...identity, scene } };
    },
  };
  t.mock.method(NativeRenderer, "start", async () => native as unknown as NativeRenderer);
  try {
    const cold = await draft.execute(request("reflect"));
    const prepared = await draft.execute(request("run.prepare", cold,
      { ...wgslIntent, shaderProfile: directHydraProfile }, "direct"));
    assert.equal(prepared.backend, "webgpu");
    assert.equal(prepared.sourceDigest, wgslIntent.sha256);
    const drawn = await draft.execute(request("run.commit", prepared, { lease, token: prepared.token }));
    assert.equal(drawn.backend, "webgpu");
    assert.equal(drawn.sourceDigest, wgslIntent.sha256);
    assert.equal(drawn.frame, 101);
  } finally {
    await draft.reset();
  }
});

test("Linux host recovers only a correlated WebGPU first-frame receipt and marks device loss", async t => {
  const draft = new Draft(target, "/unused");
  let scene: NativeObject = { revision: 7 };
  let receipt: NativeObject;
  let valid = false;
  const native = {
    running: true, supportsDraftWgsl: true, stop: async () => {},
    query: async () => scene,
    async mutate(method: string, params: NativeObject, id: string) {
      if (method === "draft_prepare") {
        assert.deepEqual(params, { source_base64: wgslIntent.source, source_digest: wgslIntent.sha256, language: "wgsl",
          lease, token: id, revision: 7, slots: {}, bindings: {} });
        return { id, result: { token: id, bindings: {}, conflicts: [] } };
      }
      assert.equal(method, "draft_commit");
      scene = { backend: "webgpu", revision: 8, rendered_revision: 8, frame: 101, layers: [],
        draft_activation: { lease, backend: "webgpu" } };
      receipt = { id, revision: 8, frame: 101, status: "rendered", result: {
        scene, backend: "opengl", first_frame: 102, lease, token: params.token,
        source_digest: wgslIntent.sha256, control_digest: params.control_digest, commit_id: id,
      } };
      return receipt;
    },
    async recover() {
      if (valid) Object.assign(receipt.result as NativeObject, { backend: "webgpu", first_frame: 101 });
      return receipt;
    },
  };
  t.mock.method(NativeRenderer, "start", async () => native as unknown as NativeRenderer);
  try {
    const cold = await draft.execute(request("reflect"));
    const prepared = await draft.execute(request("run.prepare", cold, wgslIntent, "wgsl-prepare"));
    await assert.rejects(draft.execute(request("run.commit", prepared, { lease, token: prepared.token }, "wgsl-commit")),
      { code: "renderer_uncertain" });
    valid = true;
    const recovered = await draft.recoverMutation("wgsl-commit");
    assert.equal(recovered?.backend, "webgpu");
    assert.equal(recovered?.sourceDigest, wgslIntent.sha256);
    assert.equal(recovered?.frame, 101);
    assert.equal(recovered?.revision, 8);
    assert.deepEqual(recovered?.uniforms, []);
    assert.equal(recovered?.needsRestore, false);
    scene = { ...scene, draft_device_lost: true };
    const lost = await draft.execute(request("reflect"));
    assert.equal(lost.needsRestore, true);
  } finally {
    await draft.reset();
  }
});

test("Linux host forwards WGSL mappings, reflects WebGPU controls, and returns the exact OSC draw", async t => {
  const draft = new Draft(target, "/unused");
  const mapping = { slot: slot.id, low: 0.125, high: 0.875 };
  const bindings = { gain: { type: "float", components: [mapping] } };
  const webgpuScene = (revision: number, frame: number, gain: number, sample = slot.default) => ({
    ...nativeScene(revision, frame, gain, sample),
    backend: "webgpu",
    draft_activation: { lease, backend: "webgpu" },
    draft_controls: {
      gain: { gl_type: 0x1406, writable: true, rendered_value: [gain] },
      resolution: { gl_type: 0x8b50, writable: false, rendered_value: [640, 480] },
    },
  });
  let scene: NativeObject = { revision: 7 };
  const native = {
    running: true, supportsDraftWgsl: true, stop: async () => {},
    query: async () => scene,
    async mutate(method: string, params: NativeObject, id: string) {
      if (method === "draft_prepare") {
        assert.equal(params.language, "wgsl");
        assert.deepEqual(params.bindings, bindings);
        assert.deepEqual(params.slots, { [slot.id]: slot.default });
        return { id, result: { token: params.token, bindings, conflicts: [] } };
      }
      if (method === "draft_commit") {
        scene = webgpuScene(8, 101, 0.3125);
        return { id, revision: 8, frame: 101, status: "rendered", result: {
          scene, backend: "webgpu", first_frame: 101, lease, token: params.token,
          source_digest: wgslIntent.sha256, control_digest: params.control_digest, commit_id: id,
        } };
      }
      if (method === "draft_bind_uniform") {
        assert.deepEqual(params.components, [{ fixed: 0.5 }]);
        scene = webgpuScene(9, 102, 0.5);
        return { id, revision: 9, frame: 102, status: "rendered", result: { scene, lease } };
      }
      assert.equal(method, "draft_sample");
      assert.equal(params.revision, 9);
      assert.equal(params.slot, slot.id);
      scene = webgpuScene(9, 102 + Number(params.sequence), 0.5, 1);
      return { id, revision: 9, frame: scene.frame, status: "rendered",
        result: { scene, lease, sequence: params.sequence } };
    },
  };
  t.mock.method(NativeRenderer, "start", async () => native as unknown as NativeRenderer);
  try {
    const cold = await draft.execute(request("reflect"));
    const prepared = await draft.execute(request("run.prepare", cold, { ...wgslIntent, bindings, slots: [slot] }, "wgsl-prepare"));
    const drawn = await draft.execute(request("run.commit", prepared, { lease, token: prepared.token }, "wgsl-commit"));
    assert.equal(drawn.webgpuControls, true);
    assert.deepEqual(drawn.uniforms, [
      { name: "gain", owner: "layer", type: "float", writable: true, values: [0.3125] },
      { name: "resolution", owner: "layer", type: "vec2", writable: false, values: [640, 480] },
    ]);
    await assert.rejects(draft.execute(request("uniform.set", drawn,
      { mode: "fixed", name: "resolution", component: 0, value: 20 })), { code: "invalid_uniform" });
    const bound = await draft.execute(request("uniform.set", drawn,
      { mode: "fixed", name: "gain", component: 0, value: 0.5 }));
    const sampled = await draft.execute(request("sample", bound, { lease, sequence: 1, slot: slot.id, value: 1 }, "sample-1"));
    assert.equal(sampled.revision, 9);
    assert.equal(sampled.commitID, "wgsl-commit");
    assert.equal(sampled.frame, 103);
    assert.deepEqual(sampled.samples, { [slot.id]: 1 });
    const receipt = sampled.receipt as NativeObject;
    assert.equal(receipt.id, "sample-1");
    assert.equal(receipt.frame, sampled.frame);
    assert.equal((receipt.result as NativeObject).sequence, 1);
    await delay(20);
    await assert.rejects(draft.execute(request("sample", sampled,
      { lease, sequence: 2, slot: slot.id, value: 0 }, "sample-2")), { code: "sample_unobserved" });
  } finally {
    await draft.reset();
  }
});

const translationProfile = "hydra-self-feedback-v1";
const artifactDigest = "a".repeat(64);
const compilerIdentity = "b".repeat(64);

async function verifyFeedback(t: TestContext, translated: boolean) {
  const draft = new Draft(target, "/unused");
  const sourceIntent = translated ? intent : wgslIntent;
  const nativeArtifact = translated ? { artifact_digest: artifactDigest, compiler_identity: compilerIdentity } : {};
  const descriptor = { enabled: true, interface_version: 1, context_id: 4, width: 640, height: 480, format: "bgra8unorm" };
  const feedback = (commit_id: string, step: number) => ({ ...descriptor, commit_id, step, input_step: step - 1 });
  let scene: NativeObject = { revision: 7 };
  let prepareFeedback: unknown = descriptor;
  let prepareFields: NativeObject = {};
  let editReceipt: ((receipt: NativeObject) => void) | undefined;
  let loseReply = false;
  let saved: NativeObject | undefined;
  let recoveries = 0;
  let recoveryPending = false;
  const mutations: string[] = [];
  const native = {
    running: true, supportsDraftWgsl: true, supportsDraftWebgpuAuto: true, supportsDraftHydraSelfFeedback: true,
    stop: async () => {},
    query: async () => scene,
    async mutate(method: string, params: NativeObject, id: string) {
      mutations.push(id);
      if (method === "draft_prepare") {
        assert.equal(params.translation_profile, translated && id !== "ordinary-glsl" ? translationProfile : undefined);
        if (id === "restore") {
          assert.equal(params.backend, "webgpu");
          assert.equal(params.artifact_digest, artifactDigest);
          assert.equal(params.compiler_identity, compilerIdentity);
        }
        return { id, result: { token: id, bindings: {}, conflicts: [], backend: "webgpu",
          self_feedback: prepareFeedback, ...nativeArtifact, ...prepareFields } };
      }
      const frame = Number(scene.frame ?? 100) + 1;
      const revision = Number(scene.revision) + (method === "draft_sample" ? 0 : 1);
      let result: NativeObject;
      let next: NativeObject;
      if (method === "draft_commit") {
        const identity = { backend: "webgpu", first_frame: frame, lease, token: params.token,
          source_digest: sourceIntent.sha256, control_digest: params.control_digest, commit_id: id, ...nativeArtifact };
        next = { backend: "webgpu", revision, rendered_revision: revision, frame, width: 640, height: 480,
          draft_sample_sequence: scene.draft_sample_sequence ?? 0,
          draft_controls: { gain: { gl_type: 0x1406, writable: true, rendered_value: [0.25] } },
          layers: [], draft_activation: { ...identity, self_feedback: feedback(id, 1) }, self_feedback: feedback(id, 1) };
        result = { ...identity, self_feedback: feedback(id, 1), scene: next };
      } else {
        assert.ok(method === "draft_configure_slot" || method === "draft_sample" || method === "draft_bind_uniform");
        const current = scene.self_feedback as ReturnType<typeof feedback>;
        const step = feedback(current.commit_id, current.step + 3);
        const sample = method === "draft_sample";
        next = { ...scene, revision, rendered_revision: revision, frame, self_feedback: { ...step },
          ...(method === "draft_bind_uniform" ? {} : {
            draft_slots: { [slot.id]: Math.fround(Number(sample ? params.value : params.initial)) },
          }),
          ...(sample ? { draft_sample_sequence: params.sequence } : {}) };
        result = { scene: next, lease, self_feedback: { ...step },
          ...(sample ? { sequence: params.sequence } : {}) };
      }
      saved = { id, frame, revision, status: "rendered", result };
      if (editReceipt) editReceipt(saved);
      else scene = next;
      if (loseReply) throw new WireError("renderer_timeout", "Reply lost");
      return saved;
    },
    async recover(id: string) {
      assert.equal(saved?.id, id);
      ++recoveries;
      if (recoveryPending) throw new WireError("renderer_timeout", "Receipt still pending");
      return saved;
    },
  };
  const startup = t.mock.method(NativeRenderer, "start", async () => native as unknown as NativeRenderer);
  const feedbackIntent = translated ?
    { ...sourceIntent, slots: [], backend: "auto", translationProfile } :
    { ...sourceIntent, slots: [], backend: "webgpu" };
  const prepare = (state: NativeObject, id: string) =>
    draft.execute(request("run.prepare", state, feedbackIntent, id));
  const commit = (prepared: NativeObject, id: string) =>
    draft.execute(request("run.commit", prepared, { lease, token: prepared.token }, id));
  const protocol = { code: "renderer_protocol" };
  try {
    const cold = await draft.execute(request("reflect"));
    assert.equal(startup.mock.callCount(), 0);
    assert.equal(cold.hydraSelfFeedback, true);
    const preparedErrors = {
      enabled: 1, interface_version: 2, context_id: 0, width: -1, height: 0.5, format: "rgba8unorm-srgb",
    };
    for (const [field, value] of Object.entries(preparedErrors)) {
      prepareFeedback = { ...descriptor, [field]: value };
      await assert.rejects(prepare(cold, "bad-prepare"), protocol, field);
      prepareFeedback = { ...descriptor, [field]: undefined };
      await assert.rejects(prepare(cold, "incomplete-prepare"), protocol, field);
    }
    prepareFeedback = feedback("premature", 1);
    await assert.rejects(prepare(cold, "premature-prepare"), protocol);
    prepareFeedback = descriptor;
    if (translated) {
      await assert.rejects(draft.execute(request("run.prepare", cold, { ...intent, backend: "auto" }, "ordinary-glsl")), protocol);
      for (const fields of [{ self_feedback: undefined }, { artifact_digest: undefined },
        { compiler_identity: "malformed" }, { backend: "opengl", artifact_digest: undefined, compiler_identity: undefined },
        { backend: "opengl", self_feedback: undefined }]) {
        prepareFields = fields;
        await assert.rejects(prepare(cold, "bad-translated-prepare"), protocol);
      }
      prepareFields = {};
    }
    const prepared = await prepare(cold, "prepare-first");
    assert.deepEqual(prepared.selfFeedback, descriptor);
    loseReply = true;
    const accepted = await commit(prepared, "first");
    assert.deepEqual(accepted.selfFeedback, feedback("first", 1));
    assert.equal(recoveries, 1);

    const receiptErrors: Record<string, unknown> = {
      enabled: false, interface_version: 2, context_id: 5, width: 700, height: 700,
      format: "rgba8unorm", commit_id: "earlier", step: 2, input_step: -1,
    };
    for (const location of ["result", "scene", "activation"]) {
      const errors = [...Object.entries(receiptErrors), ["self_feedback", undefined]];
      for (const [field, value] of errors) {
        const next = await prepare(accepted, "prepare-next");
        editReceipt = receipt => {
          const result = receipt.result as NativeObject;
          const drawn = result.scene as NativeObject;
          const owner = location === "result" ? result : location === "scene" ? drawn : drawn.draft_activation as NativeObject;
          if (field === "self_feedback") delete owner.self_feedback;
          else Object.assign(owner.self_feedback as NativeObject, { [String(field)]: value });
        };
        loseReply = location === "activation";
        await assert.rejects(commit(next, "bad-next"), protocol, location + "." + field);
        const reflected = await draft.execute(request("reflect"));
        assert.deepEqual(reflected.selfFeedback, feedback("first", 1));
        assert.equal(reflected.revision, accepted.revision);
      }
    }
    loseReply = false;
    for (const field of ["first_frame", "lease", "token", "source_digest", "control_digest", "commit_id"]) {
      const next = await prepare(accepted, "prepare-identity");
      editReceipt = receipt => {
        const result = receipt.result as NativeObject;
        const drawn = result.scene as NativeObject;
        (drawn.draft_activation as NativeObject)[field] = "other";
      };
      await assert.rejects(commit(next, "bad-identity"), protocol, field);
    }

    editReceipt = receipt => {
      const result = receipt.result as NativeObject;
      (result.self_feedback as NativeObject).input_step = 99;
    };
    await assert.rejects(draft.execute(request("slot.configure", accepted, slot)), protocol);
    const before = await draft.execute(request("reflect"));
    assert.deepEqual(before.slots, []);
    assert.equal(before.revision, accepted.revision);
    editReceipt = undefined;
    loseReply = true;
    const controlled = await draft.execute(request("slot.configure", accepted, slot));
    loseReply = false;
    assert.deepEqual(controlled.selfFeedback, feedback("first", 4));

    const sample = (sequence: number) => draft.execute(request("sample", controlled, {
      lease, sequence, slot: slot.id, value: 0.5,
    }, "sample-" + sequence));
    editReceipt = receipt => {
      const result = receipt.result as NativeObject;
      (result.scene as NativeObject).draft_sample_sequence = 44;
    };
    await assert.rejects(sample(1), protocol);
    editReceipt = undefined;
    await delay(20);
    let beforeRecoveries = recoveries;
    loseReply = true;
    const sampled = await sample(2);
    loseReply = false;
    assert.equal(scene.draft_sample_sequence, 2);
    assert.equal(recoveries - beforeRecoveries, 1);
    assert.equal((sampled.receipt as NativeObject).id, "sample-2");
    assert.deepEqual(await draft.recoverMutation("sample-2"), sampled);
    assert.equal(mutations.filter(id => id === "sample-2").length, 1);
    assert.deepEqual(sampled.selfFeedback, feedback("first", 7));

    const fixed = { name: "gain", component: 0, mode: "fixed", value: 0.25 };
    const mapped = { name: "gain", component: 0, mode: "range", slot: slot.id, low: 0, high: 0.5 };
    for (const edit of ["lease", "stale sequence", "missing sequence"]) {
      for (const [recover, binding] of [[false, fixed], [true, mapped]] as const) {
        loseReply = recover;
        editReceipt = receipt => {
          const result = receipt.result as NativeObject;
          const drawn = result.scene as NativeObject;
          if (edit === "lease") result.lease = "other";
          else if (edit === "missing sequence") delete drawn.draft_sample_sequence;
          else drawn.draft_sample_sequence = 1;
        };
        const beforeRecoveries = recoveries;
        await assert.rejects(draft.execute(request("uniform.set", sampled, binding)), protocol, edit);
        assert.equal(recoveries - beforeRecoveries, recover ? 1 : 0);
        const retained = await draft.execute(request("reflect"));
        assert.equal(retained.revision, sampled.revision);
        assert.deepEqual(retained.selfFeedback, sampled.selfFeedback);
        assert.deepEqual(retained.samples, sampled.samples);
      }
    }
    editReceipt = undefined;
    loseReply = false;
    await draft.execute(request("uniform.set", sampled, fixed));
    scene = { ...scene, self_feedback: feedback("first", 12) };
    const live = await draft.execute(request("reflect"));
    assert.deepEqual(live.selfFeedback, feedback("first", 12));
    await delay(20);
    recoveryPending = true;
    loseReply = true;
    beforeRecoveries = recoveries;
    await assert.rejects(draft.execute(request("sample", live, {
      lease, sequence: 3, slot: slot.id, value: 0.25,
    }, "pending-sample")), { code: "renderer_uncertain" });
    assert.equal(scene.draft_sample_sequence, 3);
    await assert.rejects(draft.execute(request("uniform.set", live, fixed, "fenced-control")),
      { code: "prior_draw_unconfirmed" });
    assert.ok(!mutations.includes("fenced-control"));
    assert.equal(recoveries - beforeRecoveries, 2);
    recoveryPending = false;
    loseReply = false;
    const unfenced = await draft.execute(request("uniform.set", live, fixed, "unfenced-control"));
    assert.deepEqual(unfenced.selfFeedback, feedback("first", 18));
    assert.equal(((await draft.recoverMutation("pending-sample"))?.receipt as NativeObject).id, "pending-sample");
    assert.equal(mutations.filter(id => id === "pending-sample").length, 1);
    const repeated = await prepare(unfenced, "prepare-repeat");
    const drawn = await commit(repeated, "repeat");
    assert.deepEqual(drawn.selfFeedback, feedback("repeat", 1));
    assert.deepEqual((await draft.execute(request("slot.configure", drawn, slot))).selfFeedback, feedback("repeat", 4));
    if (translated) {
      const current = await draft.execute(request("reflect"));
      const restore = await draft.execute(request("run.prepare", current,
        { ...feedbackIntent, backend: "webgpu", artifactDigest, compilerIdentity }, "restore"));
      assert.deepEqual((await commit(restore, "restored")).selfFeedback, feedback("restored", 1));
    }
    scene = { ...scene, draft_device_lost: true };
    const lost = await draft.execute(request("reflect"));
    assert.equal(lost.needsRestore, true);
    assert.equal(lost.selfFeedback, undefined);
  } finally {
    await draft.reset();
  }
}

test("Linux host confirms native WGSL feedback across draws, controls and recovery", t => verifyFeedback(t, false));
test("Linux host confirms translated Hydra feedback across draws, controls, recovery and Restore", t => verifyFeedback(t, true));

for (const selected of ["webgpu", "opengl"] as const) {
  test(`Linux host correlates negotiated ${selected} prepare, commit, and activation`, async t => {
    const draft = new Draft(target, "/unused");
    const artifactDigest = "a".repeat(64);
    const compilerIdentity = "b".repeat(64);
    const translated = selected === "webgpu";
    const publicArtifact = translated ? { artifactDigest, compilerIdentity } : {};
    const nativeArtifact = translated ? { artifact_digest: artifactDigest, compiler_identity: compilerIdentity } : {};
    let valid = false;
    let scene: NativeObject = { backend: selected, revision: 7 };
    let receipt: NativeObject;
    let activation: NativeObject;
    const native = {
      running: true, supportsDraftWebgpuAuto: true, stop: async () => {},
      query: async () => scene,
      async mutate(method: string, params: NativeObject, id: string) {
        if (method === "draft_prepare") {
          if (id === "restore") {
            assert.equal(params.backend, selected);
            assert.equal(params.artifact_digest, translated ? artifactDigest : undefined);
            assert.equal(params.compiler_identity, translated ? compilerIdentity : undefined);
          } else {
            assert.equal(params.backend, "auto");
            assert.equal(params.artifact_digest, undefined);
          }
          assert.equal(params.language, undefined);
          return { id, result: { token: id, bindings: {}, conflicts: [], backend: selected, ...nativeArtifact } };
        }
        assert.equal(method, "draft_commit");
        const identity = { backend: selected, first_frame: 101, lease, token: params.token, source_digest: intent.sha256,
          control_digest: params.control_digest, commit_id: id, ...nativeArtifact };
        activation = { ...identity, first_frame: 102 };
        scene = { backend: selected, revision: 8, rendered_revision: 8, frame: 101, layers: [], draft_activation: activation };
        receipt = { id, revision: 8, frame: 101, status: "rendered", result: { scene, ...identity } };
        return receipt;
      },
      async recover() {
        if (valid) activation.first_frame = 101;
        return receipt;
      },
    };
    t.mock.method(NativeRenderer, "start", async () => native as unknown as NativeRenderer);
    try {
      const cold = await draft.execute(request("health"));
      assert.equal(cold.webgpuAuto, true);
      const prepared = await draft.execute(request("run.prepare", cold, { ...intent, slots: [], backend: "auto" }, "auto"));
      assert.equal(prepared.backend, selected);
      assert.equal(prepared.artifactDigest, (publicArtifact as NativeObject).artifactDigest);
      assert.equal(prepared.compilerIdentity, (publicArtifact as NativeObject).compilerIdentity);
      await assert.rejects(draft.execute(request("run.commit", prepared, { lease, token: prepared.token }, "commit")),
        { code: "renderer_uncertain" });
      valid = true;
      const drawn = await draft.recoverMutation("commit");
      assert.equal(drawn?.backend, selected);
      assert.equal(drawn?.artifactDigest, (publicArtifact as NativeObject).artifactDigest);
      assert.equal(drawn?.compilerIdentity, (publicArtifact as NativeObject).compilerIdentity);
      assert.equal(drawn?.frame, 101);
      const reflected = await draft.execute(request("reflect"));
      assert.equal(reflected.webgpuAuto, true);
      assert.equal(reflected.artifactDigest, (publicArtifact as NativeObject).artifactDigest);
      if (translated) {
        await assert.rejects(draft.execute(request("run.prepare", reflected, { ...intent, slots: [], backend: "webgpu",
          artifactDigest }, "missing-pin")), { code: "invalid_request" });
      }
      await draft.execute(request("run.prepare", reflected, { ...intent, slots: [], backend: selected, ...publicArtifact }, "restore"));
    } finally {
      await draft.reset();
    }
  });
}

test("A new Linux host uses legacy GLSL on an older renderer and refuses translated Hydra Restore", async t => {
  const draft = new Draft(target, "/unused");
  let legacyIdentity: NativeObject = {};
  const mutate = t.mock.fn(async (method: string, params: NativeObject) => {
    assert.equal(method, "draft_prepare");
    assert.equal(Object.hasOwn(params, "backend"), false);
    assert.equal(Object.hasOwn(params, "translation_profile"), false);
    return { result: { token: params.token, bindings: {}, conflicts: [], ...legacyIdentity } };
  });
  t.mock.method(NativeRenderer, "start", async () => ({
    running: true, supportsDraftWebgpuAuto: false, mutate, query: async () => ({ revision: 6, backend: "opengl" }),
    stop: async () => {},
  } as unknown as NativeRenderer));
  try {
    const cold = await draft.execute(request("health"));
    assert.equal(cold.webgpuAuto, true);
    await assert.rejects(draft.execute(request("run.prepare", cold, { ...intent, backend: "webgpu",
      artifactDigest, compilerIdentity, translationProfile }, "restore")), { code: "translation_unavailable" });
    assert.equal(mutate.mock.callCount(), 0);
    for (const [field, value] of [["artifact_digest", artifactDigest], ["compiler_identity", compilerIdentity]]) {
      const token = "legacy-" + field;
      legacyIdentity = { [field]: value };
      await assert.rejects(draft.execute(request("run.prepare", cold, intent, token)), { code: "renderer_protocol" });
      const prepares = mutate.mock.callCount();
      await assert.rejects(draft.execute(request("run.commit", cold, { lease, token })), { code: "stale_candidate" });
      assert.equal(mutate.mock.callCount(), prepares);
    }
    legacyIdentity = {};
    const result = await draft.execute(request("run.prepare", cold, { ...intent, backend: "auto", translationProfile }, "auto"));
    assert.equal(result.backend, undefined);
    assert.equal(mutate.mock.callCount(), 3);
  } finally {
    await draft.reset();
  }
});

test("Linux host admits OpenGL auto fallback when Hydra translation tools are unavailable", async t => {
  const draft = new Draft(target, "/unused");
  const fallbackIntent = { ...intent, backend: "auto", translationProfile };
  let toolsConfigured = false;
  let activeBackend = "opengl";
  const mutate = t.mock.fn(async (method: string, params: NativeObject) => {
    if (method === "draft_cancel") return { result: {} };
    assert.equal(method, "draft_prepare");
    assert.equal(params.translation_profile, toolsConfigured ? translationProfile : undefined);
    if (activeBackend === "webgpu") throw new WireError("backend_switch_required", "Close the WebGPU preview");
    return { result: { token: params.token, bindings: {}, conflicts: [], backend: "opengl" } };
  });
  t.mock.method(NativeRenderer, "start", async () => ({
    running: true, supportsDraftWebgpuAuto: true,
    get supportsDraftHydraSelfFeedback() { return toolsConfigured; },
    mutate, query: async () => ({ revision: 6, backend: activeBackend }),
    stop: async () => {},
  } as unknown as NativeRenderer));
  try {
    const cold = await draft.execute(request("reflect"));
    await assert.rejects(draft.execute(request("run.prepare", cold,
      { ...fallbackIntent, backend: "webgpu", artifactDigest, compilerIdentity }, "restore")), { code: "translation_unavailable" });
    assert.equal(mutate.mock.callCount(), 0);
    assert.equal((await draft.execute(request("run.prepare", cold, fallbackIntent, "without-tools"))).backend, "opengl");
    toolsConfigured = true;
    assert.equal((await draft.execute(request("run.prepare", cold, fallbackIntent, "compiler-unavailable"))).backend, "opengl");
    activeBackend = "webgpu";
    await assert.rejects(draft.execute(request("run.prepare", cold, fallbackIntent, "retained-webgpu")),
      { code: "backend_switch_required" });
  } finally {
    await draft.reset();
  }
});

test("Linux host forwards an OpenGL handoff only to a renderer that supports it", async t => {
  const draft = new Draft(target, "/unused");
  let handoff = false;
  const mutate = t.mock.fn(async (method: string, params: NativeObject) => {
    assert.equal(method, "draft_prepare");
    assert.equal(params.backend, "opengl");
    assert.equal(params.revision, 6);
    return { result: { token: params.token, bindings: {}, conflicts: [], backend: "opengl" } };
  });
  t.mock.method(NativeRenderer, "start", async () => ({
    running: true, supportsDraftWebgpuAuto: true,
    get supportsDraftBackendHandoff() { return handoff; },
    mutate, query: async () => ({ revision: 6, backend: "webgpu" }), stop: async () => {},
  } as unknown as NativeRenderer));
  try {
    const cold = await draft.execute(request("health"));
    await assert.rejects(draft.execute(request("run.prepare", cold, intent, "old-dawn")), { code: "backend_switch_required" });
    assert.equal(mutate.mock.callCount(), 0);
    handoff = true;
    const prepared = await draft.execute(request("run.prepare", cold, intent, "new-dawn"));
    assert.equal(prepared.backend, "opengl");
    assert.equal(prepared.epoch, cold.epoch);
    assert.equal(mutate.mock.callCount(), 1);
  } finally {
    await draft.reset();
  }
});
