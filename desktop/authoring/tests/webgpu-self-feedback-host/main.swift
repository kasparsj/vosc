import Foundation

// The real Draft and Wire handlers run against this deterministic transport.
struct Fragment {
    let base64: String
    let digest: String

    init(_ request: Request, wgsl: Bool = false) throws {
        guard let base64 = request.params["source"] as? String, let data = Data(base64Encoded: base64),
              let digest = request.params["sha256"] as? String, digest == sha256Hex(data) else {
            throw WireError("invalid_source", "Stub requires exact source bytes")
        }
        self.base64 = base64
        self.digest = digest
    }
}

final class DraftRenderer {
    final class ProcessState {
        var isRunning = true
        var terminationHandler: ((ProcessState) -> Void)?
    }

    fileprivate static var fixture: FeedbackRenderer!
    let process = ProcessState()
    let editorPublication: Bool
    var supportsDraftWgsl: Bool { Self.fixture.supportsWgsl }
    var supportsDraftWebgpuAuto: Bool { Self.fixture.supportsWebgpuAuto }
    var supportsDraftWebgpuTranslation: Bool { Self.fixture.supportsTranslation }
    var supportsDraftBackendHandoff: Bool { false }
    var supportsDraftHydraSelfFeedback: Bool { Self.fixture.supportsFeedback }
    var supportsDraftHydraTslWgsl: Bool { Self.fixture.supportsDirectHydra }

    init(validation: Bool, epoch: String? = nil, editorPublication: Bool = false) throws {
        precondition(!validation)
        self.editorPublication = editorPublication
        Self.fixture.startCount += 1
    }
    func stop() { process.isRunning = false }

    func query(_ method: String, _ params: WireObject = [:], until: UInt64? = nil) throws -> WireObject {
        if let frameQuery = Self.fixture.frameQuery, method != "get_scene" {
            return try frameQuery(method, params, until)
        }
        precondition(method == "get_scene")
        return Self.fixture.scene
    }

    func waitLiveFrame(_ credit: String, until: UInt64, isCurrent: () -> Bool) throws -> WireObject {
        guard let liveRead = Self.fixture.liveRead else { preconditionFailure("Missing live read fixture") }
        return try liveRead(credit, until)
    }

    func mutate(_ method: String, _ params: WireObject, id: String = UUID().uuidString,
                expecting: String = "rendered") throws -> WireObject {
        try Self.fixture.mutate(method, params, id: id)
    }

    func recover(_ id: String, expecting: String) throws -> WireObject {
        try Self.fixture.recover(id)
    }
}

private let lease = "d5ee0aaa-5a50-4fdc-9dc9-e5d15fed7044"
private let slot: WireObject = ["id": "input", "label": "Input", "default": 0.25]
private let feedbackProfile = "hydra-self-feedback-v1"
private let directHydraProfile = "hydra-tsl-wgsl-v1"
private let artifactDigest = String(repeating: "a", count: 64)
private let compilerIdentity = String(repeating: "b", count: 64)
private typealias Edit = (path: [String], value: Any?)

private func apply(_ edit: Edit, to row: inout WireObject) {
    var path = edit.path
    let key = path.removeFirst()
    if path.isEmpty {
        row[key] = edit.value
    } else {
        var nested = row[key] as! WireObject
        apply((path, edit.value), to: &nested)
        row[key] = nested
    }
}

private final class FeedbackRenderer {
    let descriptor: WireObject = ["enabled": true, "interface_version": 1, "context_id": 4,
                                  "width": 640, "height": 480, "format": "bgra8unorm"]
    var scene: WireObject = ["revision": 7]
    var supportsWgsl = true
    var supportsWebgpuAuto = true
    var supportsTranslation = true
    var supportsFeedback = true
    var supportsDirectHydra = false
    var startCount = 0
    var prepareBackend: String? = "webgpu"
    var prepareParams: WireObject = [:]
    var frameQuery: ((String, WireObject, UInt64?) throws -> WireObject)?
    var liveRead: ((String, UInt64) throws -> WireObject)?
    private var translationIdentity: WireObject = [:]
    var edit: Edit?
    var dropReply = false
    var recoveryPending = false
    private(set) var recoveries = 0
    private(set) var mutations: [String] = []
    private var saved: WireObject?

