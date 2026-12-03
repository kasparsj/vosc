import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, X509Certificate } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createServer, type TLSSocket } from "node:tls";
import { parseDocument, parseProject, replay, sourceName, sourceWithText, titleFor, writeReplay } from "../src/draft-project";
import { builtInHydraExamples, feedbackExample, feedbackExampleSource, feedbackRelayExample } from "../src/feedback-example";
import { hash, HostError } from "../src/local-state";
import { readSample } from "../src/osc-samples";
import { TRIODE_COMPILER_ID } from "vosc-triode-identity";
import { compileHydra } from "../src/hydra-compiler";
import { evaluateHydraPatch, patchErrorLocation } from "../src/hydra-patch";
import { Workspace } from "../src/workspace";
import { HostClient, isLoopbackHost, reportedError } from "../src/host-client";
import { Importer } from "../src/importer";
import { CALLBACK_UNIFORM, type AcceptedRendering, type DraftBackend, type DraftProject, type DraftSource, type DraftUniform, type Peer, type PreviewFrame, type ReflectedDraft } from "../src/contracts";

const SOURCE_BYTES = Buffer.from("#version 330\nuniform vec3 tone;\nout vec4 color;\nvoid main() { color = vec4(tone, 1); }");
const SOURCE: DraftSource = { name: "tone.frag", origin: "Test source", digest: hash(SOURCE_BYTES),
  base64: SOURCE_BYTES.toString("base64") };
const PEER: Peer = { target: "acd631f3-2b03-4d5e-b129-29cadff3ed18", fingerprint: "0".repeat(64),
  endpoint: { host: "127.0.0.1", port: 37209 } };
const PREVIEW_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uAAAAAASUVORK5CYII=";

function oscString(value: string) {
  const buffer = Buffer.alloc((value.length + 4) & ~3);
  buffer.write(value, "ascii");
  return buffer;
}

test("This Mac loopback detection recognizes numeric IPv4, IPv6 and mapped addresses", () => {
  for (const address of ["127.0.0.1", "127.33.1.9", "::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1", "::FFFF:7F01:1"]) {
    assert.equal(isLoopbackHost(address), true, address);
  }
  for (const address of ["localhost", "127.300.0.1", "::", "::ffff:192.0.2.1", "192.168.1.153"]) {
    assert.equal(isLoopbackHost(address), false, address);
  }
});

test("the OSC relay accepts only one configured-shape normalized amplitude", () => {
  const sample = Buffer.alloc(4);
  sample.writeFloatBE(0.5);
  const packet = (slot: string, address = "/input/data", signature = ",sf", value = sample) =>
    Buffer.concat([oscString(address), oscString(signature), oscString(slot), value]);
  assert.deepEqual(readSample(packet("s0123456789ab")), { slot: "s0123456789ab", value: 0.5 });
  assert.equal(readSample(packet("*")), null);
  assert.equal(readSample(packet("s0123456789ab", "/input/set")), null);
  assert.equal(readSample(packet("s0123456789ab", "/input/data", ",si")), null);
  sample.writeFloatBE(1.4);
  assert.equal(readSample(packet("s0123456789ab")), null);
  sample.writeFloatBE(Number.NaN);
  assert.equal(readSample(packet("s0123456789ab")), null);
});

test("a typed project serializes range and sibling fixed components as native OSC tokens", async () => {
  const project: DraftProject = { format: "vosc.authoring.draft", version: 1, title: "Tone",
    destination: PEER, source: SOURCE, slots: [{ id: "s0123456789ab", label: "Kick", default: 0 }],
    bindings: [
      { name: "tone", component: 0, binding: { mode: "fixed", value: 0.2 } },
      { name: "tone", component: 1, binding: { mode: "range", slot: "s0123456789ab", low: 0.1, high: 0.9 } },
      { name: "tone", component: 2, binding: { mode: "fixed", value: 1 } },
    ] };
  assert.deepEqual(parseProject(project), project);
  const manifest = replay(project);
  assert.deepEqual(manifest.commands.at(-1), { address: "/shader/var", args: [
    { type: "i", value: 0 }, { type: "s", value: "tone" },
    { type: "f", value: 0.2 }, { type: "s", value: "(0.1)+(0.8)*in_s0123456789ab" }, { type: "f", value: 1 },
  ] });
  assert.throws(() => parseProject({ ...project, slots: [] }), /configured slot/);
  assert.throws(() => parseProject({ ...project, source: { ...SOURCE, digest: "a".repeat(64) } }), /digest/);
  const output = await mkdtemp(join(tmpdir(), "vosc-native-recipe-"));
  try {
    const recipe = await readFile(await writeReplay(output, project), "utf8");
    assert.deepEqual(JSON.parse(recipe), manifest);
    assert.equal(recipe.match(/"type": "f",\s*"value": 1\.0\s*}/g)?.length, 2);
    assert.match(recipe, /"type": "i",\s*"value": 1\s*}/);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test("generated and saved titles satisfy native single-line rules without changing source provenance", () => {
  const project: DraftProject = { format: "vosc.authoring.draft", version: 1, title: "Tone",
    destination: PEER, source: SOURCE, slots: [], bindings: [] };
  for (const [name, title] of [[" \t.frag", "VOSC Draft"], [" \r\n\t.frag", "VOSC Draft"],
    ["  Gaisma\r\nMēness\r星\n✨ .frag", "Gaisma Mēness 星 ✨"], ["Rīgas ēna 🌙.frag", "Rīgas ēna 🌙"]]) {
    const source = { ...SOURCE, name: sourceName(`folder/${name}`), origin: `repo @ commit · folder/${name}` };
    assert.equal(titleFor(source), title);
    const parsed = parseProject({ ...project, source, title });
    assert.deepEqual(parsed.source, source);
    assert.equal(replay(parsed).title, title);
  }
  for (const title of ["", " \t ", "Gaisma\nMēness", "Gaisma\rMēness", "bad\u0000title", "🌙".repeat(513)]) {
    assert.throws(() => parseProject({ ...project, title }), /title must be a nonempty single-line string/);
    assert.throws(() => replay({ ...project, title }), /title must be a nonempty single-line string/);
  }
  assert.equal(replay({ ...project, title: "🌙".repeat(512) }).title, "🌙".repeat(512));
});

class FixtureHost {
  peer: Peer | null = PEER;
  state: ReflectedDraft = { target: PEER.target, epoch: "epoch-a", revision: 0, needsRestore: true, inlinePreview: true, livePreview: true,
    uniforms: [], slots: [] };
  validatedUniforms: DraftUniform[] = [{ name: "tone", values: [0, 0.25, 0.75], writable: true, owner: "layer", type: "vec3" }];
  onReflect?: (snapshot: ReflectedDraft) => Promise<ReflectedDraft>;
  onConnect?: () => Promise<Peer>;
  onValidate?: () => Promise<void>;
  mutations = 0;
  lostNext = false;
  uncertainControl = false;
  controlError: HostError | null = null;
  sampleError: HostError | null = null;
  sampleCount = 0;
  samples: { lease: string; sequence: number; revision: number }[] = [];
  requested: { id?: string; method: string; params: Record<string, unknown> }[] = [];
  prepared: { id: string; params: Record<string, unknown>; bindings: Record<string, unknown>;
    rendering?: AcceptedRendering } | null = null;
  autoBackend: DraftBackend = "webgpu";
  webgpuUniforms?: DraftUniform[];
  webgpuRange?: { name: string; component: number; slot: string; low: number; high: number };
  wrongWebgpuSample?: "sequence" | "backend" | "source";
  webgpuSampleReadback?: number;
  translation = { artifactDigest: "a".repeat(64), compilerIdentity: "b".repeat(64) };
  conflicts: { name: string; reason: string }[] = [];
  compileError: HostError | null = null;
  commitReply: "valid" | "lost" | "wrong" = "valid";
  receiptAvailable = true;
  onCommit?: () => Promise<void>;
  onPreviewFrame?: (image: PreviewFrame) => Promise<PreviewFrame>;
  private previewFrameNumber = 0;
  onSample?: () => Promise<void>;
  onCallback?: (drawn: ReflectedDraft) => Promise<ReflectedDraft>;
  afterCommit?: () => Promise<void>;
  corruptRunReceipt?: (state: ReflectedDraft) => void;
  unreachablePorts = new Set<number>();
  sessionRequests: { method: string; port: number; recovery: boolean }[] = [];

  session() {
    const peer = this.peer!;
    const dispatch = (recovery: boolean, ...args: Parameters<FixtureHost["rpc"]>) => {
      const port = peer.endpoint.port;
      this.sessionRequests.push({ method: args[0], port, recovery });
      if (this.unreachablePorts.has(port)) {
        return Promise.reject(new HostError("host_unreachable", "Old endpoint is gone."));
      }
      return this.rpc(...args);
    };
    return { peer, isSelected: () => this.peer === peer, rpc: (...args: Parameters<FixtureHost["rpc"]>) => {
      assert.equal(this.peer?.target, peer.target, "writes must remain on the selected target");
      assert.equal(this.peer?.fingerprint, peer.fingerprint, "writes must stay on the selected certificate");
      assert.equal(this.peer?.endpoint.port, peer.endpoint.port, "writes must stay on the selected port");
      return dispatch(false, ...args);
    }, recover: (...args: Parameters<FixtureHost["rpc"]>) => dispatch(true, ...args) };
  }
  lost?: { id: string; ok: boolean; result: ReflectedDraft };
  async rpc(method: string, params: Record<string, unknown>, expected?: { epoch: string; revision: number }, id?: string) {
    this.requested.push({ id, method, params });
    if (method === "reflect") {
      const snapshot = structuredClone(this.state);
      const reflect = this.onReflect;
      this.onReflect = undefined;
      if (!this.receiptAvailable) delete snapshot.receipt;
      return reflect ? reflect(snapshot) : snapshot;
    }
    if (method === "receipt.get") {
      if (!this.receiptAvailable || params.id !== this.lost?.id) return { state: "unknown" };
      return { state: "completed", response: this.lost };
    }
    if (method === "run.fence") {
      if (this.prepared?.params.lease === params.lease) this.prepared = null;
      return { target: this.state.target, epoch: expected?.epoch, lease: params.lease };
    }
    assert.equal(expected?.epoch, this.state.epoch);
    assert.equal(expected?.revision, this.state.revision);
    if (method === "frame.next") {
      assert.equal(params.lease, this.state.lease);
      assert.equal(params.commitID, this.state.commitID);
      const { target, epoch, revision, commitID, lease, backend, frame } = this.state;
      this.previewFrameNumber = Math.max(this.previewFrameNumber + 1, frame! + 1);
      const image: PreviewFrame = { target, epoch, revision, commitID: commitID!, lease: lease!,
        backend: backend ?? "opengl", frame: this.previewFrameNumber, width: 1, height: 1, format: "png",
        dataBase64: PREVIEW_PNG, credit: String(params.credit),
        nativeTiming: { admittedMs: 100, drawMs: 123, readbackMs: 125, encodedMs: 126 },
        hostTiming: { admittedMs: 255, relayedMs: 281 } };
      return this.onPreviewFrame ? this.onPreviewFrame(image) : image;
    }
    if (method === "sample") {
      this.sampleCount += 1;
      this.samples.push({ lease: String(params.lease), sequence: Number(params.sequence), revision: expected!.revision });
      if (this.onSample) await this.onSample();
      if (this.sampleError) throw this.sampleError;
      if (this.state.webgpuControls) {
        const state = this.state;
        const value = Number(params.value);
        const range = this.webgpuRange;
        if (range?.slot === params.slot) {
          const uniform = state.uniforms.find(item => item.name === range.name)!;
          uniform.values[range.component] = Math.fround(range.low + (range.high - range.low) * value);
        }
        state.frame = state.frame! + 1;
        state.samples = { ...state.samples, [String(params.slot)]: this.webgpuSampleReadback ?? value };
        const sequence = Number(params.sequence) + Number(this.wrongWebgpuSample === "sequence");
        const backend = this.wrongWebgpuSample === "backend" ? "opengl" : "webgpu";
        const source_digest = this.wrongWebgpuSample === "source" ? "c".repeat(64) : state.sourceDigest;
        return structuredClone({ ...state, receipt: {
          id: id!, revision: state.revision, frame: state.frame, status: "rendered", external_epoch: 0,
          result: { lease: params.lease, sequence, scene: { frame: state.frame, rendered_revision: state.revision, backend,
            draft_activation: { lease: state.lease, commit_id: state.commitID, source_digest } } },
        } });
      }
      return structuredClone(this.state);
    }
    if (method === "callback.sample") {
      const state = this.state;
      assert.equal(state.callbackUniform, CALLBACK_UNIFORM);
      const uniform = state.uniforms.find(item => item.name === CALLBACK_UNIFORM)!;
      uniform.values = [Number(params.value)];
      const frame = state.frame! + 1;
      state.frame = frame;
      const drawn = structuredClone({ ...state, receipt: {
        id: id!, revision: state.revision, frame, status: "rendered", external_epoch: 0,
        result: { lease: params.lease, sequence: params.sequence, scene: { frame, rendered_revision: state.revision } },
      } });
      return this.onCallback?.(drawn) ?? drawn;
    }
    if (method === "run.prepare") {
      await this.onValidate?.();
      if (this.compileError) throw this.compileError;
      const bindings = { ...params.bindings as Record<string, { type?: string; components: unknown[] }> };
      for (const binding of Object.values(bindings)) binding.type ??= ["float", "vec2", "vec3", "vec4"][binding.components.length - 1];
      for (const issue of this.conflicts) delete bindings[issue.name];
      const { backend: preference, artifactDigest: _pinned, compilerIdentity: _compiler, ...attempt } = params;
      if (preference) assert.equal(this.state.webgpuAuto, true);
      const actual = preference === "auto" ? this.autoBackend : preference;
      const rendering: AcceptedRendering | undefined = actual === "webgpu" ?
        { backend: "webgpu", ...(params.language === "wgsl" ? {} : this.translation) } :
        actual === "opengl" ? { backend: "opengl" } : undefined;
      this.prepared = { id: id!, params, bindings, rendering };
      return { ...attempt, ...rendering, target: this.state.target, epoch: expected?.epoch, revision: expected?.revision, sourceDigest: params.sha256,
        token: id, controlDigest: SOURCE.digest, bindings, conflicts: this.conflicts };
    }
    if (method === "run.cancel") {
      this.prepared = null;
      return { target: this.state.target, ...expected };
    }
    if (this.controlError && (method === "uniform.set" || method === "slot.configure")) throw this.controlError;
    this.mutations += 1;
    if (method === "run.commit") {
      const prepared = this.prepared;
      await this.onCommit?.();
      if (!prepared || this.prepared !== prepared) throw new HostError("stale_candidate", "The candidate was revoked.");
      this.prepared = null;
      assert.equal(prepared.id, params.token);
      const staged = prepared.params;
      const revision = this.state.revision + 1;
      const frame = revision * 2;
      const rendering = prepared.rendering;
      const backend = rendering?.backend ?? (staged.language === "wgsl" ? "webgpu" : undefined);
      const translated = rendering?.backend === "webgpu" && Boolean(rendering.artifactDigest);
      const nativeRender = backend ? { backend, first_frame: frame,
        ...(translated ? { artifact_digest: this.translation.artifactDigest, compiler_identity: this.translation.compilerIdentity } : {}),
      } : {};
      const runIdentity = { lease: staged.lease, token: prepared.id, source_digest: staged.sha256,
        control_digest: SOURCE.digest, commit_id: id };
      const webgpuControls = backend === "webgpu" && this.webgpuUniforms !== undefined;
      const uniforms = structuredClone(backend === "webgpu" ? this.webgpuUniforms ?? [] : this.validatedUniforms);
      for (const uniform of uniforms) {
        const binding = (prepared.bindings[uniform.name] as { components: { fixed?: number }[] } | undefined);
        binding?.components.forEach(({ fixed }, i) => { if (fixed !== undefined) uniform.values[i] = Math.fround(fixed); });
      }
      this.state = { ...this.state, revision, frame, backend, needsRestore: false, sourceDigest: String(staged.sha256), uniforms,
        webgpuControls: webgpuControls || undefined,
        artifactDigest: translated ? this.translation.artifactDigest : undefined,
        compilerIdentity: translated ? this.translation.compilerIdentity : undefined,
        callbackUniform: uniforms.some(uniform => uniform.name === CALLBACK_UNIFORM) ? CALLBACK_UNIFORM : undefined,
        lease: String(staged.lease), token: prepared.id, commitID: id, controlDigest: SOURCE.digest,
        runSequence: Number(staged.runSequence), editSequence: Number(staged.editSequence), generation: Number(staged.generation),
        documentId: String(staged.documentId), slots: staged.slots as ReflectedDraft["slots"],
        receipt: { id: id!, revision, frame, status: "rendered", external_epoch: 0, result: {
          ...runIdentity, ...nativeRender,
          scene: { rendered_revision: revision, frame, backend,
            ...(rendering ? { draft_activation: { ...runIdentity, ...nativeRender } } : {}),
            layers: backend === "webgpu" ? [] : [{ shader: { loaded: true, program: revision } }] },
        } } };
      this.corruptRunReceipt?.(this.state);
      const result = structuredClone(this.state);
      await this.afterCommit?.();
      if (this.commitReply === "lost") {
        this.lost = { id: id!, ok: true, result };
        throw new HostError("host_closed", "Reply lost", id);
      }
      if (this.commitReply === "wrong") return { ...result, commitID: "different request" };
      return result;
    } else if (method === "slot.configure") {
      this.state.slots.push(params as unknown as ReflectedDraft["slots"][number]);
    } else if (method === "uniform.set") {
      const uniform = this.state.uniforms.find(uniform => uniform.name === params.name)!;
      if (params.mode === "fixed") uniform.values[Number(params.component)] = Math.fround(Number(params.value));
      else if (this.state.webgpuControls) {
        this.webgpuRange = { name: uniform.name, component: Number(params.component), slot: String(params.slot),
          low: Number(params.low), high: Number(params.high) };
        uniform.values[Number(params.component)] = Math.fround(Number(params.low));
      }
    } else {
      throw new Error("Unexpected operation " + method);
    }
    this.state.revision += 1;
    this.state.frame = this.state.revision * 2;
    this.state.receipt = { id: id!, frame: this.state.frame, revision: this.state.revision, external_epoch: 0, status: "rendered" };
    const result = structuredClone(this.state);
    if (this.lostNext) {
      this.lostNext = false;
      this.lost = { id: id!, ok: true, result };
      if (this.uncertainControl) throw new HostError("renderer_uncertain", "Waiting for the native draw.");
      throw new HostError("host_closed", "Reply lost", id);
    }
    return result;
  }

  async connectRemembered() {
    const peer = await this.onConnect?.();
    if (!peer) throw new Error("Configure test host connection");
    this.peer = peer;
    this.state = { target: peer.target, epoch: "epoch-b", revision: 0, uniforms: [], slots: [],
      needsRestore: true, inlinePreview: true, livePreview: true };
    return peer;
  }

  disconnect() { this.peer = null; }
}

test("the Editor admits one live credit at a time and requires increasing draws from the accepted activation", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  assert.equal((await workspace.openSource(SOURCE)).previewTicket, null);
  const accepted = await workspace.run();
  const ticket = accepted.previewTicket!;
  assert.ok(ticket);
  assert.equal(accepted.previewAgeLimitMs, 500);
  assert.deepEqual(await workspace.requestPreviewFrame("unknown", randomUUID()), { status: "skipped", reason: "stale_authority" });
  assert.deepEqual(await workspace.requestPreviewFrame(ticket, "not a nonce"), { status: "skipped", reason: "stale_authority" });
  const credit = randomUUID();
  const first = await workspace.requestPreviewFrame(ticket, credit);
  assert.equal(first.status, "frame");
  if (first.status !== "frame") return;
  const image = first.frame;
  assert.equal(image.credit, credit);
  assert.equal(image.commitID, accepted.drawnReceipt?.id);
  assert.equal(image.revision, accepted.reflected?.revision);
  assert.equal(image.backend, "opengl");
  assert.deepEqual(await workspace.requestPreviewFrame(ticket, randomUUID()), { status: "skipped", reason: "credit_in_flight" });
  assert.equal(workspace.settlePreviewFrame(ticket, randomUUID(), image.frame), false);
  assert.equal(workspace.settlePreviewFrame(ticket, credit, image.frame), true);
  assert.equal(workspace.settlePreviewFrame(ticket, credit, image.frame), false);
  assert.equal(host.requested.filter(item => item.method === "frame.next").length, 1);
  host.onPreviewFrame = async newer => ({ ...newer, frame: image.frame });
  assert.deepEqual(await workspace.requestPreviewFrame(ticket, randomUUID()), { status: "skipped", reason: "non_monotonic_draw" });
  host.onPreviewFrame = undefined;
  const next = await workspace.requestPreviewFrame(ticket, randomUUID());
  assert.equal(next.status, "frame");
  if (next.status === "frame") {
    assert.ok(next.frame.frame > image.frame);
    assert.equal(workspace.settlePreviewFrame(ticket, next.frame.credit, null), false);
  }
  assert.equal((await workspace.requestPreviewFrame(ticket, randomUUID())).status, "frame");
});

