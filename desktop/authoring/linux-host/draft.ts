import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { TextDecoder } from "node:util";
import { HYDRA_FEEDBACK_PROFILE, type WebGpuFeedbackDescriptor, type WebGpuFeedbackFrame } from "../src/contracts";
import { NativeCleanupError, NativeRenderer, type NativeObject as Row } from "./native-renderer";
import { previewFrameLimit, requireFields, WireError, type WireRequest } from "./transport";

const hydraTslWgslProfile = "hydra-tsl-wgsl-v1";

type Slot = { id: string; label: string; default: number };
type Component = { fixed: number } | { slot: string; low: number; high: number };
type Uniform = { name: string; owner: "layer"; writable: boolean; type: string; values: number[]; binding?: string };
type Attempt = { documentId: string; generation: number; editSequence: number; runSequence: number };
type Render = { backend: "opengl" | "webgpu"; artifactDigest?: string; compilerIdentity?: string };
type Candidate = {
  lease: string;
  token: string;
  nativeRevision: number;
  deadline: number;
  sourceDigest: string;
  controlDigest: string;
  wgsl: boolean;
  render?: Render;
  feedback?: WebGpuFeedbackDescriptor;
  slots: Map<string, Slot>;
  bindings: Map<string, Component[]>;
  attempt: Attempt;
};
type ControlChange = { slot: Slot } | { name: string; components: Component[] };
type Activation = Attempt & Partial<Omit<Render, "backend">> & {
  lease: string; token: string; controlDigest: string; commitID: string; sourceDigest: string;
};
type Sample = { lease: string; revision: number; sequence: number; value: number; slot?: string };
type Mutation = { candidate: Candidate } | { lease: string; revision: number; change: ControlChange } |
  { feedbackSample: Sample };
type Outcome = { ok: true; result: Row } | { ok: false; error: unknown };

const sourceLimit = 128 * 1024;
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
const wireVersion = 1;
const callbackUniform = "u_vosc_callback";
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const scalarTypes = new Map([[0x1406, "float"], [0x8b50, "vec2"], [0x8b51, "vec3"], [0x8b52, "vec4"]]);
const uncertainCodes = new Set(["renderer_timeout", "renderer_transport", "renderer_protocol", "request_not_found"]);
const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const errorCode = (error: unknown) => error instanceof WireError ? error.code : undefined;
const isUncertain = (error: unknown) =>
  !(error instanceof FeedbackReceiptError) && uncertainCodes.has(errorCode(error) ?? "");

class FeedbackReceiptError extends WireError {
  constructor() {
    super("renderer_protocol", "Native WebGPU feedback receipt does not match the prepared or active draft");
  }
}

function object(value: unknown): Row | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

function numeric(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function uuid(value: unknown): value is string {
  return typeof value === "string" && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);
}

function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function matchesRender(row: Row, render: Render) {
  return row.backend === render.backend && row.artifact_digest === render.artifactDigest &&
    row.compiler_identity === render.compilerIdentity;
}

function feedbackDescriptor(value: unknown): WebGpuFeedbackDescriptor | undefined {
  const { enabled, interface_version, context_id, width, height, format } = object(value) ?? {};
  if (enabled === true && interface_version === 1 && integer(context_id) && context_id > 0 &&
      integer(width) && width > 0 && integer(height) && height > 0 &&
      (format === "bgra8unorm" || format === "rgba8unorm")) {
    return { enabled, interface_version, context_id, width, height, format };
  }
}

function feedbackFrame(raw: unknown, descriptor: WebGpuFeedbackDescriptor, commitID: string): WebGpuFeedbackFrame {
  const observed = feedbackDescriptor(raw);
  const { step, input_step, commit_id } = object(raw) ?? {};
  if (!observed || observed.context_id !== descriptor.context_id || observed.width !== descriptor.width ||
      observed.height !== descriptor.height || observed.format !== descriptor.format ||
      !integer(step) || step <= 0 || input_step !== step - 1 || commit_id !== commitID) {
    throw new FeedbackReceiptError();
  }
  return { ...observed, step, input_step, commit_id };
}

function confirmedFeedback(scene: Row, result: Row | undefined, descriptor: WebGpuFeedbackDescriptor | undefined,
                           identity: Activation | undefined, minimumStep: number, fresh = false) {
  const active = object(scene.draft_activation);
  if (!descriptor) {
    if ((scene.backend === "webgpu" || result?.backend === "webgpu") &&
        (result?.self_feedback !== undefined || active?.self_feedback !== undefined ||
          scene.self_feedback !== undefined)) throw new FeedbackReceiptError();
    return;
  }
  if (!identity || scene.backend !== "webgpu" || scene.draft_device_lost === true ||
      scene.width !== descriptor.width || scene.height !== descriptor.height ||
      active?.backend !== "webgpu" || active.lease !== identity.lease || active.token !== identity.token ||
      active.source_digest !== identity.sourceDigest || active.control_digest !== identity.controlDigest ||
      active.commit_id !== identity.commitID) throw new FeedbackReceiptError();
  const activation = feedbackFrame(active.self_feedback, descriptor, identity.commitID);
  const drawn = feedbackFrame(scene.self_feedback, descriptor, identity.commitID);
  if (activation.step !== 1 || drawn.step < minimumStep || (fresh && drawn.step !== 1) ||
      (result && feedbackFrame(result.self_feedback, descriptor, identity.commitID).step !== drawn.step)) {
    throw new FeedbackReceiptError();
  }
  return drawn;
}

function slotID(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(value);
}

function slotDefinition(raw: unknown): Slot {
  const { id, label, default: initial } = object(raw) ?? {};
  if (!slotID(id) || typeof label !== "string" || !label.trim() || Buffer.byteLength(label) > 80 ||
      /[\p{Cc}\p{Cf}]/u.test(label) || !numeric(initial) || initial < 0 || initial > 1 ||
      Object.keys(raw as Row).length !== 3) {
    throw new WireError("invalid_slot", "Expected a bounded slot ID, display label, and normalized default");
  }
  return { id, label, default: initial };
}

