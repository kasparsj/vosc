import assert from "node:assert/strict";
import { test } from "node:test";
import { DraftService } from "../draft-service";
import { previewFrameLimit, WireError, type WireRequest } from "../transport";

type DraftState = ConstructorParameters<typeof DraftService>[1];
type Row = Record<string, unknown>;
const target = "render-host";
const peer = "first-leaf";
const other = "other-leaf";
const lease = "d5ee0aaa-5a50-4fdc-9dc9-e5d15fed7044";
const replacement = "ef0a9cc5-5cd9-4725-9c96-682f370b74b3";

function wire(method: string, id: string, params: Row = {}): WireRequest {
  return { method, id, params, target, version: 1, epoch: "first-epoch", revision: 3 };
}

function still(dataBase64 = "AAAA") {
  return {
    frame: { target, epoch: "first-epoch", lease, commitID: "commit", revision: 3, backend: "opengl",
      frame: 17, width: 1, height: 1, format: "png", dataBase64 },
    isCurrent: () => true,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function fixture(overrides: Partial<DraftState> = {}) {
  const calls: WireRequest[] = [];
  const draft: DraftState = {
    async execute(request) { return { id: request.id }; },
    async captureFrame() { throw new WireError("stale_frame", "No recorded frame"); },
    async fence(request) { return { lease: request.params.lease }; },
    async revoke() {},
    async recoverMutation() { return undefined; },
    completedMutation() { return undefined; },
    async reset() { this.onReset?.(); },
    ...overrides,
  };
  const execute = draft.execute.bind(draft);
  draft.execute = async request => { calls.push(request); return execute(request); };
  const service = new DraftService(target, draft);
  const ask = (id: string, requester = peer) => service.dispatch(wire("receipt.get", "read", { id }), requester);
  return { service, calls, ask };
}

test("peer receipts use canonical envelope equality, evict oldest entries, and pin only the latest successful draws", async () => {
  const { service, calls, ask } = fixture({
    async execute(request) {
      if (request.id === "failed") throw new WireError("shader_failed", "Compile failed", [{ text: "error" }]);
      return { id: request.id };
    },
  });
  const prepare = wire("run.prepare", "prepare", { lease, bindings: { b: { x: 2 }, a: { x: 1 } } });
  assert.deepEqual(await service.dispatch(prepare, peer), { id: "prepare" });
  assert.deepEqual(await service.dispatch({ ...prepare, params: { bindings: { a: { x: 1 }, b: { x: 2 } }, lease } }, peer),
    { id: "prepare" });
  assert.equal(calls.length, 1);
  await assert.rejects(service.dispatch({ ...prepare, revision: 4 }, peer), { code: "id_conflict" });
  await assert.rejects(service.dispatch(prepare, other), { code: "lease_owned" });
  await assert.rejects(service.dispatch(wire("sample", "sample", { lease }), other), { code: "stale_lease" });
  await assert.rejects(service.dispatch(wire("callback.sample", "callback", { lease }), other), { code: "stale_lease" });
  await assert.rejects(service.dispatch(wire("callback.sample", "callback", { lease: replacement }), peer), { code: "stale_lease" });
  assert.deepEqual(await ask("prepare", other), { state: "unknown" });
  await service.dispatch(wire("run.commit", "commit", { lease }), peer);
  await service.dispatch(wire("slot.configure", "slot", {}), peer);
  await assert.rejects(service.dispatch(wire("uniform.set", "failed", {}), peer), { code: "shader_failed" });
  assert.deepEqual(await ask("failed"), { state: "completed", response: { id: "failed", ok: false,
    error: { code: "shader_failed", message: "Compile failed", diagnostics: [{ text: "error" }] } } });
  for (let index = 0; index < 64; index++) {
    await service.dispatch(wire("run.cancel", "cancel-" + index, { lease }), peer);
  }
  assert.deepEqual(await ask("prepare"), { state: "unknown" });
  assert.deepEqual(await ask("failed"), { state: "unknown" });
  assert.deepEqual(await ask("commit"), { state: "completed", response: { id: "commit", ok: true, result: { id: "commit" } } });
  assert.equal((await ask("slot")).state, "completed");
  assert.equal((await ask("cancel-0")).state, "completed");
  await service.dispatch(wire("run.cancel", "cancel-extra", { lease }), peer);
  assert.deepEqual(await ask("cancel-0"), { state: "unknown" });
  await service.reset();
  assert.deepEqual(await ask("commit"), { state: "unknown" });
  await service.dispatch(prepare, other);
});

test("an admitted draw is pending, then blocks resubmission until exact receipt reconciliation", async () => {
  const draw = deferred<Row>();
  let recoveries = 0;
  const { service, calls, ask } = fixture({
    async execute(request) {
      return request.method === "run.commit" ? draw.promise : {};
    },
    async recoverMutation(id) {
      assert.equal(id, "commit");
      recoveries++;
      if (recoveries === 1) throw new WireError("renderer_uncertain", "Still pending");
      return { frame: 29, commitID: id };
    },
  });
  const commit = wire("run.commit", "commit", { lease, token: "prepare" });
  await service.dispatch(wire("run.prepare", "prepare", { lease }), peer);
  const writing = service.dispatch(commit, peer);
  assert.deepEqual(await ask("commit"), { state: "pending" });
  assert.deepEqual(await ask("commit", other), { state: "unknown" });
  await assert.rejects(service.dispatch(commit, peer), { code: "busy" });
  await assert.rejects(service.dispatch({ ...commit, params: { lease, token: "other" } }, peer), { code: "id_conflict" });
  draw.reject(new WireError("renderer_uncertain", "Lost draw reply"));
  await assert.rejects(writing, { code: "renderer_uncertain" });
  await assert.rejects(service.dispatch(commit, peer), { code: "renderer_uncertain" });
  await assert.rejects(service.dispatch(wire("sample", "sample", { lease }), peer), { code: "prior_draw_unconfirmed" });
  await assert.rejects(service.dispatch(wire("callback.sample", "callback", { lease }), peer), { code: "prior_draw_unconfirmed" });
  assert.deepEqual(await ask("commit"), { state: "pending" });
  const finished = { frame: 29, commitID: "commit" };
  assert.deepEqual(await ask("commit"), { state: "completed", response: { id: "commit", ok: true, result: finished } });
  assert.deepEqual(await service.dispatch(commit, peer), finished);
  assert.equal(calls.filter(request => request.method === "run.commit").length, 1);
});

test("revocation fences a pending writer independently, purges peer receipts, and blocks replacement when unconfirmed", async () => {
  const draw = deferred<Row>();
  const revoked = deferred<void>();
  const entered = deferred<string>();
  const { service, ask } = fixture({
    async execute(request) { return request.method === "run.commit" ? draw.promise : {}; },
    async revoke(id) { entered.resolve(id); await revoked.promise; },
  });
  await service.dispatch(wire("run.prepare", "prepare", { lease }), peer);
  const pending = service.dispatch(wire("run.commit", "commit", { lease }), peer);
  const revoke = service.revoke(peer);
  assert.equal(await entered.promise, lease);
  assert.deepEqual(await ask("prepare"), { state: "unknown" });
  assert.deepEqual(await ask("commit"), { state: "unknown" });
  await assert.rejects(service.dispatch(wire("run.prepare", "new", { lease: replacement }), other), { code: "busy" });
  revoked.reject(new WireError("renderer_timeout", "Fence reply lost"));
  await assert.rejects(revoke, { code: "renderer_timeout" });
  draw.resolve({ frame: 99 });
  await assert.rejects(pending, { code: "unpaired" });
  assert.deepEqual(await ask("commit"), { state: "unknown" });
  await assert.rejects(service.dispatch(wire("run.prepare", "new", { lease: replacement }), other),
    { code: "revoked_lease_unconfirmed" });
  await assert.rejects(service.dispatch(wire("sample", "sample", { lease }), other),
    { code: "revoked_lease_unconfirmed" });
  await service.reset();
  await service.dispatch(wire("run.prepare", "new", { lease: replacement }), other);
});

test("a fence can run while a normal operation is pending and reset drops its stale late reply", async () => {
  const draw = deferred<Row>();
  let fenced: Row | undefined;
  const { service, ask } = fixture({
    async execute(request) { return request.method === "run.commit" ? draw.promise : {}; },
    async fence(request) { fenced = request.params; return { lease: request.params.lease }; },
  });
  await service.dispatch(wire("run.prepare", "prepare", { lease }), peer);
  const pending = service.dispatch(wire("run.commit", "commit", { lease }), peer);
  await service.dispatch(wire("run.fence", "fence", { lease }), peer);
  assert.deepEqual(fenced, { lease });
  assert.equal((await ask("fence")).state, "completed");
  await service.reset();
  draw.resolve({ frame: 99 });
  await assert.rejects(pending, { code: "draft_state_lost" });
  assert.deepEqual(await ask("commit"), { state: "unknown" });
  assert.deepEqual(await ask("fence"), { state: "unknown" });
  await service.dispatch(wire("run.prepare", "new", { lease: replacement }), other);
});

test("snapshot requires the exact owned lease, has one slot, and keeps a concurrent mutation usable", async () => {
  const capture = deferred<ReturnType<typeof still>>();
  const control = deferred<Row>();
  const reflecting = deferred<Row>();
  const sampling = deferred<Row>();
  const snapshot = wire("frame.snapshot", "snapshot", { lease, commitID: "commit" });
  let captures = 0;
  const { service, calls, ask } = fixture({
    async captureFrame() { captures++; return capture.promise; },
    async execute(request) {
      if (request.method === "uniform.set") return control.promise;
      if (request.method === "reflect") return reflecting.promise;
      if (request.method === "sample") return sampling.promise;
      return {};
    },
  });
  await assert.rejects(service.dispatch(snapshot, peer), { code: "stale_lease" });
  assert.equal(captures, 0);
  assert.deepEqual(calls, []);
  await service.dispatch(wire("run.prepare", "prepare", { lease }), peer);
  await assert.rejects(service.dispatch(snapshot, other), { code: "stale_lease" });
  await assert.rejects(service.dispatch({ ...snapshot, params: { lease: replacement } }, peer), { code: "stale_lease" });
  const capturing = service.dispatch(snapshot, peer);
  await assert.rejects(service.dispatch({ ...snapshot, id: "another" }, peer), { code: "busy" });
  assert.equal((await ask("snapshot")).state, "unknown");
  assert.equal(captures, 1);
  const setting = service.dispatch(wire("uniform.set", "set"), peer);
  assert.equal(calls.at(-1)?.method, "uniform.set");
  capture.resolve(still());
  await assert.rejects(capturing, { code: "stale_frame" });
  control.resolve({ gain: 0.5 });
  assert.deepEqual(await setting, { gain: 0.5 });
  const reflectingDraft = service.dispatch(wire("reflect", "reflect"), peer);
  assert.deepEqual(await service.dispatch(snapshot, peer), still().frame, "Reflection does not own the draw");
  reflecting.resolve({ revision: 3 });
  assert.deepEqual(await reflectingDraft, { revision: 3 });
  const samplingDraft = service.dispatch(wire("sample", "sample", { lease }), peer);
  assert.deepEqual(await service.dispatch(snapshot, peer), still().frame, "Same-revision samples can overlap capture");
  sampling.resolve({ revision: 3 });
  assert.deepEqual(await samplingDraft, { revision: 3 });
});

test("snapshot checks the full serialized frame ceiling, revocation, and native identity at delivery", async () => {
  const request = wire("frame.snapshot", "snapshot_" + "x".repeat(55), { lease, commitID: "commit" });
  const overhead = Buffer.byteLength(JSON.stringify({ id: request.id, ok: true, result: still("").frame })) + 1;
  const largest = "A".repeat(previewFrameLimit - overhead);
  let reply = Promise.resolve(still(largest));
  const { service, ask } = fixture({ async captureFrame() { return reply; } });
  await service.dispatch(wire("run.prepare", "prepare", { lease }), peer);
  const frame = await service.dispatch(request, peer);
  assert.equal(Buffer.byteLength(JSON.stringify({ id: request.id, ok: true, result: frame })) + 1, previewFrameLimit);
  reply = Promise.resolve(still(largest + "A"));
  await assert.rejects(service.dispatch(request, peer), { code: "frame_omitted" });
  assert.equal((await ask(request.id)).state, "unknown");

  reply = Promise.resolve({ ...still(), isCurrent: () => false });
  await assert.rejects(service.dispatch(request, peer), { code: "stale_frame" });
  const pending = deferred<ReturnType<typeof still>>();
  reply = pending.promise;
  const capturing = service.dispatch(request, peer);
  await service.revoke(peer);
  pending.resolve(still());
  await assert.rejects(capturing, { code: "stale_frame" });
  await assert.rejects(service.dispatch(request, peer), { code: "stale_lease" });
});

test("live and still share the frame slot through socket reply completion", async () => {
  const capture = deferred<ReturnType<typeof still>>();
  const live = wire("frame.next", "live", { lease, commitID: "commit", credit: replacement });
  const snapshot = wire("frame.snapshot", "still", { lease, commitID: "commit" });
  const { service, calls, ask } = fixture({
    async captureFrame(request) {
      return request.method === "frame.next" ? capture.promise : still();
    },
  });
  await service.dispatch(wire("run.prepare", "prepare", { lease }), peer);
  await assert.rejects(service.dispatch(live, other), { code: "stale_lease" });
  let release: (() => void) | undefined;
  const reading = service.dispatch(live, peer, complete => { release = complete; });
  await assert.rejects(service.dispatch(snapshot, peer), { code: "busy" });
  const native = { ...still(), frame: { ...still().frame, credit: replacement,
    nativeTiming: { admittedMs: 100, drawMs: 105, readbackMs: 110, encodedMs: 115 } } };
  capture.resolve(native);
  const frame = await reading;
  const timing = frame.hostTiming as { admittedMs: number; relayedMs: number };
  assert.equal(frame.credit, replacement);
  assert.deepEqual(frame.nativeTiming, native.frame.nativeTiming);
  assert.ok(timing.admittedMs <= timing.relayedMs);
  assert.ok(release);
  await assert.rejects(service.dispatch(snapshot, peer), { code: "busy" });
  assert.deepEqual(await service.dispatch(wire("sample", "sample", { lease }), peer), { id: "sample" });
  release();
  assert.deepEqual(await service.dispatch(snapshot, peer), still().frame);
  assert.equal((await ask(live.id)).state, "unknown");
  assert.deepEqual(calls.map(request => request.method), ["run.prepare", "sample"]);
});