test("a live response with wrong identity, draw, timing, credit, or PNG cannot be admitted", async () => {
  for (const change of [{ epoch: "old" }, { lease: "another" }, { commitID: "different" },
    { revision: 0 }, { backend: "webgpu" }, { frame: 0 }, { width: 2 },
    { credit: randomUUID() }, { nativeTiming: { admittedMs: 123, drawMs: 112, readbackMs: 112, encodedMs: 112 } },
    { dataBase64: "invalid" }, { dataBase64: "a".repeat(240 * 1024) }] as const) {
    const host = new FixtureHost();
    const workspace = new Workspace(host as unknown as HostClient);
    await workspace.openSource(SOURCE);
    const ticket = (await workspace.run()).previewTicket!;
    host.onPreviewFrame = async image => ({ ...image, ...change });
    const credit = randomUUID();
    assert.deepEqual(await workspace.requestPreviewFrame(ticket, credit), { status: "skipped", reason: "preview_protocol" });
    assert.equal(workspace.settlePreviewFrame(ticket, credit, host.state.frame! + 1), false);
    assert.equal(workspace.view().previewReady, true);
  }
});

test("in-flight Runs pause new preview credits and resume on the accepted draw authority", async () => {
  for (const [mode, outcome] of [["manual", "failed"], ["automatic", "drawn"]] as const) {
    const host = new FixtureHost();
    const workspace = new Workspace(host as unknown as HostClient);
    await workspace.openSource(SOURCE);
    const initial = await workspace.run();
    const ticket = initial.previewTicket!;
    const releaseFrame = Promise.withResolvers<void>();
    host.onPreviewFrame = async frame => { await releaseFrame.promise; return frame; };
    const currentCredit = workspace.requestPreviewFrame(ticket, randomUUID());
    const countCredits = () => host.requested.filter(item => item.method === "frame.next").length;
    assert.equal(countCredits(), 1);
    const checking = Promise.withResolvers<void>();
    const releaseRun = Promise.withResolvers<void>();
    host.onReflect = async state => {
      checking.resolve();
      await releaseRun.promise;
      return state;
    };
    if (outcome === "failed") host.compileError = new HostError("shader_failed", "The candidate failed to compile.");
    setSource(workspace, "// Edited candidate\n" + SOURCE_BYTES.toString());
    const run = workspace.run(mode);
    const paused = { status: "skipped", reason: "run_in_flight" };
    assert.deepEqual(await workspace.requestPreviewFrame(ticket, randomUUID()), paused);
    await checking.promise;
    releaseFrame.resolve();
    const settling = await currentCredit;
    assert.equal(settling.status, "frame");
    if (settling.status === "frame") {
      assert.equal(workspace.settlePreviewFrame(ticket, settling.frame.credit, settling.frame.frame), true);
    }
    assert.deepEqual(await workspace.requestPreviewFrame(ticket, randomUUID()), paused);
    assert.equal(countCredits(), 1);
    assert.equal(workspace.view().previewRestoreRequired, false);
    releaseRun.resolve();
    const completed = await run;
    assert.equal(completed.run.phase, outcome);
    if (outcome === "failed") assert.equal(completed.previewTicket, ticket);
    else {
      assert.notEqual(completed.previewTicket, ticket);
      assert.deepEqual(await workspace.requestPreviewFrame(ticket, randomUUID()),
        { status: "skipped", reason: "stale_authority" });
    }
    const resumed = await workspace.requestPreviewFrame(completed.previewTicket, randomUUID());
    assert.equal(resumed.status, "frame");
    if (resumed.status === "frame") {
      assert.equal(resumed.frame.commitID, completed.reflected?.commitID);
      assert.equal(resumed.frame.revision, completed.reflected?.revision);
    }
    assert.equal(countCredits(), 2);
  }
});

test("a delayed live frame is fenced across a draft, host, reconnect, renderer epoch, or activation change", async () => {
  for (const change of ["document", "host", "reconnect", "epoch", "activation"] as const) {
    const host = new FixtureHost();
    const workspace = new Workspace(host as unknown as HostClient);
    await workspace.openSource(SOURCE);
    const ticket = (await workspace.run()).previewTicket!;
    const release = Promise.withResolvers<void>();
    host.onPreviewFrame = async image => { await release.promise; return image; };
    const credit = randomUUID();
    const captured = workspace.requestPreviewFrame(ticket, credit);
    switch (change) {
    case "document": await workspace.openSource(SOURCE); break;
    case "host": host.peer = { ...PEER, fingerprint: "1".repeat(64) }; break;
    case "reconnect":
      host.onConnect = async () => ({ ...PEER });
      await workspace.connectRemembered(PEER.fingerprint);
      break;
    case "epoch":
      host.state = { ...host.state, epoch: "epoch-b", needsRestore: true };
      await workspace.reflect();
      break;
    case "activation": await workspace.run(); break;
    }
    release.resolve();
    assert.deepEqual(await captured, { status: "skipped", reason: "stale_authority" }, change);
    assert.equal(workspace.settlePreviewFrame(ticket, credit, 3), false, change);
  }
});

test("changing accepted controls invalidates a decoded frame without replacing activation authority", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const ticket = (await workspace.run()).previewTicket!;
  const prior = await workspace.requestPreviewFrame(ticket, randomUUID());
  assert.equal(prior.status, "frame");
  if (prior.status !== "frame") return;
  const update = await workspace.bindComponent("tone", 0, { mode: "fixed", value: 0.4 });
  assert.equal(update.previewTicket, ticket);
  assert.equal(workspace.settlePreviewFrame(ticket, prior.frame.credit, prior.frame.frame), false);
  const next = await workspace.requestPreviewFrame(ticket, randomUUID());
  assert.equal(next.status, "frame");
  if (next.status !== "frame") return;
  assert.equal(next.frame.commitID, prior.frame.commitID);
  assert.ok(next.frame.revision > prior.frame.revision);
  assert.equal(workspace.settlePreviewFrame(ticket, next.frame.credit, next.frame.frame), true);
});

test("a live transport loss leaves accepted controls and requires explicit same-host Restore on a new lease", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const accepted = await workspace.run();
  const ticket = accepted.previewTicket!;
  host.onPreviewFrame = async () => { throw new HostError("host_unreachable", "Disconnected."); };
  assert.deepEqual(await workspace.requestPreviewFrame(ticket, randomUUID()), { status: "restore", reason: "host_unreachable" });
  const lost = workspace.view();
  assert.equal(lost.previewRestoreRequired, true);
  assert.equal(lost.previewTicket, null);
  assert.equal(lost.document?.acceptedArtifact?.id, accepted.document?.acceptedArtifact?.id);
  assert.equal(host.requested.filter(item => item.method === "run.fence").length, 0);
  host.onConnect = async () => ({ ...PEER });
  const reconnected = await workspace.connectRemembered(PEER.fingerprint);
  assert.equal(reconnected.previewTicket, null);
  assert.throws(() => workspace.run(), { code: "restore_required" });
  const restored = await workspace.restore();
  assert.equal(restored.previewRestoreRequired, false);
  assert.notEqual(restored.previewTicket, ticket);
  assert.notEqual(restored.reflected?.lease, accepted.reflected?.lease);
});

test("one explicit Restore can negotiate a freshly retired route on the same host", async () => {
  const host = new FixtureHost();
  host.peer = { ...PEER, endpoint: { ...PEER.endpoint, host: "192.0.2.1" } };
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const accepted = await workspace.run();
  await workspace.disconnect();
  host.onConnect = async () => ({ ...PEER, endpoint: { ...PEER.endpoint, host: "127.0.0.1" } });
  const linked = await workspace.connectRemembered(PEER.fingerprint);
  assert.equal(linked.previewTicket, null);
  host.state = { target: PEER.target, epoch: "epoch-a", revision: 1, needsRestore: true,
    inlinePreview: true, livePreview: true, editorPublication: true, uniforms: [], slots: [] };

  host.onValidate = async () => {
    host.onValidate = undefined;
    host.state = { ...host.state, epoch: "epoch-b", revision: 0 };
    throw new HostError("renderer_route_changed", "The renderer route changed.");
  };
  const start = host.requested.length;
  const restored = await workspace.restore();
  const calls = host.requested.slice(start).filter(row => row.method.startsWith("run."));
  assert.deepEqual(calls.map(row => row.method), ["run.prepare", "run.prepare", "run.commit"], restored.run.message);
  assert.notEqual(calls[0].params.lease, calls[1].params.lease);
  assert.equal(calls[0].params.sha256, calls[1].params.sha256);
  assert.equal(calls[1].params.lease, calls[2].params.lease);
  assert.equal(restored.reflected?.epoch, "epoch-b");
  assert.equal(restored.run.phase, "drawn");
  assert.notEqual(restored.previewTicket, accepted.previewTicket);
});

test("Restore keeps the old preview frozen when the route retirement does not prove a new epoch", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const accepted = await workspace.run();
  await workspace.disconnect();
  host.onConnect = async () => ({ ...PEER });
  await workspace.connectRemembered(PEER.fingerprint);
  host.onValidate = async () => { throw new HostError("renderer_route_changed", "The renderer route changed."); };
  const start = host.requested.length;
  const stopped = await workspace.restore();
  const calls = host.requested.slice(start).filter(row => ["run.prepare", "run.commit"].includes(row.method));
  assert.deepEqual(calls.map(row => row.method), ["run.prepare"]);
  assert.equal(stopped.run.phase, "restore_required");
  assert.equal(stopped.previewTicket, null);
  assert.equal(stopped.document?.acceptedArtifact?.id, accepted.document?.acceptedArtifact?.id);
});

test("a blackholed preview stream requires explicit same-host Restore on OpenGL and Dawn", async () => {
  for (const backend of ["opengl", "webgpu"] as const) {
    const host = new FixtureHost();
    const peer = { ...PEER, endpoint: { ...PEER.endpoint, host: "192.0.2.10" } };
    host.peer = peer;
    host.autoBackend = backend;
    host.state.webgpuAuto = true;
    const workspace = new Workspace(host as unknown as HostClient);
    await workspace.openSource(SOURCE);
    const drawn = await workspace.run();
    const ticket = drawn.previewTicket!;
    assert.equal(drawn.reflected?.backend, backend);
    assert.equal(drawn.previewAgeLimitMs, 1000);
    const frame = await workspace.requestPreviewFrame(ticket, randomUUID());
    assert.equal(frame.status, "frame");
    if (frame.status !== "frame") continue;
    assert.equal(workspace.settlePreviewFrame(ticket, frame.frame.credit, frame.frame.frame), true);

    host.onPreviewFrame = async () => { throw new HostError("frame_deadline", "No response."); };
    assert.deepEqual(await workspace.requestPreviewFrame(ticket, randomUUID()), { status: "restore", reason: "frame_deadline" });
    host.onPreviewFrame = undefined;
    host.onConnect = async () => ({ ...peer });
    host.onReflect = async state => {
      host.state.webgpuAuto = true;
      return { ...state, webgpuAuto: true };
    };
    const mutationCount = host.mutations;
    const reconnected = await workspace.connectRemembered(peer.fingerprint);
    assert.equal(host.mutations, mutationCount);
    assert.equal(reconnected.previewTicket, null);
    assert.equal(reconnected.previewRestoreRequired, true);
    assert.equal(reconnected.document?.acceptedArtifact?.id, drawn.document?.acceptedArtifact?.id);
    assert.deepEqual(await workspace.requestPreviewFrame(ticket, randomUUID()), { status: "skipped", reason: "stale_authority" });
    assert.throws(() => workspace.run(), { code: "restore_required" });
    const restored = await workspace.restore();
    assert.equal(restored.run.phase, "drawn", JSON.stringify(restored.run));
    assert.equal(restored.previewRestoreRequired, false);
    assert.ok(restored.previewTicket);
    assert.notEqual(restored.previewTicket, ticket);
    assert.notEqual(restored.reflected?.lease, drawn.reflected?.lease);
    assert.notEqual(restored.drawnReceipt?.id, drawn.drawnReceipt?.id);
    assert.equal(restored.reflected?.backend, backend);
  }
});

test("remote readback timeouts latch Restore only after a sustained stall", async t => {
  const host = new FixtureHost();
  host.peer = { ...PEER, endpoint: { ...PEER.endpoint, host: "192.0.2.11" } };
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const ticket = (await workspace.run()).previewTicket!;
  let elapsed = performance.now();
  t.mock.method(performance, "now", () => elapsed);
  const miss = async () => {
    host.onPreviewFrame = async () => {
      elapsed += 500;
      throw new HostError("renderer_timeout", "Readback timeout.");
    };
    return workspace.requestPreviewFrame(ticket, randomUUID());
  };
  assert.deepEqual(await miss(), { status: "skipped", reason: "renderer_timeout" });
  host.onPreviewFrame = undefined;
  const healthy = await workspace.requestPreviewFrame(ticket, randomUUID());
  assert.equal(healthy.status, "frame");
  if (healthy.status === "frame") assert.equal(workspace.settlePreviewFrame(ticket, healthy.frame.credit, healthy.frame.frame), true);

  for (let index = 0; index < 2; index++) {
    elapsed += 34;
    assert.deepEqual(await miss(), { status: "skipped", reason: "renderer_timeout" });
    assert.equal(workspace.view().previewRestoreRequired, false);
  }
  elapsed += 1000; // No credits while the panel is hidden.
  assert.deepEqual(await miss(), { status: "skipped", reason: "renderer_timeout" });
  elapsed += 34;
  assert.deepEqual(await miss(), { status: "skipped", reason: "renderer_timeout" });
  elapsed += 34;
  assert.deepEqual(await miss(), { status: "restore", reason: "renderer_timeout" });
  assert.equal(workspace.view().previewTicket, null);
  assert.equal(workspace.view().previewRestoreRequired, true);
});

for (const integrated of [false, true]) {
  test(`an observed ${integrated ? "integrated" : "remote"} Dawn restart stays frozen until Restore`, async () => {
    const host = new FixtureHost();
    const peer = { ...PEER, endpoint: { ...PEER.endpoint, host: integrated ? "127.0.0.1" : "192.0.2.12" } };
    host.peer = peer;
    host.state.webgpuAuto = true;
    host.state.editorPublication = integrated;
    const workspace = new Workspace(host as unknown as HostClient);
    await workspace.openSource(SOURCE);
    const drawn = await workspace.run();
    assert.equal(drawn.reflected?.backend, "webgpu");
    host.state = { target: peer.target, epoch: "epoch-b", needsRestore: true, revision: 0,
      uniforms: [], slots: [], livePreview: true, webgpuAuto: true, webgpuTranslation: true, editorPublication: integrated };
    const observed = await workspace.reflect();
    assert.equal(observed.previewRestoreRequired, true);
    assert.equal(observed.previewTicket, null);
    host.onConnect = async () => ({ ...peer });
    host.onReflect = async state => {
      host.state.webgpuAuto = true;
      host.state.editorPublication = integrated;
      return { ...state, webgpuAuto: true, editorPublication: integrated };
    };
    const reconnected = await workspace.connectRemembered(peer.fingerprint);
    assert.equal(reconnected.previewRestoreRequired, true);
    assert.equal(reconnected.previewTicket, null);
    assert.throws(() => workspace.run(), { code: "restore_required" });
    const restored = await workspace.restore();
    assert.equal(restored.run.phase, "drawn", JSON.stringify(restored.run));
    assert.equal(restored.reflected?.epoch, "epoch-b");
    assert.ok(restored.previewTicket);
    assert.notEqual(restored.previewTicket, drawn.previewTicket);
    assert.notEqual(restored.reflected?.lease, drawn.reflected?.lease);
  });
}

