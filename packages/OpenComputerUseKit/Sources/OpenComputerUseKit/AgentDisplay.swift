import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import OpenComputerUseVirtualDisplayShim

public enum WindowPlacement: String, CaseIterable, Sendable {
    case keep
    case agentDisplay = "agent_display"
    case restore
}

func parseWindowPlacement(_ rawValue: String?) throws -> WindowPlacement {
    let normalized = rawValue?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased() ?? WindowPlacement.keep.rawValue

    guard let placement = WindowPlacement(rawValue: normalized) else {
        let expected = WindowPlacement.allCases.map(\.rawValue).joined(separator: ", ")
        throw ComputerUseError.message(
            "Invalid window_placement '\(rawValue ?? "")'. Expected one of: \(expected)"
        )
    }

    return placement
}

func agentDisplayPlacement(windowSize: CGSize, displayBounds: CGRect, inset: CGFloat = 40, minVisible: CGFloat = 200) -> CGPoint {
    let maxX = max(displayBounds.minX, displayBounds.maxX - max(windowSize.width, minVisible))
    let maxY = max(displayBounds.minY, displayBounds.maxY - max(windowSize.height, minVisible))
    return CGPoint(
        x: min(displayBounds.minX + inset, maxX),
        y: min(displayBounds.minY + inset, maxY)
    )
}

func agentDisplayOrigin(displaysBefore: [CGRect], displaysNow: [CGRect]) -> CGPoint? {
    guard displaysBefore.count == displaysNow.count,
          zip(displaysBefore, displaysNow).allSatisfy({ old, new in
              old.size == new.size && !old.isEmpty && !new.isEmpty &&
                  old.origin.x.isFinite && old.origin.y.isFinite && new.origin.x.isFinite && new.origin.y.isFinite
          }),
          displaysBefore != displaysNow, let rightmost = displaysBefore.max(by: { $0.maxX < $1.maxX }) else {
        return nil
    }
    return CGPoint(x: rightmost.maxX, y: rightmost.minY)
}

enum AgentDisplayCorner: String, CaseIterable {
    case bottomLeft = "bl", topLeft = "tl", bottomRight = "br", topRight = "tr"

    static func preferred(hotCorners: [String: Int]) -> AgentDisplayCorner {
        allCases.first { (hotCorners[$0.rawValue] ?? 0) <= 1 } ?? .bottomLeft
    }

    static var current: AgentDisplayCorner {
        let dock = UserDefaults(suiteName: "com.apple.dock")
        let hot = Dictionary(uniqueKeysWithValues: allCases.map { ($0.rawValue, dock?.integer(forKey: "wvous-\($0.rawValue)-corner") ?? 0) })
        return preferred(hotCorners: hot)
    }
}

func agentDisplayCornerOrigin(userDisplays: [CGRect], size: CGSize, corner: AgentDisplayCorner = .bottomLeft) -> CGPoint? {
    let valid = userDisplays.filter { !$0.isEmpty && $0.minX.isFinite && $0.minY.isFinite }
    guard let minX = valid.map(\.minX).min(), let maxX = valid.map(\.maxX).max(),
          let minY = valid.map(\.minY).min(), let maxY = valid.map(\.maxY).max() else { return nil }
    switch corner {
    case .bottomLeft: return CGPoint(x: minX - size.width, y: maxY)
    case .topLeft: return CGPoint(x: minX - size.width, y: minY - size.height)
    case .bottomRight: return CGPoint(x: maxX, y: maxY)
    case .topRight: return CGPoint(x: maxX, y: minY - size.height)
    }
}

func pointerDistance(_ point: CGPoint, to rect: CGRect) -> CGFloat {
    let dx = max(rect.minX - point.x, 0, point.x - rect.maxX)
    let dy = max(rect.minY - point.y, 0, point.y - rect.maxY)
    return (dx * dx + dy * dy).squareRoot()
}

