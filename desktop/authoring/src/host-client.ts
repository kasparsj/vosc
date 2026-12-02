import { execFile } from "node:child_process";
import { createPrivateKey, randomUUID, timingSafeEqual, X509Certificate } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";
import { connect, type PeerCertificate, type TLSSocket } from "node:tls";
import { promisify } from "node:util";
import { safeStorage } from "electron";
import { hash, HostError, writeAtomically } from "./local-state";
import { browseLocalHosts } from "./local-discovery";
import type { DiscoveredPeer, Discovery, Endpoint, PairingRequest, Peer, PeerCandidate } from "./contracts";

const PROTOCOL_VERSION = 1;
const EDITOR_PUBLICATION = "editor-v1";
const RPC_DEADLINE = 12_000;
const MAX_FRAME = 1024 * 1024;
const MAX_PREVIEW_FRAME = 240 * 1024;
const PREVIEW_TIMEOUT_MS = 1250;
const DRAW_WRITES = new Set(["run.commit", "slot.configure", "uniform.set"]);
const PEM = /-----BEGIN (?:EC )?PRIVATE KEY-----[\s\S]+?-----END (?:EC )?PRIVATE KEY-----/;
const CERT = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;

interface ClientIdentity {
  key: string;
  cert: string;
}

function checkedIdentity(identity: ClientIdentity) {
  const certificate = new X509Certificate(identity.cert);
  if (!certificate.checkPrivateKey(createPrivateKey(identity.key))) {
    throw new HostError("identity_failed", "The controller certificate does not match its private key.");
  }
  return identity;
}
interface PinnedPeer extends Peer {
  leaf: Buffer;
  rpcPort: number;
  publication?: typeof EDITOR_PUBLICATION | "upgrade";
}
type DraftVersion = { epoch: string; revision: number };
type ReplyObservation = { bytes?: number };
export interface HostSession {
  readonly peer: Peer;
  isSelected(): boolean;
  rpc(method: string, params: Record<string, unknown>, state?: DraftVersion, id?: string,
      observation?: ReplyObservation): Promise<unknown>;
  recover(method: "run.fence" | "receipt.get" | "reflect", params: Record<string, unknown>,
          state?: DraftVersion, id?: string): Promise<unknown>;
}
interface Candidate {
  endpoint: Endpoint;
  fingerprint: string;
  leaf: Buffer;
  expectedTarget?: string;
}
interface Envelope {
  id: string;
  method: string;
  version: 1;
  target?: string;
  epoch?: string;
  revision?: number;
  publication?: typeof EDITOR_PUBLICATION;
  params: Record<string, unknown>;
}
type Reply =
  { id: string; ok: true; result: unknown } |
  { id: string; ok: false; error: { code: string; message: string; diagnostics?: unknown } };

export function reportedError(error: Extract<Reply, { ok: false }>["error"], uncertainId?: string) {
  const diagnostics = Array.isArray(error.diagnostics) ? error.diagnostics.slice(0, 8).flatMap(item =>
    item && typeof item.message === "string" ? [item] : []) : [];
  const messages = diagnostics.map(item => item.message.slice(0, 4096));
  const locations = diagnostics.map(item => Number.isSafeInteger(item.line) && item.line > 0 ? {
    line: item.line, ...(Number.isSafeInteger(item.column) && item.column > 0 ? { column: item.column } : {}),
  } : undefined);
  return new HostError(error.code, [error.message, ...messages].join("\n").slice(0, 4096), uncertainId,
    messages, undefined, locations);
}

function normalizedFingerprint(value: unknown) {
  return typeof value === "string" ? value.trim().replaceAll(":", "").toLowerCase() : "";
}

function exactLeaf(peer: PeerCertificate, leaf: Buffer) {
  return Boolean(peer.raw && peer.raw.length === leaf.length && timingSafeEqual(peer.raw, leaf));
}

export function isLoopbackHost(host: string) {
  const family = isIP(host);
  if (family === 4) return host.startsWith("127.");
  if (family !== 6 || host.includes("%")) return false;
  const normalized = new URL(`http://[${host}]/`).hostname;
  return normalized === "[::1]" || /^\[::ffff:7f[0-9a-f]{2}:/.test(normalized);
}

function endpoint(value: unknown): Endpoint {
  const address = value as Partial<Endpoint> | null;
  const host = typeof address?.host === "string" ? address.host.trim().replace(/^\[|\]$/g, "") : "";
  const validName = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9.])?$/.test(host);
  const scopedIP = host.includes("%") && isIP(host.slice(0, host.indexOf("%"))) === 6 &&
    /^[A-Za-z0-9._-]{1,24}$/.test(host.slice(host.indexOf("%") + 1));
  if ((!isIP(host) && !validName && !scopedIP) || typeof address?.port !== "number" ||
      !Number.isInteger(address.port) || address.port < 1 || address.port > 65535) {
    throw new HostError("invalid_address", "Enter a host name or IP address and a port from 1 to 65535.");
  }
  return { host, port: address.port };
}