test("queued and in-flight Runs cannot thaw a preview after transport loss", async () => {
  for (const phase of ["prepare", "commit"] as const) {
    const host = new FixtureHost();
    host.peer = { ...PEER, endpoint: { ...PEER.endpoint, host: "192.0.2.13" } };
    const workspace = new Workspace(host as unknown as HostClient);
    await workspace.openSource(SOURCE);
    const drawn = await workspace.run();
    const ticket = drawn.previewTicket!;
    const drop = Promise.withResolvers<void>();
    host.onPreviewFrame = async () => {
      await drop.promise;
      throw new HostError("frame_deadline", "No response.");
    };
    const frame = workspace.requestPreviewFrame(ticket, randomUUID());
    setSource(workspace, "#version 330\nout vec4 color;\nvoid main() { color = vec4(1); }");

    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const hold = async () => { waiting.resolve(); await resume.promise; };
    if (phase === "prepare") host.onValidate = hold;
    else host.onCommit = hold;
    const pending = workspace.run();
    await waiting.promise;
    await workspace.run(); // Queue another Run before detecting the broken preview stream.
    drop.resolve();
    assert.deepEqual(await frame, { status: "restore", reason: "frame_deadline" });
    host.onPreviewFrame = undefined;
    host.onValidate = undefined;
    host.onCommit = undefined;
    resume.resolve();
    const frozen = await pending;
    assert.equal(frozen.previewTicket, null);
    assert.equal(frozen.previewReady, false);
    assert.equal(frozen.run.phase, "restore_required");
    assert.equal(frozen.document?.acceptedArtifact?.id, drawn.document?.acceptedArtifact?.id);
    assert.equal(host.mutations, phase === "prepare" ? 1 : 2);
    assert.throws(() => workspace.run(), { code: "restore_required" });
    const restored = await workspace.restore();
    assert.equal(restored.run.phase, "drawn", JSON.stringify(restored.run));
    assert.ok(restored.previewTicket);
    assert.notEqual(restored.previewTicket, ticket);
    assert.equal(restored.document?.acceptedArtifact?.sourceDigest, drawn.document?.acceptedArtifact?.sourceDigest);
  }
});

test("same-host re-pairing retires the superseded session and cannot admit its late receipt", async () => {
  for (const duringCommit of [false, true]) {
    const host = Object.assign(new FixtureHost(), {
      async checkPair() {
        this.peer = { ...PEER }; // Replace the pinned connection without changing the paired identity.
        return { state: "approved", peer: this.peer };
      },
    });
    const workspace = new Workspace(host as unknown as HostClient);
    await workspace.openSource(SOURCE);
    const original = await workspace.run();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let pending: ReturnType<Workspace["run"]> | undefined;
    if (duringCommit) {
      setSource(workspace, "#version 330\nout vec4 color;\nvoid main() { color = vec4(1); }");
      host.afterCommit = async () => { entered.resolve(); await release.promise; };
      pending = workspace.run();
      await entered.promise;
    }
    const result = await workspace.checkPair();
    assert.equal(result.state, "approved");
    assert.equal(result.workspace?.previewRestoreRequired, true);
    assert.equal(result.workspace?.previewTicket, null);
    assert.equal(result.workspace?.document?.acceptedArtifact?.id, original.document?.acceptedArtifact?.id);
    release.resolve();
    await pending;
    host.afterCommit = undefined;
    assert.equal(workspace.view().previewTicket, null);
    assert.equal(workspace.view().document?.acceptedArtifact?.id, original.document?.acceptedArtifact?.id);
    assert.throws(() => workspace.run(), { code: "restore_required" });
    assert.ok(host.sessionRequests.some(row => row.recovery && row.method === "run.fence"));
    const restored = await workspace.restore();
    assert.equal(restored.run.phase, "drawn", JSON.stringify(restored.run));
    assert.ok(restored.previewTicket);
    assert.notEqual(restored.reflected?.lease, original.reflected?.lease);
    assert.equal(restored.document?.acceptedArtifact?.sourceDigest, original.document?.acceptedArtifact?.sourceDigest);
  }
});

test("an older host refuses Run and Restore before acquiring a lease and keeps drafts editable", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const accepted = await workspace.run();
  delete host.state.livePreview;
  await workspace.reflect();
  const priorMutations = host.mutations;
  assert.throws(() => workspace.run(), { code: "host_upgrade_required" });
  assert.throws(() => workspace.restore(), { code: "host_upgrade_required" });
  const text = "// edited on an older host\n" + SOURCE_BYTES.toString();
  const edited = setSource(workspace, text);
  assert.equal(edited.source.text, text);
  assert.equal(edited.acceptedArtifact?.id, accepted.document?.acceptedArtifact?.id);
  assert.equal(host.mutations, priorMutations);
  assert.equal(workspace.view().previewTicket, null);
});

async function waitForCallback(condition: () => boolean) {
  for (let elapsed = 0; !condition() && elapsed < 3_000; elapsed += 10) await delay(10);
  assert.ok(condition(), "Timed out waiting for the Editor callback");
}

function callbackHost() {
  const host = new FixtureHost();
  host.validatedUniforms.push({ name: CALLBACK_UNIFORM, type: "float", owner: "layer", writable: false, values: [0.25] });
  return host;
}

test("callback dispatch has no backlog and ignores a draw reply after disconnect", async () => {
  const host = callbackHost();
  const times: number[] = [];
  const workspace = new Workspace(host as unknown as HostClient, undefined, () => {
    times.push(performance.now());
    return times.length / 10 + 0.5;
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    await workspace.activate(async () => SOURCE);
    assert.equal(workspace.view().callback?.value, 0.25);
    await waitForCallback(() => times.length >= 2 && workspace.view().callback?.value !== 0.25);
    assert.ok(times[1] - times[0] >= 99);
    host.onCallback = async drawn => { await gate; return drawn; };
    await waitForCallback(() => times.length >= 3);
    const count = times.length;
    const confirmed = workspace.view().callback?.value;
    await delay(240);
    assert.equal(times.length, count);
    await workspace.disconnect();
    release();
    await delay(120);
    assert.equal(times.length, count);
    assert.deepEqual(workspace.view().callback, { value: confirmed, active: false, error: null });
  } finally {
    release();
    workspace.clear();
  }
});

test("a snapshot freezes the last confirmed callback across Save, disconnect, and offline export", async () => {
  const host = callbackHost();
  const workspace = new Workspace(host as unknown as HostClient, undefined, () => 0.625);
  const dir = await mkdtemp(join(tmpdir(), "vosc-callback-test-"));
  try {
    await workspace.activate(async () => SOURCE);
    const initial = workspace.captureExport();
    const path = join(dir, "test.vosc-draft");
    await workspace.save(path);
    await waitForCallback(() => workspace.view().callback?.value === 0.625);
    assert.equal(workspace.needsSave(), false);
    await workspace.save(path);
    const latest = workspace.captureExport();
    assert.equal(initial.callbackValue, 0.25);
    assert.equal(latest.callbackValue, 0.625);
    await workspace.disconnect();
    await workspace.open(path);
    assert.deepEqual(workspace.view().callback, { value: 0.625, active: false, error: null });
    const recipe = JSON.parse(await readFile(await workspace.export(dir), "utf8"));
    assert.deepEqual(recipe.commands.at(-1), { address: "/shader/var", args: [
      { type: "i", value: 0 }, { type: "s", value: CALLBACK_UNIFORM }, { type: "f", value: 0.625 },
    ] });
  } finally {
    workspace.clear();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a nonfinite callback pauses, survives unrelated changes, and restarts on explicit Restore", async () => {
  const host = callbackHost();
  let invalid = true;
  const workspace = new Workspace(host as unknown as HostClient, undefined, () => invalid ? Infinity : 0.75);
  try {
    await workspace.activate(async () => SOURCE);
    await waitForCallback(() => !!workspace.view().callback?.error);
    assert.equal(workspace.view().callback?.value, 0.25);
    assert.equal(host.requested.some(item => item.method === "callback.sample"), false);
    await assert.rejects(workspace.bindComponent(CALLBACK_UNIFORM, 0, { mode: "fixed", value: 1 }), { code: "invalid_uniform" });
    await workspace.bindComponent("tone", 0, { mode: "fixed", value: 0.5 });
    assert.match(workspace.view().callback?.error ?? "", /finite value/);
    await workspace.disconnect();
    host.onConnect = async () => PEER;
    await workspace.connectRemembered(PEER.fingerprint);
    invalid = false;
    await delay(220);
    assert.equal(host.requested.some(item => item.method === "callback.sample"), false);
    await workspace.restore();
    await waitForCallback(() => workspace.view().callback?.value === 0.75);
    assert.equal(workspace.view().callback?.error, null);
  } finally {
    workspace.clear();
  }
});

test("a lost fixed binding reply is read back and can be saved offline", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  const root = await mkdtemp(join(tmpdir(), "vosc-controller-test-"));
  try {
    assert.equal((await workspace.activate(async () => SOURCE)).previewReady, true);
    host.lostNext = true;
    const changed = await workspace.bindComponent("tone", 1, { mode: "fixed", value: 0.5 });
    assert.deepEqual(changed.reflected?.uniforms[0].values, [0, 0.5, 0.75]);
    assert.equal(changed.previewReady, true);
    const destination = join(root, "Tone.vosc-draft");
    await workspace.save(destination);
    const saved = await readFile(destination, "utf8");
    const missingParent = join(root, "missing");
    const failedDestination = join(missingParent, "Tone.vosc-draft");
    await assert.rejects(workspace.save(failedDestination), { code: "ENOENT" });
    assert.equal(await readFile(destination, "utf8"), saved);
    await mkdir(missingParent);
    await workspace.save(failedDestination);
    assert.equal(await readFile(failedDestination, "utf8"), saved);
    host.state.revision += 1;
    await workspace.save(destination);
    assert.equal(await readFile(destination, "utf8"), saved);

    const reopened = await workspace.open(destination);
    assert.equal(reopened.previewReady, false);
    assert.equal(reopened.project?.bindings[1].binding.mode, "fixed");
    host.state = { ...host.state, epoch: "epoch-b", revision: 0, needsRestore: true };
    const restored = await workspace.restore();
    assert.equal(restored.previewReady, true, JSON.stringify(restored.run));
    assert.deepEqual(restored.reflected?.uniforms[0].values, [0, 0.5, 0.75]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a validation batch never transfers remaining sources to a different selected TLS host", async () => {
  const root = await mkdtemp(join(tmpdir(), "vosc-pinned-validation-"));
  const keyPath = join(root, "key.pem");
  const certPath = join(root, "cert.pem");
  const sockets = new Set<TLSSocket>();
  type Request = { id: string; target: string; method: string; params: { sha256: string } };
  type PinnedFixture = Peer & { leaf: Buffer; rpcPort: number };
  const servers: ReturnType<typeof createServer>[] = [];
  try {
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=VOSC test", "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
    const key = await readFile(keyPath, "utf8");
    const cert = await readFile(certPath, "utf8");
    const leaf = new X509Certificate(cert).raw;
    const start = async (peer: Peer, receive: (request: Request, socket: TLSSocket) => void): Promise<PinnedFixture> => {
      const server = createServer({ key, cert, minVersion: "TLSv1.3" }, socket => {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => sockets.delete(socket));
        socket.setEncoding("utf8");
        let request = "";
        socket.on("data", chunk => {
          request += chunk;
          if (request.endsWith("\n")) receive(JSON.parse(request), socket);
        });
      });
      servers.push(server);
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      return { ...peer, fingerprint: hash(leaf), leaf, rpcPort: address.port };
    };
    const host = new HostClient(root, "unused");
    const mutable = host as unknown as { connected: PinnedFixture; identityPromise: Promise<{ key: string; cert: string }> };
    mutable.identityPromise = Promise.resolve({ key, cert });
    const theseRequests: Request[] = [];
    const otherRequests: Request[] = [];
    const other = await start({ ...PEER, target: "88bce241-f530-49cf-8b86-70354afcbdd3" }, (request, socket) => {
      otherRequests.push(request);
      socket.end("x".repeat(1024 * 1024 + 1));
    });
    const first = await start(PEER, (request, socket) => {
      theseRequests.push(request);
      mutable.connected = other;
      socket.end(JSON.stringify({ id: request.id, ok: true, result: {
        target: request.target, sourceDigest: request.params.sha256, receipt: { status: "rendered" },
      } }) + "\n");
    });
    mutable.connected = first;
    const importer = new Importer(root, root);
    const staged = importer as unknown as {
      batch: { id: string; items: { id: string; file: unknown }[]; complete: boolean; issue: null } | null;
    };
    const selectedIds = ["first.frag", "second.frag"];
    staged.batch = {
      id: "fixture-batch", complete: true, issue: null,
      items: selectedIds.map(path => ({ id: path, file: {
        origin: { path }, status: "awaiting_validation",
        entry: { id: SOURCE.digest, generated_sha256: SOURCE.digest }, generated_base64: SOURCE.base64,
      } })),
    };
    const result = await importer.validate(host, "fixture-batch", selectedIds);
    assert.equal(result.error?.code, "host_changed");
    assert.deepEqual(result.items.map(item => item.status), ["awaiting_validation", "awaiting_validation"]);
    assert.deepEqual(theseRequests.map(request => request.target), [first.target]);
    assert.deepEqual(otherRequests, []);

    const lease = host.session();
    await assert.rejects(lease.rpc("uniform.set", {}, undefined, "uncertain"), (error: HostError) =>
      error.code === "host_reply_limit" && error.uncertainId === "uncertain");
    assert.equal(otherRequests.length, 1);
    mutable.connected = first;
    const stale = host.session();
    mutable.connected = other;
    await assert.rejects(stale.rpc("validate", { source: SOURCE.base64 }), (error: HostError) => error.code === "host_changed");
    assert.equal(otherRequests.length, 1);
    assert.equal(theseRequests.length, 1);
  } finally {
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    await rm(root, { recursive: true, force: true });
  }
});

test("live frame credits reuse one bounded paired TLS stream and retire it on selection loss", async () => {
  const root = await mkdtemp(join(tmpdir(), "vosc-live-tls-"));
  const keyPath = join(root, "key.pem");
  const certPath = join(root, "cert.pem");
  const sockets = new Set<TLSSocket>();
  const requests: { method: string; id: string; target: string; socket: TLSSocket }[] = [];
  let server: ReturnType<typeof createServer> | undefined;
  const host = new HostClient(root, "unused");
  try {
    execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
      "-subj", "/CN=VOSC live stream test", "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
    const key = await readFile(keyPath, "utf8");
    const cert = await readFile(certPath, "utf8");
    const leaf = new X509Certificate(cert).raw;
    const held = Promise.withResolvers<void>();
    server = createServer({ key, cert, ca: cert, minVersion: "TLSv1.3", requestCert: true, rejectUnauthorized: true }, socket => {
      assert.equal(socket.authorized, true);
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => sockets.delete(socket));
      socket.setEncoding("utf8");
      let buffer = "";
      socket.on("data", chunk => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        const { method, id, target } = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        requests.push({ method, id, target, socket });
        if (id === "held") { held.resolve(); return; }
        if (id === "blackholed") return;
        const line = JSON.stringify({ id: id === "wrong" ? "another" : id, ok: true, result: { target } }) + "\n";
        socket.write(line.slice(0, 19));
        setImmediate(() => socket.write(line.slice(19)));
      });
    });
    const listener = server;
    await new Promise<void>((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = listener.address();
    assert.ok(address && typeof address !== "string");
    const pinned = { ...PEER, fingerprint: hash(leaf), leaf, rpcPort: address.port };
    const mutable = host as unknown as { connected: typeof pinned; identityPromise: Promise<{ key: string; cert: string }> };
    mutable.connected = pinned;
    mutable.identityPromise = Promise.resolve({ key, cert });
    const old = host.session();
    const version = { epoch: "live", revision: 1 };
    const observation: { bytes?: number } = {};
    for (const id of ["first", "second"]) {
      assert.deepEqual(await old.rpc("frame.next", { credit: randomUUID() }, version, id, observation), { target: PEER.target });
      assert.equal(observation.bytes, Buffer.byteLength(JSON.stringify({ id, ok: true, result: { target: PEER.target } }) + "\n"));
    }
    assert.equal(requests[0].socket, requests[1].socket);
    await old.rpc("reflect", {});
    assert.notEqual(requests[2].socket, requests[0].socket, "reflection stays on its own ordinary RPC");
    await assert.rejects(old.rpc("frame.next", {}, version, "wrong"), { code: "invalid_host_reply" });
    assert.equal(requests[3].socket, requests[0].socket);
    const pending = old.rpc("frame.next", {}, version, "held");
    await held.promise;
    assert.notEqual(requests[4].socket, requests[0].socket, "malformed record retires the stream before another credit");
    await assert.rejects(old.rpc("frame.next", {}, version, "blocked"), { code: "busy" });
    const closed = new Promise<void>(resolve => requests[4].socket.once("close", () => resolve()));
    host.disconnect();
    await assert.rejects(pending, { code: "host_changed" });
    await closed;
    await assert.rejects(old.rpc("frame.next", {}, version, "stale"), { code: "host_changed" });
    mutable.connected = { ...pinned, target: "another-paired-target" };
    await host.session().rpc("frame.next", {}, version, "current");
    assert.deepEqual(requests.map(({ id }) => id).filter(id => id === "blocked" || id === "stale"), []);
    assert.equal(requests.at(-1)?.target, "another-paired-target");
    assert.notEqual(requests.at(-1)?.socket, requests[4].socket);
    const started = performance.now();
    await assert.rejects(host.session().rpc("frame.next", {}, version, "blackholed"), { code: "frame_deadline" });
    assert.ok(performance.now() - started < 2000, "the preview channel observes a silent reply within the freeze budget");
    await host.session().rpc("frame.next", {}, version, "after-deadline");
    assert.notEqual(requests.at(-1)?.socket, requests.at(-2)?.socket);
  } finally {
    host.disconnect();
    for (const socket of sockets) socket.destroy();
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("the UDP relay keeps transient busy samples recoverable and stops on an unobserved draw", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  const sender = createSocket("udp4");
  try {
    await workspace.activate(async () => SOURCE);
    const slot = "s0123456789ab";
    host.state.slots = [{ id: slot, label: "Kick", default: 0, value: 0 }];
    await workspace.reflect();
    const { samplePort } = await workspace.startSamples();
    assert.ok(samplePort);
    const amplitude = Buffer.alloc(4);
    amplitude.writeFloatBE(0.5);
    const packet = Buffer.concat([oscString("/input/data"), oscString(",sf"), oscString(slot), amplitude]);
    const sendSample = async (count: number) => {
      await new Promise<void>((resolve, reject) => sender.send(packet, samplePort, "127.0.0.1",
        error => error ? reject(error) : resolve()));
      for (let elapsed = 0; host.sampleCount < count && elapsed < 1_000; elapsed += 10) await delay(10);
      assert.equal(host.sampleCount, count);
    };
    host.sampleError = new HostError("busy", "Rendering another sample.");
    await sendSample(1);
    assert.equal(workspace.view().samplePort, samplePort);
    assert.equal(workspace.view().notice, null);
    await delay(40);
    host.sampleError = new HostError("sample_unobserved", "The renderer did not draw the sample.");
    await sendSample(2);
    const view = await workspace.reflect();
    assert.equal(view.samplePort, null);
    assert.equal(view.previewReady, false);
    assert.match(view.notice ?? "", /OSC input stopped.*did not draw.*Restore the draft/);
  } finally {
    workspace.stopSamples();
    sender.close();
  }
});

test("WebGPU Inspector adopts an exact OSC draw without changing activation or saving the amplitude", async () => {
  const host = new FixtureHost();
  host.state.webgpuAuto = true;
  host.webgpuUniforms = [{ name: "gain", values: [0], writable: true, owner: "layer", type: "float" }];
  const workspace = new Workspace(host as unknown as HostClient);
  const pathRoot = await mkdtemp(join(tmpdir(), "vosc-webgpu-controls-"));
  const path = join(pathRoot, "Controls.vosc-draft");
  const sender = createSocket("udp4");
  try {
    await workspace.create("wgsl");
    const initial = await workspace.run();
    assert.equal(initial.run.phase, "drawn");
    const slot = (await workspace.configureSlot("Gain OSC")).project!.slots[0];
    const fixed = await workspace.bindComponent("gain", 0, { mode: "fixed", value: 0.75 });
    assert.deepEqual(fixed.reflected?.uniforms[0].values, [0.75]);
    const binding = { mode: "range" as const, slot: slot.id, low: 0.125, high: 0.875 };
    const mapped = await workspace.bindComponent("gain", 0, binding);
    const { samplePort } = await workspace.startSamples();
    assert.ok(samplePort);
    const send = async (port: number, value: number) => {
      const amplitude = Buffer.alloc(4);
      amplitude.writeFloatBE(value);
      const packet = Buffer.concat([oscString("/input/data"), oscString(",sf"), oscString(slot.id), amplitude]);
      await new Promise<void>((resolve, reject) => sender.send(packet, port, "127.0.0.1",
        error => error ? reject(error) : resolve()));
    };
    await send(samplePort, 1);
    await waitForCallback(() => workspace.view().drawnReceipt?.result?.sequence === 1);
    const sampled = await workspace.reflect();
    assert.equal(sampled.reflected?.commitID, initial.reflected?.commitID);
    assert.equal(sampled.drawnReceipt?.revision, mapped.reflected?.revision);
    assert.equal(sampled.drawnReceipt?.frame, sampled.reflected?.frame);
    assert.deepEqual(sampled.reflected?.uniforms[0].values, [binding.high]);
    const [timing] = workspace.previewOscDiagnostics();
    assert.equal(timing.id, sampled.drawnReceipt?.id);
    assert.equal(timing.frame, sampled.drawnReceipt?.frame);
    assert.equal(timing.sequence, 1);
    assert.equal(timing.slot, slot.id);
    assert.ok(timing.receiptAtMs >= timing.admittedAtMs);

    // Foundation can round the JSON expansion of a native Float to a nearby Double.
    host.webgpuSampleReadback = 0.029999999329447736;
    await delay(40);
    await send(samplePort, 0.03);
    await waitForCallback(() => workspace.view().drawnReceipt?.result?.sequence === 2);
    assert.equal(workspace.view().samplePort, samplePort);
    host.webgpuSampleReadback = undefined;

    const doc = sampled.document!;
    const broken = "incomplete WGSL";
    workspace.edit({ id: doc.id, generation: doc.generation, editSequence: doc.editSequence + 1, text: broken });
    await workspace.save(path);
    const saved = parseDocument(JSON.parse(await readFile(path, "utf8")));
    assert.equal(saved.version, 3);
    assert.deepEqual(saved.accepted?.project.slots, [slot]);
    assert.deepEqual(saved.accepted?.project.bindings, [{ name: "gain", component: 0, binding }]);
    assert.throws(() => parseDocument({ ...saved, accepted: { ...saved.accepted, callbackValue: 0.5 } }),
      { code: "invalid_project" });

    let port = samplePort;
    for (const mismatch of ["sequence", "backend", "source"] as const) {
      await delay(40);
      const before = workspace.view().reflected;
      host.wrongWebgpuSample = mismatch;
      await send(port, 0);
      await waitForCallback(() => workspace.view().samplePort === null);
      assert.equal(workspace.view().previewReady, false);
      assert.equal(workspace.view().reflected, before);
      if (mismatch === "source") break;
      const restored = await workspace.restore();
      assert.equal(restored.previewReady, true);
      const started = await workspace.startSamples();
      assert.ok(started.samplePort);
      port = started.samplePort;
    }

    const cold = new FixtureHost();
    cold.state.webgpuAuto = true;
    cold.webgpuUniforms = host.webgpuUniforms;
    const reopened = new Workspace(cold as unknown as HostClient);
    await reopened.open(path);
    const restored = await reopened.restore();
    assert.equal(restored.run.phase, "drawn");
    assert.equal(restored.document?.source.text, broken);
    assert.equal(restored.reflected?.sourceDigest, initial.reflected?.sourceDigest);
    const prepare = candidateCalls(cold)[0].params;
    assert.deepEqual(prepare.slots, [slot]);
    assert.deepEqual({ ...prepare.bindings as object }, { gain: { type: "float", components: [{
      slot: slot.id, low: binding.low, high: binding.high,
    }] } });
  } finally {
    workspace.stopSamples();
    sender.close();
    await rm(pathRoot, { recursive: true, force: true });
  }
});

test("an older reflected draw cannot undo a newer acknowledged mutation or a selected host change", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.activate(async () => SOURCE);
  const { samplePort } = await workspace.startSamples();
  try {
    let deliverOld!: () => void;
    host.onReflect = snapshot => new Promise(resolve => { deliverOld = () => resolve(snapshot); });
    const oldObservation = workspace.reflect();
    const applied = await workspace.bindComponent("tone", 1, { mode: "fixed", value: 0.6 });
    assert.equal(applied.reflected?.revision, 2);
    deliverOld();
    const afterOld = await oldObservation;
    assert.equal(afterOld.reflected?.revision, 2);
    assert.equal(afterOld.previewReady, true);
    assert.equal(afterOld.samplePort, samplePort);

    let failOld!: () => void;
    host.onReflect = () => new Promise((_resolve, reject) => {
      failOld = () => reject(new HostError("host_closed", "Old destination closed."));
    });
    const oldFailure = workspace.reflect();
    const second = { ...PEER, target: "88bce241-f530-49cf-8b86-70354afcbdd3", fingerprint: "2".repeat(64) };
    host.onConnect = async () => second;
    const select = workspace.connectRemembered(second.fingerprint);
    assert.equal((await select).peer?.target, second.target);
    assert.throws(() => workspace.restore(), (error: HostError) => error.code === "wrong_host");
    failOld();
    assert.equal((await oldFailure).reflected?.target, second.target);
    assert.equal(workspace.view().samplePort, null);
  } finally {
    workspace.stopSamples();
  }
});

test("activation preserves provenance and excludes unconfigured uniforms from the artifact", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  const originPath = `${"folder/".repeat(43)}nested-tone.frag`;
  assert.equal(sourceName(originPath), "nested-tone.frag");
  const source = { ...SOURCE, name: sourceName(originPath), origin: `repo @ commit · ${originPath}` };
  const uniform = (index: number, type: string, values: number[]): DraftUniform =>
    ({ name: `uniform${index}`, values, writable: true, owner: "layer", type });
  host.validatedUniforms = Array.from({ length: 65 }, (_, index) => uniform(index, "vec4", [0, 1, 2, 3]));
  host.validatedUniforms.push({ ...uniform(65, "float", [0]), name: `x${"y".repeat(64)}` });
  const view = await workspace.activate(async () => source);
  assert.equal(view.previewReady, true);
  assert.equal(view.project?.bindings.length, 0);
  assert.equal(view.project?.source.origin, source.origin);
  assert.equal(view.project?.source.name, "nested-tone.frag");
  assert.equal(replay({ ...view.project!, source }).commands.filter(command => command.address === "/shader/var").length, 0);

  host.validatedUniforms = Array.from({ length: 129 }, (_, index) => uniform(index, "float", [0]));
  const next = await workspace.activate(async () => source);
  assert.equal(next.previewReady, true, JSON.stringify(next.run));
  assert.equal(host.mutations, 2);
  assert.equal(workspace.view().previewReady, true);
  assert.equal(workspace.view().reflected?.revision, 2);
});

test("edits during delayed library validation survive the preview request", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  const document = (await workspace.create()).document!;
  const started = Promise.withResolvers<void>();
  const validated = Promise.withResolvers<void>();
  host.onValidate = () => {
    started.resolve();
    return validated.promise;
  };
  const preview = workspace.activate(async () => SOURCE);
  await started.promise;
  const selected = workspace.view().document!;
  assert.notEqual(selected.id, document.id);
  workspace.edit({ id: selected.id, generation: selected.generation, editSequence: 1, text: "my late edits" });
  validated.resolve();
  await preview;
  assert.equal(workspace.view().document?.acceptedArtifact?.stale, true);
  assert.equal(host.mutations, 1);
  assert.equal(workspace.view().document?.source.text, "my late edits");
});

function setSource(workspace: Workspace, text: string) {
  const document = workspace.view().document!;
  return workspace.edit({ id: document.id, generation: document.generation,
    editSequence: document.editSequence + 1, text });
}

test("Run preserves accepted controls after native compile failure and maps only reliable locations", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const first = await workspace.run();
  assert.equal(first.run.phase, "drawn");
  const control = await workspace.configureSlot("Spin");
  const slot = control.project!.slots[0].id;
  await workspace.bindComponent("tone", 1, { mode: "range", slot, low: 0.2, high: 0.8 });
  const prior = workspace.view();
  setSource(workspace, "#version 330\nerror");
  host.compileError = new HostError("shader_failed", "Compilation failed.", undefined, ["ERROR: 0:2: invalid token"]);
  const failed = await workspace.run();
  assert.equal(failed.run.phase, "failed");
  assert.equal(failed.run.problems[0].line, 2);
  assert.equal(failed.run.attempt?.source, "#version 330\nerror");
  assert.equal(failed.previewReady, true);
  assert.equal(failed.document?.acceptedArtifact?.id, prior.document?.acceptedArtifact?.id);
  setSource(workspace, "#version 330\n#line 12\nerror");
  assert.equal((await workspace.run()).run.problems[0].line, undefined);
  host.compileError = null;
  setSource(workspace, "#version 330\n// corrected");
  const recovered = await workspace.run();
  assert.equal(recovered.run.phase, "drawn");
  assert.equal(recovered.reflected?.lease, prior.reflected?.lease);
  assert.equal(recovered.project?.slots[0].id, slot);
  assert.deepEqual(recovered.project?.bindings[1].binding, { mode: "range", slot, low: 0.2, high: 0.8 });
});

