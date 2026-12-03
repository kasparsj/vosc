import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { AuthoringAPI, PreviewFrame, WorkspaceView } from "./contracts";

const MIN_CREDIT_INTERVAL_MS = 34;
const PAINT_MARGIN_MS = 17;
const DIAGNOSTIC_LIMIT = 256;
type FrameIdentity = Pick<PreviewFrame, "target" | "epoch" | "lease" | "commitID" | "revision" | "frame" | "backend">;
type DisplayedFrame = FrameIdentity & Pick<PreviewFrame, "width" | "height" | "credit"> & {
  url: string;
  scope: string;
  ticket: string;
  expiresAt: number;
};
type CreditDiagnostic = {
  credit: string;
  issuedAtMs: number;
  ageLimitMs: number;
  receivedAtMs?: number;
  decodedAtMs?: number;
  displayedAtMs?: number;
  receivedBytes?: number;
  identity?: FrameIdentity;
  nativeTiming?: PreviewFrame["nativeTiming"];
  hostTiming?: PreviewFrame["hostTiming"];
  outcome: string;
};
type PreviewCounters = {
  issued: number;
  displayed: number;
  dropped: number;
  late: number;
  receivedBytes: number;
  inFlight: number;
  maxInFlight: number;
};

declare global {
  interface Window {
    voscPreviewDiagnostics: () => { counters: PreviewCounters; entries: CreditDiagnostic[] };
  }
}

function frameScope(workspace: WorkspaceView | null) {
  const peer = workspace?.peer ?? workspace?.document?.destination;
  return workspace?.document && peer ? JSON.stringify([
    workspace.documentGeneration, peer.target, peer.fingerprint,
  ]) : null;
}

function frameIdentity(frame: PreviewFrame): FrameIdentity {
  return { target: frame.target, epoch: frame.epoch, lease: frame.lease, commitID: frame.commitID,
    revision: frame.revision, frame: frame.frame, backend: frame.backend };
}