    func mutate(_ method: String, _ params: WireObject, id: String) throws -> WireObject {
        mutations.append(id)
        if method == "draft_cancel" { return ["id": id, "status": "ok"] }
        if method == "draft_prepare" {
            prepareParams = params
            if prepareBackend == "opengl", scene["backend"] as? String == "webgpu" {
                throw WireError("backend_switch_required", "Close the WebGPU preview")
            }
            translationIdentity = prepareBackend == "webgpu" && params["language"] as? String != "wgsl" ?
                ["artifact_digest": artifactDigest, "compiler_identity": compilerIdentity] : [:]
            var result: WireObject = ["token": id, "bindings": WireObject(), "conflicts": [WireObject]()]
            result["backend"] = prepareBackend
            if prepareBackend == "webgpu" { result["self_feedback"] = descriptor }
            result.merge(translationIdentity) { _, new in new }
            if let edit { apply(edit, to: &result) }
            return ["id": id, "status": "prepared", "result": result]
        }
        let frame = (wireInt(scene["frame"]) ?? 100) + 1
        let sample = method == "draft_sample"
        let revision = wireInt(scene["revision"])! + (sample ? 0 : 1)
        var next = scene
        var result: WireObject
        var sequence = wireInt(scene["draft_sample_sequence"]) ?? 0
        if method == "draft_commit" {
            if (scene["draft_activation"] as? WireObject)?["lease"] as? String != params["lease"] as? String {
                sequence = 0
            }
            var active: WireObject = [
                "backend": "webgpu", "first_frame": frame, "lease": params["lease"]!, "token": params["token"]!,
                "source_digest": sourceDigest, "control_digest": params["control_digest"]!, "commit_id": id,
            ]
            active.merge(translationIdentity) { _, new in new }
            active["self_feedback"] = feedback(id, step: 1)
            next = [
                "backend": "webgpu", "width": 640, "height": 480, "layers": [WireObject](),
                "draft_activation": active, "draft_controls": controls(0.25),
                "self_feedback": feedback(id, step: 1),
                "draft_slots": ["input": 0.25],
            ]
            result = active
        } else {
            precondition(method == "draft_bind_uniform" || sample)
            let active = (scene["draft_activation"] as? WireObject)!
            let previous = (scene["self_feedback"] as? WireObject)!
            let drawn = feedback(active["commit_id"] as! String, step: wireInt(previous["step"])! + 3)
            next["self_feedback"] = drawn
            result = ["lease": params["lease"]!, "self_feedback": drawn]
            if sample {
                sequence = wireInt(params["sequence"])!
                let drawn = Double(Float(wireNumber(params["value"])!))
                let decoded = try JSONSerialization.jsonObject(with: Data(String(drawn).utf8), options: [.fragmentsAllowed])
                next["draft_slots"] = ["input": decoded]
                result["sequence"] = sequence
            } else {
                let component = (params["components"] as! [WireObject])[0]
                let value = wireNumber(component["fixed"]) ?? 0.25
                next["draft_controls"] = controls(value)
            }
        }
        next["draft_sample_sequence"] = sequence
        next["revision"] = revision
        next["rendered_revision"] = revision
        next["frame"] = frame
        result["scene"] = next
        var receipt: WireObject = ["id": id, "status": "rendered", "revision": revision,
                                   "frame": frame, "result": result]
        if let edit { apply(edit, to: &receipt) }
        else { scene = next }
        saved = receipt
        if dropReply { throw WireError("renderer_timeout", "Stub dropped the direct reply") }
        return receipt
    }

    func recover(_ id: String) throws -> WireObject {
        guard let saved, saved["id"] as? String == id else { throw WireError("request_not_found", id) }
        recoveries += 1
        if recoveryPending { throw WireError("renderer_timeout", "Receipt still pending") }
        return saved
    }

    private func feedback(_ id: String, step: Int) -> WireObject {
        descriptor.merging(["commit_id": id, "step": step, "input_step": step - 1]) { old, _ in old }
    }

    private func controls(_ value: Double) -> WireObject {
        ["gain": ["gl_type": 0x1406, "writable": true, "rendered_value": [value]]]
    }
}

private let source = Data("@fragment fn main() -> @location(0) vec4f { return vec4f(0.0); }".utf8)
private let sourceDigest = sha256Hex(source)

private func check(_ condition: @autoclosure () -> Bool, _ label: String) {
    precondition(condition(), label)
}