test("mapping review retains baseline sampling and a changed control invalidates approval", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  await workspace.run();
  const control = await workspace.configureSlot("Spin");
  const slot = control.project!.slots[0].id;
  await workspace.bindComponent("tone", 0, { mode: "range", slot, low: 0.2, high: 0.8 });
  const oldRevision = workspace.view().reflected!.revision;
  host.conflicts = [{ name: "tone", reason: "inactive" }];
  setSource(workspace, "#version 330\n// removed");
  const candidate = await workspace.run();
  assert.equal(candidate.run.phase, "mapping_review");
  const token = candidate.run.review!.token;
  assert.equal(candidate.reflected?.revision, oldRevision);
  const engine = workspace as unknown as { relaySample(slot: string, value: number): Promise<void> };
  await engine.relaySample(slot, 0);
  await engine.relaySample(slot, 1);
  assert.deepEqual(host.samples.map(({ sequence, revision }) => [sequence, revision]), [[1, oldRevision], [2, oldRevision]]);
  await workspace.bindComponent("tone", 0, { mode: "range", slot, low: 0.3, high: 0.9 });
  assert.throws(() => workspace.approveRun(token), { code: "stale_candidate" });
  const reviewed = await workspace.run();
  const confirmed = await workspace.approveRun(reviewed.run.review!.token);
  assert.equal(confirmed.run.phase, "drawn");
  assert.deepEqual(confirmed.project?.bindings, []);
  assert.equal(confirmed.document?.pendingMappings[0].name, "tone");
  await engine.relaySample(slot, 1);
  assert.deepEqual(host.samples.map(({ sequence, revision }) => [sequence, revision]),
    [[1, oldRevision], [2, oldRevision], [3, confirmed.reflected!.revision]]);
  host.conflicts = [];
  const next = await workspace.run();
  assert.equal(next.run.phase, "drawn");
  assert.equal(next.project?.bindings.length, 0);
  assert.equal(next.document?.pendingMappings.length, 1);
});

test("a missing commit receipt pauses publishing until exact readback recovers it", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const first = await workspace.run();
  assert.equal(first.previewReady, true);
  setSource(workspace, "#version 330\n// new");
  host.commitReply = "lost";
  host.receiptAvailable = false;
  const unknown = await workspace.run();
  assert.equal(unknown.run.phase, "uncertain");
  assert.equal(unknown.previewReady, false);
  assert.equal(unknown.document?.acceptedArtifact?.id, first.document?.acceptedArtifact?.id);
  assert.throws(() => workspace.run(), { code: "restore_required" });
  host.receiptAvailable = true;
  const recovered = await workspace.reflect();
  assert.equal(recovered.run.phase, "drawn");
  assert.equal(recovered.previewReady, true);
  assert.equal(host.requested.filter(item => item.method === "run.commit").length, 2);
});

test("a switched document fences an old in-flight commit and ignores its result", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const initial = await workspace.run();
  assert.equal(initial.previewReady, true);
  setSource(workspace, "#version 330\n// in flight");
  const dispatched = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  host.onCommit = () => { dispatched.resolve(); return finish.promise; };
  const pending = workspace.run();
  await dispatched.promise;
  const switched = await workspace.create();
  finish.resolve();
  assert.notEqual(switched.document?.id, initial.document?.id);
  const late = await pending;
  assert.equal(late.document?.id, switched.document?.id);
  assert.equal(late.document?.acceptedArtifact, null);
  assert.equal(late.run.phase, "idle");
  assert.ok(host.requested.some(item => item.method === "run.fence" && item.params.lease === initial.reflected?.lease));
  host.onCommit = undefined;
  const next = await workspace.run();
  assert.equal(next.previewReady, true);
  assert.notEqual(next.reflected?.lease, initial.reflected?.lease);
});

for (const navigation of ["already uncertain", "during commit"] as const) {
  test(`same host waits for the old exact outcome when navigating ${navigation}`, async () => {
    const host = new FixtureHost();
    const workspace = new Workspace(host as unknown as HostClient);
    await workspace.openSource(SOURCE);
    const initial = await workspace.run();
    setSource(workspace, "#version 330\n// previous document commit");
    host.commitReply = "lost";
    host.receiptAvailable = false;
    const reply = Promise.withResolvers<void>();
    const drawn = Promise.withResolvers<void>();
    if (navigation === "during commit") {
      host.afterCommit = () => { drawn.resolve(); return reply.promise; };
    }
    const pending = workspace.run();
    if (navigation === "during commit") await drawn.promise;
    else assert.equal((await pending).run.phase, "uncertain");
    const oldCommit = host.requested.filter(item => item.method === "run.commit").at(-1)!;
    const opened = await workspace.create();
    reply.resolve();
    await pending;
    host.afterCommit = undefined;

    const countBefore = host.requested.filter(item => item.method === "run.prepare").length;
    const blocked = await workspace.run();
    assert.equal(blocked.run.phase, "uncertain");
    assert.match(blocked.run.message!, /previous draft’s commit and lease/);
    assert.deepEqual(blocked.run.problems, []);
    assert.equal(host.requested.filter(item => item.method === "run.prepare").length, countBefore,
      "an acknowledged fence must not authorize a new prepare");
    assert.equal(blocked.document?.acceptedArtifact, null);
    assert.ok(host.requested.some(item => item.method === "run.fence" && item.params.lease === initial.reflected?.lease));
    assert.ok(host.requested.some(item => item.method === "receipt.get" && item.params.id === oldCommit.id));

    host.receiptAvailable = true;
    const reconciled = await workspace.reflect();
    assert.equal(reconciled.run.phase, "idle");
    assert.equal(reconciled.document?.id, opened.document?.id);
    assert.equal(reconciled.document?.acceptedArtifact, null, "the prior draw must never be adopted by the new draft");
    host.commitReply = "valid";
    const independent = await workspace.run();
    assert.equal(independent.run.phase, "drawn");
    assert.equal(independent.reflected?.documentId, opened.document?.id);
    assert.notEqual(independent.reflected?.lease, initial.reflected?.lease);
    assert.notEqual(independent.reflected?.commitID, oldCommit.id);
  });
}

test("an uncertain typed control is kept out of accepted history until exact receipt recovery", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const initial = await workspace.run();
  host.uncertainControl = true;
  host.lostNext = true;
  host.receiptAvailable = false;
  const unknown = await workspace.bindComponent("tone", 0, { mode: "fixed", value: 0.4 });
  assert.equal(unknown.run.phase, "uncertain");
  assert.equal(unknown.previewReady, false);
  assert.equal(unknown.document?.acceptedArtifact?.id, initial.document?.acceptedArtifact?.id);
  assert.equal(unknown.project?.bindings.length, 0);
  assert.throws(() => workspace.run(), { code: "restore_required" });
  host.receiptAvailable = true;
  const recovered = await workspace.reflect();
  assert.equal(recovered.previewReady, true);
  assert.notEqual(recovered.document?.acceptedArtifact?.id, initial.document?.acceptedArtifact?.id);
  assert.deepEqual(recovered.project?.bindings[0].binding, { mode: "fixed", value: 0.4 });
  assert.equal(host.requested.filter(item => item.method === "uniform.set").length, 1);
});

test("a detached uncertain typed control blocks same-host Run without adopting prior controls", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  await workspace.run();
  host.uncertainControl = true;
  host.lostNext = true;
  host.receiptAvailable = false;
  assert.equal((await workspace.configureSlot("Before switch")).run.phase, "uncertain");
  const opened = await workspace.create();
  assert.equal((await workspace.run()).run.phase, "uncertain");
  host.receiptAvailable = true;
  const ready = await workspace.reflect();
  assert.equal(ready.run.phase, "idle");
  assert.equal(ready.document?.id, opened.document?.id);
  assert.equal(ready.document?.acceptedArtifact, null);
  const independent = await workspace.run();
  assert.equal(independent.previewReady, true);
  assert.deepEqual(independent.project?.slots, []);
});