function transportError(error: NodeJS.ErrnoException, requestId?: string) {
  if (error.code === "EPERM" || error.code === "EACCES") {
    return new HostError("network_permission", "macOS denied local network access.", requestId);
  }
  if (error.code?.includes("CERT") || error.code?.includes("VERIFY") || error.code?.includes("SELF_SIGNED")) {
    return new HostError("certificate_changed", "The host no longer presents the verified certificate.", requestId);
  }
  return new HostError("host_unreachable", "The render host did not complete the connection.", requestId);
}

function leafAt(address: Endpoint): Promise<Buffer> {
  // Certificate acquisition sends no application request, user data or client credential.
  return new Promise((resolve, reject) => {
    const socket = connect({ ...address, rejectUnauthorized: false, minVersion: "TLSv1.3" });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new HostError("host_unreachable", "The render host did not present a certificate."));
    }, 5000);
    socket.on("error", error => { clearTimeout(timer); reject(transportError(error)); });
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      const raw = socket.getPeerCertificate().raw;
      socket.destroy();
      if (!raw || raw.length > 16_384) reject(new HostError("invalid_certificate", "The host certificate is unavailable."));
      else resolve(raw);
    });
  });
}

function connectPinned(address: Endpoint, leaf: Buffer, identity?: ClientIdentity) {
  return connect({
    ...address,
    ca: new X509Certificate(leaf).toString(),
    rejectUnauthorized: true,
    minVersion: "TLSv1.3",
    // The independently verified leaf is the trust anchor, even when it is not a CA.
    allowPartialTrustChain: true,
    checkServerIdentity: (_host, peer) => exactLeaf(peer, leaf) ? undefined :
      new HostError("certificate_changed", "The host no longer presents the verified certificate."),
    ...identity,
  });
}

function assertPinned(socket: TLSSocket, leaf: Buffer) {
  if (!socket.authorized || !exactLeaf(socket.getPeerCertificate(), leaf)) {
    throw new HostError("certificate_changed", "The host certificate changed. Pair again.");
  }
}

function parseReply(chunks: Buffer[], requestId: string): Reply {
  const reply = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Reply;
  if (reply?.id !== requestId || typeof reply.ok !== "boolean" ||
      (!reply.ok && (typeof reply.error?.code !== "string" || typeof reply.error?.message !== "string"))) throw new TypeError();
  return reply;
}

function pinnedRequest(address: Endpoint, leaf: Buffer, request: Envelope,
                       identity?: ClientIdentity, assertSelected?: () => void): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const socket = connectPinned(address, leaf, identity);
    const chunks: Buffer[] = [];
    let received = 0;
    let written = false;
    let settled = false;
    function finish(error?: Error, result?: Reply) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else if (result) resolve(result);
    }
    const uncertainty = () => written ? request.id : undefined;
    const timer = setTimeout(() => finish(new HostError("host_timeout", "The request timed out.", uncertainty())), RPC_DEADLINE);
    socket.on("error", error => finish(transportError(error, uncertainty())));
    socket.once("close", () => finish(new HostError("host_closed", "The host closed the connection.", uncertainty())));
    socket.once("secureConnect", () => {
      try { assertPinned(socket, leaf); assertSelected?.(); }
      catch (error) { return finish(error as Error); }
      written = true;
      socket.write(JSON.stringify(request) + "\n");
    });
    socket.on("data", (chunk: Buffer) => {
      const newline = chunk.indexOf(10);
      const part = newline < 0 ? chunk : chunk.subarray(0, newline);
      received += part.length;
      if (received > MAX_FRAME) {
        return finish(new HostError("host_reply_limit", "Host reply exceeded the size limit.", uncertainty()));
      }
      chunks.push(part);
      if (newline < 0) return;
      try {
        finish(undefined, parseReply(chunks, request.id));
      } catch {
        finish(new HostError("invalid_host_reply", "The host returned an unreadable reply.", uncertainty()));
      }
    });
  });
}

