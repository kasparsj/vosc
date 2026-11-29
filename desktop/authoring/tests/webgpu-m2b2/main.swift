import Foundation

// Use the production TLS, pairing, lease and renderer service in a disposable bundle.
// This runner replaces just the Render Host window's enable and approve buttons.
var service: HostService!
var pending: [PairingEntry] = []
var ready = false
var lastStatus = ""
service = HostService { view in
    pending = view.pending
    if view.status != lastStatus {
        lastStatus = view.status
        FileHandle.standardError.write(Data((lastStatus + "\n").utf8))
    }
    if !ready, view.status == "Draft service is ready",
       let fingerprint = view.fingerprint, let port = view.port, port != 0 {
        ready = true
        let row: WireObject = ["event": "ready", "bootstrapPort": Int(port),
                               "target": view.target, "fingerprint": fingerprint]
        if let bytes = try? JSONSerialization.data(withJSONObject: row),
           let line = String(data: bytes, encoding: .utf8) {
            print(line)
            fflush(stdout)
        }
    }
}
service.enable()

DispatchQueue.global().async {
    while let line = readLine() {
        let tokens = line.split(separator: " ").map(String.init)
        DispatchQueue.main.async {
            if tokens.count == 3, tokens[0] == "approve",
               pending.contains(where: { $0.request == tokens[1] && $0.fingerprint == tokens[2] }) {
                service.decide(tokens[1], approve: true)
            } else if tokens == ["stop"] {
                service.disable { exit(0) }
            } else {
                FileHandle.standardError.write(Data("Unknown or unmatched qualification command\n".utf8))
            }
        }
    }
}
dispatchMain()