export function useLivePreview(api: AuthoringAPI, workspace: WorkspaceView | null, paneVisible: boolean,
                               onRestoreRequired: () => Promise<void>) {
  const scope = frameScope(workspace);
  const ticket = workspace?.previewTicket ?? null;
  const ageLimitMs = workspace?.previewAgeLimitMs ?? 1000;
  const [windowVisible, setWindowVisible] = useState(true);
  const [documentVisible, setDocumentVisible] = useState(!document.hidden);
  const visible = paneVisible && windowVisible && documentVisible;
  const current = useRef({ scope, ticket, ageLimitMs, visible, onRestoreRequired });
  current.current = { scope, ticket, ageLimitMs, visible, onRestoreRequired };
  const last = useRef<DisplayedFrame | null>(null);
  const [shown, show] = useState<DisplayedFrame | null>(null);
  const [fresh, setFresh] = useState(false);
  const [mustRestore, setMustRestore] = useState<string | null>(null);
  const blockedTicket = useRef<string | null>(null);
  const wake = useRef<(() => void) | null>(null);

  useEffect(() => {
    const stop = api.onPreviewWindowVisibility(setWindowVisible);
    const visibility = () => setDocumentVisible(!document.hidden);
    document.addEventListener("visibilitychange", visibility);
    return () => { stop(); document.removeEventListener("visibilitychange", visibility); };
  }, [api]);

  useEffect(() => {
    let stopping = false;
    let requesting = false;
    let pumpTimer: ReturnType<typeof setTimeout> | null = null;
    let expireTimer: ReturnType<typeof setTimeout> | null = null;
    const entries: CreditDiagnostic[] = [];
    const counters: PreviewCounters = { issued: 0, displayed: 0, dropped: 0, late: 0, receivedBytes: 0, inFlight: 0, maxInFlight: 0 };
    window.voscPreviewDiagnostics = () => ({ counters: { ...counters }, entries: entries.slice() });

    async function pump() {
      if (stopping || requesting) return;
      const { ticket, scope, ageLimitMs, visible } = current.current;
      if (!ticket || !scope || !visible || ticket === blockedTicket.current) return;
      requesting = true;
      counters.issued += 1;
      counters.inFlight += 1;
      counters.maxInFlight = Math.max(counters.maxInFlight, counters.inFlight);
      const issuedAtMs = performance.now();
      const expiresAt = issuedAtMs + ageLimitMs;
      const credit = crypto.randomUUID();
      const entry: CreditDiagnostic = { credit, issuedAtMs, ageLimitMs, outcome: "frame_error" };
      const stillCurrent = () => !stopping && !document.hidden &&
        current.current.scope === scope && current.current.ticket === ticket && current.current.visible;
      const canPublish = (now = performance.now()) => {
        if (!stillCurrent()) {
          entry.outcome = current.current.visible ? "stale_authority" : "hidden";
          return false;
        }
        if (now >= expiresAt - PAINT_MARGIN_MS) {
          entry.outcome = "late";
          return false;
        }
        return true;
      };
      let candidate = false;
      let url: string | null = null;
      try {
        const response = await api.requestPreviewFrame(ticket, credit);
        entry.receivedAtMs = performance.now();
        if (response.status !== "frame") {
          entry.outcome = response.reason;
          if (response.status === "restore" && !stopping && current.current.ticket === ticket) {
            blockedTicket.current = ticket;
            setMustRestore(ticket);
            await current.current.onRestoreRequired();
          }
          return;
        }
        candidate = true;
        const frame = response.frame;
        const identity = frameIdentity(frame);
        entry.receivedBytes = response.receivedBytes;
        entry.nativeTiming = frame.nativeTiming;
        entry.hostTiming = frame.hostTiming;
        entry.identity = identity;
        if (!canPublish()) return;
        const pixels = atob(frame.dataBase64);
        const bytes = new Uint8Array(pixels.length);
        for (let i = 0; i < pixels.length; i++) bytes[i] = pixels.charCodeAt(i);
        url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
        const decoder = new Image();
        decoder.src = url;
        await decoder.decode();
        entry.decodedAtMs = performance.now();
        if (!canPublish()) return;
        if (decoder.naturalWidth !== frame.width || decoder.naturalHeight !== frame.height) {
          entry.outcome = "decode_dimensions";
          return;
        }
        const accepted = await api.settlePreviewFrame(ticket, credit, frame.frame);
        candidate = false;
        if (!canPublish()) return;
        if (!accepted) {
          entry.outcome = "stale_authority";
          return;
        }
        const previous = last.current;
        const next = { ...identity, scope, ticket, credit, expiresAt, url, width: frame.width, height: frame.height };
        // Commit the decoded image before measuring its presentation age. A late commit is restored before paint.
        flushSync(() => { show(next); setFresh(true); });
        const displayedAtMs = performance.now();
        if (!canPublish(displayedAtMs)) {
          flushSync(() => { show(previous); setFresh(Boolean(previous && previous.expiresAt > performance.now())); });
          return;
        }
        entry.displayedAtMs = displayedAtMs;
        entry.outcome = "displayed";
        last.current = next;
        url = null;
        if (previous) URL.revokeObjectURL(previous.url);
        if (expireTimer) clearTimeout(expireTimer);
        expireTimer = setTimeout(() => setFresh(false), Math.max(0, expiresAt - performance.now()));
      } catch {
        if (entry.decodedAtMs === undefined && url) entry.outcome = "decode_error";
      } finally {
        if (candidate) await api.settlePreviewFrame(ticket, credit, null).catch(() => undefined);
        if (url) URL.revokeObjectURL(url);
        counters.receivedBytes += entry.receivedBytes ?? 0;
        counters.inFlight -= 1;
        if (entry.outcome === "displayed") counters.displayed += 1;
        else {
          counters.dropped += 1;
          if (entry.outcome === "late") counters.late += 1;
        }
        if (entries.length >= DIAGNOSTIC_LIMIT) entries.shift();
        entries.push(entry);
        requesting = false;
        if (!stopping) {
          window.dispatchEvent(new CustomEvent("vosc:preview-credit", { detail: entry }));
          if (current.current.visible && current.current.ticket && current.current.ticket !== blockedTicket.current) {
            pumpTimer = setTimeout(() => { pumpTimer = null; void pump(); },
              Math.max(0, MIN_CREDIT_INTERVAL_MS - (performance.now() - issuedAtMs)));
          }
        }
      }
    }

    wake.current = () => {
      if (pumpTimer) clearTimeout(pumpTimer);
      pumpTimer = null;
      void pump();
    };
    void pump();
    return () => {
      stopping = true;
      wake.current = null;
      if (pumpTimer) clearTimeout(pumpTimer);
      if (expireTimer) clearTimeout(expireTimer);
      if (last.current) URL.revokeObjectURL(last.current.url);
      last.current = null;
    };
  }, [api]);

  useEffect(() => {
    if (last.current && last.current.scope !== scope) {
      URL.revokeObjectURL(last.current.url);
      last.current = null;
      show(null);
      setFresh(false);
    }
    wake.current?.();
  }, [scope, ticket, visible]);

  const image = shown?.scope === scope ? shown : null;
  const restore = workspace?.previewRestoreRequired || Boolean(ticket && ticket === mustRestore);
  return {
    image,
    restore,
    live: Boolean(image && image.ticket === ticket && !restore && visible && fresh && performance.now() < image.expiresAt),
    waiting: Boolean(ticket && !image && !restore),
  };
}

export function PreviewPanel({ image, status, host, text }: {
  image: DisplayedFrame | null;
  status: string;
  host: string | undefined;
  text: string;
}) {
  return <section className="preview-surface" aria-labelledby="preview-heading">
    <header className="preview-heading">
      <h2 id="preview-heading">Preview</h2>
      <span className="preview-indicator">
        <span aria-hidden="true" className={`status-dot ${status === "Live" ? "online" : ""}`} />{status}
      </span>
    </header>
    <div className="preview-image">
      {image ? <img src={image.url} width={image.width} height={image.height}
        data-frame={image.frame} data-commit={image.commitID} data-epoch={image.epoch} data-lease={image.lease}
        data-revision={image.revision} data-credit={image.credit}
        alt={`Native ${image.backend === "webgpu" ? "Dawn" : "OpenGL"} preview, revision ${image.revision}`} /> :
        <div><strong>{status === "Waiting for draw" ? "Waiting for the first frame" : "No preview yet"}</strong>
          <p>{text}</p></div>}
    </div>
    <div className="preview-caption">
      <span>{host ?? "Render Host"} · {image ?
        `${image.backend === "webgpu" ? "Dawn (WebGPU)" : "OpenGL"} · rev ${image.revision}` : "Draft renderer"}</span>
      {image && <span>{image.width} × {image.height}</span>}
    </div>
  </section>;
}