type LiveRequest = {
  envelope: Envelope;
  observation?: ReplyObservation;
  chunks: Buffer[];
  bytes: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (reply: Reply) => void;
  reject: (error: Error) => void;
};

class LiveFrameConnection {
  private socket: TLSSocket | null = null;
  private ready = false;
  private pending: LiveRequest | null = null;

  constructor(readonly peer: PinnedPeer, private readonly identity: ClientIdentity,
              private readonly assertSelected: () => void) {}

  request(envelope: Envelope, observation?: ReplyObservation): Promise<Reply> {
    this.assertSelected();
    if (this.pending) return Promise.reject(new HostError("busy", "A live preview credit is already in flight."));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(new HostError("frame_deadline", "The preview frame timed out.")),
        PREVIEW_TIMEOUT_MS);
      this.pending = { envelope, observation, chunks: [], bytes: 0, timer, resolve, reject };
      try {
        if (this.socket?.destroyed || this.socket?.readableEnded || !this.socket?.writable) {
          this.socket?.destroy();
          this.open();
        } else if (this.ready) {
          this.socket.write(JSON.stringify(envelope) + "\n");
        }
      } catch (error) {
        this.close(error as Error);
      }
    });
  }

  close(error: Error = new HostError("host_changed", "The selected render host changed.")): void {
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    socket?.destroy();
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  private open() {
    const { endpoint, rpcPort, leaf } = this.peer;
    const socket = connectPinned({ host: endpoint.host, port: rpcPort }, leaf, this.identity);
    this.socket = socket;
    this.ready = false;
    socket.setNoDelay(true);
    socket.once("secureConnect", () => {
      if (this.socket !== socket || !this.pending) return;
      try {
        assertPinned(socket, leaf);
        this.assertSelected();
        this.ready = true;
        socket.write(JSON.stringify(this.pending.envelope) + "\n");
      } catch (error) { this.close(error as Error); }
    });
    socket.on("error", error => { if (this.socket === socket) this.close(transportError(error)); });
    socket.once("close", () => {
      if (this.socket === socket) this.close(new HostError("host_closed", "The render host closed the preview connection."));
    });
    socket.on("data", (chunk: Buffer) => {
      if (this.socket === socket) this.receive(chunk);
    });
  }

  private receive(chunk: Buffer) {
    const pending = this.pending;
    const newline = chunk.indexOf(10);
    if (!pending || newline >= 0 && newline !== chunk.length - 1) {
      this.close(new HostError("invalid_host_reply", "Unexpected record on the preview connection."));
      return;
    }
    pending.bytes += chunk.length;
    if (pending.bytes > MAX_PREVIEW_FRAME) {
      this.close(new HostError("host_reply_limit", "Host preview reply exceeded the size limit."));
      return;
    }
    pending.chunks.push(newline < 0 ? chunk : chunk.subarray(0, newline));
    if (newline < 0) return;
    let reply: Reply;
    try { reply = parseReply(pending.chunks, pending.envelope.id); }
    catch {
      this.close(new HostError("invalid_host_reply", "The host returned an unreadable preview reply."));
      return;
    }
    try { this.assertSelected(); }
    catch (error) { this.close(error as Error); return; }
    if (pending.observation) pending.observation.bytes = pending.bytes;
    this.pending = null;
    clearTimeout(pending.timer);
    pending.resolve(reply);
  }
}

export class HostClient {
  private identityPromise?: Promise<ClientIdentity>;
  private discovery?: Promise<Discovery>;
  private inspection = 0;
  private candidate?: Candidate;
  private verified?: PinnedPeer;
  private pending?: PairingRequest;
  private connected?: PinnedPeer;
  private liveFrames?: LiveFrameConnection;

  constructor(private readonly data: string, private readonly browseExecutable: string) {}

  get peer(): Peer | null {
    if (!this.connected) return null;
    const { target, endpoint, fingerprint } = this.connected;
    return { target, endpoint: { ...endpoint }, fingerprint };
  }

  browse(): Promise<Discovery> {
    this.discovery ??= this.discover().finally(() => { this.discovery = undefined; });
    return this.discovery;
  }

