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

    func capture(credit: String?, admitted: UInt64, isCurrent: () -> Bool) throws -> WireObject {
        let deadline = admitted + (credit == nil ? 750_000_000 : 500_000_000)
        var params: WireObject = ["lease": lease, "commit_id": commitID, "revision": revision]
        if let credit = credit {
            try requireCurrent(isCurrent)
            params["credit"] = credit
            let admission = try child.query("draft_frame_next", params, until: deadline)
            guard admission["state"] as? String == "pending" else {
                throw WireError("renderer_protocol", "Native renderer did not admit the live frame credit")
            }
            let row: WireObject
            do {
                row = try child.waitLiveFrame(credit, until: deadline, isCurrent: isCurrent)
            } catch let timeout as WireError where timeout.code == "renderer_timeout" {
                try requireCurrent(isCurrent)
                let status: WireObject
                do {
                    status = try child.query("draft_frame_status", params, until: deadline + 50_000_000)
                } catch let error as WireError where error.code == "unknown_method" || error.code == "renderer_timeout" {
                    // Older renderers have no status query. A silent probe cannot establish delivery failure.
                    throw timeout
                }
                try requireCurrent(isCurrent)
                guard status["credit"] as? String == credit else {
                    throw WireError("stale_frame", "Native frame status belongs to a different credit")
                }
                if status["state"] as? String == "delivery_failed" {
                    throw WireError("frame_delivery_failed", "The renderer could not deliver this preview frame")
                }
                throw timeout
            }
            try requireCurrent(isCurrent)
            guard row["credit"] as? String == credit else {
                throw WireError("stale_frame", "Native frame reply belongs to a different credit")
            }
            var accepted = try frame(row)
            accepted["credit"] = credit
            accepted["nativeTiming"] = try timing(row)
            return accepted
        }
        while DispatchTime.now().uptimeNanoseconds < deadline {
            try requireCurrent(isCurrent)
            let row = try child.query("draft_snapshot", params, until: deadline)
            if row["state"] as? String == "pending" {
                Thread.sleep(forTimeInterval: 0.015)
            } else {
                return try frame(row)
            }
        }
        throw WireError("renderer_timeout", "Native frame did not complete before the request deadline")
    }

    private func requireCurrent(_ isCurrent: () -> Bool) throws {
        guard isCurrent() else {
            throw WireError("stale_frame", "The accepted draw changed during capture")
        }
    }

    private func timing(_ row: WireObject) throws -> WireObject {
        guard let native = row["native_timing"] as? WireObject,
              let admitted = wireNumber(native["admittedMs"]), admitted >= 0,
              let draw = wireNumber(native["drawMs"]), draw > admitted,
              let readback = wireNumber(native["readbackMs"]), readback >= draw,
              let encoded = wireNumber(native["encodedMs"]), encoded >= readback else {
            throw WireError("renderer_protocol", "Native live frame does not confirm a fresh draw")
        }
        return ["admittedMs": admitted, "drawMs": draw, "readbackMs": readback, "encodedMs": encoded]
    }

    private func frame(_ row: WireObject) throws -> WireObject {
        if row["state"] as? String == "omitted" {
            throw WireError("frame_omitted", "The renderer could not provide a bounded frame")
        }
        guard row["state"] as? String == "frame" else {
            throw WireError("renderer_protocol", "Native renderer returned an invalid frame status")
        }
        guard row["epoch"] as? String == epoch, row["lease"] as? String == lease,
              row["commit_id"] as? String == commitID, wireInt(row["revision"]) == revision,
              row["backend"] as? String == backend,
              let frame = wireInt(row["frame"]), frame > 0, frame >= firstDraw else {
            throw WireError("stale_frame", "Native frame did not match the accepted draw")
        }
        guard row["format"] as? String == "png", let width = wireInt(row["width"]), (1...240).contains(width),
              let height = wireInt(row["height"]), (1...180).contains(height),
              let encoded = row["data_base64"] as? String else {
            throw WireError("renderer_protocol", "Native frame did not contain bounded PNG pixels")
        }
        guard encoded.utf8.count < previewFrameLimit else {
            throw WireError("frame_omitted", "The renderer could not provide a bounded frame")
        }
        guard let pixels = Data(base64Encoded: encoded), pixels.count >= 33,
              pixels.base64EncodedString() == encoded,
              pixels.prefix(16).elementsEqual([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]),
              pixels[16...19].reduce(0, { ($0 << 8) | Int($1) }) == width,
              pixels[20...23].reduce(0, { ($0 << 8) | Int($1) }) == height else {
            throw WireError("renderer_protocol", "Native frame did not contain bounded PNG pixels")
        }
        return ["target": target, "epoch": epoch, "lease": lease, "commitID": commitID, "revision": revision,
                "backend": backend, "frame": frame, "width": width, "height": height, "format": "png", "dataBase64": encoded]
    }
}