test("a restarted same peer can prove a new epoch after the pinned old port disappears", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const initial = await workspace.run();
  assert.equal(initial.previewReady, true);
  setSource(workspace, "#version 330\n// uncertain old epoch");
  host.commitReply = "lost";
  host.receiptAvailable = false;
  assert.equal((await workspace.run()).run.phase, "uncertain");
  const oldPort = PEER.endpoint.port;
  host.unreachablePorts.add(oldPort);
  const newPeer = { ...PEER, endpoint: { ...PEER.endpoint, port: oldPort + 1 } };
  host.onConnect = async () => newPeer;
  await workspace.connectRemembered(newPeer.fingerprint);
  assert.equal(workspace.view().document?.acceptedArtifact?.id, initial.document?.acceptedArtifact?.id);

  host.commitReply = "valid";
  const recovered = await workspace.restore();
  assert.equal(recovered.run.phase, "drawn");
  assert.equal(recovered.reflected?.epoch, "epoch-b");
  assert.equal(recovered.document?.acceptedArtifact?.sourceDigest, initial.document?.acceptedArtifact?.sourceDigest);
  assert.ok(host.sessionRequests.some(request => request.recovery && request.port === oldPort));
  assert.ok(host.sessionRequests.some(request => !request.recovery && request.method === "reflect" &&
    request.port === newPeer.endpoint.port));
  assert.ok(!host.sessionRequests.some(request => request.recovery && request.port === newPeer.endpoint.port),
    "old pending request IDs and fences must not be redirected to the fresh port");
});

test("a fresh port with the same epoch does not release the prior proof barrier", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const initial = await workspace.run();
  host.commitReply = "lost";
  host.receiptAvailable = false;
  assert.equal((await workspace.run()).run.phase, "uncertain");
  const oldPort = PEER.endpoint.port;
  host.unreachablePorts.add(oldPort);
  const newPeer = { ...PEER, endpoint: { ...PEER.endpoint, port: oldPort + 1 } };
  host.onConnect = async () => newPeer;
  await workspace.connectRemembered(newPeer.fingerprint);
  host.state.epoch = initial.reflected!.epoch;
  const countBefore = host.requested.filter(request => request.method === "run.prepare").length;
  assert.throws(() => workspace.run(), { code: "restore_required" });
  assert.equal((await workspace.restore()).run.phase, "uncertain");
  assert.equal(host.requested.filter(request => request.method === "run.prepare").length, countBefore);
  assert.ok(!host.sessionRequests.some(request => request.recovery && request.port === newPeer.endpoint.port));
});

test("an unmarked host change before commit dispatch does not trigger uncertain recovery", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const initial = await workspace.run();
  host.onCommit = async () => { throw new HostError("host_changed", "Selected host changed before dispatch."); };
  const blocked = await workspace.run();
  assert.equal(blocked.run.phase, "failed");
  assert.equal(blocked.document?.acceptedArtifact?.id, initial.document?.acceptedArtifact?.id);
  assert.ok(!host.sessionRequests.some(request => request.recovery && request.method === "receipt.get"));
});

test("a definitive typed-control renderer loss clears the live preview immediately", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const drawn = await workspace.run();
  host.controlError = new HostError("draft_state_lost", "The private renderer could not confirm its controls.");
  await assert.rejects(() => workspace.configureSlot("Lost"), { code: "draft_state_lost" });
  const lost = workspace.view();
  assert.equal(lost.previewReady, false);
  assert.equal(lost.run.phase, "restore_required");
  assert.equal(lost.document?.acceptedArtifact?.id, drawn.document?.acceptedArtifact?.id);
  assert.deepEqual(lost.project?.slots, []);
});

const HYDRA = 'osc(11, 0, 0.7).blend(osc(7, 0, 1.1), param("mix", 0.5)).rotate(17).out();';
const CUSTOM_GLSL = 'setFunction({ name: "identityColor", type: "color", inputs: [], glsl: "return _c0;" });\n';
const COMPATIBILITY_HYDRA = CUSTOM_GLSL + HYDRA;
const compilePatch = (text: string, legacy = false) => compileHydra(evaluateHydraPatch(text), text, legacy);
const candidateCalls = (host: FixtureHost) =>
  host.requested.filter(({ method }) => method === "run.prepare" || method === "run.commit");

test("Hydra keeps an existing patch's local o1 declaration and source locations", () => {
  const source = "const o1 = osc();\no1.out();";
  assert.deepEqual(compilePatch(source), compilePatch("const a1 = osc();\na1.out();"));
  assert(compilePatch(source, true).spans.some(span => span.location?.line === 1 && span.location.column === 12));
  const invalid = "const o1 = osc();\no1.src().out();";
  assert.throws(() => compilePatch(invalid), error => {
    assert(error instanceof Error);
    assert.deepEqual(patchErrorLocation(error, invalid), { line: 2, column: 4 });
    return true;
  });
});