  private async discover(): Promise<Discovery> {
    const linux = process.platform === "linux";
    const executable = linux ? "/usr/bin/python3" : this.browseExecutable;
    const args = linux ? ["-I", "-B", this.browseExecutable] : [];
    const network = promisify(execFile)(executable, args, { timeout: 7500, maxBuffer: 32768 })
      .then(({ stdout }) => JSON.parse(stdout) as Discovery)
      .catch((): Discovery => ({ peers: [], error: linux ? "LAN discovery is unavailable." : "Bonjour discovery is unavailable." }));
    const [report, local] = await Promise.all([network, linux ? browseLocalHosts() : []]);
    const peers = new Map<string, DiscoveredPeer>();
    for (const peer of [...local, ...report.peers]) {
      const target = peer.target.toLowerCase();
      if (!peers.has(target)) peers.set(target, peer);
    }
    return { peers: [...peers.values()], error: report.error ?? null };
  }

  async inspect(addressValue: unknown, expectedTarget?: unknown): Promise<PeerCandidate> {
    const address = endpoint(addressValue);
    const inspection = ++this.inspection;
    this.candidate = undefined;
    this.verified = undefined;
    this.pending = undefined;
    const leaf = await leafAt(address);
    if (inspection !== this.inspection) throw new HostError("host_changed", "A different render host is being inspected.");
    const fingerprint = hash(leaf);
    const target = typeof expectedTarget === "string" && expectedTarget.length <= 100 ? expectedTarget : undefined;
    const paired = target !== undefined && (await this.trustedHosts())
      .some(peer => peer.target === target && peer.fingerprint === fingerprint);
    if (inspection !== this.inspection) throw new HostError("host_changed", "A different render host is being inspected.");
    this.candidate = { endpoint: address, leaf, fingerprint, expectedTarget: target };
    return { endpoint: address, fingerprint, paired };
  }

  async beginPair(expectedFingerprint: unknown, displayName: unknown): Promise<PairingRequest> {
    const candidate = this.candidate;
    if (!candidate || normalizedFingerprint(expectedFingerprint) !== candidate.fingerprint) {
      throw new HostError("fingerprint_mismatch", "Compare the full host fingerprint with the one displayed on the render host.");
    }
    if (typeof displayName !== "string" || !displayName.trim() || Buffer.byteLength(displayName, "utf8") > 80) {
      throw new HostError("invalid_name", "Enter a display name up to 80 bytes.");
    }
    const assertCandidate = () => this.requireCandidate(candidate);
    const peer = await this.verifyCandidate(candidate);
    const identity = await this.identity();
    const certificate = new X509Certificate(identity.cert).raw;
    assertCandidate();
    const result = await this.requestBootstrap(peer, "pair.start", {
      name: displayName.trim(),
      certificate: certificate.toString("base64"),
    }, assertCandidate) as { request: string; fingerprint: string; expiresAt: number };
    assertCandidate();
    const fingerprint = hash(certificate);
    if (typeof result.request !== "string" || result.request.length > 100 ||
        normalizedFingerprint(result.fingerprint) !== fingerprint || !Number.isFinite(result.expiresAt)) {
      throw new HostError("invalid_pairing_reply", "The host did not echo the controller certificate fingerprint.");
    }
    this.verified = peer;
    this.pending = { request: result.request, fingerprint, expiresAt: result.expiresAt };
    return this.pending;
  }

  async checkPair(): Promise<{ state: string; peer?: Peer }> {
    const peer = this.verified;
    const pending = this.pending;
    if (!peer || !pending) throw new HostError("pairing_missing", "Start a pairing request first.");
    const assertPending = () => {
      if (this.verified !== peer || this.pending !== pending) {
        throw new HostError("host_changed", "The selected pairing request changed.");
      }
    };
    const result = await this.requestBootstrap(peer, "pair.status", { request: pending.request }, assertPending) as { state: string };
    assertPending();
    if (!["pending", "approved", "denied", "expired"].includes(result.state)) {
      throw new HostError("invalid_pairing_reply", "The host returned an unknown pairing status.");
    }
    if (result.state !== "approved") return { state: result.state };
    await this.connectPeer(peer, assertPending);
    this.pending = undefined;
    return { state: "approved", peer: this.peer ?? undefined };
  }

  async connectRemembered(expectedFingerprint: unknown): Promise<Peer> {
    const candidate = this.candidate;
    if (!candidate) throw new HostError("missing_certificate", "Inspect the host certificate first.");
    const known = await this.trustedHosts();
    const manualMatch = normalizedFingerprint(expectedFingerprint) === candidate.fingerprint;
    const remembered = known.find(peer => peer.fingerprint === candidate.fingerprint);
    if (!remembered && !manualMatch) {
      throw new HostError("fingerprint_mismatch", "Verify the full host fingerprint before connecting.");
    }
    const peer = await this.verifyCandidate(candidate);
    if (!remembered || remembered.target !== peer.target || remembered.fingerprint !== peer.fingerprint) {
      throw new HostError("pairing_required", "This identity needs explicit pairing.");
    }
    await this.connectPeer(peer, () => this.requireCandidate(candidate));
    return this.peer!;
  }