private func rejects(_ label: String, code: String = "renderer_protocol", _ operation: () throws -> WireObject?) throws {
    do {
        _ = try operation()
        preconditionFailure("Accepted malformed reply: " + label)
    } catch let error as WireError {
        check(error.code == code, "\(label) returned \(error.code)")
    }
}

private func verify(translated: Bool) throws {
    let native = FeedbackRenderer()
    DraftRenderer.fixture = native
    let draft = Draft(target: "test", queue: DispatchQueue(label: "feedback-host-test"))
    defer { draft.reset() }
    var requestNumber = 0
    func execute(_ method: String, _ state: WireObject = [:], _ params: WireObject = [:],
                 id: String? = nil, editorPublication: Bool = false) throws -> WireObject {
        requestNumber += 1
        var wire: WireObject = ["id": id ?? "request-\(requestNumber)", "version": 1, "method": method,
                                "params": params]
        wire["epoch"] = state["epoch"]
        wire["revision"] = state["revision"]
        return try draft.execute(Request(JSONSerialization.data(withJSONObject: wire)), editorPublication: editorPublication)
    }
    func prepare(_ state: WireObject, lease: String = lease, override: WireObject = [:],
                 withProfile: Bool = true, editorPublication: Bool = false) throws -> WireObject {
        var params: WireObject = [
            "source": source.base64EncodedString(), "sha256": sourceDigest,
            "lease": lease, "documentId": "ef0a9cc5-5cd9-4725-9c96-682f370b74b3",
            "generation": 0, "editSequence": 0, "runSequence": 1,
            "slots": [slot], "bindings": WireObject(), "backend": translated ? "auto" : "webgpu",
        ]
        if translated && withProfile { params["translationProfile"] = feedbackProfile }
        if !translated { params["language"] = "wgsl" }
        params.merge(override) { _, new in new }
        return try execute("run.prepare", state, params, editorPublication: editorPublication)
    }
    func commit(_ prepared: WireObject, _ id: String, lease: String = lease,
                editorPublication: Bool = false) throws -> WireObject {
        try execute("run.commit", prepared, ["lease": lease, "token": prepared["token"]!], id: id,
                    editorPublication: editorPublication)
    }
    func retained(_ accepted: WireObject) throws {
        let reflected = try execute("reflect")
        for key in ["selfFeedback", "slots", "samples", "uniforms", "revision", "commitID"] {
            check((reflected[key] as? NSObject) == (accepted[key] as? NSObject), "Accepted field changed: " + key)
        }
    }

    let cold = try execute("reflect")
    let coldLoopback = try execute("health", editorPublication: true)
    check(cold["editorPublication"] == nil && coldLoopback["editorPublication"] as? Bool == true,
          "Only the loopback route may advertise editor publication")
    check(native.startCount == 0, "Passive cold reads must not start a child")
    check(cold["hydraSelfFeedback"] as? Bool == true, "Host profile must be advertised before preparation")
    check(cold["hydraTslWgsl"] as? Bool == true, "Host direct Hydra support must be advertised before renderer startup")
    check(native.mutations.isEmpty, "Cold reflection must not mutate native renderer")
    if !translated {
        native.scene["backend"] = "opengl"
        let direct: WireObject = ["shaderProfile": directHydraProfile, "backend": "auto"]
        try rejects("cold renderer lacks direct Hydra profile", code: "hydra_tsl_unavailable") {
            try prepare(cold, override: direct)
        }
        check(native.startCount == 1, "Direct Hydra must check the actual private child")
        check(native.mutations.isEmpty, "Cold capability miss must not stage a draft")
        let older = try execute("reflect")
        check(older["backend"] as? String == "opengl", "Older child did not begin on OpenGL")
        check(older["hydraTslWgsl"] as? Bool == false, "OpenGL child must report its actual direct Hydra support")
        check(older["webgpuAuto"] as? Bool == true, "Older translator child must preserve automatic selection")
        check(older["webgpuTranslation"] as? Bool == true, "Older child lost its GLSL translator capability")
        check(older["hydraSelfFeedback"] as? Bool == true, "Older child lost its feedback translator capability")
        let fallback = try prepare(older, override: ["language": "glsl", "backend": "auto", "translationProfile": feedbackProfile])
        check(native.prepareParams["translation_profile"] as? String == feedbackProfile, "Older child must receive the translation profile")
        check(native.prepareParams["backend"] as? String == "auto", "Compatibility compilation must allow automatic selection")
        check(native.prepareParams["shader_profile"] == nil, "Compatibility compilation sent a direct profile")
        check(fallback["backend"] as? String == "webgpu", "Automatic compatibility translation did not prepare WebGPU")
        _ = try execute("run.cancel", fallback, ["lease": lease, "token": fallback["token"]!])
        let legacy = try prepare(cold)
        check(native.prepareParams["shader_profile"] == nil, "Plain WGSL received the direct Hydra profile")
        let mutations = native.mutations
        for invalid: WireObject in [["shaderProfile": "invalid"], ["shaderProfile": NSNull()],
                                    ["shaderProfile": directHydraProfile, "language": "glsl", "backend": "auto"],
                                    ["shaderProfile": directHydraProfile, "backend": "opengl"]] {
            try rejects("invalid direct Hydra profile", code: "invalid_request") {
                try prepare(cold, override: invalid)
            }
        }
        try rejects("missing direct Hydra profile", code: "hydra_tsl_unavailable") {
            try prepare(cold, override: direct)
        }
        native.supportsDirectHydra = true
        native.supportsWgsl = false
        try rejects("missing WGSL capability", code: "hydra_tsl_unavailable") {
            try prepare(cold, override: direct)
        }
        check(native.mutations == mutations, "Invalid or unavailable direct Hydra mutated the private renderer")
        native.supportsWgsl = true
        _ = try execute("run.cancel", legacy, ["lease": lease, "token": legacy["token"]!])
        check(native.mutations.count == mutations.count + 1, "Capability misses must leave an existing candidate staged")
    }
    let descriptorErrors: WireObject = ["enabled": 1, "interface_version": 2, "context_id": 0,
                                       "width": -1, "height": 0.5, "format": "rgba8unorm-srgb"]
    for (key, wrong) in descriptorErrors {
        for value: Any? in [wrong, nil] {
            native.edit = (["self_feedback", key], value)
            try rejects("prepare " + key) { try prepare(cold) }
        }
    }
    native.edit = (["self_feedback", "step"], 1)
    try rejects("prepare included draw metadata") { try prepare(cold) }
    native.edit = nil
    if translated {
        let malformedTranslation: [(String, Any?)] = [
            ("self_feedback", nil), ("artifact_digest", nil), ("compiler_identity", "invalid"),
        ]
        for (field, value) in malformedTranslation {
            native.edit = ([field], value)
            try rejects("malformed translated prepare " + field) { try prepare(cold) }
        }
        native.prepareBackend = "opengl"
        let forbiddenOpenGlFields: WireObject = ["self_feedback": native.descriptor, "compiler_identity": compilerIdentity]
        for (field, value) in forbiddenOpenGlFields {
            native.edit = ([field], value)
            try rejects("OpenGL received WebGPU " + field) { try prepare(cold) }
        }
        native.edit = nil
        native.supportsFeedback = false
        native.supportsWebgpuAuto = false
        native.prepareBackend = nil
        for (field, value) in [("artifact_digest", artifactDigest), ("compiler_identity", compilerIdentity)] {
            native.edit = ([field], value)
            try rejects("legacy prepare included " + field) { try prepare(cold, withProfile: false) }
            let mutations = native.mutations
            try rejects("legacy token was never committed", code: "stale_candidate") {
                try execute("run.commit", cold, ["lease": lease, "token": native.prepareParams["token"]!])
            }
            check(native.mutations == mutations, "Malformed legacy prepare left a committable token")
        }
        native.edit = nil
        let unnegotiated = try prepare(cold, withProfile: false)
        check(unnegotiated["backend"] == nil, "Clean legacy prepare must retain its unnegotiated reply shape")
        _ = try execute("run.cancel", unnegotiated, ["lease": lease, "token": unnegotiated["token"]!])
        native.supportsWebgpuAuto = true
        native.prepareBackend = "opengl"
        try rejects("unsupported translated Restore", code: "translation_unavailable") {
            try prepare(cold, override: ["backend": "webgpu", "artifactDigest": artifactDigest, "compilerIdentity": compilerIdentity])
        }
        let legacy = try prepare(cold)
        check(native.prepareParams["translation_profile"] == nil, "Older renderer received the profile")
        check(legacy["backend"] as? String == "opengl", "Older renderer must retain OpenGL fallback")
        _ = try execute("run.cancel", legacy, ["lease": lease, "token": legacy["token"]!])
        native.supportsFeedback = true
        let unavailable = try prepare(cold)
        check(native.prepareParams["translation_profile"] as? String == feedbackProfile, "Configured renderer missed the profile")
        check(unavailable["backend"] as? String == "opengl", "Unavailable compiler must retain OpenGL fallback")
        _ = try execute("run.cancel", unavailable, ["lease": lease, "token": unavailable["token"]!])
        native.prepareBackend = "webgpu"
    }
    if !translated { native.supportsWebgpuAuto = false }
    let first = try prepare(cold, override: translated ? [:] : ["shaderProfile": directHydraProfile, "backend": "auto"])
    check(native.prepareParams["translation_profile"] as? String == (translated ? feedbackProfile : nil),
          "Native profile forwarding did not match the requested preparation")
    if !translated {
        check(native.prepareParams["shader_profile"] as? String == directHydraProfile, "Missing direct Hydra profile")
        check(native.prepareParams["backend"] as? String == "webgpu", "Direct Hydra must explicitly select WebGPU")
        check(first["backend"] as? String == "webgpu", "Direct Hydra receipt must confirm WebGPU")
        check(first["sourceDigest"] as? String == sourceDigest, "Direct Hydra receipt must confirm exact source bytes")
        native.supportsWebgpuAuto = true
    }
    native.dropReply = true
    let accepted = try commit(first, "first")
    check(native.recoveries == 1, "Initial commit did not use recovered receipt")
    check(wireInt((accepted["selfFeedback"] as? WireObject)?["step"]) == 1, "Initial step must be 1")
    let coldOtherRoute = try execute("reflect", editorPublication: true)
    check(coldOtherRoute["editorPublication"] as? Bool == true && coldOtherRoute["needsRestore"] as? Bool == true,
          "A lease on the other route must reflect as cold")
    check(coldOtherRoute["commitID"] == nil && coldOtherRoute["selfFeedback"] == nil &&
          (coldOtherRoute["slots"] as? [WireObject])?.isEmpty == true,
          "A passive other-route read leaked active draw or control state")
    try retained(accepted)
    if !translated {
        native.supportsDirectHydra = false
        let mutations = native.mutations
        try rejects("active renderer lacks direct Hydra profile", code: "hydra_tsl_unavailable") {
            try prepare(accepted, override: ["shaderProfile": directHydraProfile])
        }
        check(native.mutations == mutations, "Capability miss with active preview mutated the private renderer")
        try retained(accepted)
        native.supportsDirectHydra = true
    }
    if translated {
        native.prepareBackend = "opengl"
        try rejects("active WebGPU fallback", code: "backend_switch_required") { try prepare(accepted) }
        try retained(accepted)
        native.prepareBackend = "webgpu"
    }
    var errors = descriptorErrors
    errors.merge(["context_id": 5, "width": 700, "height": 700, "format": "rgba8unorm",
                  "commit_id": "other", "step": 2, "input_step": -1]) { _, new in new }
    let result = ["result"]
    let scene = result + ["scene"]
    let activation = scene + ["draft_activation"]
    var malformed = [Edit]()
    for owner in [result, scene, activation] {
        for (field, value) in errors {
            malformed += [(owner + ["self_feedback", field], value), (owner + ["self_feedback", field], nil)]
        }
        malformed.append((owner + ["self_feedback"], nil))
    }
    for owner in [result, activation] {
        for field in ["first_frame", "lease", "token", "source_digest", "control_digest", "commit_id", "backend"] {
            malformed += [(owner + [field], "other"), (owner + [field], nil)]
        }
    }
    malformed += [(scene + ["draft_sample_sequence"], nil), (scene + ["draft_sample_sequence"], -1)]
    for (index, edit) in malformed.enumerated() {
        native.edit = nil
        let next = try prepare(accepted)
        native.edit = edit
        native.dropReply = index.isMultiple(of: 2)
        let before = native.recoveries
        let id = "invalid-run-\(index)"
        try rejects(edit.path.joined(separator: ".")) { try commit(next, id) }
        check(native.recoveries - before == (native.dropReply ? 1 : 0), "Malformed commit recovery count")
        if native.dropReply {
            try rejects("retained malformed commit") { try draft.recoverMutation(id) }
        }
        try retained(accepted)
    }

    native.edit = nil
    native.dropReply = true
    var beforeRecoveries = native.recoveries
    let sampled = try execute("sample", accepted, ["lease": lease, "sequence": 9, "slot": "input", "value": 0.03], id: "lost-sample")
    check(wireInt(native.scene["draft_sample_sequence"]) == 9, "Sample must publish before reply drops")
    check(native.recoveries - beforeRecoveries == 1, "Sample must recover the exact receipt")
    let recoveredSample = try draft.recoverMutation("lost-sample")
    check((recoveredSample?["receipt"] as? WireObject)?["id"] as? String == "lost-sample", "Sample receipt ID")
    check(native.mutations.filter { $0 == "lost-sample" }.count == 1, "Recovering a sample must not replay it")
    let observedSample = wireNumber((sampled["samples"] as? WireObject)?["input"])
    check(observedSample.map(Float.init) == Float(0.03), "Sample should update the native Float slot")
    let fixed: WireObject = ["name": "gain", "component": 0, "mode": "fixed", "value": 0.75]
    let mapped: WireObject = ["name": "gain", "component": 0, "mode": "range", "slot": "input", "low": 0, "high": 1]
    let badControl: [Edit] = [
        (result + ["lease"], "other"), (result + ["lease"], nil),
        (activation + ["lease"], "other"), (activation + ["lease"], nil),
        (scene + ["draft_sample_sequence"], 8), (scene + ["draft_sample_sequence"], nil),
        (result + ["self_feedback", "context_id"], 5), (result + ["self_feedback", "input_step"], 0),
        (scene + ["self_feedback"], nil), (scene + ["self_feedback", "step"], 2),
    ]
    for (index, edit) in badControl.enumerated() {
        for (recover, binding) in [(false, fixed), (true, mapped)] {
            native.edit = edit
            native.dropReply = recover
            let before = native.recoveries
            let id = "invalid-control-\(index)-\(recover)"
            try rejects(edit.path.joined(separator: ".")) { try execute("uniform.set", sampled, binding, id: id) }
            check(native.recoveries - before == (recover ? 1 : 0), "Malformed control recovery count")
            if recover {
                try rejects("retained malformed control") { try draft.recoverMutation(id) }
            }
            try retained(sampled)
        }
    }

    native.edit = nil
    native.dropReply = true
    let controlled = try execute("uniform.set", sampled, fixed, id: "recovered-control")
    check(wireInt((controlled["selfFeedback"] as? WireObject)?["step"]) == 7, "Valid control after invalid receipts")

    Thread.sleep(forTimeInterval: 0.02)
    native.recoveryPending = true
    beforeRecoveries = native.recoveries
    try rejects("unresolved feedback sample", code: "renderer_uncertain") {
        try execute("sample", controlled, ["lease": lease, "sequence": 10, "slot": "input", "value": 0.25],
                    id: "pending-sample")
    }
    check(wireInt(native.scene["draft_sample_sequence"]) == 10, "Pending sample must already have published")
    try rejects("fence pending sample", code: "prior_draw_unconfirmed") {
        try execute("uniform.set", controlled, fixed, id: "fenced-control")
    }
    check(!native.mutations.contains("fenced-control"), "Fenced control reached the renderer")
    check(native.recoveries - beforeRecoveries == 2, "Unresolved attempts must recover the same sample")
    native.recoveryPending = false
    native.dropReply = false
    let unfenced = try execute("uniform.set", controlled, fixed, id: "unfenced-control")
    check(wireInt((unfenced["selfFeedback"] as? WireObject)?["step"]) == 13, "Reconcile pending sample before control")
    let eventualSample = try draft.recoverMutation("pending-sample")
    check((eventualSample?["receipt"] as? WireObject)?["id"] as? String == "pending-sample", "Pending sample receipt ID")
    check(native.mutations.filter { $0 == "pending-sample" }.count == 1, "Pending sample must not replay")
    let rerun = try commit(prepare(unfenced), "rerun")
    let refreshed = try execute("uniform.set", rerun, mapped)
    check(wireInt(native.scene["draft_sample_sequence"]) == 10, "Same-lease Run must keep sample sequence")
    let freshLease = "3c86e458-8c00-4595-9f69-bd185ac9f820"
    let replacement = try commit(prepare(refreshed, lease: freshLease), "replacement", lease: freshLease)
    _ = try execute("uniform.set", replacement, fixed)
    check(wireInt(native.scene["draft_sample_sequence"]) == 0, "New lease must reset sample sequence")
    if translated {
        let current = try execute("reflect")
        let pinned = try prepare(current, lease: freshLease,
            override: ["backend": "webgpu", "artifactDigest": artifactDigest, "compilerIdentity": compilerIdentity])
        check(native.prepareParams["artifact_digest"] as? String == artifactDigest, "Restore artifact digest not forwarded")
        check(native.prepareParams["compiler_identity"] as? String == compilerIdentity, "Restore compiler identity not forwarded")
        let restored = try commit(pinned, "restore", lease: freshLease)
        check(wireInt((restored["selfFeedback"] as? WireObject)?["step"]) == 1, "Restore must begin at step 1")
    }
    let otherRoute = try execute("reflect", editorPublication: true)
    let previousStarts = native.startCount
    try rejects("explicit route change retires old epoch", code: "renderer_route_changed") {
        try prepare(otherRoute, lease: freshLease, editorPublication: true)
    }
    let newRoute = try execute("reflect", editorPublication: true)
    check(newRoute["epoch"] as? String != otherRoute["epoch"] as? String, "Route change must replace the renderer epoch")
    check(native.startCount == previousStarts, "Passive read or route retirement launched a new child")
    let localRun = try prepare(newRoute, lease: freshLease, editorPublication: true)
    check(native.startCount == previousStarts + 1, "A fresh explicit local Run did not start its child")
    let localCommit = try commit(localRun, "local-route-commit", lease: freshLease, editorPublication: true)
    check(localCommit["editorPublication"] as? Bool == true, "Accepted local Run lost its publication route")
    let passiveRemote = try execute("health")
    check(passiveRemote["editorPublication"] == nil && passiveRemote["needsRestore"] as? Bool == true,
          "Remote health may not read the integrated route")
    print("PASS Swift \(translated ? "translated Hydra" : "native WGSL") feedback host: \(malformed.count) malformed commit variants, \(badControl.count * 2) rejected control receipts, recovered Run, control and sample, pending sample fence, and lease sequence continuity")
}