func windowsMovedOntoAgentDisplay(_ displayBounds: CGRect, userDisplays: [CGRect], before: [CGWindowID: CGRect], now: [CGWindowID: CGRect]) -> [CGWindowID: CGPoint] {
    before.reduce(into: [:]) { moved, window in
        let old = window.value
        let area = { (display: CGRect) in display.intersection(old).width * display.intersection(old).height }
        guard let home = userDisplays.filter({ $0.intersects(old) }).max(by: { area($0) < area($1) }),
              let frame = now[window.key], frame.origin != old.origin, displayBounds.intersects(frame)
        else { return }
        moved[window.key] = !displayBounds.intersects(old) ? old.origin : CGPoint(
            x: max(home.minX, min(old.minX, home.maxX - old.width)),
            y: max(home.minY, min(old.minY, home.maxY - old.height))
        )
    }
}

final class AgentDisplay: @unchecked Sendable {
    static let shared = AgentDisplay()

    static let displaySize = CGSize(width: 1920, height: 1080)
    static let displaySerial: UInt32 = 2
    static let displaySettle: TimeInterval = 3.0
    static let moveSettle: TimeInterval = 2.0
    static let displayFallbackSettle: TimeInterval = 0.5
    static let moveFallbackSettle: TimeInterval = 1.0
    static let linger = InputTiming.milliseconds("OPEN_COMPUTER_USE_AGENT_DISPLAY_LINGER_MS", default: 2_000)
    static let idleRestore = InputTiming.milliseconds("OPEN_COMPUTER_USE_AGENT_DISPLAY_IDLE_RESTORE_MS", default: 30_000)
    static let pointerPoll: TimeInterval = 0.01
    static let pointerMargin: CGFloat = 250
    static let pointerHold: TimeInterval = 5

    struct ParkedWindow {
        let pid: pid_t
        let element: AXUIElement
        let originalPosition: CGPoint
        var owners: Set<UUID>
    }

    private let lock = NSLock()
    private var handle: UnsafeMutableRawPointer?
    private(set) var displayID: CGDirectDisplayID = 0
    private(set) var displaySpaceIDs: Set<UInt64> = []
    private var parked: [CGWindowID: ParkedWindow] = [:]
    private var exitHookInstalled = false
    private var destroyGeneration = 0
    private var unhiddenApps: [pid_t: Set<UUID>] = [:]
    private var createdAt: TimeInterval = 0
    private var guardTimer: DispatchSourceTimer?
    private let guardQueue = DispatchQueue(label: "ocu.agent-display.guard", qos: .userInteractive)
    private let activityLock = NSLock()
    private var lastActivity: TimeInterval = 0
    private var evacuating = false
    private let handleLock = NSLock()
    private var pointerHoldUntil: TimeInterval = 0

    func noteActivity() {
        activityLock.lock()
        lastActivity = TimingLog.now()
        activityLock.unlock()
    }

    private var secondsSinceActivity: TimeInterval {
        activityLock.lock()
        defer { activityLock.unlock() }
        return TimingLog.now() - lastActivity
    }

    func noteUnhidden(pid: pid_t, owner: UUID = SessionContext.current) {
        lock.lock()
        defer { lock.unlock() }
        unhiddenApps[pid, default: []].insert(owner)
    }

    var isSupported: Bool {
        ocu_virtual_display_is_supported() != 0
    }

    var displayBounds: CGRect? {
        displayID == 0 ? nil : CGDisplayBounds(displayID)
    }

