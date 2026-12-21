import ApplicationServices
import CoreGraphics
import Foundation

public struct WindowTarget: Equatable, Hashable, Sendable {
    public var windowID: CGWindowID?
    public var title: String?

    public static let none = WindowTarget()

    public init(windowID: CGWindowID? = nil, title: String? = nil) {
        self.windowID = windowID
        self.title = title.flatMap { $0.isEmpty ? nil : $0 }
    }

    public var isEmpty: Bool { windowID == nil && title == nil }

    var summary: String {
        [windowID.map { "window_id=\($0)" }, title.map { "window_title=\"\($0)\"" }]
            .compactMap { $0 }.joined(separator: " ")
    }
}

enum WindowTargeting {
    struct Candidate {
        let element: AXUIElement
        let windowID: CGWindowID?
        let title: String
    }

    static func windows(appElement: AXUIElement) -> [Candidate] {
        var value: CFTypeRef?
        AXUIElementSetMessagingTimeout(appElement, 0.5)
        let elements = AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &value) == .success
            ? (value as? [AXUIElement]) ?? [] : []
        let found = elements.compactMap(candidate)
        var pid: pid_t = 0
        guard found.isEmpty, AXUIElementGetPid(appElement, &pid) == .success else { return found }
        let wanted = onSpaceWindowIDs(pid: pid)
        guard !wanted.isEmpty else { return found }
        return RemoteWindows.find(pid: pid, windowIDs: wanted).compactMap(candidate)
    }

    private static func candidate(_ element: AXUIElement) -> Candidate? {
        var role: CFTypeRef?
        AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role)
        guard let role = role as? String, role == kAXWindowRole as String || role == kAXSheetRole as String else { return nil }
        var title: CFTypeRef?
        AXUIElementCopyAttributeValue(element, kAXTitleAttribute as CFString, &title)
        return Candidate(element: element, windowID: SkyLightSPI.shared.windowID(for: element), title: (title as? String) ?? "")
    }

    static func onSpaceWindowIDs(pid: pid_t) -> Set<CGWindowID> {
        let info = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
        return Set(info.compactMap { window -> CGWindowID? in
            guard (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
                  (window[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                  let number = (window[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let dictionary = window[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: dictionary),
                  bounds.width >= 100, bounds.height >= 100,
                  let spaces = SkyLightSPI.shared.spaces(forWindow: number), !spaces.isEmpty
            else { return nil }
            return number
        })
    }

    struct MatchFailure: Error, Equatable { let reason: String }

    static func match(_ target: WindowTarget, among candidates: [(windowID: CGWindowID?, title: String)]) -> Result<Int, MatchFailure> {
        var indices = Array(candidates.indices)
        if let windowID = target.windowID {
            indices = indices.filter { candidates[$0].windowID == windowID }
            if indices.isEmpty { return .failure(MatchFailure(reason: "no window with window_id=\(windowID)")) }
        }
        if let title = target.title {
            let exact = indices.filter { candidates[$0].title.caseInsensitiveCompare(title) == .orderedSame }
            let partial = indices.filter { candidates[$0].title.range(of: title, options: .caseInsensitive) != nil }
            indices = exact.isEmpty ? partial : exact
            if indices.isEmpty { return .failure(MatchFailure(reason: "no window whose title contains \"\(title)\"")) }
        }
        guard indices.count == 1 else {
            return .failure(MatchFailure(reason: "\(target.summary) matches \(indices.count) windows; pass window_id"))
        }
        return .success(indices[0])
    }

    static func resolve(_ target: WindowTarget, appElement: AXUIElement, pid: pid_t) throws -> AXUIElement {
        let candidates = windows(appElement: appElement)
        switch match(target, among: candidates.map { ($0.windowID, $0.title) }) {
        case let .success(index):
            return candidates[index].element
        case let .failure(failure):
            throw ComputerUseError.stateUnavailable("Window target not found: \(failure.reason). \(listing(candidates))")
        }
    }

    static func listing(appElement: AXUIElement) -> String {
        listing(windows(appElement: appElement))
    }

    static func listing(_ candidates: [Candidate]) -> String {
        guard !candidates.isEmpty else {
            return "The app has no open windows."
        }
        return "Windows: " + candidates.map { describe($0) }.joined(separator: ", ")
    }

    static func otherWindows(appElement: AXUIElement, excluding windowID: CGWindowID?) -> [String] {
        windows(appElement: appElement).filter { $0.windowID != windowID }.map { describe($0) }
    }

    private static func describe(_ candidate: Candidate) -> String {
        let title = candidate.title.count > 60 ? String(candidate.title.prefix(57)) + "..." : candidate.title
        return "\(candidate.windowID.map(String.init) ?? "?") \"\(title)\""
    }

    static func windowID(for target: WindowTarget, pid: pid_t) throws -> CGWindowID? {
        guard !target.isEmpty else { return nil }
        if let windowID = target.windowID, target.title == nil { return windowID }
        let element = try resolve(target, appElement: AXUIElementCreateApplication(pid), pid: pid)
        return SkyLightSPI.shared.windowID(for: element)
    }
}

enum RemoteWindows {
    static let maxElementID: UInt64 = 4000
    static let budget: TimeInterval = 0.5

    private typealias CreateWithRemoteToken = @convention(c) (CFData) -> Unmanaged<AXUIElement>?
    nonisolated(unsafe) private static let handle = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY)
    private static let create: CreateWithRemoteToken? = handle.flatMap { dlsym($0, "_AXUIElementCreateWithRemoteToken") }
        .map { unsafeBitCast($0, to: CreateWithRemoteToken.self) }
    private static let lock = NSLock()
    nonisolated(unsafe) private static var known: [pid_t: [CGWindowID: UInt64]] = [:]
    nonisolated(unsafe) private static var unreachable: [pid_t: (windowIDs: Set<CGWindowID>, until: Date)] = [:]
    static let unreachableFor: TimeInterval = 10

    static func token(pid: pid_t, elementID: UInt64) -> Data {
        var data = Data(count: 20)
        data.withUnsafeMutableBytes { bytes in
            bytes.storeBytes(of: pid, toByteOffset: 0, as: pid_t.self)
            bytes.storeBytes(of: Int32(0), toByteOffset: 4, as: Int32.self)
            bytes.storeBytes(of: Int32(0x636f_636f), toByteOffset: 8, as: Int32.self)
            bytes.storeBytes(of: elementID, toByteOffset: 12, as: UInt64.self)
        }
        return data
    }

    static func find(pid: pid_t, windowIDs: Set<CGWindowID>) -> [AXUIElement] {
        guard let create else { return [] }
        var found: [CGWindowID: AXUIElement] = [:]
        func probe(_ elementID: UInt64) {
            guard let element = create(token(pid: pid, elementID: elementID) as CFData)?.takeRetainedValue() else { return }
            AXUIElementSetMessagingTimeout(element, 0.2)
            var role: CFTypeRef?
            guard AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role) == .success,
                  role as? String == kAXWindowRole as String,
                  let windowID = SkyLightSPI.shared.windowID(for: element), windowIDs.contains(windowID) else { return }
            found[windowID] = element
            lock.lock()
            known[pid, default: [:]][windowID] = elementID
            lock.unlock()
        }
        lock.lock()
        let cached = known[pid] ?? [:]
        let skip = unreachable[pid].flatMap { $0.until > Date() ? $0.windowIDs : nil } ?? []
        lock.unlock()
        let wanted = windowIDs.subtracting(skip)
        for (windowID, elementID) in cached where wanted.contains(windowID) { probe(elementID) }
        let deadline = Date().addingTimeInterval(budget)
        var elementID: UInt64 = 0
        while found.count < wanted.count, elementID < maxElementID, Date() < deadline {
            if !cached.values.contains(elementID) { probe(elementID) }
            elementID += 1
        }
        let missing = wanted.subtracting(found.keys)
        if !missing.isEmpty {
            lock.lock()
            unreachable[pid] = (skip.union(missing), Date().addingTimeInterval(unreachableFor))
            lock.unlock()
        }
        return wanted.sorted().compactMap { found[$0] }
    }
}