private func verifyDeliveryTimeout() throws {
    let fixture = FeedbackRenderer()
    DraftRenderer.fixture = fixture
    let child = try DraftRenderer(validation: false)
    let source = DraftFrameSource(child: child, target: "test", epoch: "epoch", lease: lease,
                                  commitID: "preview", revision: 3, backend: "opengl", firstDraw: 7)
    let credit = "3a394b34-566d-4c79-b7fe-ed573f4684e1"
    let admitted: UInt64 = 10
    let params: WireObject = ["lease": lease, "commit_id": "preview", "revision": 3, "credit": credit]
    let cases: [(String, String, String)] = [
        ("delivery_failed", credit, "frame_delivery_failed"),
        ("delivery_failed", "retired-credit", "stale_frame"),
        ("pending", credit, "renderer_timeout"),
        ("unknown_method", credit, "renderer_timeout"),
        ("renderer_timeout", credit, "renderer_timeout"),
        ("frame_unavailable", credit, "frame_unavailable"),
    ]
    fixture.liveRead = { readCredit, deadline in
        check(readCredit == credit && deadline == admitted + 500_000_000, "Live sidecar deadline or credit changed")
        throw WireError("renderer_timeout", "Missing sidecar")
    }
    for (state, reportedCredit, expected) in cases {
        var probes = 0
        fixture.frameQuery = { method, actual, deadline in
            check(NSDictionary(dictionary: actual).isEqual(to: params), "Native query must keep the exact live fence")
            if method == "draft_frame_next" { return ["state": "pending"] }
            check(method == "draft_frame_status", "Unexpected live frame recovery query")
            check(deadline == admitted + 550_000_000, "Status probe exceeded its fixed deadline")
            probes += 1
            if ["delivery_failed", "pending"].contains(state) { return ["state": state, "credit": reportedCredit] }
            throw WireError(state, "Native status failure")
        }
        try rejects("status \(state)", code: expected) {
            try source.capture(credit: credit, admitted: admitted, isCurrent: { true })
        }
        check(probes == 1, "A missing live frame must issue at most one status probe")
    }
    print("PASS Swift Host live-frame status preserves exact fences and reports delivery failure separately from timeouts")
}

try verify(translated: false)
try verify(translated: true)
try verifyDeliveryTimeout()