  disconnect() {
    this.connected = undefined;
    this.closePreviewFrames();
  }

  closePreviewFrames() {
    this.liveFrames?.close();
    this.liveFrames = undefined;
  }

  session(): HostSession {
    const pinned = this.connected;
    const peer = this.peer;
    if (!pinned || !peer) throw new HostError("host_unavailable", "Connect to a paired render host.");
    const assertSelected = () => {
      if (this.connected !== pinned) throw new HostError("host_changed", "The selected render host changed. Retry on the intended host.");
    };
    return { peer, isSelected: () => this.connected === pinned, recover: async (method, params, state, id) => {
      if (method !== "run.fence" && method !== "receipt.get" && method !== "reflect") {
        throw new HostError("invalid_request", "Only lease fencing and readback can reach a previous host.");
      }
      return this.request(pinned, pinned.rpcPort, method, params, state, await this.identity(), id);
    }, rpc: async (method, params, state, id, observation) => {
      assertSelected();
      const identity = await this.identity();
      assertSelected();
      if (DRAW_WRITES.has(method)) {
        return this.request(pinned, pinned.rpcPort, method, params, state, identity, id, assertSelected);
      }
      try {
        return await this.request(pinned, pinned.rpcPort, method, params, state, identity, id, assertSelected, observation);
      } finally {
        assertSelected();
      }
    } };
  }

  async rpc(method: string, params: Record<string, unknown>, state?: DraftVersion, id?: string) {
    return this.session().rpc(method, params, state, id);
  }

  private requireCandidate(candidate: Candidate) {
    if (this.candidate !== candidate) throw new HostError("host_changed", "A different render host is being inspected.");
  }

  private async verifyCandidate(candidate: Candidate): Promise<PinnedPeer> {
    this.requireCandidate(candidate);
    const response = await pinnedRequest(candidate.endpoint, candidate.leaf, {
      id: randomUUID(), method: "hello", version: PROTOCOL_VERSION, params: {},
    }, undefined, () => this.requireCandidate(candidate));
    this.requireCandidate(candidate);
    if (!response.ok) throw reportedError(response.error);
    const data = response.result as { role: string; version: number; target: string; rpcPort: number; editorPublication?: string };
    if (data?.role !== "draft" || data.version !== PROTOCOL_VERSION || typeof data.target !== "string" ||
        !/^[A-Fa-f0-9-]{36}$/.test(data.target) ||
        (candidate.expectedTarget && candidate.expectedTarget !== data.target)) {
      throw new HostError("wrong_host", "This endpoint is not the selected compatible draft host.");
    }
    const rpc = endpoint({ host: candidate.endpoint.host, port: data.rpcPort });
    const wantsEditor = process.platform === "darwin" && isLoopbackHost(candidate.endpoint.host);
    const publication = wantsEditor ? data.editorPublication === EDITOR_PUBLICATION ? EDITOR_PUBLICATION : "upgrade" : undefined;
    return { target: data.target, endpoint: candidate.endpoint, leaf: candidate.leaf,
      fingerprint: candidate.fingerprint, rpcPort: rpc.port, publication };
  }

  private async connectPeer(peer: PinnedPeer, assertSelected: () => void) {
    const identity = await this.identity();
    assertSelected();
    const result = await this.request(peer, peer.rpcPort, "health", {}, undefined, identity, undefined, assertSelected) as
      { role?: string; version?: number; target?: string; editorPublication?: boolean };
    if (result?.role !== "draft" || result.version !== PROTOCOL_VERSION || result.target !== peer.target) {
      throw new HostError("wrong_host", "The authenticated endpoint is not the selected draft host.");
    }
    if (peer.publication === EDITOR_PUBLICATION && result.editorPublication !== true) {
      throw new HostError("editor_route_required", "The Render Host did not confirm This Mac publication. Install the matching signed companion.");
    }
    const known = (await this.trustedHosts()).filter(item => item.target !== peer.target);
    await mkdir(this.data, { recursive: true, mode: 0o700 });
    assertSelected();
    const entry = { target: peer.target, endpoint: peer.endpoint, fingerprint: peer.fingerprint };
    await writeAtomically(join(this.data, "paired-hosts.json"), JSON.stringify([...known.slice(-63), entry]) + "\n");
    assertSelected();
    this.closePreviewFrames();
    this.connected = peer;
  }