function fragment(request: WireRequest, wgsl = false) {
  const { source: encoded, sha256: claimed } = request.params;
  const invalid = () => new WireError("invalid_source", "Expected bounded UTF-8 fragment bytes with matching SHA-256");
  if (typeof encoded !== "string" || encoded.length > 4 * Math.ceil(sourceLimit / 3)) throw invalid();
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > sourceLimit || bytes.toString("base64") !== encoded ||
      bytes.includes(0) || sha256(bytes) !== claimed) throw invalid();
  let source: string;
  try { source = decoder.decode(bytes); } catch { throw invalid(); }
  const horizontalWhitespace = "[\\t\\p{Zs}]";
  const dependencies = new RegExp(`^${horizontalWhitespace}*#${horizontalWhitespace}*(?:include|pragma${horizontalWhitespace}+include)\\b`, "imu");
  if (!wgsl && (dependencies.test(source) || /\\\r?\n/.test(source))) {
    throw new WireError("unsupported_dependency", "File includes and continued source directives are unsupported");
  }
  return { base64: encoded, digest: claimed as string };
}

function sortedJSON(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(sortedJSON).join(",") + "]";
  const row = object(value);
  if (row) return "{" + Object.keys(row).sort().map(key => JSON.stringify(key) + ":" + sortedJSON(row[key])).join(",") + "}";
  return JSON.stringify(value);
}

function shader(scene: Row) {
  return Array.isArray(scene.layers) ? object(object(scene.layers[0])?.shader) : undefined;
}

function uniforms(scene: Row): Uniform[] {
  const declarations = object(scene.backend === "webgpu" ? scene.draft_controls : shader(scene)?.uniforms) ?? {};
  const result: Uniform[] = [];
  for (const name of Object.keys(declarations).sort()) {
    const declaration = object(declarations[name]);
    if (!declaration || !integer(declaration.gl_type)) continue;
    const type = scalarTypes.get(declaration.gl_type);
    let observation: unknown = declaration.rendered_value;
    if (typeof observation === "string") {
      try { observation = JSON.parse(observation); } catch { observation = undefined; }
    }
    result.push({
      name, owner: "layer", writable: type !== undefined && declaration.writable === true &&
        object(scene.draft_activation)?.callback_uniform !== name,
      type: type ?? "0x" + declaration.gl_type.toString(16),
      values: (Array.isArray(observation) ? observation : [observation]).filter(numeric),
      ...(typeof declaration.binding === "string" ? { binding: declaration.binding } : {}),
    });
  }
  return result;
}

function drawnScene(receipt: Row, previous: number, message: string, feedback: boolean) {
  const result = object(receipt.result);
  const scene = object(result?.scene);
  if (!result || !scene || !integer(receipt.revision) || receipt.revision <= previous ||
      !integer(receipt.frame) || scene.frame !== receipt.frame || scene.rendered_revision !== receipt.revision) {
    if (feedback) throw new FeedbackReceiptError();
    throw new WireError("renderer_protocol", message);
  }
  return { result, scene, revision: receipt.revision };
}

/** The host serializes ordinary requests. Fences may enter during a native exchange. */
export class Draft {
  private renderer?: NativeRenderer;
  private validator?: NativeRenderer;
  private starting?: Promise<NativeRenderer>;
  private startupCleanupFailure?: NativeCleanupError;
  private validatorStop?: Promise<void>;
  private validationIdle?: ReturnType<typeof setTimeout>;
  private epoch = randomUUID();
  private revision = 0;
  private activation?: Activation;
  private frameDraw?: { backend: "opengl" | "webgpu"; firstDraw: number };
  private activeFeedback?: WebGpuFeedbackFrame;
  private feedbackSampleSequence = 0;
  private slots = new Map<string, Slot>();
  private bindings = new Map<string, Component[]>();
  private fenced = new Set<string>();
  private lastSampleTime = -Infinity;
  private candidate?: Candidate;
  private uncertain?: { id: string; mutation: Mutation };
  private recovered?: { id: string; outcome: Outcome };
  private resetting?: Promise<void>;
  onReset?: () => void;

  constructor(private readonly target: string, private readonly installDirectory: string) {}

  reset(): Promise<void> {
    if (this.resetting) return this.resetting;
    const renderer = this.renderer;
    this.renderer = undefined;
    this.epoch = randomUUID();
    this.revision = 0;
    this.activation = undefined;
    this.frameDraw = undefined;
    this.activeFeedback = undefined;
    this.feedbackSampleSequence = 0;
    this.slots.clear();
    this.bindings.clear();
    this.fenced.clear();
    this.lastSampleTime = -Infinity;
    this.candidate = undefined;
    this.uncertain = undefined;
    this.recovered = undefined;
    const starting = this.starting?.catch(() => {
      // The startup path latches any unconfirmed cleanup before it settles.
    });
    const stopped = Promise.allSettled([renderer?.stop(), this.stopValidator(), starting]).then(results => {
      if (this.startupCleanupFailure) throw this.startupCleanupFailure;
      const failed = results.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
      this.resetting = undefined;
    });
    this.resetting = stopped;
    this.onReset?.();
    return stopped;
  }

