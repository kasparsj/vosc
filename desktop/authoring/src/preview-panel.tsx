import { useEffect, useRef, useState } from "react";
import type { AuthoringAPI, PreviewSnapshot, WorkspaceView } from "./contracts";

type DisplayedSnapshot = Omit<PreviewSnapshot, "dataBase64"> & { url: string; scope: string; ticket: string };

export function usePreviewSnapshot(api: AuthoringAPI, workspace: WorkspaceView | null) {
  const peer = workspace?.peer ?? workspace?.document?.destination;
  const scope = workspace?.document && peer ? JSON.stringify([
    workspace.documentGeneration, peer.target, peer.fingerprint,
  ]) : null;
  const ticket = workspace?.previewTicket;
  const current = useRef({ scope, ticket });
  current.current = { scope, ticket };
  const [shown, show] = useState<DisplayedSnapshot | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);

  useEffect(() => {
    if (!scope || !ticket) return;
    let active = true;
    let pendingUrl: string | null = null;
    const stillCurrent = () => active && current.current.ticket === ticket && current.current.scope === scope;
    const release = () => {
      if (pendingUrl) URL.revokeObjectURL(pendingUrl);
      pendingUrl = null;
    };
    void api.requestPreviewSnapshot(ticket).then(async response => {
      if (!stillCurrent()) return;
      if (!response) {
        setUnavailable(ticket);
        return;
      }
      const { dataBase64, ...frame } = response;
      const bytes = Uint8Array.from(atob(dataBase64), character => character.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
      pendingUrl = url;
      const decoder = new Image();
      decoder.src = url;
      await decoder.decode();
      if (!stillCurrent()) return;
      if (decoder.naturalWidth !== frame.width || decoder.naturalHeight !== frame.height) {
        throw new Error("The decoded preview dimensions did not match the frame.");
      }
      const admitted = await api.admitPreviewSnapshot(ticket, frame.frame);
      if (!stillCurrent()) return;
      if (!admitted) {
        setUnavailable(ticket);
        return;
      }
      show({ ...frame, url, scope, ticket });
      pendingUrl = null;
    }).catch(() => {
      if (stillCurrent()) setUnavailable(ticket);
    }).finally(release);
    return () => { active = false; release(); };
  }, [api, scope, ticket]);

  // Hide a frame immediately when the scope changes and release its URL after it leaves the DOM.
  useEffect(() => { if (shown && shown.scope !== scope) show(null); }, [scope, shown]);
  useEffect(() => () => { if (shown) URL.revokeObjectURL(shown.url); }, [shown]);

  const image = shown?.scope === scope ? shown : null;
  return {
    image,
    unavailable: Boolean(ticket && unavailable === ticket),
    waiting: Boolean(ticket && image?.ticket !== ticket && unavailable !== ticket),
  };
}

export function PreviewPanel({ image, status, host, text }: {
  image: DisplayedSnapshot | null;
  status: string;
  host: string | undefined;
  text: string;
}) {
  return <section className="preview-surface" aria-labelledby="preview-heading">
    <header className="preview-heading">
      <h2 id="preview-heading">Preview</h2>
      <span className="preview-indicator">
        <span aria-hidden="true" className={`status-dot ${image ? "online" : ""}`} />{status}
      </span>
    </header>
    <div className="preview-image">
      {image ? <img src={image.url} width={image.width} height={image.height}
        data-frame={image.frame} data-commit={image.commitID} data-epoch={image.epoch} data-lease={image.lease}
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