test("Hydra compiler maps helper operations, sorts reachable uniforms and bounds the graph", async () => {
  const animated = await readFile("tests/fixtures/hydra/animated.js", "utf8");
  const result = compilePatch(animated);
  assert.deepEqual(result, compilePatch(animated));
  assert.match(result.fragment, /^#version 330\nuniform float time;\nuniform vec2 resolution;\nuniform float u_hydra_mix = 0.5;/);
  assert.match(result.fragment, /hydraColor = voscShade\(gl_FragCoord.xy \/ resolution,/);
  assert.match(result.fragment, /clamp\( u_hydra_mix, 0.0, 1.0 \)/);
  assert.match(result.directWgsl?.fragment ?? "", /^\/\/ VOSC Hydra defaults: u_hydra_mix=0.5\n/);
  assert.match(result.directWgsl?.fragment ?? "", /@align\(16\) u_hydra_mix: f32/);
  assert.match(result.directWgsl?.fragment ?? "", /return voscShade\(st, voscFrame.time, voscFrame.resolution, voscControls.u_hydra_mix\);/);
  assert.deepEqual(result.spans, []);
  assert.deepEqual(result.directWgsl?.spans, []);
  assert(compilePatch(animated, true).spans.some(span => span.location && span.location.line > 0));
  assert.doesNotMatch(compilePatch('param("unused", 0.4); osc().out();').fragment, /u_hydra_unused/);
  assert.throws(() => compilePatch('param("x", 0.4); param("x", 0.5); osc().out();'), /Conflicting/);
  assert.throws(() => compilePatch("osc().out(0);"), /out\(\) or out\(o0\)/);
  assert.throws(() => compilePatch("osc().out(); osc().out();"), /exactly one/);
  assert.throws(() => compilePatch("osc(() => 4).out();"), /osc frequency/);
  assert.throws(() => compilePatch("osc(-1).out();"), /osc frequency/);
  assert.throws(() => compilePatch("osc().blend(osc(), 2).out();"), /blend amount/);
  assert.throws(() => compilePatch("let x = osc(); for(let i = 0; i < 32; i++) x = x.rotate(); x.out();"), /depth 32/);
  assert.throws(() => compilePatch("let x = osc(); for(let i = 0; i < 7; i++) x = x.blend(x); x.out();"), /128 operations/);
  assert.throws(() => compilePatch("for(let i = 0; i < 17; i++) param('x' + i, 0); osc().out();"), /16 parameters/);
  const graph = evaluateHydraPatch(COMPATIBILITY_HYDRA);
  assert.throws(() => compileHydra({ ...graph, colorExpression: "sampler2D(st)" }, COMPATIBILITY_HYDRA), /Invalid Hydra graph/);
  assert.throws(() => compilePatch("try { osc().out(0); } catch {} osc().out();"), /exactly one/);
  assert.throws(() => compilePatch("osc([1, 2]).out();"), /array sequences/);
  assert.throws(() => compilePatch("osc().src().out();"), /Unsupported Hydra/);
  assert.throws(() => compilePatch("osc().blend(osc(), () => 1).out();"), /Frame callbacks/);
  assert.throws(() => compilePatch('setFunction({name:"tint",type:"color",inputs:[],glsl:"return texture(s0, st);"}); osc().out();'), /dependency/);
  const reused = compilePatch('const a = osc(1e-38); a.rotate(9).blend(a.rotate(7)).out();').fragment;
  assert.match(reused, /9\.0 \* 0\.017453/);
  assert.match(reused, /7\.0 \* 0\.017453/);
  assert.match(reused, /1e-38/);
  assert.doesNotMatch(reused, /offset\/frequency/);
  const commentBody = '// A comment with vec4 tint(vec4 _c0)\nreturn _c0;';
  const colorPatch = (name: string, inputs: unknown[], glsl: string) =>
    `setFunction(${JSON.stringify({ name, type: "color", inputs, glsl })}); osc().${name}().out();`;
  assert.match(compilePatch(colorPatch("tint", [], commentBody)).fragment,
    /vec4 tint\(vec4 _c0\) \{\n +\/\/ A comment with vec4 tint\(vec4 _c0\)\nreturn _c0;/);
  for (const name of ["sampler2D", "precision", "uimage2D", "row_major"]) {
    assert.throws(() => compilePatch(colorPatch(name, [], "return _c0;")), /uniquely named/);
    assert.throws(() => compilePatch(colorPatch("tint", [{ name, type: "float", default: 0 }], "return _c0;")),
      /unique named float inputs/);
  }
  const exact = 'const glsl = "return _c0;"; setFunction({name:"tint",type:"color",inputs:[],' +
    'glsl:glsl.padEnd(16384," ")}); osc().tint().out();';
  assert.match(compilePatch(exact).fragment, /vec4 tint\(vec4 _c0\)/);
  assert.throws(() => compilePatch('setFunction({name:"tint",type:"color",inputs:[],glsl:" ".repeat(16385)}); osc().out();'), /16 KiB/);
  assert.throws(() => compilePatch('for (let i=0; i<5; i++) setFunction({name:"tint"+i,type:"color",inputs:[],glsl:" ".repeat(16000)}); osc().out();'), /64 KiB/);
  const unsupported = 'const wave = osc();\nwave.rotate().src().out();';
  assert.throws(() => compilePatch(unsupported), error => {
    assert(error instanceof Error);
    assert.equal(patchErrorLocation(error, unsupported)?.line, 2);
    return true;
  });
  const custom = [{ ...graph.custom[0], definition: { ...graph.custom[0].definition,
    inputs: [{ name: "bad", type: "vec2", default: 1 }] } }];
  assert.throws(() => compileHydra({ ...graph, custom }, COMPATIBILITY_HYDRA), /invalid custom color input/);
});

test("Hydra emits a guarded previous-frame sample for its single output", () => {
  const direct = compilePatch("\nsrc(o0).out(o0);");
  assert.deepEqual(direct, compilePatch("\nsrc(o0).out();"));
  assert.match(direct.fragment, /^#version 330\n#ifndef VOSC_SELF_FEEDBACK\n#error VOSC self-feedback requires a matching renderer\n#endif\nuniform sampler2D u_vosc_previous;/);
  assert.match(direct.fragment, /return texture\(u_vosc_previous, st\);/);
  assert.match(direct.fragment, /return voscPrevious\( st \);/);
  assert.deepEqual(direct.spans, []);
  assert.equal(compilePatch("\nsrc(o0).out();", true).spans[0].location?.line, 2);

  const blended = compilePatch("osc().blend(src(o0).rotate(12), 0.25).blend(src(o0), 0.5).out(o0);");
  assert.match(blended.fragment, /voscPrevious\(.*12\.0|12\.0 \* 0\.017453/);
  assert.match(blended.directWgsl?.fragment ?? "", /@group\(0\) @binding\(2\) var voscHistory: texture_2d<f32>;/);
  assert.match(blended.directWgsl?.fragment ?? "", /textureLoad\(voscHistory, low, 0\)/);
  assert.doesNotMatch(blended.directWgsl?.fragment ?? "", /voscPrevious\( fract/);
  assert.equal(blended.fragment.match(/uniform sampler2D/g)?.length, 1);
  assert.equal(blended.fragment.match(/vec4 voscPrevious\s*\(/g)?.length, 1);
  assert.doesNotMatch(compilePatch("src(o0); osc().out(o0);").fragment, /VOSC_SELF_FEEDBACK/);

  for (const patch of ["src().out();", "src(o0, o0).out();", "src({}).out();", "src('camera').out();"]) {
    assert.throws(() => compilePatch(patch), /only src\(o0\)/);
  }
  assert.throws(() => compilePatch("src(o0).out({});"), /exactly one output/);
  assert.throws(() => compilePatch("src(o0).out(o0); osc().out();"), /exactly one output/);
  assert.throws(() => compilePatch(
    'setFunction({name:"voscPrevious",type:"color",inputs:[],glsl:"return _c0;"}); src(o0).out();'), /uniquely named/);
  assert.throws(() => compilePatch('setFunction({name:"tint",type:"color",inputs:[],' +
    'glsl:"return texture(u_vosc_previous, _c0.xy);"}); src(o0).tint().out();'), /unsupported custom color dependency/i);

  const patch = CUSTOM_GLSL + "src(o0).out();";
  const graph = evaluateHydraPatch(patch);
  const nodes = [{ ...graph.nodes[0], source: "untrusted" }];
  assert.throws(() => compileHydra({ ...graph, nodes }, patch), /Invalid Hydra graph/);
});

const TWO_OUTPUT_HYDRA = [
  'const shared = param("shared", 0.25);',
  'const display = param("display", 0.75);',
  'src(o0).blend(osc(11), shared).out(o0);',
  'src(o0).blend(osc(7), shared).blend(osc(13), display).out(o1);',
].join("\n");

test("Hydra emits the same ordered two-pass graph for either declaration order", () => {
  const { fragment, spans } = compilePatch(TWO_OUTPUT_HYDRA);
  const sourceLines = TWO_OUTPUT_HYDRA.split("\n");
  assert.equal(compilePatch([...sourceLines.slice(0, 2), sourceLines[3], sourceLines[2]].join("\n")).fragment, fragment);
  assert.equal(compilePatch(TWO_OUTPUT_HYDRA.replace("out(o0)", "out()")).fragment, fragment);
  const [header, previous, current] = fragment.split(/\/\/ VOSC pass o[01]\n/);
  assert.equal(header, "#version 330\n#ifndef VOSC_HYDRA_TWO_OUTPUT\n#error VOSC two-output Hydra requires a matching renderer\n#endif\n");
  assert.match(previous, /^#version 330\n#ifndef VOSC_SELF_FEEDBACK\n/);
  assert.match(previous, /texture\(u_vosc_previous, st\)/);
  assert.match(current, /^#version 330\n#ifndef VOSC_SELF_FEEDBACK\n/);
  assert.match(current, /texture\(u_vosc_current, st\)/);
  assert.doesNotMatch(previous, /u_vosc_current|u_hydra_display/);
  assert.doesNotMatch(current, /u_vosc_previous/);
  for (const pass of [previous, current]) assert.match(pass, /uniform float u_hydra_shared = 0.25;/);
  assert.match(current, /uniform float u_hydra_display = 0.75;/);
  const lines = fragment.split("\n");
  for (const [sampler, patchLine] of [["u_vosc_previous", 3], ["u_vosc_current", 4]] as const) {
    const generatedLine = lines.findIndex(line => line.includes(`return texture(${sampler},`)) + 1;
    assert(generatedLine > 0);
    assert.equal(spans.find(span => span.firstLine <= generatedLine && generatedLine <= span.lastLine)?.location?.line, patchLine);
  }
});

test("Hydra rejects unbounded or malformed two-output graphs", () => {
  for (const source of [
    "src(o0).out(o1);",
    "src(o0).out(); src(o0).out(o1); src(o0).out(o1);",
    "src(o0).out(); try { src(o0).out(o1, o0); } catch {} src(o0).out(o1);",
    "src(o0).out(); src(o0).out(o2);",
  ]) assert.throws(() => compilePatch(source), /output|o2/);
  assert.throws(() => compilePatch("src(o0).out(); src(o1).out(o1);"), /only src\(o0\)/);
  assert.throws(() => compilePatch("src(o0).out(); src('camera').out(o1);"), /only src\(o0\)/);
  assert.throws(() => compilePatch("osc().out(); src(o0).out(o1);"), /sample src\(o0\) in both passes/);
  assert.throws(() => compilePatch("src(o0).out(); osc().out(o1);"), /sample src\(o0\) in both passes/);
  assert.throws(() => compilePatch('let x = src(o0); for (let i = 0; i < 6; i++) x = x.blend(x); x.out(); x.out(o1);'),
    /128 expanded operations/);
  const markerBody = "/*\n// VOSC pass o1\n*/\nreturn _c0;";
  assert.throws(() => compilePatch(`setFunction({name:"tint",type:"color",inputs:[],glsl:${JSON.stringify(markerBody)}});
    src(o0).tint().out(); src(o0).out(o1);`), /pass framing/);

  const graph = evaluateHydraPatch(TWO_OUTPUT_HYDRA);
  assert.throws(() => compileHydra({ ...graph, display: graph.nodes.length }, TWO_OUTPUT_HYDRA), /invalid operation reference/);
  assert.throws(() => compileHydra({ ...graph, feedback: null }, TWO_OUTPUT_HYDRA), /unexpected graph structure/);
  assert.throws(() => compileHydra({ ...graph, parameters: [...graph.parameters, ["shared", 0.5]] }, TWO_OUTPUT_HYDRA),
    /duplicate parameter ID/);
});

test("Hydra saves, exports and restores the accepted two-output artifact without re-evaluating", async () => {
  const host = new FixtureHost();
  host.validatedUniforms = [{ name: "u_hydra_display", values: [0.75], type: "float", owner: "layer", writable: true }];
  let evaluations = 0;
  const evaluate = async (source: string) => { evaluations++; return compilePatch(source); };
  const workspace = new Workspace(host as unknown as HostClient, evaluate);
  await workspace.create("hydra-js");
  setSource(workspace, TWO_OUTPUT_HYDRA);
  const result = await workspace.run();
  assert.equal(result.run.phase, "drawn");
  const fragment = compilePatch(TWO_OUTPUT_HYDRA).fragment;
  assert.equal(result.document?.acceptedArtifact?.generated?.digest, hash(fragment));
  await workspace.bindComponent("u_hydra_display", 0, { mode: "fixed", value: 0.4 });
  setSource(workspace, "src(o1).out();");
  const directory = await mkdtemp(join(tmpdir(), "vosc-hydra-two-output-"));
  try {
    const path = join(directory, "two-output.vosc-draft");
    await workspace.save(path);
    host.peer = null;
    const reopened = new Workspace(host as unknown as HostClient, evaluate);
    await reopened.open(path);
    const recipe = await reopened.export(directory);
    assert.equal(await readFile(join(recipe, "..", "draft.frag"), "utf8"), fragment);
    assert.match(await readFile(recipe, "utf8"), /u_hydra_display/);
    host.peer = PEER;
    const restored = await reopened.restore();
    assert.equal(restored.run.phase, "drawn");
    assert.equal(restored.document?.source.text, "src(o1).out();");
    assert.equal(restored.document?.acceptedArtifact?.generated?.digest, hash(fragment));
    assert.equal(evaluations, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Feedback Relay opens as an editable Library patch and runs both passes on demand", async () => {
  const entry = builtInHydraExamples.find(({ item }) => item.id === feedbackRelayExample.id)!;
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient, async source => compilePatch(source));
  const opened = await workspace.openSource(entry.source(), "hydra-js");
  assert.equal(opened.document?.source.name, "Feedback Relay (OpenGL)");
  assert.equal(opened.document?.language, "hydra-js");
  assert.equal(opened.document?.acceptedArtifact, null);
  await workspace.run("automatic");
  assert.equal(candidateCalls(host).length, 0);

  const run = await workspace.run();
  assert.equal(run.run.phase, "drawn");
  const generated = run.run.attempt!.generated!;
  const [, previous, display] = generated.source.split(/\/\/ VOSC pass o[01]\n/);
  assert.match(previous, /texture\(u_vosc_previous,/);
  assert.match(previous, /uniform float u_hydra_trail/);
  assert.match(display, /texture\(u_vosc_current,/);
  assert.match(display, /relayPalette\(voscPrevious\(st\)\)/);
  assert.equal(candidateCalls(host).at(-2)?.params.sha256, generated.digest);
});

test("Feedback Echo stays cold until manual Run and retains accepted GLSL across offline save, export and Restore", async () => {
  const host = new FixtureHost();
  host.validatedUniforms = [{ name: "u_hydra_trail", values: [0.91], type: "float", owner: "layer", writable: true }];
  let evaluations = 0;
  const evaluate = async (source: string) => { evaluations++; return compilePatch(source); };
  const workspace = new Workspace(host as unknown as HostClient, evaluate);
  await workspace.create();
  await workspace.run();
  assert.equal(workspace.view().run.manualReady, true);
  const before = candidateCalls(host).length;
  const example = feedbackExampleSource();
  const opened = await workspace.openSource(example, "hydra-js");
  assert.equal(opened.document?.source.name, feedbackExample.path);
  const patch = opened.document!.source.text;
  await workspace.run("automatic");
  assert.equal(evaluations, 0);
  assert.equal(candidateCalls(host).length, before);
  const success = await workspace.run();
  assert.equal(success.run.phase, "drawn");
  assert.equal(success.run.manualReady, false);
  assert.equal(evaluations, 1);
  const generated = success.run.attempt!.generated!;
  assert.match(generated.source, /uniform sampler2D u_vosc_previous;/);
  const prepare = candidateCalls(host).at(-2)!;
  assert.equal(prepare.params.sha256, hash(Buffer.from(String(prepare.params.source), "base64")));
  assert.equal(prepare.params.sha256, generated.digest);
  assert.equal(success.run.attempt?.sourceDigest, hash(patch));
  await workspace.configureSlot("Trail");
  const slot = workspace.view().project!.slots[0].id;
  await workspace.bindComponent("u_hydra_trail", 0, { mode: "range", slot, low: 0.15, high: 0.85 });
  const working = patch.replace("rotate(3)", "rotate(5)");
  setSource(workspace, working);
  const temporary = await mkdtemp(join(tmpdir(), "vosc-hydra-offline-"));
  try {
    const path = join(temporary, "hydra.vosc-draft");
    await workspace.save(path);
    const saved = JSON.parse(await readFile(path, "utf8"));
    assert.equal(saved.accepted.hydra.patch.digest, hash(patch));
    assert.equal(saved.accepted.hydra.generatedDigest, generated.digest);
    assert.equal(saved.accepted.hydra.version, 3);
    assert.equal(saved.accepted.hydra.compilerId, TRIODE_COMPILER_ID);
    assert.throws(() => parseDocument({ ...saved, accepted: { ...saved.accepted,
      hydra: { ...saved.accepted.hydra, emitterVersion: 2 } } }), /provenance/);
    assert.throws(() => parseDocument({ ...saved, accepted: { ...saved.accepted,
      hydra: { ...saved.accepted.hydra, compilerId: "unpinned" } } }), /provenance/);
    assert.throws(() => parseDocument({ ...saved, accepted: { ...saved.accepted,
      hydra: { ...saved.accepted.hydra, generatedDigest: hash("different") } } }), /provenance/);
    assert.deepEqual(saved.accepted.hydra.spans, []);
    const invalid = structuredClone(saved);
    invalid.accepted.hydra.spans = [{ firstLine: 1, lastLine: 99999, location: null }];
    assert.throws(() => parseDocument(invalid), /provenance/);
    invalid.accepted.hydra.spans = [{ firstLine: 1, lastLine: generated.source.split("\n").length,
      location: { line: 1, column: 1 } }];
    assert.deepEqual(parseDocument(invalid).accepted?.hydra?.spans, []);
    invalid.accepted.hydra.spans = saved.accepted.hydra.spans;
    invalid.accepted.hydra.patch.digest = hash("corrupt patch");
    assert.throws(() => parseDocument(invalid), /digest/);

    host.peer = null;
    const reopened = new Workspace(host as unknown as HostClient, evaluate);
    await reopened.open(path);
    assert.equal(reopened.view().document?.source.text, working);
    assert(reopened.view().document?.acceptedArtifact?.stale);
    const recipe = await reopened.export(temporary);
    assert.equal(await readFile(join(recipe, "..", "draft.frag"), "utf8"), generated.source);
    assert.match(await readFile(recipe, "utf8"), /u_hydra_trail/);
    host.peer = PEER;
    const restored = await reopened.restore();
    assert.equal(restored.run.phase, "drawn");
    assert.equal(restored.document?.source.text, working);
    assert.equal(restored.document?.acceptedArtifact?.generated?.digest, generated.digest);
    assert.equal(restored.run.attempt?.generated?.selection.patchDigest, hash(patch));
    assert.equal(restored.run.attempt?.generated?.label, `Restore ${restored.run.attempt?.runSequence}`);
    assert(restored.document?.acceptedArtifact?.stale);
    assert.equal(evaluations, 1);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("Legacy M4 accepted GLSL and OSC mappings survive Restore before the first Triode Run", async () => {
  const path = "tests/fixtures/hydra/legacy-m4.vosc-draft";
  const original = parseDocument(JSON.parse(await readFile(path, "utf8")));
  const artifact = original.accepted!;
  assert.equal(artifact.hydra?.version, 1);
  const host = new FixtureHost();
  host.validatedUniforms = [{ name: "u_hydra_mix", values: [0.5], type: "float", owner: "layer", writable: true }];
  host.peer = null;
  let evaluations = 0;
  const workspace = new Workspace(host as unknown as HostClient, async js => { evaluations++; return compilePatch(js); });
  const temporary = await mkdtemp(join(tmpdir(), "vosc-hydra-legacy-"));
  try {
    await workspace.open(path);
    assert.equal(candidateCalls(host).length, 0);
    const saved = join(temporary, "saved.vosc-draft");
    await workspace.save(saved);
    assert.deepEqual(parseDocument(JSON.parse(await readFile(saved, "utf8"))), original);
    const recipe = await workspace.export(temporary);
    assert.equal(hash(await readFile(join(recipe, "..", "draft.frag"))), artifact.project.source.digest);
    host.peer = PEER;
    assert.equal((await workspace.restore()).run.phase, "drawn");
    assert.equal(candidateCalls(host).at(-2)?.params.sha256, artifact.project.source.digest);
    assert.equal(evaluations, 0);
    assert.equal((await workspace.run()).run.phase, "drawn");
    assert.equal(evaluations, 1);
    const migrated = join(temporary, "triode.vosc-draft");
    await workspace.save(migrated);
    const upgraded = parseDocument(JSON.parse(await readFile(migrated, "utf8")));
    assert.equal(upgraded.accepted?.hydra?.version, 3);
    assert.deepEqual(upgraded.accepted?.project.bindings, artifact.project.bindings);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("Hydra late evaluations cannot prepare after editing, superseding, switching, closing or cancellation", async () => {
  const replacement = HYDRA.replace("rotate(17)", "rotate(19)");
  for (const trigger of ["edit", "unflushed edit", "supersede", "destination", "close", "cancel", "crash"]) {
    const host = new FixtureHost();
    const dispatch = Promise.withResolvers<AbortSignal>();
    const gate = Promise.withResolvers<ReturnType<typeof compilePatch>>();
    let count = 0;
    const workspace = new Workspace(host as unknown as HostClient, async (text, signal) => {
      if (++count !== 1) return compilePatch(text);
      dispatch.resolve(signal);
      return gate.promise;
    });
    await workspace.openSource(sourceWithText(SOURCE, HYDRA), "hydra-js");
    const pending = workspace.run();
    const signal = await dispatch.promise;
    if (trigger === "edit") setSource(workspace, replacement);
    if (trigger === "unflushed edit") {
      const { id, generation, editSequence } = workspace.view().document!;
      assert(workspace.invalidateHydraEdit({ id, generation, editSequence: editSequence + 1 }));
    }
    if (trigger === "supersede") await workspace.run();
    if (trigger === "destination") await workspace.disconnect();
    if (trigger === "close") workspace.clear();
    if (trigger === "cancel") await workspace.cancelRun();
    if (trigger === "crash") {
      gate.reject(new HostError("hydra_crash", "Renderer exited"));
    } else {
      assert(signal.aborted, trigger);
      gate.resolve(compilePatch(HYDRA));
    }
    await pending;
    if (trigger === "supersede") {
      for (let i = 0; i < 20 && workspace.view().run.phase !== "drawn"; i++) await delay(0);
      assert.deepEqual(candidateCalls(host).map(({ method }) => method), ["run.prepare", "run.commit"]);
      assert.equal(candidateCalls(host)[0].params.runSequence, 2);
    } else {
      assert.equal(candidateCalls(host).length, 0, trigger);
      assert.equal(workspace.view().document?.acceptedArtifact ?? null, null);
    }
  }
});

test("Hydra native diagnostics refer to immutable generated bytes, and edited mapping review stays cold", async () => {
  const host = new FixtureHost();
  host.validatedUniforms = [{ name: "u_hydra_mix", values: [0.5], type: "float", owner: "layer", writable: true }];
  let evaluations = 0;
  const workspace = new Workspace(host as unknown as HostClient, async source => { evaluations++; return compilePatch(source); });
  await workspace.openSource(sourceWithText(SOURCE, HYDRA), "hydra-js");
  await workspace.run();
  await workspace.bindComponent("u_hydra_mix", 0, { mode: "fixed", value: 0.4 });
  const accepted = workspace.view().document?.acceptedArtifact?.id;
  const custom = [
    'setFunction({name:"nativeFailure", type:"color", inputs:[],',
    '  glsl:"float bad = vec3(1.0); return vec4(bad);"});',
    HYDRA.replace(".out()", ".nativeFailure().out()"),
  ].join("\n");
  setSource(workspace, custom);
  const generatedLine = compilePatch(custom).fragment.split("\n").findIndex(line => line.includes("float bad")) + 1;
  assert(generatedLine > 0);
  host.compileError = new HostError("compile_error", "Failed", undefined, [`0(${generatedLine}) : invalid type`, "unknown driver record"]);
  const failed = await workspace.run();
  setSource(workspace, "osc().out();");
  assert.deepEqual(failed.run.problems.map(({ generatedLine, line, message }) => [generatedLine, line, message]),
    [[generatedLine, 1, `0(${generatedLine}) : invalid type`], [undefined, undefined, "unknown driver record"]]);
  assert.equal(failed.run.attempt?.source, custom);
  assert.equal(workspace.view().document?.acceptedArtifact?.id, accepted);
  host.compileError = null;
  host.conflicts = [{ name: "u_hydra_mix", reason: "inactive" }];
  const review = await workspace.run();
  assert.equal(review.run.phase, "mapping_review");
  setSource(workspace, HYDRA);
  await workspace.approveRun(review.run.review!.token);
  assert.equal(host.requested.at(-1)?.method, "run.cancel");
  assert.equal(evaluations, 3);
  assert.equal(workspace.view().document?.acceptedArtifact?.id, accepted);
});

test("opening GLSL from a failed Hydra Run preserves the emitting patch identity and leaves the preview alone", async () => {
  const host = new FixtureHost();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let evaluations = 0;
  const workspace = new Workspace(host as unknown as HostClient, async text => { evaluations++; return compilePatch(text); });
  const unexpectedPrompt = async () => assert.fail("conversion prompted before validating the output");
  const first = await workspace.openSource(sourceWithText(SOURCE, HYDRA), "hydra-js");
  assert.equal(first.run.attempt, null);
  assert.equal(first.document?.acceptedArtifact, null);
  await assert.rejects(workspace.openGeneratedDraft(null, unexpectedPrompt), { code: "stale_document" });
  const drawn = await workspace.run();
  assert.equal(drawn.run.phase, "drawn");
  const patch = HYDRA.replace("rotate(17)", "rotate(19)");
  setSource(workspace, patch);
  host.compileError = new HostError("compile_error", "Native compile failed");
  host.onValidate = async () => { entered.resolve(); await release.promise; };
  const pending = workspace.run();
  await entered.promise;
  try {
    const preparing = workspace.view();
    assert.equal(preparing.run.phase, "preparing");
    const selection = preparing.run.attempt!.generated!.selection;
    await assert.rejects(workspace.openGeneratedDraft(selection, unexpectedPrompt), { code: "busy" });
    assert.equal(workspace.view().document?.id, drawn.document?.id);
  } finally {
    release.resolve();
    await pending;
  }
  host.onValidate = undefined;
  const failed = workspace.view();
  assert.equal(failed.run.phase, "failed");
  const superseded = failed.run.attempt!.generated!;
  await assert.rejects(workspace.openGeneratedDraft(superseded.selection, async () => {
    assert.equal((await workspace.run()).run.phase, "failed");
    return true;
  }), { code: "stale_document" });
  const repeated = workspace.view();
  const displayed = repeated.run.attempt!.generated!;
  assert.equal(displayed.digest, superseded.digest);
  assert.notEqual(repeated.run.attempt!.runSequence, failed.run.attempt!.runSequence);
  await assert.rejects(workspace.openGeneratedDraft(superseded.selection, unexpectedPrompt), { code: "stale_document" });
  assert.equal(displayed.selection.kind, "attempt");
  assert.equal(displayed.label, `Run ${repeated.run.attempt!.runSequence}`);
  assert.equal(displayed.selection.patchDigest, hash(patch));
  assert.equal(displayed.source, compilePatch(patch).fragment);
  assert.equal(displayed.digest, hash(displayed.source));
  assert.notEqual(displayed.digest, drawn.document?.acceptedArtifact?.generated?.digest);

  const working = "osc(29).out();\n";
  setSource(workspace, working);
  const before = workspace.view();
  assert.notEqual(before.document?.source.digest, displayed.selection.patchDigest);
  assert.equal(before.document?.acceptedArtifact?.id, drawn.document?.acceptedArtifact?.id);
  const calls = candidateCalls(host).length;
  const preview = structuredClone(host.state);
  const cancelled = await workspace.openGeneratedDraft(displayed.selection, async () => false);
  assert.ok(cancelled.viewSequence > before.viewSequence);
  assert.deepEqual(cancelled, { ...before, viewSequence: cancelled.viewSequence });
  const lateWorking = working + "// Edited during the prompt\n";
  await assert.rejects(workspace.openGeneratedDraft(displayed.selection, async () => {
    setSource(workspace, lateWorking);
    return true;
  }), { code: "stale_document" });
  assert.equal(workspace.view().document?.id, before.document?.id);
  assert.equal(workspace.view().document?.source.text, lateWorking);
  const opened = await workspace.openGeneratedDraft(displayed.selection, async () => true);
  assert.equal(opened.document?.language, "glsl");
  assert.notEqual(opened.document?.id, before.document?.id);
  assert.equal(opened.document?.source.text, displayed.source);
  assert.equal(opened.document?.source.digest, displayed.digest);
  assert(opened.document?.source.origin.includes(hash(patch)));
  assert.equal(opened.document?.acceptedArtifact, null);
  assert.equal(opened.document?.destination, null);
  assert.equal(opened.previewReady, false);
  assert.equal(opened.run.manualReady, false);
  assert.deepEqual(host.state, preview);
  assert.equal(candidateCalls(host).length, calls);
  assert.equal(evaluations, 3);
  await assert.rejects(workspace.openGeneratedDraft(displayed.selection, unexpectedPrompt), { code: "stale_document" });
});

test("a Hydra evaluation failure exposes only an existing accepted artifact", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient, async text => compilePatch(text));
  await workspace.openSource(sourceWithText(SOURCE, "let = ;"), "hydra-js");
  const first = await workspace.run();
  assert.equal(first.run.phase, "failed");
  assert.equal(first.run.attempt?.generated, undefined);
  assert.equal(first.document?.acceptedArtifact, null);
  assert.equal(candidateCalls(host).length, 0);

  setSource(workspace, HYDRA);
  assert.equal((await workspace.run()).run.phase, "drawn");
  setSource(workspace, "let = ;");
  const failed = await workspace.run();
  assert.equal(failed.run.phase, "failed");
  assert.equal(failed.run.attempt?.generated, undefined);
  const accepted = failed.document!.acceptedArtifact!.generated!;
  assert.equal(accepted.selection.patchDigest, hash(HYDRA));
  assert.equal(accepted.selection.kind, "accepted");
  const converted = await workspace.openGeneratedDraft(accepted.selection, async () => true);
  assert.equal(converted.document?.source.digest, accepted.digest);
  assert.equal(candidateCalls(host).length, 2);
});

test("a pending OSC sample blocks Hydra conversion only while its preview lease is active", { timeout: 5000 }, async () => {
  const host = new FixtureHost();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  host.onSample = () => {
    entered.resolve();
    return release.promise;
  };
  const workspace = new Workspace(host as unknown as HostClient, async text => compilePatch(text));
  const sender = createSocket("udp4");
  try {
    await workspace.openSource(sourceWithText(SOURCE, HYDRA), "hydra-js");
    const drawn = await workspace.run();
    assert.equal(drawn.run.phase, "drawn");
    const { id: slot } = (await workspace.configureSlot("Pending sample")).project!.slots[0];
    const { samplePort } = await workspace.startSamples();
    assert.ok(samplePort);
    const amplitude = Buffer.alloc(4);
    amplitude.writeFloatBE(0.5);
    const packet = Buffer.concat([oscString("/input/data"), oscString(",sf"), oscString(slot), amplitude]);
    await new Promise<void>((resolve, reject) => sender.send(packet, samplePort, "127.0.0.1",
      error => error ? reject(error) : resolve()));
    await entered.promise;

    assert.equal(workspace.view().generatedDraftReady, false);
    await assert.rejects(workspace.openGeneratedDraft(drawn.run.attempt!.generated!.selection,
      async () => assert.fail("pending sample prompted")), { code: "busy" });
    const offline = await workspace.disconnect();
    assert.equal(offline.generatedDraftReady, true);
    const accepted = offline.document!.acceptedArtifact!.generated!;
    const converted = await workspace.openGeneratedDraft(accepted.selection, async () => true);
    assert.equal(converted.peer, null);
    assert.equal(converted.document?.language, "glsl");
    assert.equal(converted.document?.source.digest, accepted.digest);
  } finally {
    release.resolve();
    workspace.stopSamples();
    sender.close();
  }
});

test("Hydra cancellation after evaluation prevents admission after native reflection", async () => {
  const host = new FixtureHost();
  host.state.lease = "prior-native-lease";
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const workspace = new Workspace(host as unknown as HostClient, async text => {
    host.onReflect = async state => {
      entered.resolve();
      await release.promise;
      return state;
    };
    return compilePatch(text);
  });
  await workspace.openSource(sourceWithText(SOURCE, HYDRA), "hydra-js");
  const pending = workspace.run();
  await entered.promise;
  assert.equal(workspace.view().run.phase, "preparing");
  await workspace.cancelRun();
  release.resolve();
  await pending;
  assert.equal(candidateCalls(host).length, 0);
  assert.equal(workspace.view().run.phase, "idle");
  assert.equal((await workspace.run()).run.phase, "drawn");
  assert(host.requested.some(request => request.method === "run.fence" && request.params.lease === "prior-native-lease"));
});

test("WGSL Run and Restore send accepted bytes explicitly as WGSL and save working edits separately", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  const savedAt = await mkdtemp(join(tmpdir(), "vosc-wgsl-"));
  const path = join(savedAt, "WebGPU.vosc-draft");
  const imported = Buffer.from("// Imported shader ░\r\n@fragment fn fs_main(@location(0) uv: vec2f) -> @location(0) vec4f {\r\n    return vec4f(uv, 0., 1.);\r\n}\r\n");
  const source = { name: "WebGPU.wgsl", origin: "Local WGSL", base64: imported.toString("base64"), digest: hash(imported) };
  try {
    const starter = (await workspace.create("wgsl")).document!;
    assert.equal(starter.source.name, "Untitled.wgsl");
    assert.match(starter.source.text, /@fragment fn fs_main/);
    await workspace.openSource(source, "wgsl");
    const accepted = await workspace.run();
    assert.equal(accepted.run.phase, "drawn");
    assert.equal(accepted.reflected?.backend, "webgpu");
    assert.equal(accepted.previewReady, true);
    assert.equal(accepted.reflected?.receipt?.result?.first_frame, accepted.reflected?.receipt?.frame);
    const initialPrepare = candidateCalls(host).at(-2)!;
    assert.equal(initialPrepare.params.language, "wgsl");
    assert.equal(initialPrepare.params.source, source.base64);
    assert.equal(initialPrepare.params.sha256, source.digest);
    assert.equal(accepted.document?.acceptedArtifact?.replayAvailable, true);

    const draft = accepted.document!;
    const broken = draft.source.text.replace("vec4f(uv, 0., 1.)", "missing()");
    workspace.edit({ id: draft.id, generation: draft.generation, editSequence: draft.editSequence + 1, text: broken });
    host.compileError = new HostError("shader_failed", "WGSL pipeline creation failed", undefined, [":3:12 error: unresolved call target 'missing'"]);
    const failed = await workspace.run();
    assert.equal(failed.run.phase, "failed");
    assert.equal(failed.run.problems[0]?.line, 3);
    assert.equal(failed.document?.acceptedArtifact?.sourceDigest, source.digest);
    assert.equal(failed.previewReady, true);
    await workspace.save(path);
    const saved = JSON.parse(await readFile(path, "utf8"));
    assert.equal(saved.language, "wgsl");
    assert.equal(saved.accepted.language, "wgsl");
    assert.equal(saved.accepted.project.source.base64, source.base64);
    assert.equal(saved.source.digest, hash(Buffer.from(broken)));
    assert.throws(() => parseDocument({ ...saved, language: "glsl" }), { code: "invalid_project" });
    assert.throws(() => parseDocument({ ...saved, accepted: { ...saved.accepted, language: undefined } }), { code: "invalid_project" });

    const reopened = await workspace.open(path);
    assert.equal(reopened.document?.source.text, broken);
    assert.equal(reopened.document?.language, "wgsl");
    assert.equal(reopened.document?.acceptedArtifact?.sourceDigest, source.digest);
    const replayPath = await workspace.export(savedAt);
    const manifest = JSON.parse(await readFile(replayPath, "utf8"));
    assert.equal(manifest.version, 3);
    assert.equal(manifest.backend, "webgpu");
    assert.equal(manifest.replay.profile, "wgsl-v1");
    assert.equal(manifest.replay.shader.sha256, source.digest);
    assert.deepEqual(await readFile(join(dirname(replayPath), "draft.wgsl")), imported);
    host.compileError = null;
    const restored = await workspace.restore();
    assert.equal(restored.run.phase, "drawn");
    assert.equal(restored.document?.source.text, broken);
    assert.equal(restored.reflected?.sourceDigest, source.digest);
    const restorePrepare = candidateCalls(host).at(-2)!;
    assert.equal(restorePrepare.params.language, "wgsl");
    assert.equal(restorePrepare.params.backend, undefined);
    assert.equal(restorePrepare.params.source, source.base64);

    host.state.webgpuAuto = true;
    const negotiated = await workspace.restore();
    assert.equal(negotiated.previewReady, true);
    const negotiatedRestore = candidateCalls(host).at(-2)!;
    assert.equal(negotiatedRestore.params.language, "wgsl");
    assert.equal(negotiatedRestore.params.backend, "webgpu");
    assert.equal(negotiatedRestore.params.artifactDigest, undefined);
    assert.equal(negotiated.reflected?.artifactDigest, undefined);

    host.state.needsRestore = true;
    assert.equal((await workspace.reflect()).previewReady, false);
  } finally {
    await rm(savedAt, { recursive: true, force: true });
  }
});

for (const malformed of ["backend", "first_frame"] as const) {
  test(`WGSL Run refuses an unmatched ${malformed} receipt`, async () => {
    const host = new FixtureHost();
    const workspace = new Workspace(host as unknown as HostClient);
    host.corruptRunReceipt = ({ receipt }) => {
      const result = receipt!.result!;
      if (malformed === "backend") result.backend = "opengl";
      else result.first_frame = Number(result.first_frame) + 1;
    };
    await workspace.create("wgsl");
    const run = await workspace.run();
    assert.equal(run.run.phase, "uncertain");
    assert.equal(run.document?.acceptedArtifact, null);
    assert.equal(run.previewReady, false);
  });
}

for (const language of ["wgsl", "glsl"] as const) for (const action of ["cancel", "supersede"] as const) {
  test(`A WebGPU prepare from ${language} cannot commit after the Editor chooses to ${action} it`, async () => {
    const host = new FixtureHost();
    const workspace = new Workspace(host as unknown as HostClient);
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    host.onValidate = async () => {
      entered.resolve();
      await finish.promise;
    };
    host.state.webgpuAuto = language === "glsl";
    const draft = (await workspace.create(language)).document!;
    const first = workspace.run();
    await entered.promise;
    host.onValidate = undefined;
    const latest = "// replacement\n" + draft.source.text;
    if (action === "cancel") await workspace.cancelRun();
    else {
      workspace.edit({ id: draft.id, generation: draft.generation, editSequence: draft.editSequence + 1, text: latest });
      await workspace.run();
    }
    finish.resolve();
    await first;
    if (action === "supersede") await waitForCallback(() => workspace.view().run.phase === "drawn");
    const writes = host.requested.filter(item => ["run.prepare", "run.cancel", "run.commit"].includes(item.method));
    assert.deepEqual(writes.map(item => item.method), action === "cancel" ?
      ["run.prepare", "run.cancel"] : ["run.prepare", "run.cancel", "run.prepare", "run.commit"]);
    assert.equal(writes[1].params.token, writes[0].id);
    assert.equal(workspace.view().document?.acceptedArtifact?.sourceDigest,
      action === "cancel" ? undefined : hash(Buffer.from(latest)));
  });
}

for (const language of ["glsl", "hydra-js"] as const) {
  test(`Translated ${language} saves editable and compiled identities and restores only the pinned artifact`, async () => {
    const host = new FixtureHost();
    host.state.webgpuAuto = true;
    const emitted = compilePatch(COMPATIBILITY_HYDRA);
    let evaluations = 0;
    const workspace = new Workspace(host as unknown as HostClient, async () => {
      evaluations++;
      return emitted;
    });
    const pathRoot = await mkdtemp(join(tmpdir(), "vosc-translated-"));
    const path = join(pathRoot, "Translated.vosc-draft");
    const editable = language === "glsl" ? SOURCE : sourceWithText(SOURCE, COMPATIBILITY_HYDRA);
    const input = language === "glsl" ? SOURCE : sourceWithText(SOURCE, emitted.fragment);
    try {
      await workspace.openSource(editable, language);
      const run = await workspace.run();
      assert.equal(run.run.phase, "drawn");
      assert.equal(run.previewReady, true);
      assert.equal(run.document?.acceptedArtifact?.backend, "webgpu");
      assert.equal(run.document?.source.digest, editable.digest);
      assert.equal(run.reflected?.sourceDigest, input.digest);
      const first = candidateCalls(host).at(-2)!;
      assert.equal(first.params.backend, "auto");
      assert.equal(first.params.language, undefined);
      assert.equal(first.params.sha256, input.digest);
      assert.equal(first.params.artifactDigest, undefined);
      assert.throws(() => workspace.captureExport(), { code: "export_unsupported" });

      const draft = run.document!;
      const broken = "incomplete source\n";
      workspace.edit({ id: draft.id, generation: draft.generation, editSequence: draft.editSequence + 1, text: broken });
      await workspace.save(path);
      const saved = JSON.parse(await readFile(path, "utf8"));
      assert.equal(saved.version, 3);
      assert.equal(saved.source.digest, hash(Buffer.from(broken)));
      assert.equal(saved.accepted.project.source.base64, input.base64);
      assert.equal(saved.accepted.language, undefined);
      assert.deepEqual(saved.accepted.rendering, { backend: "webgpu", ...host.translation });
      if (language === "hydra-js") {
        assert.equal(saved.accepted.hydra.patch.digest, editable.digest);
        assert.equal(saved.accepted.hydra.generatedDigest, input.digest);
        assert.deepEqual(saved.accepted.hydra.spans, emitted.spans);
      }
      assert.throws(() => parseDocument({ ...saved, accepted: { ...saved.accepted, rendering: { backend: "webgpu" } } }),
        { code: "invalid_project" });

      await workspace.open(path);
      const pinned = host.translation;
      host.translation = { ...pinned, compilerIdentity: "c".repeat(64) };
      const failed = await workspace.restore();
      assert.equal(failed.run.problems[0]?.code, "state_mismatch");
      assert.equal(host.mutations, 1);
      host.translation = pinned;
      host.state.webgpuAuto = false;
      const unsupported = await workspace.restore();
      assert.equal(unsupported.run.problems[0]?.code, "translation_unavailable");
      assert.equal(host.mutations, 1);
      host.state.webgpuAuto = true;
      const restored = await workspace.restore();
      assert.equal(restored.run.phase, "drawn");
      assert.equal(restored.document?.source.text, broken);
      assert.equal(restored.previewReady, true);
      const restore = candidateCalls(host).at(-2)!;
      assert.deepEqual({ backend: restore.params.backend, artifactDigest: restore.params.artifactDigest,
        compilerIdentity: restore.params.compilerIdentity }, { backend: "webgpu", ...pinned });
      assert.equal(restore.params.source, input.base64);
      assert.equal(evaluations, language === "hydra-js" ? 1 : 0);
    } finally {
      await rm(pathRoot, { recursive: true, force: true });
    }
  });
}

test("translated replay uses the WGSL bytes from the accepted draw receipt", async () => {
  const host = new FixtureHost();
  host.state.webgpuAuto = true;
  const wgsl = "@fragment fn main() -> @location(0) vec4f { return vec4f(0.5); }\n";
  host.translation.artifactDigest = hash(Buffer.from(wgsl));
  host.corruptRunReceipt = ({ receipt }) => {
    if (receipt?.result) receipt.result.translated_wgsl = wgsl;
  };
  const output = await mkdtemp(join(tmpdir(), "vosc-accepted-translated-"));
  const workspace = new Workspace(host as unknown as HostClient);
  try {
    await workspace.openSource(SOURCE, "glsl");
    const run = await workspace.run();
    assert.equal(run.run.phase, "drawn");
    assert.equal(run.document?.acceptedArtifact?.replayAvailable, true);
    setSource(workspace, "bad working GLSL");
    const path = join(output, "translated.vosc-draft");
    await workspace.save(path);
    const saved = JSON.parse(await readFile(path, "utf8"));
    assert.equal(saved.accepted.translatedWgsl.digest, host.translation.artifactDigest);
    assert.throws(() => parseDocument({ ...saved, accepted: { ...saved.accepted,
      translatedWgsl: sourceWithText(SOURCE, "different WGSL") } }), { code: "invalid_project" });
    await workspace.open(path);
    const recipe = await workspace.export(output);
    const manifest = JSON.parse(await readFile(recipe, "utf8"));
    assert.equal(manifest.replay.profile, "glsl-translated-wgsl-v1");
    assert.equal(manifest.replay.translation.compiler_sha256, host.translation.compilerIdentity);
    assert.equal(manifest.replay.shader.sha256, host.translation.artifactDigest);
    assert.equal(await readFile(join(dirname(recipe), "draft.wgsl"), "utf8"), wgsl);
    assert.deepEqual(await readFile(join(dirname(recipe), "original.frag")), SOURCE_BYTES);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

const directHydraResult = () => ({ ...compilePatch(HYDRA), directWgsl: {
  fragment: "// VOSC Hydra defaults:\n@fragment fn fs_main() -> @location(0) vec4f { return vec4f(0.5); }\n",
  spans: [{ firstLine: 2, lastLine: 2, location: { line: 1, column: 1 } }],
} });

for (const [source, feedback] of [[HYDRA, false], ['osc().blend(src(o0), 0.6).out();', true]] as const) {
  test(`Fresh host capabilities preserve older Hydra translation (${feedback ? "feedback" : "ordinary"})`, async () => {
    const host = new FixtureHost();
    host.state.webgpuAuto = true;
    host.state.hydraTslWgsl = true;
    host.state.hydraSelfFeedback = true;
    host.state.backend = "webgpu";
    const evaluated: boolean[] = [];
    const workspace = new Workspace(host as unknown as HostClient, async (text, _signal, legacy = false) => {
      evaluated.push(legacy);
      return compilePatch(text, legacy);
    });
    await workspace.openSource(sourceWithText(SOURCE, source), "hydra-js");
    await workspace.reflect();
    host.state.epoch = "older-renderer-epoch";
    host.state.backend = "opengl";
    host.state.webgpuTranslation = true;
    delete host.state.hydraTslWgsl;
    const result = await workspace.run();
    const prepare = candidateCalls(host)[0];
    assert.deepEqual(evaluated, [true]);
    assert.equal(result.run.phase, "drawn");
    assert.equal(result.reflected?.backend, "webgpu");
    assert.equal(prepare.params.backend, "auto");
    assert.equal(prepare.params.shaderProfile, undefined);
    assert.equal(prepare.params.translationProfile, feedback ? "hydra-self-feedback-v1" : undefined);
    assert.equal(prepare.params.sha256, hash(Buffer.from(compilePatch(source, true).fragment)));
  });
}

test("Hydra refuses admission when the renderer changes during evaluation", async () => {
  const host = new FixtureHost();
  host.state.webgpuAuto = true;
  host.state.hydraTslWgsl = true;
  const workspace = new Workspace(host as unknown as HostClient, async (text, _signal, legacy = false) => {
    assert.equal(legacy, false);
    host.state.epoch = "new-renderer-epoch";
    delete host.state.hydraTslWgsl;
    return compilePatch(text);
  });
  await workspace.openSource(sourceWithText(SOURCE, HYDRA), "hydra-js");
  const result = await workspace.run();
  assert.equal(result.run.phase, "failed");
  assert.equal(result.run.problems[0]?.code, "state_mismatch");
  assert.equal(candidateCalls(host).length, 0);
});

test("Cancelling Hydra while checking cold capabilities does not evaluate or prepare a patch", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient, async () => assert.fail("Cancelled Hydra was evaluated"));
  await workspace.openSource(sourceWithText(SOURCE, HYDRA), "hydra-js");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  host.onReflect = async state => { entered.resolve(); await release.promise; return state; };
  const run = workspace.run();
  await entered.promise;
  assert.equal((await workspace.cancelRun()).run.phase, "idle");
  release.resolve();
  assert.equal((await run).run.phase, "idle");
  assert.equal(candidateCalls(host).length, 0);
});

test("Direct Hydra WGSL pins the drawn bytes and retains separate Generated GLSL across Save and Restore", async () => {
  const host = new FixtureHost();
  host.state.webgpuAuto = true;
  host.state.hydraTslWgsl = true;
  const emitted = directHydraResult();
  let evaluations = 0;
  const workspace = new Workspace(host as unknown as HostClient, async () => { evaluations++; return emitted; });
  const pathRoot = await mkdtemp(join(tmpdir(), "vosc-hydra-tsl-"));
  const path = join(pathRoot, "Direct Hydra.vosc-draft");
  const wgsl = sourceWithText(SOURCE, emitted.directWgsl.fragment);
  const glsl = sourceWithText(SOURCE, emitted.fragment);
  try {
    await workspace.openSource(sourceWithText(SOURCE, HYDRA), "hydra-js");
    const result = await workspace.run();
    assert.equal(result.run.phase, "drawn");
    assert.equal(result.document?.language, "hydra-js");
    assert.equal(result.reflected?.sourceDigest, wgsl.digest);
    assert.equal(result.document?.acceptedArtifact?.generated?.digest, glsl.digest);
    const prepared = host.requested.find(call => call.method === "run.prepare");
    assert.equal(prepared?.params.language, "wgsl");
    assert.equal(prepared?.params.shaderProfile, "hydra-tsl-wgsl-v1");
    assert.equal(prepared?.params.source, wgsl.base64);
    assert.equal(prepared?.params.translationProfile, undefined);

    setSource(workspace, "broken Hydra working text");
    await workspace.save(path);
    const saved = JSON.parse(await readFile(path, "utf8"));
    assert.equal(saved.accepted.hydra.version, 3);
    assert.equal(saved.accepted.project.source.digest, wgsl.digest);
    assert.equal(saved.accepted.hydra.glslCompanion.digest, glsl.digest);
    assert.throws(() => parseDocument({ ...saved, accepted: { ...saved.accepted,
      hydra: { ...saved.accepted.hydra, glslCompanion: wgsl } } }), { code: "invalid_project" });
    await workspace.open(path);
    const replayPath = await workspace.export(pathRoot);
    const manifest = JSON.parse(await readFile(replayPath, "utf8"));
    assert.equal(manifest.replay.profile, "hydra-tsl-wgsl-v1");
    assert.equal(manifest.replay.original.sha256, hash(Buffer.from(HYDRA)));
    assert.equal(manifest.replay.shader.sha256, wgsl.digest);
    assert.equal(await readFile(join(dirname(replayPath), "original.js"), "utf8"), HYDRA);
    assert.deepEqual(await readFile(join(dirname(replayPath), "draft.wgsl")), Buffer.from(wgsl.base64, "base64"));
    host.state.hydraTslWgsl = false;
    assert.equal((await workspace.restore()).run.problems[0]?.code, "hydra_tsl_unavailable");
    assert.equal(host.requested.filter(call => call.method === "run.prepare").length, 1);
    host.state.hydraTslWgsl = true;
    const restored = await workspace.restore();
    assert.equal(restored.run.phase, "drawn");
    assert.equal(restored.document?.source.text, "broken Hydra working text");
    assert.equal(restored.reflected?.sourceDigest, wgsl.digest);
    assert.equal(evaluations, 1);
    const generated = restored.run.attempt?.generated;
    assert.ok(generated);
    const editable = await workspace.openGeneratedDraft(generated.selection, async () => true);
    assert.equal(editable.document?.language, "glsl");
    assert.equal(editable.document?.source.digest, glsl.digest);
  } finally {
    await rm(pathRoot, { recursive: true, force: true });
  }
});

for (const [source, feedback] of [[HYDRA, false], ['osc().blend(src(o0), 0.6).out();', true]] as const) {
  test(`Cold older renderer keeps automatic compatibility translation (${feedback ? "feedback" : "ordinary"})`, async () => {
    const host = new FixtureHost();
    host.state.webgpuAuto = true;
    host.state.hydraTslWgsl = true;
    host.state.hydraSelfFeedback = true;
    host.state.webgpuTranslation = true;
    const legacy = compilePatch(source, true);
    let evaluations = 0;
    let legacyCompilations = 0;
    const workspace = new Workspace(host as unknown as HostClient, async (_source, _signal, compatibility) => {
      assert.equal(compatibility, false);
      evaluations++;
      return { ...directHydraResult(), legacyArtifact: () => { legacyCompilations++; return legacy; } };
    });
    host.onValidate = async () => {
      host.onValidate = undefined;
      host.state.backend = "opengl";
      host.state.hydraTslWgsl = false;
      throw new HostError("hydra_tsl_unavailable", "Private child does not support direct WGSL.");
    };
    await workspace.openSource(sourceWithText(SOURCE, source), "hydra-js");
    const result = await workspace.run();
    const [probe, fallback] = candidateCalls(host);
    assert.equal(probe.params.shaderProfile, "hydra-tsl-wgsl-v1");
    assert.equal(fallback.params.shaderProfile, undefined);
    assert.equal(fallback.params.backend, "auto");
    assert.equal(fallback.params.sha256, hash(Buffer.from(legacy.fragment)));
    assert.equal(fallback.params.translationProfile, feedback ? "hydra-self-feedback-v1" : undefined);
    assert.equal(result.run.phase, "drawn");
    assert.equal(result.reflected?.backend, "webgpu");
    assert.equal(evaluations, 1);
    assert.equal(legacyCompilations, 1);
  });
}

test("Cold renderer without a translator retains the direct Hydra GLSL companion", async () => {
  const host = new FixtureHost();
  host.state.webgpuAuto = true;
  host.state.hydraTslWgsl = true;
  const emitted = directHydraResult();
  host.onValidate = async () => {
    host.onValidate = undefined;
    host.state.backend = "opengl";
    host.state.hydraTslWgsl = false;
    host.state.webgpuTranslation = false;
    throw new HostError("hydra_tsl_unavailable", "Private child only supports OpenGL.");
  };
  const workspace = new Workspace(host as unknown as HostClient, async () => ({ ...emitted,
    legacyArtifact: () => assert.fail("No translator is available for compatibility GLSL") }));
  await workspace.openSource(sourceWithText(SOURCE, HYDRA), "hydra-js");
  const result = await workspace.run();
  const [probe, fallback] = candidateCalls(host);
  assert.equal(probe.params.shaderProfile, "hydra-tsl-wgsl-v1");
  assert.equal(fallback.params.backend, "opengl");
  assert.equal(fallback.params.sha256, hash(Buffer.from(emitted.fragment)));
  assert.equal(result.run.phase, "drawn");
  assert.equal(result.reflected?.backend, "opengl");
});

for (const outcome of ["capability miss", "invalid WGSL", "stale host"] as const) {
  test(`Fresh Hydra Run retries GLSL only for a settled capability miss (${outcome})`, async () => {
    const host = new FixtureHost();
    host.state.webgpuAuto = true;
    host.state.hydraTslWgsl = true;
    host.autoBackend = "opengl";
    const emitted = directHydraResult();
    host.onValidate = async () => {
      host.onValidate = undefined;
      if (outcome === "stale host") host.state.revision++;
      throw new HostError(outcome === "invalid WGSL" ? "shader_failed" : "hydra_tsl_unavailable", outcome);
    };
    const workspace = new Workspace(host as unknown as HostClient, async () => emitted);
    await workspace.openSource(sourceWithText(SOURCE, HYDRA), "hydra-js");
    const result = await workspace.run();
    const writes = host.requested.filter(call => call.method === "run.prepare");
    assert.equal(writes[0]?.params.shaderProfile, "hydra-tsl-wgsl-v1");
    if (outcome === "capability miss") {
      assert.equal(writes.length, 2);
      assert.notEqual(writes[0]?.id, writes[1]?.id);
      assert.equal(writes[1]?.params.sha256, hash(Buffer.from(emitted.fragment)));
      assert.equal(writes[1]?.params.shaderProfile, undefined);
      assert.equal(result.run.phase, "drawn");
    } else {
      assert.equal(writes.length, 1);
      assert.equal(result.run.phase, "failed");
      assert.equal(result.run.problems[0]?.code, outcome === "invalid WGSL" ? "shader_failed" : "state_mismatch");
      assert.equal(host.mutations, 0);
    }
  });
}

test("Only compiler-owned single-output Hydra history selects translation on Run and Restore", async () => {
  const host = new FixtureHost();
  host.state.webgpuAuto = true;
  host.state.hydraSelfFeedback = true;
  let evaluations = 0;
  const workspace = new Workspace(host as unknown as HostClient, async text => {
    evaluations++;
    return compilePatch(text);
  });
  const patch = sourceWithText(SOURCE, CUSTOM_GLSL + Buffer.from(feedbackExampleSource().base64, "base64").toString("utf8"));
  const profile = "hydra-self-feedback-v1";
  const directory = await mkdtemp(join(tmpdir(), "vosc-translated-feedback-"));
  const path = join(directory, "Feedback.vosc-draft");
  try {
    await workspace.openSource(patch, "hydra-js");
    assert.equal((await workspace.run()).run.phase, "drawn");
    const first = candidateCalls(host).at(-2)!.params;
    assert.equal(first.translationProfile, profile);
    assert.equal(first.backend, "auto");

    setSource(workspace, "broken working Hydra");
    await workspace.save(path);
    await workspace.open(path);
    host.state.hydraSelfFeedback = false;
    const before = candidateCalls(host).length;
    assert.equal((await workspace.restore()).run.problems[0]?.code, "translation_unavailable");
    assert.equal(candidateCalls(host).length, before);
    host.state.hydraSelfFeedback = true;
    const restored = await workspace.restore();
    assert.equal(restored.run.phase, "drawn");
    assert.equal(restored.document?.source.text, "broken working Hydra");
    const restore = candidateCalls(host).at(-2)!.params;
    assert.equal(restore.translationProfile, profile);
    assert.equal(restore.backend, "webgpu");
    assert.equal(restore.source, first.source);
    assert.equal(evaluations, 1);

    host.autoBackend = "opengl";
    const copied = Buffer.from(String(first.source), "base64").toString("utf8");
    await workspace.openSource(sourceWithText(SOURCE, copied), "glsl");
    assert.equal((await workspace.run()).run.phase, "drawn");
    assert.equal(candidateCalls(host).at(-2)!.params.translationProfile, undefined);

    await workspace.openSource(builtInHydraExamples.find(({ item }) => item.id === feedbackRelayExample.id)!.source(), "hydra-js");
    assert.equal((await workspace.run()).run.phase, "drawn");
    assert.equal(candidateCalls(host).at(-2)!.params.translationProfile, undefined);

    host.state.hydraSelfFeedback = undefined;
    await workspace.openSource(patch, "hydra-js");
    const legacy = await workspace.run();
    assert.equal(legacy.reflected?.backend, "opengl");
    assert.equal(candidateCalls(host).at(-2)!.params.translationProfile, undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

for (const [detection, language] of [["reflect", "glsl"], ["manual Run", "hydra-js"], ["automatic Run", "glsl"]] as const) {
  test(`Translated ${language} can switch to OpenGL after ${detection} detects a renderer restart`, async () => {
    const host = new FixtureHost();
    host.state.webgpuAuto = true;
    const workspace = new Workspace(host as unknown as HostClient, async text => compilePatch(text));
    await workspace.openSource(language === "glsl" ? SOURCE : sourceWithText(SOURCE, COMPATIBILITY_HYDRA), language);
    const initial = await workspace.run();
    assert.equal(initial.document?.acceptedArtifact?.backend, "webgpu");
    assert.ok(initial.drawnReceipt);

    const edited = setSource(workspace, language === "glsl" ? "#version 330\n// outside the translation profile" :
      'osc(5).blend(osc(2), param("mix", 0.4)).out();');
    host.compileError = new HostError("backend_switch_required", "Close the WebGPU preview window to use OpenGL.");
    const blocked = await workspace.run();
    assert.equal(blocked.run.problems[0]?.code, "backend_switch_required");
    assert.deepEqual(blocked.drawnReceipt, initial.drawnReceipt);
    const accepted = blocked.document?.acceptedArtifact;

    host.state = { target: PEER.target, epoch: "epoch-b", revision: 0, needsRestore: true, inlinePreview: true, livePreview: true,
      uniforms: [], slots: [], webgpuAuto: true };
    host.autoBackend = "opengl";
    host.compileError = new HostError("shader_failed", "The OpenGL candidate failed to compile.");
    const requestsBeforeRestart = candidateCalls(host).length;
    if (detection !== "manual Run") {
      const waiting = await (detection === "reflect" ? workspace.reflect() : workspace.run("automatic"));
      assert.equal(waiting.run.phase, "idle");
      assert.equal(waiting.run.manualReady, false);
      assert.equal(waiting.previewReady, false);
      assert.equal(waiting.drawnReceipt, null);
      assert.deepEqual(waiting.document?.acceptedArtifact, accepted);
      await workspace.run("automatic");
      assert.equal(candidateCalls(host).length, requestsBeforeRestart);
    }

    const failed = await workspace.run();
    assert.equal(failed.run.problems[0]?.code, "shader_failed");
    assert.deepEqual(failed.document?.acceptedArtifact, accepted);
    assert.equal(failed.document?.source.digest, edited.source.digest);
    assert.equal(failed.drawnReceipt, null);
    assert.equal(host.mutations, 1);
    const prepare = candidateCalls(host).at(-1)!;
    assert.equal(prepare.method, "run.prepare");
    assert.equal(prepare.params.backend, language === "hydra-js" ? "opengl" : "auto");
    assert.notEqual(prepare.params.lease, initial.reflected?.lease);

    host.compileError = null;
    const replacement = await workspace.run();
    assert.equal(replacement.run.phase, "drawn");
    assert.equal(replacement.previewReady, true);
    assert.equal(replacement.reflected?.epoch, "epoch-b");
    assert.equal(replacement.document?.acceptedArtifact?.backend, "opengl");
    assert.notEqual(replacement.document?.acceptedArtifact?.id, accepted?.id);
    assert.notEqual(replacement.drawnReceipt?.id, initial.drawnReceipt.id);
    assert.equal(replacement.reflected?.sourceDigest, language === "glsl" ? edited.source.digest :
      hash(Buffer.from(compilePatch(edited.source.text).fragment)));
    assert.equal(host.mutations, 2);
  });
}

test("An accepted legacy OpenGL draft still requires Restore after a renderer restart", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const initial = await workspace.run();
  setSource(workspace, "// working edit\n" + SOURCE_BYTES.toString());
  host.state = { target: PEER.target, epoch: "epoch-b", revision: 0, needsRestore: true, inlinePreview: true, livePreview: true, uniforms: [], slots: [] };

  assert.equal((await workspace.reflect()).run.phase, "restore_required");
  assert.throws(() => workspace.run(), { code: "restore_required" });
  assert.equal(host.mutations, 1);
  const restored = await workspace.restore();
  assert.equal(restored.previewReady, true);
  assert.equal(restored.reflected?.sourceDigest, initial.reflected?.sourceDigest);
  assert.equal(restored.document?.acceptedArtifact?.stale, true);
});

test("Legacy drafts keep their bindings and explicitly restore on OpenGL after host negotiation", async () => {
  const host = new FixtureHost();
  const workspace = new Workspace(host as unknown as HostClient);
  const pathRoot = await mkdtemp(join(tmpdir(), "vosc-legacy-rendering-"));
  const path = join(pathRoot, "Legacy.vosc-draft");
  try {
    await workspace.openSource(SOURCE);
    assert.equal((await workspace.run()).run.phase, "drawn");
    assert.equal(candidateCalls(host)[0].params.backend, undefined);
    const slot = (await workspace.configureSlot("Tone")).project!.slots[0].id;
    const binding = { mode: "range" as const, slot, low: 0.2, high: 0.8 };
    await workspace.bindComponent("tone", 1, binding);
    await workspace.save(path);
    assert.equal(JSON.parse(await readFile(path, "utf8")).version, 2);
    await workspace.open(path);
    host.state.webgpuAuto = true;
    const restored = await workspace.restore();
    assert.equal(restored.previewReady, true);
    assert.equal(restored.reflected?.backend, "opengl");
    assert.equal(restored.project?.slots[0].id, slot);
    assert.deepEqual(restored.project?.bindings[1].binding, binding);
    assert.equal(candidateCalls(host).at(-2)?.params.backend, "opengl");
    assert.doesNotThrow(() => workspace.captureExport());

    host.autoBackend = "opengl";
    const afterNewRun = await workspace.run();
    const fallback = candidateCalls(host).at(-2)!;
    assert.equal(fallback.params.backend, "auto");
    assert.deepEqual(fallback.params.slots, afterNewRun.project?.slots);
    assert.equal(afterNewRun.previewReady, true);
    assert.equal(afterNewRun.reflected?.backend, "opengl");
    assert.deepEqual(afterNewRun.project?.bindings[1].binding, binding);
    assert.doesNotThrow(() => workspace.captureExport());
  } finally {
    await rm(pathRoot, { recursive: true, force: true });
  }
});

test("Editor refuses a translated activation carrying a different artifact digest", async () => {
  const host = new FixtureHost();
  host.state.webgpuAuto = true;
  host.corruptRunReceipt = ({ receipt }) => {
    (receipt!.result!.scene!.draft_activation as Record<string, unknown>).artifact_digest = "d".repeat(64);
  };
  const workspace = new Workspace(host as unknown as HostClient);
  await workspace.openSource(SOURCE);
  const run = await workspace.run();
  assert.equal(run.run.phase, "uncertain");
  assert.equal(run.previewReady, false);
  assert.equal(run.document?.acceptedArtifact, null);
});

test("Translated diagnostics keep original GLSL lines and map emitted Hydra spans", async () => {
  const host = new FixtureHost();
  host.state.webgpuAuto = true;
  const patch = CUSTOM_GLSL + HYDRA;
  const emitted = compilePatch(patch);
  const span = emitted.spans.find(entry => entry.location?.line === 2)!;
  const workspace = new Workspace(host as unknown as HostClient, async () => emitted);
  await workspace.openSource(sourceWithText(SOURCE, patch), "hydra-js");
  host.compileError = reportedError({ code: "shader_failed", message: "GLSL translation failed.",
    diagnostics: [{ message: "unresolved identifier", line: span.firstLine }] });
  const failed = await workspace.run();
  assert.deepEqual(failed.run.problems[0], { code: "shader_failed", message: "unresolved identifier",
    generatedLanguage: "glsl", generatedLine: span.firstLine, ...span.location });
});

test("Direct Hydra diagnostics show the generated WGSL location without suggesting a patch line", async () => {
  const host = new FixtureHost();
  host.state.webgpuAuto = true;
  host.state.hydraTslWgsl = true;
  const workspace = new Workspace(host as unknown as HostClient, async () => directHydraResult());
  await workspace.openSource(sourceWithText(SOURCE, "osc()\n  .rotate()\n  .out();"), "hydra-js");
  const diagnostic = "WGSL shader module: Error while parsing WGSL: :2:3 error: bad generated declaration";
  host.compileError = reportedError({ code: "shader_failed", message: "WGSL compile failed.",
    diagnostics: [{ message: diagnostic }] });
  const failed = await workspace.run();
  assert.deepEqual(failed.run.problems[0], { code: "shader_failed", message: diagnostic,
    generatedLanguage: "wgsl", generatedLine: 2 });
});

test("A Hydra evaluator error without a location is displayed as text only", async () => {
  const host = new FixtureHost();
  const message = "ERROR: 0:2:1: fixture evaluator error";
  const workspace = new Workspace(host as unknown as HostClient, async () => {
    throw new HostError("hydra_evaluation", message);
  });
  await workspace.openSource(sourceWithText(SOURCE, "osc()\n  .rotate()\n  .out();"), "hydra-js");
  const failed = await workspace.run();
  assert.deepEqual(failed.run.problems, [{ code: "hydra_evaluation", message }]);
});