  async execute(request: WireRequest): Promise<Row> {
    await this.resetting;
    if (this.startupCleanupFailure) throw this.startupCleanupFailure;
    if (this.renderer && !this.renderer.running) await this.reset();
    switch (request.method) {
      case "validate":
        requireFields(request, ["source", "sha256"]);
        return this.validate(fragment(request));
      case "health":
      case "reflect": {
        requireFields(request, []);
        await this.settleUnknown();
        const child = this.renderer;
        if (!child) return this.snapshot({});
        const scene = await child.query("get_scene");
        this.assertRenderer(child);
        if (scene.draft_device_lost === true) this.frameDraw = undefined;
        const feedback = scene.draft_device_lost === true ? undefined :
          confirmedFeedback(scene, undefined, this.activeFeedback, this.activation, this.activeFeedback?.step ?? 0);
        if (feedback) this.activeFeedback = feedback;
        return this.snapshot(scene, undefined, feedback);
      }
      case "run.prepare":
        await this.settleUnknown(true);
        this.expected(request);
        return this.prepare(request);
      case "run.commit":
        await this.settleUnknown(true);
        this.expected(request);
        return this.commit(request);
      case "run.cancel": {
        await this.settleUnknown(true);
        requireFields(request, ["lease", "token"]);
        this.expected(request);
        const staged = this.candidate;
        if (staged && staged.lease === request.params.lease && staged.token === request.params.token) {
          await this.discard(staged);
        }
        return { target: this.target, epoch: this.epoch, revision: this.revision };
      }
      case "slot.configure":
      case "uniform.set":
      case "sample":
      case "callback.sample":
        await this.settleUnknown(true);
        this.expected(request);
        if (!this.activation || this.fenced.has(this.activation.lease)) {
          throw new WireError("restore_required", "Run or restore this draft before changing its controls");
        }
        if (request.method === "slot.configure") return this.configureSlot(request);
        if (request.method === "uniform.set") return this.bindUniform(request);
        return this.relaySample(request);
      default:
        throw new WireError("unsupported_method", "This draft operation is unavailable");
    }
  }

  async captureFrame(request: WireRequest, admittedMs = performance.now()) {
    const live = request.method === "frame.next";
    requireFields(request, live ? ["lease", "commitID", "credit"] : ["lease", "commitID"]);
    const credit = request.params.credit;
    this.expected(request);
    const { frameDraw, renderer: child, activation, epoch, revision } = this;
    if (!frameDraw || !child?.running || !activation || activation.lease !== request.params.lease ||
        activation.commitID !== request.params.commitID || this.fenced.has(activation.lease)) {
      throw new WireError("stale_frame", "The requested frame does not belong to the accepted draw");
    }
    const { lease, commitID } = activation;
    const { backend, firstDraw } = frameDraw;
    const deadline = admittedMs + (live ? 500 : 750);
    const params = { lease, commit_id: commitID, revision };
    const current = () => this.renderer === child && child.running && this.epoch === epoch &&
      this.frameDraw === frameDraw && !this.fenced.has(lease);
    let row: Row | undefined;
    if (live) {
      if (!uuid(credit)) throw new WireError("invalid_request", "A live frame credit must be a UUID");
      const requestParams = { ...params, credit };
      const admission = await child.query("draft_frame_next", requestParams, deadline);
      if (admission.state !== "pending") {
        throw new WireError("renderer_protocol", "Native renderer did not admit the live frame credit");
      }
      try {
        row = await child.waitLiveFrame(credit, deadline, current);
      } catch (timeout) {
        if (!(timeout instanceof WireError) || timeout.code !== "renderer_timeout") throw timeout;
        if (!current()) throw new WireError("stale_frame", "The accepted draw changed during capture");
        let status: Row;
        try {
          status = await child.query("draft_frame_status", requestParams, deadline + 50);
        } catch (error) {
          // Older renderers have no status query. A silent probe cannot establish delivery failure.
          if (error instanceof WireError && (error.code === "unknown_method" || error.code === "renderer_timeout")) throw timeout;
          throw error;
        }
        if (!current()) throw new WireError("stale_frame", "The accepted draw changed during capture");
        if (status.credit !== credit) throw new WireError("stale_frame", "Native frame status belongs to a different credit");
        if (status.state === "delivery_failed") {
          throw new WireError("frame_delivery_failed", "The renderer could not deliver this preview frame");
        }
        throw timeout;
      }
      if (row.credit !== credit) throw new WireError("stale_frame", "Native frame reply belongs to a different credit");
    } else {
      while (performance.now() < deadline && current()) {
        const observed = await child.query("draft_snapshot", params, deadline);
        if (observed.state !== "pending") {
          row = observed;
          break;
        }
        await delay(15);
      }
    }
    if (!current()) throw new WireError("stale_frame", "The accepted draw changed during capture");
    if (row) {
      if (row.state === "omitted") {
        throw new WireError("frame_omitted", "The renderer could not provide a bounded frame");
      }
      if (row.state !== "frame") {
        throw new WireError("renderer_protocol", "Native renderer returned an invalid frame status");
      }
      const { frame, width, height, format, data_base64: dataBase64 } = row;
      if (row.epoch !== epoch || row.lease !== lease || row.commit_id !== commitID || row.revision !== revision ||
          row.backend !== backend || !integer(frame) || frame < 1 || frame < firstDraw) {
        throw new WireError("stale_frame", "Native frame did not match the accepted draw");
      }
      if (format !== "png" || !integer(width) || width < 1 || width > 240 ||
          !integer(height) || height < 1 || height > 180 || typeof dataBase64 !== "string") {
        throw new WireError("renderer_protocol", "Native frame did not contain bounded PNG pixels");
      }
      if (dataBase64.length >= previewFrameLimit) {
        throw new WireError("frame_omitted", "The renderer could not provide a bounded frame");
      }
      const pixels = Buffer.from(dataBase64, "base64");
      if (pixels.length < 33 || pixels.toString("base64") !== dataBase64 ||
          !pixels.subarray(0, 16).equals(pngHeader) || pixels.readUInt32BE(16) !== width ||
          pixels.readUInt32BE(20) !== height) {
        throw new WireError("renderer_protocol", "Native frame did not contain bounded PNG pixels");
      }
      const image = { target: this.target, epoch, lease, commitID, revision, backend, frame, width, height, format, dataBase64 };
      if (!live) return { frame: image, isCurrent: current };
      const { admittedMs: nativeAdmission, drawMs, readbackMs, encodedMs } = object(row.native_timing) ?? {};
      if (!numeric(nativeAdmission) || nativeAdmission < 0 || !numeric(drawMs) || drawMs <= nativeAdmission ||
          !numeric(readbackMs) || readbackMs < drawMs || !numeric(encodedMs) || encodedMs < readbackMs) {
        throw new WireError("renderer_protocol", "Native live frame does not confirm a fresh draw");
      }
      return {
        isCurrent: current,
        frame: { ...image, credit, nativeTiming: { admittedMs: nativeAdmission, drawMs, readbackMs, encodedMs } },
      };
    }
    throw new WireError("renderer_timeout", "Native frame did not complete before the request deadline");
  }

