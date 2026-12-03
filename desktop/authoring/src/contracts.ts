import type { HydraSpan } from "./hydra-compiler";

export const SOURCE_LIMIT = 128 * 1024;
export const SLOT_LIMIT = 16;
export const BINDING_LIMIT = 1_000_000;
export const CALLBACK_UNIFORM = "u_vosc_callback";

export function isCallbackValue(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

export interface Diagnostic {
  code: string;
  message: string;
}

export interface ImportItem {
  id: string;
  libraryId?: string;
  path: string;
  origin: string;
  status: "awaiting_validation" | "validation_failed" | "skipped" | "published" | "reused" | "reused_edited";
  code: string;
  message: string;
  sourceDigest?: string;
  generatedDigest?: string;
}

export interface StageReport {
  batchId: string | null;
  complete: boolean;
  error: Diagnostic | null;
  items: ImportItem[];
}

export interface SourceView {
  original: string;
  generated: string | null;
}

export interface AuthoringAPI {
  readonly platform: string;
  stageFile(): Promise<StageReport | null>;
  stagePaste(source: string): Promise<StageReport>;
  stageGitHubFile(url: string): Promise<StageReport>;
  stageRepository(url: string, ref: string): Promise<StageReport>;
  stageShadertoy(url: string): Promise<StageReport>;
  cancelImport(): Promise<void>;
  inspectSource(batchId: string, itemId: string): Promise<SourceView | null>;
}

export interface Endpoint { host: string; port: number }
export interface Peer { endpoint: Endpoint; target: string; fingerprint: string }
export interface DiscoveredPeer { endpoint: Endpoint; target: string; name: string }
export interface Discovery { peers: DiscoveredPeer[]; error: string | null }
export interface PeerCandidate { endpoint: Endpoint; fingerprint: string; paired: boolean }
export interface PairingRequest { request: string; fingerprint: string; expiresAt: number }
export interface DrawReceipt {
  id: string;
  frame: number;
  revision: number;
  external_epoch: number;
  status: string;
  result?: { scene?: Record<string, unknown>; [name: string]: unknown };
}
export interface DraftUniform {
  name: string;
  values: number[];
  writable: boolean;
  owner: "layer";
  type: string;
  binding?: unknown;
}
export interface Slot { id: string; label: string; default: number }
export interface RunIdentity {
  lease: string;
  documentId: string;
  generation: number;
  editSequence: number;
  runSequence: number;
  sourceDigest: string;
}
export type DraftBackend = "opengl" | "webgpu";
export interface WebGpuFeedbackDescriptor {
  enabled: true;
  interface_version: 1;
  context_id: number;
  width: number;
  height: number;
  format: "bgra8unorm" | "rgba8unorm";
}
export interface WebGpuFeedbackFrame extends WebGpuFeedbackDescriptor {
  commit_id: string;
  step: number;
  input_step: number;
}
export type TranslationIdentity = { artifactDigest: string; compilerIdentity: string };
export const HYDRA_FEEDBACK_PROFILE = "hydra-self-feedback-v1";
export const HYDRA_TSL_WGSL_PROFILE = "hydra-tsl-wgsl-v1";
export type AcceptedRendering = { backend: "opengl" } |
  ({ backend: "webgpu" } & (TranslationIdentity | { artifactDigest?: never; compilerIdentity?: never }));

export function isDraftDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export interface ReflectedDraft extends Partial<RunIdentity>, Partial<TranslationIdentity> {
  target: string;
  epoch: string;
  revision: number;
  frame?: number;
  backend?: DraftBackend;
  inlinePreview?: boolean;
  livePreview?: boolean;
  editorPublication?: boolean;
  webgpuAuto?: boolean;
  webgpuTranslation?: boolean;
  hydraSelfFeedback?: boolean;
  hydraTslWgsl?: boolean;
  webgpuControls?: boolean;
  selfFeedback?: WebGpuFeedbackFrame;
  receipt?: DrawReceipt;
  token?: string;
  controlDigest?: string;
  commitID?: string;
  samples?: Record<string, number>;
  callbackUniform?: typeof CALLBACK_UNIFORM;
  uniforms: DraftUniform[];
  slots: Slot[];
  needsRestore: boolean;
}

export interface PreviewFrame {
  target: string;
  epoch: string;
  lease: string;
  commitID: string;
  revision: number;
  backend: DraftBackend;
  frame: number;
  width: number;
  height: number;
  format: "png";
  dataBase64: string;
  credit: string;
  nativeTiming: { admittedMs: number; drawMs: number; readbackMs: number; encodedMs: number };
  hostTiming: { admittedMs: number; relayedMs: number };
}

export type PreviewCreditReply =
  { status: "frame"; frame: PreviewFrame; receivedBytes: number } |
  { status: "skipped" | "restore"; reason: string };

export interface OscDrawTiming {
  id: string;
  slot: string;
  sequence: number;
  epoch: string;
  lease: string;
  revision: number;
  backend: DraftBackend;
  frame: number;
  admittedAtMs: number;
  receiptAtMs: number;
}

export type Binding =
  { mode: "fixed"; value: number } |
  { mode: "range"; slot: string; low: number; high: number };
export interface ComponentBinding {
  name: string;
  component: number;
  binding: Binding;
}
export interface SourceProvenance {
  provider: string;
  path?: string;
  url?: string;
  repository?: string;
  requestedRef?: string;
  commit?: string;
  originalDigest?: string;
  convertedDigest?: string;
  convertedBase64?: string;
}
export interface DraftSource {
  name: string;
  digest: string;
  base64: string;
  origin: string;
  provenance?: SourceProvenance;
}
export interface DraftProject {
  format: "vosc.authoring.draft";
  version: 1;
  title: string;
  destination: Peer;
  source: DraftSource;
  slots: Slot[];
  bindings: ComponentBinding[];
}
export interface ControlSignature {
  name: string;
  type: string;
  arity: number;
  owner: "layer";
}
export type MappingReason = "inactive" | "renderer_owned" | "retyped";
export interface PendingMapping {
  name: string;
  reason: MappingReason;
  signature?: ControlSignature;
  bindings: ComponentBinding[];
}
export interface MappingConflict {
  name: string;
  reason: MappingReason;
  message: string;
}
export type RunMode = "manual" | "automatic";
export interface RunProblem extends Diagnostic {
  line?: number;
  column?: number;
  generatedLine?: number;
  generatedLanguage?: "glsl" | "wgsl";
}
export type GeneratedSourceSelection = {
  documentId: string;
  generation: number;
  patchDigest: string;
  generatedDigest: string;
} & ({ kind: "attempt"; runSequence: number } | { kind: "accepted"; artifactId: string });
export type GeneratedSource = { source: string; digest: string; label: string; selection: GeneratedSourceSelection };
export interface RunView {
  phase: "idle" | "evaluating" | "preparing" | "mapping_review" | "committing" | "reconciling" | "uncertain" | "failed" | "drawn" | "restore_required";
  mode: RunMode | null;
  message: string | null;
  attempt: { source: string; sourceDigest: string; editSequence: number; runSequence: number; generated?: GeneratedSource } | null;
  problems: RunProblem[];
  review: { token: string; conflicts: MappingConflict[] } | null;
  manualReady: boolean;
  paused: boolean;
}
export interface DraftControls {
  slots: Slot[];
  bindings: ComponentBinding[];
  signatures: ControlSignature[];
  pendingMappings?: PendingMapping[];
}
export type DraftLanguage = "glsl" | "hydra-js" | "wgsl";

export function isDraftLanguage(value: unknown): value is DraftLanguage {
  return value === "glsl" || value === "hydra-js" || value === "wgsl";
}
export type HydraProvenance = ({ version: 1; emitterVersion: 1 } |
  { version: 2; emitterVersion: 2; compilerId: string } |
  { version: 3; emitterVersion: 3; compilerId: string; glslCompanion?: DraftSource }) & {
  patch: DraftSource;
  generatedDigest: string;
  spans: HydraSpan[];
};
export interface AcceptedArtifact {
  id: string;
  revision: number | null;
  project: DraftProject;
  signatures: ControlSignature[];
  language?: "wgsl";
  rendering?: AcceptedRendering;
  translatedWgsl?: DraftSource;
  hydra?: HydraProvenance;
  callbackValue?: number;
}
export interface DraftDocument {
  format: "vosc.authoring.draft";
  version: 2 | 3;
  id: string;
  title: string;
  language: DraftLanguage;
  source: DraftSource;
  destination: Peer | null;
  controls: DraftControls;
  accepted: AcceptedArtifact | null;
}
export interface DocumentEdit {
  id: string;
  generation: number;
  editSequence: number;
  text: string;
}
export interface DocumentView {
  id: string;
  generation: number;
  editSequence: number;
  title: string;
  language: DraftLanguage;
  source: { name: string; digest: string; origin: string; text: string };
  dirty: boolean;
  destination: Peer | null;
  pendingMappings: PendingMapping[];
  acceptedArtifact: {
    id: string;
    sourceDigest: string;
    revision: number | null;
    saved: boolean;
    stale: boolean;
    replayAvailable: boolean;
    backend?: DraftBackend;
    generated?: GeneratedSource;
  } | null;
}
export type FileCommand = "new" | "newHydra" | "newWgsl" | "open" | "save" | "saveAs" | "close" | "quit";
export interface LibraryItem { id: string; path: string; origin: string; example?: true }

export interface WorkspaceView {
  viewSequence: number;
  run: RunView;
  generatedDraftReady: boolean;
  lastObservation: { revision: number; time: number } | null;
  document: DocumentView | null;
  documentGeneration: number;
  peer: Peer | null;
  reflected: ReflectedDraft | null;
  project: Omit<DraftProject, "source"> & { source: Omit<DraftSource, "base64"> } | null;
  previewReady: boolean;
  previewTicket: string | null;
  previewAgeLimitMs: number;
  previewRestoreRequired: boolean;
  drawnReceipt: DrawReceipt | null;
  samplePort: number | null;
  callback: { value: number; active: boolean; error: string | null } | null;
  notice: string | null;
}
export interface AuthoringAPI {
  discover(): Promise<Discovery>;
  inspectHost(endpoint: Endpoint, target: string | null): Promise<PeerCandidate>;
  pairHost(fingerprint: string, name: string): Promise<PairingRequest>;
  checkPairing(): Promise<{ state: string; workspace?: WorkspaceView }>;
  connectPaired(fingerprint: string): Promise<WorkspaceView>;
  disconnect(): Promise<WorkspaceView>;
  workspace(): Promise<WorkspaceView>;
  validateImports(batchId: string, itemIds: string[]): Promise<StageReport>;
  openImported(batchId: string, itemId: string, generation: number): Promise<WorkspaceView>;
  listLibrary(): Promise<LibraryItem[]>;
  openLibrary(libraryId: string, generation: number): Promise<WorkspaceView>;
  previewLibrary(libraryId: string, generation: number): Promise<WorkspaceView>;
  reflect(): Promise<WorkspaceView>;
  requestPreviewFrame(ticket: string, credit: string): Promise<PreviewCreditReply>;
  settlePreviewFrame(ticket: string, credit: string, draw: number | null): Promise<boolean>;
  onPreviewWindowVisibility(listener: (visible: boolean) => void): () => void;
  previewOscDiagnostics(): Promise<OscDrawTiming[]>;
  runDraft(mode?: RunMode): Promise<WorkspaceView>;
  approveRun(token: string): Promise<WorkspaceView>;
  cancelRun(token?: string, automaticOnly?: boolean): Promise<WorkspaceView>;
  useSelectedHost(): Promise<WorkspaceView>;
  discardMapping(name: string): Promise<WorkspaceView>;
  remapMapping(name: string, target: string): Promise<WorkspaceView>;
  configureSlot(label: string): Promise<WorkspaceView>;
  bindComponent(name: string, component: number, binding: Binding): Promise<WorkspaceView>;
  startSamples(): Promise<WorkspaceView>;
  stopSamples(): Promise<WorkspaceView>;
  invalidateHydraEdit(edit: Omit<DocumentEdit, "text">): boolean;
  editDraft(edit: DocumentEdit): Promise<DocumentView>;
  newDraft(language?: DraftLanguage): Promise<WorkspaceView>;
  openGeneratedDraft(selection: GeneratedSourceSelection): Promise<WorkspaceView>;
  saveDraft(saveAs?: boolean): Promise<string | null>;
  onFileCommand(listener: (command: FileCommand) => void): () => void;
  closeDraftWindow(quit?: boolean): Promise<boolean>;
  openDraft(): Promise<WorkspaceView>;
  restoreDraft(): Promise<WorkspaceView>;
  exportReplay(): Promise<string | null>;
}