  private requestBootstrap(peer: PinnedPeer, method: string, params: Record<string, unknown>, assertSelected: () => void) {
    return this.request(peer, peer.endpoint.port, method, params, undefined, undefined, undefined, assertSelected);
  }

  private async request(peer: PinnedPeer, port: number, method: string, params: Record<string, unknown>,
                        state?: DraftVersion, identity?: ClientIdentity,
                        id: string = randomUUID(), assertSelected?: () => void, observation?: ReplyObservation) {
    const upgrade = identity && peer.publication === "upgrade";
    if (upgrade && method !== "health" && method !== "reflect") {
      throw new HostError("host_upgrade_required", "Update the Render Host to enable This Mac preview.");
    }
    const envelope: Envelope = {
      id, method, params, version: PROTOCOL_VERSION, target: peer.target,
      epoch: state?.epoch, revision: state?.revision,
      publication: identity && peer.publication === EDITOR_PUBLICATION ? EDITOR_PUBLICATION : undefined,
    };
    const response = method === "frame.next"
      ? await this.requestLiveFrame(peer, envelope, identity, assertSelected, observation)
      : await pinnedRequest({ host: peer.endpoint.host, port }, peer.leaf, envelope, identity, assertSelected);
    if (!response.ok) {
      throw reportedError(response.error, DRAW_WRITES.has(method) && response.error.code === "renderer_uncertain" ? id : undefined);
    }
    return upgrade ? { ...(response.result as object), inlinePreview: false, livePreview: false } : response.result;
  }

  private requestLiveFrame(peer: PinnedPeer, envelope: Envelope, identity?: ClientIdentity,
                           assertSelected?: () => void, observation?: ReplyObservation) {
    if (!identity || !assertSelected || this.connected !== peer) {
      throw new HostError("host_changed", "The selected render host changed.");
    }
    if (this.liveFrames?.peer !== peer) {
      this.liveFrames?.close();
      this.liveFrames = new LiveFrameConnection(peer, identity, assertSelected);
    }
    return this.liveFrames.request(envelope, observation);
  }

  private async trustedHosts(): Promise<Peer[]> {
    try {
      const stored = JSON.parse(await readFile(join(this.data, "paired-hosts.json"), "utf8"));
      return Array.isArray(stored) ? stored.slice(0, 64) as Peer[] : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new HostError("trust_store", "The paired host settings could not be read.");
    }
  }

  private identity() {
    this.identityPromise ??= this.loadIdentity().catch(error => {
      this.identityPromise = undefined;
      throw error;
    });
    return this.identityPromise;
  }

  private async loadIdentity(): Promise<ClientIdentity> {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new HostError("keychain_unavailable", process.platform === "linux"
        ? "Unlock your desktop keyring to access the controller identity."
        : "Unlock the macOS Keychain to access the controller identity.");
    }
    const path = join(this.data, "controller-identity");
    try {
      return checkedIdentity(JSON.parse(safeStorage.decryptString(await readFile(path))) as ClientIdentity);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new HostError("keychain_unavailable", "The controller identity could not be read from protected storage.");
      }
    }
    // Linux OpenSSL can write both PEM blocks directly to the inherited stdout.
    const output = process.platform === "linux" ? ["-config", "/dev/null"]
      : ["-keyout", "/dev/stdout", "-out", "/dev/stdout"];
    const { stdout } = await promisify(execFile)("/usr/bin/openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
      "-pkeyopt", "ec_param_enc:named_curve", "-nodes",
      "-days", "365", "-subj", "/CN=VOSC Authoring Controller", ...output,
    ], { timeout: 5000, maxBuffer: 16384, env: { PATH: "/usr/bin:/bin" } })
      .catch(() => { throw new HostError("identity_failed", "Could not create the controller identity."); });
    const key = stdout.match(PEM)?.[0];
    const cert = stdout.match(CERT)?.[0];
    if (!key || !cert) throw new HostError("identity_failed", "Could not create the controller identity.");
    const identity = checkedIdentity({ key, cert });
    await mkdir(this.data, { recursive: true, mode: 0o700 });
    await writeAtomically(path, safeStorage.encryptString(JSON.stringify(identity)));
    return identity;
  }
}