  async fence(request: WireRequest): Promise<Row> {
    requireFields(request, ["lease"]);
    const { lease } = request.params;
    if (typeof lease !== "string") throw new WireError("invalid_request", "A preview lease is required");
    if (request.epoch !== this.epoch) {
      throw new WireError("stale_epoch", "Renderer process changed before the lease was fenced");
    }
    await this.revoke(lease, request.id);
    return { target: this.target, epoch: request.epoch, lease };
  }

  async revoke(lease: string, id: string = randomUUID()): Promise<void> {
    if (this.startupCleanupFailure) throw this.startupCleanupFailure;
    this.fenced.add(lease);
    const child = this.renderer;
    if (!child) return;
    const receipt = await child.mutate("draft_fence", { lease }, id, "ok");
    if (object(receipt.result)?.lease !== lease) {
      throw new WireError("renderer_protocol", "Native fence returned a different lease");
    }
  }

  async recoverMutation(id: string): Promise<Row | undefined> {
    if (this.startupCleanupFailure) throw this.startupCleanupFailure;
    if (this.uncertain?.id === id) await this.settleUnknown();
    const outcome = this.completedMutation(id);
    if (!outcome) return undefined;
    if (!outcome.ok) throw outcome.error;
    return outcome.result;
  }

  completedMutation(id: string): Outcome | undefined {
    return this.recovered?.id === id ? this.recovered.outcome : undefined;
  }

  private expected(request: WireRequest) {
    if (request.epoch !== this.epoch) {
      throw new WireError("stale_epoch", "Renderer process changed. Refresh the selected draft before restoring it");
    }
    if (request.revision !== this.revision) {
      throw new WireError("stale_revision", "Draft revision changed. Read back current controls before applying edits");
    }
  }

  private assertRenderer(child: NativeRenderer) {
    if (this.renderer !== child || !child.running) {
      throw new WireError("draft_state_lost", "The draft renderer changed before confirming the operation");
    }
  }

  private currentRenderer(): NativeRenderer {
    if (!this.renderer) throw new WireError("restore_required", "Run or restore a saved shader first");
    this.assertRenderer(this.renderer);
    return this.renderer;
  }

