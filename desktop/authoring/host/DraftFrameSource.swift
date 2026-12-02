import Foundation

// A confirmed draw revision and the private child that owns its pixels.
final class DraftFrameSource {
    let child: DraftRenderer
    let lease: String
    let commitID: String
    let revision: Int
    private let target: String
    private let epoch: String
    private let backend: String
    private let firstDraw: Int

    init(child: DraftRenderer, target: String, epoch: String, lease: String, commitID: String,
         revision: Int, backend: String, firstDraw: Int) {
        self.child = child
        self.target = target
        self.epoch = epoch
        self.lease = lease
        self.commitID = commitID
        self.revision = revision
        self.backend = backend
        self.firstDraw = firstDraw
    }

    func capture(isCurrent: () -> Bool) throws -> WireObject {
        let deadline = DispatchTime.now().uptimeNanoseconds + 750_000_000
        let params: WireObject = ["lease": lease, "commit_id": commitID, "revision": revision]
        while DispatchTime.now().uptimeNanoseconds < deadline {
            guard isCurrent() else {
                throw WireError("stale_frame", "The accepted draw changed during capture")
            }
            let row = try child.query("draft_snapshot", params, until: deadline)
            switch row["state"] as? String {
            case "pending":
                Thread.sleep(forTimeInterval: 0.015)
            case "omitted":
                throw WireError("frame_omitted", "The renderer could not provide a bounded snapshot")
            case "frame":
                return try frame(row)
            default:
                throw WireError("renderer_protocol", "Native renderer returned an invalid snapshot status")
            }
        }
        throw WireError("renderer_timeout", "Native snapshot did not complete before the request deadline")
    }

    private func frame(_ row: WireObject) throws -> WireObject {
        guard row["epoch"] as? String == epoch, row["lease"] as? String == lease,
              row["commit_id"] as? String == commitID, wireInt(row["revision"]) == revision,
              row["backend"] as? String == backend,
              let frame = wireInt(row["frame"]), frame > 0, frame >= firstDraw else {
            throw WireError("stale_frame", "Native snapshot did not match the accepted draw")
        }
        guard row["format"] as? String == "png", let width = wireInt(row["width"]), (1...240).contains(width),
              let height = wireInt(row["height"]), (1...180).contains(height),
              let encoded = row["data_base64"] as? String else {
            throw WireError("renderer_protocol", "Native snapshot did not contain bounded PNG pixels")
        }
        guard encoded.utf8.count < previewFrameLimit else {
            throw WireError("frame_omitted", "The renderer could not provide a bounded snapshot")
        }
        guard let pixels = Data(base64Encoded: encoded), pixels.count >= 33,
              pixels.base64EncodedString() == encoded,
              pixels.prefix(16).elementsEqual([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]),
              pixels[16...19].reduce(0, { ($0 << 8) | Int($1) }) == width,
              pixels[20...23].reduce(0, { ($0 << 8) | Int($1) }) == height else {
            throw WireError("renderer_protocol", "Native snapshot did not contain bounded PNG pixels")
        }
        return ["target": target, "epoch": epoch, "lease": lease, "commitID": commitID, "revision": revision,
                "backend": backend, "frame": frame, "width": width, "height": height, "format": "png", "dataBase64": encoded]
    }
}