    func isParked(windowID: CGWindowID) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return parked[windowID] != nil
    }

    func parkedWindowIDs(pid: pid_t) -> [CGWindowID] {
        lock.lock()
        defer { lock.unlock() }
        return parked.filter { $0.value.pid == pid }.map(\.key)
    }

    @discardableResult
    func park(windowID: CGWindowID, pid: pid_t, window: AXUIElement, owner: UUID = SessionContext.current) throws -> CGRect {
        lock.lock()
        defer { lock.unlock() }

        destroyGeneration += 1
        noteActivity()
        let bounds = try ensureDisplay()
        if parked[windowID] != nil {
            parked[windowID]?.owners.insert(owner)
            if unhiddenApps[pid] != nil {
                unhiddenApps[pid]?.insert(owner)
            }
            return bounds
        }

        guard let position = axPoint(window, kAXPositionAttribute as String) else {
            throw ComputerUseError.stateUnavailable("window_placement 'agent_display' could not read the window position")
        }
        let size = axSize(window) ?? CGSize(width: 800, height: 600)
        let target = agentDisplayPlacement(windowSize: size, displayBounds: bounds)
        let start = TimingLog.now()
        try setAXPosition(window, target)
        parked[windowID] = ParkedWindow(pid: pid, element: window, originalPosition: position, owners: [owner])
        installExitHookIfNeeded()
        waitForWindow(windowID, toLandOn: displaySpaceIDs, or: bounds)
        TimingLog.log("agent_display.park", since: start)
        AgentEventLog.write("park", ["ms": Self.ms(since: start)])
        return bounds
    }

    private func waitForWindow(_ windowID: CGWindowID, toLandOn spaceIDs: Set<UInt64>, or bounds: CGRect) {
        let spi = SkyLightSPI.shared
        let landed = waitUntil(timeout: Self.moveSettle) {
            guard let frame = Self.windowFrame(windowID),
                  bounds.contains(CGPoint(x: frame.minX + 1, y: frame.minY + 1))
            else { return false }
            if !spaceIDs.isEmpty, let spaces = spi.spaces(forWindow: windowID) {
                return spaces.contains(where: spaceIDs.contains)
            }
            return true
        }
        if landed == nil {
            Thread.sleep(forTimeInterval: Self.moveFallbackSettle)
        }
    }

    private static func windowFrame(_ windowID: CGWindowID) -> CGRect? {
        var value = UnsafeRawPointer(bitPattern: UInt(windowID))
        guard let ids = CFArrayCreate(kCFAllocatorDefault, &value, 1, nil) else { return nil }
        let infoList = CGWindowListCreateDescriptionFromArray(ids) as? [[String: Any]] ?? []
        for info in infoList {
            guard let number = info[kCGWindowNumber as String] as? NSNumber, number.uint32Value == windowID,
                  let dictionary = info[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: dictionary) else { continue }
            return bounds
        }
        return nil
    }

    static func isRestored(frame: CGRect, to originalPosition: CGPoint, tolerance: CGFloat = 1) -> Bool {
        abs(frame.minX - originalPosition.x) < tolerance
            && abs(frame.minY - originalPosition.y) < tolerance
    }

    func restore(windowID: CGWindowID, owner: UUID? = nil, lingering: Bool = false) throws {
        lock.lock()
        defer { lock.unlock() }
        guard var entry = parked[windowID] else {
            return
        }
        if let owner {
            entry.owners.remove(owner)
            unhiddenApps[entry.pid]?.remove(owner)
            if !entry.owners.isEmpty {
                parked[windowID] = entry
                return
            }
        }
        let destroyDisplayIfIdle = { self.destroyDisplayIfIdle(lingering: lingering) }
        let start = TimingLog.now()
        let hasOtherParkedForPid = parked.contains { $0.key != windowID && $0.value.pid == entry.pid }
        if !hasOtherParkedForPid, unhiddenApps.removeValue(forKey: entry.pid) != nil, let app = NSRunningApplication(processIdentifier: entry.pid) {
            _ = app.hide()
            _ = waitUntil(timeout: 0.5) { app.isHidden }
        }
        do {
            try setAXPosition(entry.element, entry.originalPosition)
        } catch {
            if Self.windowFrame(windowID) == nil {
                parked.removeValue(forKey: windowID)
                destroyDisplayIfIdle()
                return
            }
            throw error
        }
        let back = waitUntil(timeout: Self.moveSettle) {
            guard let frame = Self.windowFrame(windowID) else { return false }
            return Self.isRestored(frame: frame, to: entry.originalPosition)
        }
        if back == nil {
            Thread.sleep(forTimeInterval: Self.moveFallbackSettle)
            guard let frame = Self.windowFrame(windowID) else {
                parked.removeValue(forKey: windowID)
                destroyDisplayIfIdle()
                return
            }
            guard Self.isRestored(frame: frame, to: entry.originalPosition) else {
                throw ComputerUseError.stateUnavailable(
                    "window_placement 'restore' could not confirm that the window returned to its original position"
                )
            }
        }
        parked.removeValue(forKey: windowID)
        TimingLog.log("agent_display.restore", since: start)
        AgentEventLog.write("unpark", ["ms": Self.ms(since: start)])
        destroyDisplayIfIdle()
    }

    func restoreAll(owner: UUID? = nil, reason: String = "session_end") {
        lock.lock()
        detachReason = reason
        let windowIDs = parked.compactMap { entry -> CGWindowID? in
            if let owner, !entry.value.owners.contains(owner) { return nil }
            return entry.key
        }
        lock.unlock()
        for windowID in windowIDs {
            try? restore(windowID: windowID, owner: owner)
        }
        lock.lock()
        defer { lock.unlock() }
        destroyDisplayIfIdle()
    }

    func restoreAll(pid: pid_t, owner: UUID? = nil) throws {
        let windowIDs = parkedWindowIDs(pid: pid)
        var firstError: Error?
        for windowID in windowIDs {
            do {
                try restore(windowID: windowID, owner: owner, lingering: true)
            } catch {
                firstError = firstError ?? error
            }
        }
        if let firstError {
            throw firstError
        }
    }

    // MARK: - Display lifecycle (call with lock held)

    private func ensureDisplay() throws -> CGRect {
        try VirtualDisplayConfig.current.requireEnabled()
        if displayID != 0, let bounds = displayBounds, !bounds.isEmpty {
            return bounds
        }
        guard isSupported else {
            throw ComputerUseError.message("window_placement 'agent_display' is unavailable: CGVirtualDisplay is not present on this macOS")
        }
        try requirePointerClear()
        let spi = SkyLightSPI.shared
        let spacesBefore = Set((spi.managedDisplaySpaces() ?? [:]).values.flatMap { $0 })
        let mainDisplayBefore = CGMainDisplayID()
        let displaysBefore = Self.activeDisplays().map { (id: $0, bounds: CGDisplayBounds($0), mirror: CGDisplayMirrorsDisplay($0)) }
        let windowsBefore = Self.appWindows()
        let start = TimingLog.now()
        var newHandle: UnsafeMutableRawPointer?
        let id = ocu_virtual_display_create("Open Computer Use", UInt32(Self.displaySize.width), UInt32(Self.displaySize.height), 60, Self.displaySerial, &newHandle)
        guard id != 0, let newHandle else {
            throw ComputerUseError.message("window_placement 'agent_display' could not create the agent display")
        }
        handleLock.lock()
        handle = newHandle
        displayID = id
        handleLock.unlock()
        createdAt = start
        detachReason = "linger"
        TimingLog.log("agent_display.create", since: start)

        var newSpaces: Set<UInt64> = []
        let ready = waitUntil(timeout: Self.displaySettle) {
            guard self.displayID == id else { return true }
            guard let bounds = self.displayBounds, !bounds.isEmpty else { return false }
            guard let displays = spi.managedDisplaySpaces() else { return true }
            newSpaces = Set(displays.values.flatMap { $0 }).subtracting(spacesBefore)
            return !newSpaces.isEmpty
        }
        guard displayID == id else {
            throw ComputerUseError.stateUnavailable("window_placement 'agent_display' withdrew the agent display: the user's pointer came near it. Retry in a few seconds.")
        }
        if ready == nil, displayBounds?.isEmpty != false {
            destroyDisplay()
            throw ComputerUseError.message("window_placement 'agent_display' timed out waiting for the agent display")
        }
        if newSpaces.isEmpty {
            Thread.sleep(forTimeInterval: Self.displayFallbackSettle)
        }
        displaySpaceIDs = newSpaces
        placeBesideUserDisplays(id, displaysBefore: displaysBefore, mainDisplayBefore: mainDisplayBefore)
        returnRememberedWindows(windowsBefore, userDisplays: displaysBefore.map(\.bounds))
        TimingLog.log("agent_display.ready", since: start)
        let placed = displayBounds ?? .zero
        guard CGDisplayIsActive(id) != 0, !displaysBefore.contains(where: { Self.overlaps($0.bounds, placed) }) else {
            AgentEventLog.write("agent_display_offline", ["ms": Self.ms(since: start), "bounds": Self.describe(placed)])
            destroyDisplay()
            throw ComputerUseError.stateUnavailable("window_placement 'agent_display' failed: the agent display did not come online beside the user's displays")
        }
        AgentEventLog.write("agent_display_attach", [
            "ms": Self.ms(since: start), "bounds": Self.describe(placed), "user_displays": displaysBefore.map { Self.describe($0.bounds) },
            "touches_user_display": Self.touches(placed, displaysBefore.map(\.bounds)),
        ])
        startGuard(userDisplays: displaysBefore.map(\.bounds))
        return placed
    }

    private func placeBesideUserDisplays(_ id: CGDirectDisplayID, displaysBefore: [(id: CGDirectDisplayID, bounds: CGRect, mirror: CGDirectDisplayID)], mainDisplayBefore: CGDirectDisplayID) {
        guard CGMainDisplayID() == mainDisplayBefore,
              Set(Self.activeDisplays()) == Set(displaysBefore.map(\.id) + [id]),
              displaysBefore.allSatisfy({ CGDisplayMirrorsDisplay($0.id) == $0.mirror && CGDisplayBounds($0.id).size == $0.bounds.size }) else { return }
        let theirs = displaysBefore.filter { $0.mirror == kCGNullDirectDisplay }
        guard let origin = agentDisplayCornerOrigin(userDisplays: theirs.map(\.bounds), size: CGDisplayBounds(id).size, corner: AgentDisplayCorner.current),
              CGDisplayBounds(id).origin != origin || theirs.contains(where: { CGDisplayBounds($0.id) != $0.bounds }) else {
            return
        }
        var config: CGDisplayConfigRef?
        guard CGBeginDisplayConfiguration(&config) == .success, let config else { return }
        var completed = false
        defer { if !completed { CGCancelDisplayConfiguration(config) } }
        for display in theirs {
            guard let x = Int32(exactly: display.bounds.minX), let y = Int32(exactly: display.bounds.minY),
                  CGConfigureDisplayOrigin(config, display.id, x, y) == .success else { return }
        }
        guard let x = Int32(exactly: origin.x), let y = Int32(exactly: origin.y),
              CGConfigureDisplayOrigin(config, id, x, y) == .success else { return }
        completed = true
        _ = CGCompleteDisplayConfiguration(config, .forSession)
    }

    private func returnRememberedWindows(_ before: [CGWindowID: (pid: pid_t, frame: CGRect)], userDisplays: [CGRect]) {
        guard let bounds = displayBounds else { return }
        let current = Self.appWindows()
        let moved = windowsMovedOntoAgentDisplay(
            bounds,
            userDisplays: userDisplays,
            before: before.filter { parked[$0.key] == nil }.mapValues(\.frame),
            now: current.filter { before[$0.key]?.pid == $0.value.pid }.mapValues(\.frame)
        )
        let deadline = ProcessInfo.processInfo.systemUptime + 0.5
        for (windowID, origin) in moved {
            guard ProcessInfo.processInfo.systemUptime < deadline else { break }
            var windows: CFTypeRef?
            guard let pid = before[windowID]?.pid,
                  Self.windowFrame(windowID) == current[windowID]?.frame else { continue }
            let app = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(app, 0.1)
            guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &windows) == .success,
                  let element = (windows as? [AXUIElement])?.first(where: { SkyLightSPI.shared.windowID(for: $0) == windowID })
            else { continue }
            guard Self.windowFrame(windowID) == current[windowID]?.frame else { continue }
            AXUIElementSetMessagingTimeout(element, 0.1)
            try? setAXPosition(element, origin)
        }
    }

    private static func activeDisplays() -> [CGDirectDisplayID] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
        return Array(ids.prefix(Int(count)))
    }

    private static func appWindows() -> [CGWindowID: (pid: pid_t, frame: CGRect)] {
        let infoList = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        var windows: [CGWindowID: (pid: pid_t, frame: CGRect)] = [:]
        for info in infoList where (info[kCGWindowLayer as String] as? Int) == 0 {
            guard let number = info[kCGWindowNumber as String] as? NSNumber,
                  let pid = info[kCGWindowOwnerPID as String] as? pid_t,
                  let dictionary = info[kCGWindowBounds as String] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: dictionary), !frame.isEmpty,
                  frame.minX.isFinite, frame.minY.isFinite, frame.width.isFinite, frame.height.isFinite else { continue }
            windows[number.uint32Value] = (pid, frame)
        }
        return windows
    }

    private func destroyDisplayIfIdle(lingering: Bool = false) {
        guard parked.isEmpty else { return }
        destroyGeneration += 1
        guard lingering, Self.linger > 0, displayID != 0 else {
            destroyDisplay()
            return
        }
        let generation = destroyGeneration
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + Self.linger) { [weak self] in
            guard let self else { return }
            self.lock.lock()
            defer { self.lock.unlock() }
            if self.destroyGeneration == generation, self.parked.isEmpty { self.destroyDisplay() }
        }
    }

    private func destroyDisplay() {
        stopGuard()
        handleLock.lock()
        let old = handle
        handle = nil
        displayID = 0
        handleLock.unlock()
        if let old {
            ocu_virtual_display_destroy(old)
            AgentEventLog.write("agent_display_detach", ["reason": detachReason, "lifetime_ms": Self.ms(since: createdAt)])
        }
        displaySpaceIDs = []
    }

    private func installExitHookIfNeeded() {
        guard !exitHookInstalled else { return }
        exitHookInstalled = true
        atexit {
            AgentDisplay.shared.restoreAll(reason: "exit")
        }
    }

    private var detachReason = "linger"
    private var guardTicks = 0

    private func requirePointerClear() throws {
        let held = guardQueue.sync { TimingLog.now() < pointerHoldUntil }
        let users = Self.activeDisplays().map { CGDisplayBounds($0) }
        let planned = agentDisplayCornerOrigin(userDisplays: users, size: Self.displaySize, corner: AgentDisplayCorner.current)
            .map { CGRect(origin: $0, size: Self.displaySize) }
        let near = planned.flatMap { rect in CGEvent(source: nil).map { pointerDistance($0.location, to: rect) < Self.pointerMargin } } ?? false
        guard held || near else { return }
        throw ComputerUseError.stateUnavailable("window_placement 'agent_display' is paused while the user's pointer is near its corner. Retry in a few seconds.")
    }

    private func startGuard(userDisplays: [CGRect]) {
        guard guardTimer == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: guardQueue)
        timer.schedule(deadline: .now() + Self.pointerPoll, repeating: Self.pointerPoll, leeway: .milliseconds(2))
        let id = displayID
        guardTicks = 0
        timer.setEventHandler { [weak self] in
            guard let self, !self.evacuating else { return }
            self.guardTicks += 1
            let bounds = CGDisplayBounds(id)
            if !bounds.isEmpty, !userDisplays.contains(where: { Self.overlaps($0, bounds) }), let pointer = CGEvent(source: nil)?.location {
                let distance = pointerDistance(pointer, to: bounds)
                if distance < Self.pointerMargin {
                    self.withdraw(reason: distance == 0 ? "pointer_on" : "pointer_near", pointer: pointer, bounds: bounds)
                    return
                }
            }
            if self.guardTicks % 100 == 0, Self.idleRestore > 0, self.secondsSinceActivity > Self.idleRestore {
                self.evacuating = true
                DispatchQueue.global(qos: .utility).async {
                    self.lock.lock()
                    let idle = !self.parked.isEmpty && self.secondsSinceActivity > Self.idleRestore
                    self.lock.unlock()
                    if idle { self.restoreAll(reason: "idle") }
                    self.guardQueue.async { self.evacuating = false }
                }
            }
        }
        guardTimer = timer
        timer.resume()
    }

    private func stopGuard() {
        guardTimer?.cancel()
        guardTimer = nil
    }

    private func withdraw(reason: String, pointer: CGPoint, bounds: CGRect) {
        evacuating = true
        pointerHoldUntil = TimingLog.now() + Self.pointerHold
        let start = TimingLog.now()
        handleLock.lock()
        let old = handle
        handle = nil
        displayID = 0
        handleLock.unlock()
        guard let old else {
            evacuating = false
            return
        }
        ocu_virtual_display_destroy(old)
        let pointerText = "\(Int(pointer.x)),\(Int(pointer.y))", rect = Self.describe(bounds), withdrawMs = Self.ms(since: start)
        if reason == "pointer_on" { AgentEventLog.write("pointer_on_agent_display", ["pointer": pointerText, "bounds": rect, "withdraw_ms": withdrawMs]) }
        DispatchQueue.global(qos: .userInitiated).async {
            self.lock.lock()
            let entries = Array(self.parked.values)
            let hidden = Array(self.unhiddenApps.keys)
            self.parked.removeAll()
            self.unhiddenApps.removeAll()
            self.stopGuard()
            self.displaySpaceIDs = []
            self.destroyGeneration += 1
            self.lock.unlock()
            for entry in entries { try? self.setAXPosition(entry.element, entry.originalPosition) }
            for pid in hidden { _ = NSRunningApplication(processIdentifier: pid)?.hide() }
            AgentEventLog.write("agent_display_detach", [
                "reason": reason, "pointer": pointerText, "bounds": rect, "withdraw_ms": withdrawMs,
                "parked": entries.count, "lifetime_ms": Self.ms(since: self.createdAt),
            ])
            self.guardQueue.async { self.evacuating = false }
        }
    }

    static func ms(since start: TimeInterval) -> Int {
        Int(((TimingLog.now() - start) * 1000).rounded())
    }

    static func describe(_ rect: CGRect) -> String {
        "\(Int(rect.minX)),\(Int(rect.minY)) \(Int(rect.width))x\(Int(rect.height))"
    }

    static func overlaps(_ a: CGRect, _ b: CGRect) -> Bool {
        let overlap = a.intersection(b)
        return !overlap.isNull && overlap.width > 0 && overlap.height > 0
    }

    static func touches(_ rect: CGRect, _ displays: [CGRect]) -> Bool {
        displays.contains { other in
            let xOverlap = min(rect.maxX, other.maxX) - max(rect.minX, other.minX)
            let yOverlap = min(rect.maxY, other.maxY) - max(rect.minY, other.minY)
            let touchX = rect.maxX == other.minX || other.maxX == rect.minX
            let touchY = rect.maxY == other.minY || other.maxY == rect.minY
            return (touchX && yOverlap > 0) || (touchY && xOverlap > 0) || (touchX && touchY)
        }
    }

    // MARK: - AX helpers

    private func axPoint(_ element: AXUIElement, _ attribute: String) -> CGPoint? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success, let value else { return nil }
        var point = CGPoint.zero
        guard AXValueGetValue(value as! AXValue, .cgPoint, &point) else { return nil }
        return point
    }

    private func axSize(_ element: AXUIElement) -> CGSize? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &value) == .success, let value else { return nil }
        var size = CGSize.zero
        guard AXValueGetValue(value as! AXValue, .cgSize, &size) else { return nil }
        return size
    }

    private func setAXPosition(_ element: AXUIElement, _ point: CGPoint) throws {
        var mutable = point
        guard let value = AXValueCreate(.cgPoint, &mutable) else {
            throw ComputerUseError.message("could not encode the window position")
        }
        let result = AXUIElementSetAttributeValue(element, kAXPositionAttribute as CFString, value)
        guard result == .success else {
            throw ComputerUseError.stateUnavailable("window_placement could not move the window (AXError \(result.rawValue))")
        }
    }
}