  private async startNative(epoch: string, validation: boolean): Promise<NativeRenderer> {
    const starting = NativeRenderer.start({
      installDirectory: this.installDirectory, validation, rendererEpoch: epoch,
      onExit: stopped => {
        if (this.renderer === stopped) void this.reset().catch(() => {});
      },
    }).then(async child => {
      if (this.epoch !== epoch || !child.running) {
        await child.stop();
        if (validation && this.epoch !== epoch) {
          throw new WireError("stale_epoch", "Renderer process changed during validation");
        }
        throw new WireError("draft_state_lost", "The draft renderer changed during startup");
      }
      if (validation) this.validator = child;
      else this.renderer = child;
      return child;
    }).catch(error => {
      if (error instanceof NativeCleanupError) this.startupCleanupFailure = error;
      throw error;
    });
    this.starting = starting;
    try {
      return await starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async discard(staged: Candidate) {
    this.candidate = undefined;
    const child = this.renderer;
    if (!child) return;
    await child.mutate("draft_cancel", { lease: staged.lease, token: staged.token }, undefined, "ok");
    this.assertRenderer(child);
  }

  private async prepare(request: WireRequest): Promise<Row> {
    requireFields(request, ["source", "sha256", "lease", "documentId", "generation", "editSequence",
      "runSequence", "slots", "bindings"],
      ["language", "backend", "artifactDigest", "compilerIdentity", "translationProfile", "shaderProfile"]);
    const { language = "glsl", backend, artifactDigest, compilerIdentity, translationProfile, shaderProfile } = request.params;
    if (language !== "glsl" && language !== "wgsl") throw new WireError("invalid_request", "Unsupported fragment language");
    const wgsl = language === "wgsl";
    if (shaderProfile !== undefined && (!wgsl || shaderProfile !== hydraTslWgslProfile)) {
      throw new WireError("invalid_request", "Invalid Hydra TSL shader profile or language");
    }
    const directHydra = shaderProfile === hydraTslWgslProfile;
    if (translationProfile !== undefined &&
        (translationProfile !== HYDRA_FEEDBACK_PROFILE || wgsl || (backend !== "auto" && backend !== "webgpu"))) {
      throw new WireError("invalid_request", "Invalid Hydra feedback translation profile or backend");
    }
    const restoringTranslation = !wgsl && backend === "webgpu";
    if ((backend !== undefined && backend !== "opengl" && backend !== "webgpu" && backend !== "auto") ||
        (wgsl && backend === "opengl") ||
        (restoringTranslation ? !digest(artifactDigest) || !digest(compilerIdentity) :
          artifactDigest !== undefined || compilerIdentity !== undefined)) {
      throw new WireError("invalid_request", "Invalid draft backend or translation digests");
    }
    const { lease, documentId, generation, editSequence, runSequence, slots: requestedSlots, bindings } = request.params;
    const intent = object(bindings);
    if (!uuid(lease) || this.fenced.has(lease) || !uuid(documentId) ||
        !integer(generation) || generation < 0 || !integer(editSequence) || editSequence < 0 ||
        !integer(runSequence) || runSequence <= 0 || !Array.isArray(requestedSlots) || requestedSlots.length > 16 ||
        !intent || Object.keys(intent).length > 128) {
      throw new WireError("invalid_request", "Expected bounded draft source and control intent");
    }
    const slots = new Map<string, Slot>();
    for (const raw of requestedSlots) {
      const definition = slotDefinition(raw);
      if (slots.has(definition.id)) throw new WireError("invalid_slot", "Duplicate slot identity");
      slots.set(definition.id, definition);
    }
    const source = fragment(request, wgsl);
    await this.stopValidator();
    this.expected(request);
    const child = this.renderer ? this.currentRenderer() : await this.startNative(request.epoch!, false);
    if (directHydra && (!child.supportsDraftWgsl || !child.supportsDraftHydraTslWgsl)) {
      throw new WireError("hydra_tsl_unavailable", "The private renderer does not support direct Hydra TSL WGSL");
    }
    if (wgsl && !child.supportsDraftWgsl) {
      throw new WireError("wgsl_unavailable", "Install a Dawn-enabled VOSC renderer on this Render Host to run WGSL drafts");
    }
    if (restoringTranslation && !child.supportsDraftWebgpuAuto) {
      throw new WireError("translation_unavailable", "Install the matching VOSC renderer and shader tools to restore this draft");
    }
    let preference = directHydra ? "webgpu" : child.supportsDraftWebgpuAuto ? backend : undefined;
    const forwardFeedbackProfile = translationProfile === HYDRA_FEEDBACK_PROFILE &&
      preference !== undefined && child.supportsDraftHydraSelfFeedback;
    if (restoringTranslation && translationProfile === HYDRA_FEEDBACK_PROFILE && !forwardFeedbackProfile) {
      throw new WireError("translation_unavailable", "Install the matching VOSC renderer and shader tools to restore this WebGPU Hydra feedback draft");
    }
    const baseline = await child.query("get_scene");
    this.assertRenderer(child);
    if (!wgsl && preference !== "auto" && preference !== "webgpu" && baseline.backend === "webgpu") {
      if (!child.supportsDraftBackendHandoff) {
        throw new WireError("backend_switch_required", "Close the WebGPU preview window on the Render Host, then Run GLSL or Hydra again");
      }
      preference = "opengl";
    }
    if (this.candidate) await this.discard(this.candidate);
    if (this.fenced.has(lease)) throw new WireError("stale_lease", "The draft lease was fenced");
    if (!integer(baseline.revision)) {
      throw new WireError("renderer_protocol", "Native configuration revision is missing");
    }
    const receipt = await child.mutate("draft_prepare", {
      source_base64: source.base64, source_digest: source.digest, lease, token: request.id,
      revision: baseline.revision, slots: Object.fromEntries([...slots].map(([id, slot]) => [id, slot.default])),
      bindings: intent, ...(wgsl ? { language } : {}), ...(preference ? { backend: preference } : {}),
      ...(directHydra ? { shader_profile: hydraTslWgslProfile } : {}),
      ...(forwardFeedbackProfile ? { translation_profile: HYDRA_FEEDBACK_PROFILE } : {}),
      ...(restoringTranslation ? { artifact_digest: artifactDigest, compiler_identity: compilerIdentity } : {}),
    }, request.id, "prepared");
    this.assertRenderer(child);
    const result = object(receipt.result);
    const effective = object(result?.bindings);
    if (result?.token !== request.id || !effective || !Array.isArray(result.conflicts) ||
        !result.conflicts.every(object)) {
      throw new WireError("renderer_protocol", "Native preparation returned an unmatched token");
    }
    let render: Render | undefined;
    const rawFeedback = object(result.self_feedback);
    const feedback = feedbackDescriptor(rawFeedback);
    const { backend: actual, artifact_digest: artifact, compiler_identity: compiler } = result;
    const actualWebGpu = actual === "webgpu";
    if ((actualWebGpu && translationProfile === HYDRA_FEEDBACK_PROFILE && (!forwardFeedbackProfile || !feedback)) ||
        (result.self_feedback !== undefined &&
         (!rawFeedback || !feedback || !(wgsl || forwardFeedbackProfile) || !actualWebGpu || Object.keys(rawFeedback).length !== 6))) {
      throw new FeedbackReceiptError();
    }
    const translated = preference !== undefined && actualWebGpu && !wgsl;
    if ((translated ? !digest(artifact) || !digest(compiler) : artifact !== undefined || compiler !== undefined) ||
        (restoringTranslation && (artifact !== artifactDigest || compiler !== compilerIdentity))) {
      throw new WireError("renderer_protocol", "Native preparation did not confirm the requested artifact");
    }
    if (preference !== undefined) {
      if ((actual !== "opengl" && actual !== "webgpu") || (wgsl && actual !== "webgpu") ||
          (preference !== "auto" && preference !== actual)) {
        throw new WireError("renderer_protocol", "Native preparation did not confirm the requested backend");
      }
      render = { backend: actual, ...(translated ? { artifactDigest: artifact as string, compilerIdentity: compiler as string } : {}) };
    }
    const applied = new Map<string, Component[]>();
    for (const [name, binding] of Object.entries(effective)) {
      const components = object(binding)?.components;
      if (!Array.isArray(components) || !components.every(part => {
        const item = object(part);
        return item && (numeric(item.fixed) || (slotID(item.slot) && numeric(item.low) && numeric(item.high)));
      })) {
        throw new WireError("renderer_protocol", "Native preparation returned malformed bindings");
      }
      applied.set(name, components as Component[]);
    }
    const sortedSlots = [...slots.keys()].sort().map(id => slots.get(id)!);
    const controlDigest = sha256(sortedJSON({ slots: sortedSlots, bindings: effective }));
    const attempt = { documentId, generation, editSequence, runSequence };
    const staged = { lease, token: request.id, nativeRevision: baseline.revision, deadline: performance.now() + 20_000,
      sourceDigest: source.digest, controlDigest, wgsl, render, feedback, slots, bindings: applied, attempt };
    if (this.fenced.has(lease)) {
      await this.discard(staged);
      throw new WireError("stale_lease", "The draft lease was fenced");
    }
    this.candidate = staged;
    return { ...attempt, target: this.target, epoch: this.epoch, revision: this.revision, lease, token: request.id,
      sourceDigest: source.digest, controlDigest, bindings: effective, conflicts: result.conflicts, ...render,
      ...(feedback ? { selfFeedback: feedback } : {}) };
  }

  private async commit(request: WireRequest): Promise<Row> {
    requireFields(request, ["lease", "token"]);
    const staged = this.candidate;
    if (!staged || staged.lease !== request.params.lease || staged.token !== request.params.token ||
        this.fenced.has(staged.lease)) {
      throw new WireError("stale_candidate", "Prepare the current source again before applying it");
    }
    if (performance.now() >= staged.deadline) {
      await this.discard(staged);
      throw new WireError("stale_candidate", "The prepared draft expired");
    }
    this.candidate = undefined;
    return this.applyMutation({ candidate: staged }, this.currentRenderer(), "draft_commit", {
      lease: staged.lease, token: staged.token, revision: staged.nativeRevision, control_digest: staged.controlDigest,
    }, request.id);
  }

  private async applyMutation(mutation: Mutation, child: NativeRenderer, method: string, params: Row, id: string): Promise<Row> {
    try {
      const receipt = await child.mutate(method, params, id);
      this.assertRenderer(child);
      return this.confirm(mutation, id, receipt);
    } catch (error) {
      if (this.renderer !== child) throw new WireError("draft_state_lost", "The draft renderer changed during mutation");
      if (errorCode(error) === "draft_state_lost") await this.reset();
      if (!isUncertain(error)) throw error;
      this.uncertain = { id, mutation };
      await this.settleUnknown();
      const outcome = this.completedMutation(id);
      if (!outcome) throw error;
      if (!outcome.ok) throw outcome.error;
      return outcome.result;
    }
  }

  private async settleUnknown(beforeMutation = false) {
    const unknown = this.uncertain;
    if (!unknown) return;
    const child = this.currentRenderer();
    try {
      const receipt = await child.recover(unknown.id, "rendered");
      this.assertRenderer(child);
      const result = this.confirm(unknown.mutation, unknown.id, receipt);
      this.uncertain = undefined;
      this.recovered = { id: unknown.id, outcome: { ok: true, result } };
    } catch (error) {
      if (this.renderer !== child) throw new WireError("draft_state_lost", "The draft renderer changed during recovery");
      if (isUncertain(error)) {
        if (beforeMutation && "feedbackSample" in unknown.mutation) {
          throw new WireError("prior_draw_unconfirmed", "The earlier WebGPU sample is unconfirmed");
        }
        throw new WireError("renderer_uncertain", "The native draw is unconfirmed. Recheck the same host or restart the draft service");
      }
      if (errorCode(error) === "draft_state_lost") await this.reset();
      this.uncertain = undefined;
      this.recovered = { id: unknown.id, outcome: { ok: false, error } };
    }
  }

  private confirm(mutation: Mutation, id: string, receipt: Row): Row {
    if ("feedbackSample" in mutation) return this.confirmSample(mutation.feedbackSample, receipt);
    if ("candidate" in mutation) {
      const staged = mutation.candidate;
      const message = "The native draw did not confirm the prepared draft";
      const { result, scene, revision } = drawnScene(receipt, staged.nativeRevision, message, !!staged.feedback);
      const activation = object(scene.draft_activation);
      const identity: Activation = { ...staged.attempt, lease: staged.lease, token: staged.token,
        controlDigest: staged.controlDigest, commitID: id, sourceDigest: staged.sourceDigest,
        ...(staged.render?.artifactDigest ? { artifactDigest: staged.render.artifactDigest,
          compilerIdentity: staged.render.compilerIdentity } : {}) };
      const feedback = confirmedFeedback(scene, result, staged.feedback, identity, 1, true);
      const sampleSequence = scene.draft_sample_sequence;
      if (feedback && (!integer(sampleSequence) || sampleSequence < 0)) throw new FeedbackReceiptError();
      if (result.lease !== staged.lease || result.token !== staged.token || result.source_digest !== staged.sourceDigest ||
          result.control_digest !== staged.controlDigest || result.commit_id !== id ||
          (staged.render && (!matchesRender(result, staged.render) || scene.backend !== staged.render.backend ||
            result.first_frame !== receipt.frame || !activation || !matchesRender(activation, staged.render) ||
            activation.first_frame !== receipt.frame || activation.lease !== staged.lease || activation.token !== staged.token ||
            activation.source_digest !== staged.sourceDigest || activation.control_digest !== staged.controlDigest ||
            activation.commit_id !== id)) ||
          ((staged.wgsl || staged.render?.backend === "webgpu") && (result.backend !== "webgpu" || scene.backend !== "webgpu" ||
            object(scene.draft_activation)?.backend !== "webgpu" || result.first_frame !== receipt.frame ||
            scene.draft_device_lost === true)) ||
          (feedback && activation?.first_frame !== receipt.frame)) {
        if (feedback) throw new FeedbackReceiptError();
        throw new WireError("renderer_protocol", message);
      }
      this.revision = revision;
      this.slots = staged.slots;
      this.bindings = staged.bindings;
      this.activation = identity;
      this.recordFrameDraw(scene);
      this.activeFeedback = feedback;
      this.feedbackSampleSequence = feedback ? sampleSequence as number : 0;
      this.lastSampleTime = -Infinity;
      return this.snapshot(scene, receipt, feedback);
    }
    const { lease, revision: previous, change } = mutation;
    const message = "Native draw did not confirm the requested control change";
    const { result, scene, revision } = drawnScene(receipt, previous, message, !!this.activeFeedback);
    const feedback = confirmedFeedback(scene, result, this.activeFeedback, this.activation,
      (this.activeFeedback?.step ?? 0) + 1);
    if (result.lease !== lease || object(scene.draft_activation)?.lease !== lease) {
      if (feedback) throw new FeedbackReceiptError();
      throw new WireError("renderer_protocol", message);
    }
    if (feedback && scene.draft_sample_sequence !== this.feedbackSampleSequence) throw new FeedbackReceiptError();
    const samples = object(scene.draft_slots) ?? {};
    if ("slot" in change) {
      const observed = samples[change.slot.id];
      if (!numeric(observed) || Math.abs(observed - Math.fround(change.slot.default)) >= 1e-6) {
        throw new WireError("renderer_protocol", "Native renderer did not configure the requested slot");
      }
      this.slots.set(change.slot.id, change.slot);
    } else {
      const returned = uniforms(scene).find(uniform => uniform.name === change.name)?.values;
      if (!returned || returned.length !== change.components.length) {
        throw new WireError("renderer_protocol", "Native readback did not return the edited uniform");
      }
      for (const [index, part] of change.components.entries()) {
        if ("fixed" in part) {
          const expected = Math.fround(part.fixed);
          if (Math.abs(returned[index] - expected) > Math.max(1e-6, Math.abs(expected) * 1e-6)) {
            throw new WireError("renderer_protocol", "Drawn fixed uniform does not match its binding");
          }
        } else if (!numeric(samples[part.slot])) {
          throw new WireError("renderer_protocol", "Mapped native slot was not reflected");
        }
      }
      this.bindings.set(change.name, change.components);
    }
    this.candidate = undefined;
    this.revision = revision;
    this.recordFrameDraw(scene);
    this.activeFeedback = feedback;
    return this.snapshot(scene, receipt, feedback);
  }

  private async stopValidator() {
    clearTimeout(this.validationIdle);
    this.validationIdle = undefined;
    if (this.validatorStop) return this.validatorStop;
    const validator = this.validator;
    if (!validator) return;

    // Keep ownership until the native child exits. A failed stop stays latched
    // so this service cannot start another child or report a clean reset.
    const stopped = Promise.resolve().then(() => validator.stop()).then(() => {
      this.validator = undefined;
      this.validatorStop = undefined;
    });
    this.validatorStop = stopped;
    return stopped;
  }

  private async validate(source: ReturnType<typeof fragment>): Promise<Row> {
    clearTimeout(this.validationIdle);
    const epoch = this.epoch;
    let child = this.validator;
    if (this.validatorStop || !child?.running) {
      await this.stopValidator();
      if (this.epoch !== epoch) {
        throw new WireError("stale_epoch", "Renderer process changed during validation");
      }
      child = await this.startNative(epoch, true);
    }
    try {
      const receipt = await child.mutate("publish_shader", { layer: 0, source_base64: source.base64 });
      const scene = await child.query("get_scene");
      const live = shader(scene);
      if (this.validator !== child || this.epoch !== epoch || !integer(receipt.revision) ||
          scene.rendered_revision !== receipt.revision || !integer(scene.external_epoch) ||
          scene.external_epoch !== receipt.external_epoch || !integer(scene.frame) || !integer(receipt.frame) ||
          scene.frame < receipt.frame || live?.loaded !== true || !integer(live.program) || live.program <= 0) {
        throw new WireError("renderer_protocol", "Drawn receipt does not match the active native shader");
      }
      return { target: this.target, epoch, sourceDigest: source.digest, receipt, shader: { uniforms: uniforms(scene) } };
    } catch (error) {
      if (this.validator === child && errorCode(error) !== "shader_failed") await this.stopValidator();
      throw error;
    } finally {
      if (this.validator === child && !this.validatorStop) {
        this.validationIdle = setTimeout(() => { void this.stopValidator().catch(() => {}); }, 2000);
        this.validationIdle.unref();
      }
    }
  }

  private configureSlot(request: WireRequest) {
    requireFields(request, ["id", "label", "default"]);
    const slot = slotDefinition(request.params);
    if (this.slots.size >= 16 && !this.slots.has(slot.id)) throw new WireError("slot_capacity", "Draft has 16 slots");
    return this.applyControls({ slot }, request, "draft_configure_slot", { slot: slot.id, initial: slot.default });
  }

  private bindingComponent(request: WireRequest): Component {
    const { mode, value, slot, low, high } = request.params;
    if (mode === "fixed") {
      requireFields(request, ["name", "component", "mode", "value"]);
      if (!numeric(value) || Math.abs(value) > 1_000_000) {
        throw new WireError("invalid_uniform", "A finite bounded uniform value is required");
      }
      return { fixed: value };
    }
    if (mode === "range") {
      requireFields(request, ["name", "component", "mode", "slot", "low", "high"]);
      if (!slotID(slot) || !this.slots.has(slot)) {
        throw new WireError("missing_slot", "Configure the mapped slot before applying a range");
      }
      if (!numeric(low) || !numeric(high) || Math.abs(low) > 1_000_000 || Math.abs(high) > 1_000_000) {
        throw new WireError("invalid_uniform", "Finite bounded range endpoints are required");
      }
      return { slot, low, high };
    }
    throw new WireError("invalid_uniform", "Choose fixed or ranged binding");
  }

  private async bindUniform(request: WireRequest) {
    const component = this.bindingComponent(request);
    const { name, component: index } = request.params;
    if (typeof name !== "string" || !name || Buffer.byteLength(name) > 128 || !integer(index) || index < 0) {
      throw new WireError("invalid_uniform", "Expected a writable uniform and component index");
    }
    const child = this.currentRenderer();
    const live = await child.query("get_scene");
    this.assertRenderer(child);
    const reflection = uniforms(live).find(uniform => uniform.name === name);
    if (!reflection?.writable || index >= reflection.values.length) {
      throw new WireError("invalid_uniform", "Uniform is unavailable, renderer-owned, or component is out of range");
    }
    const components = (this.bindings.get(name) ?? reflection.values.map(fixed => ({ fixed }))).slice();
    if (components.length !== reflection.values.length) {
      throw new WireError("renderer_protocol", "Native reflection changed the uniform arity");
    }
    components[index] = component;
    return this.applyControls({ name, components }, request, "draft_bind_uniform", { layer: 0, name, components });
  }

  private applyControls(change: ControlChange, request: WireRequest, method: string, params: Row) {
    const lease = this.activation?.lease;
    if (!lease || this.fenced.has(lease)) {
      throw new WireError("stale_lease", "The draft lease was fenced before applying the controls");
    }
    const { revision } = this;
    return this.applyMutation({ lease, revision, change }, this.currentRenderer(), method,
      { ...params, lease, revision }, request.id);
  }

  private async relaySample(request: WireRequest): Promise<Row> {
    const callback = request.method === "callback.sample";
    requireFields(request, callback ? ["lease", "sequence", "value"] : ["lease", "sequence", "slot", "value"]);
    const { lease, sequence, slot, value } = request.params;
    if (typeof lease !== "string" || lease !== this.activation?.lease || this.fenced.has(lease) ||
        !integer(sequence) || sequence <= 0 || (!callback && (!slotID(slot) || !this.slots.has(slot))) ||
        !numeric(value) || value < 0 || value > 1) {
      throw new WireError("invalid_sample", "Expected a normalized sample for the current draft lease");
    }
    const now = performance.now();
    if (now - this.lastSampleTime < 15) throw new WireError("sample_rate", "Sample relay rate exceeded");
    this.lastSampleTime = now;
    const child = this.currentRenderer();
    const sample: Sample = { lease, revision: this.revision, sequence, value, ...(slotID(slot) ? { slot } : {}) };
    if (this.activeFeedback && !callback) {
      return this.applyMutation({ feedbackSample: sample }, child, "draft_sample", sample, request.id);
    }
    const receipt = await child.mutate(callback ? "draft_callback" : "draft_sample", sample, request.id).catch(async error => {
      if (this.renderer === child && errorCode(error) === "draft_state_lost") await this.reset();
      throw error;
    });
    this.assertRenderer(child);
    return this.confirmSample(sample, receipt);
  }

  private confirmSample({ lease, revision, sequence, slot, value }: Sample, receipt: Row): Row {
    const result = object(receipt.result);
    const scene = object(result?.scene);
    if (result?.lease !== lease || result.sequence !== sequence || !scene || !integer(receipt.frame) ||
        scene.frame !== receipt.frame || receipt.revision !== revision) {
      throw new WireError("sample_unobserved", "The native renderer did not draw the tagged sample");
    }
    const callback = slot === undefined;
    if (callback) {
      const readback = uniforms(scene).find(item => item.name === callbackUniform)?.values;
      if (object(scene.draft_activation)?.callback_uniform !== callbackUniform ||
          scene.rendered_revision !== receipt.revision || readback?.length !== 1 ||
          Math.abs(readback[0] - Math.fround(value)) > 1e-6) {
        throw new WireError("sample_unobserved", "The native callback draw did not confirm the uniform value");
      }
    }
    const webgpu = scene.backend === "webgpu";
    if (webgpu && (!slotID(slot) || scene.rendered_revision !== receipt.revision ||
        object(scene.draft_slots)?.[slot] !== Math.fround(value))) {
      throw new WireError("sample_unobserved", "The native WebGPU draw did not confirm the OSC sample");
    }
    const feedback = confirmedFeedback(scene, result, this.activeFeedback, this.activation,
      (this.activeFeedback?.step ?? 0) + 1);
    if (feedback && (scene.draft_sample_sequence !== sequence || sequence <= this.feedbackSampleSequence)) {
      throw new FeedbackReceiptError();
    }
    if (feedback) this.feedbackSampleSequence = sequence;
    this.activeFeedback = feedback;
    return this.snapshot(scene, receipt, feedback);
  }

  private recordFrameDraw(scene: Row) {
    const { backend, frame } = scene;
    this.frameDraw = integer(frame) && (backend === "opengl" || backend === "webgpu") ?
      { backend, firstDraw: frame } : undefined;
  }

  private snapshot(scene: Row, receipt?: Row, feedback?: WebGpuFeedbackFrame): Row {
    const samples = object(scene.draft_slots);
    const child = this.renderer;
    return {
      role: "draft", version: wireVersion, target: this.target, epoch: this.epoch, revision: this.revision,
      inlinePreview: true, livePreview: true,
      webgpuAuto: !child || child.supportsDraftWebgpuAuto === true,
      webgpuTranslation: !child || child.supportsDraftWebgpuTranslation === true,
      hydraSelfFeedback: !child || child.supportsDraftHydraSelfFeedback === true,
      hydraTslWgsl: !child || (child.supportsDraftWgsl === true && child.supportsDraftHydraTslWgsl === true),
      ...(scene.backend === "webgpu" && object(scene.draft_controls) ? { webgpuControls: true } : {}),
      uniforms: uniforms(scene), slots: [...this.slots.keys()].sort().map(id => this.slots.get(id)!),
      needsRestore: !this.activation || scene.draft_device_lost === true,
      ...(object(scene.draft_activation)?.callback_uniform === callbackUniform ? { callbackUniform } : {}),
      ...(integer(scene.frame) ? { frame: scene.frame } : {}),
      ...(scene.backend === "webgpu" || scene.backend === "opengl" ? { backend: scene.backend } : {}),
      ...(samples ? { samples } : {}),
      ...(receipt ? { receipt } : {}),
      ...(feedback ? { selfFeedback: feedback } : {}),
      ...this.activation,
    };
  }
}
