import AppKit
import ApplicationServices
import Foundation

enum AppLauncher {
    static let readyTimeout: TimeInterval = 15
    static let reopenAfter: TimeInterval = 2
    static let windowTimeout: TimeInterval = 5
    static let quitTimeout: TimeInterval = 3
    static let poll: TimeInterval = 0.05

    struct Launched {
        let pid: pid_t
        let name: String
        var owners: Set<UUID>
    }

    struct OpenedWindow {
        let pid: pid_t
        let name: String
        let element: AXUIElement
        let hidApp: Bool
        let owner: UUID
    }

    private static let lock = NSLock()
    nonisolated(unsafe) private static var launched: [pid_t: Launched] = [:]
    nonisolated(unsafe) private static var opened: [OpenedWindow] = []
    nonisolated(unsafe) private static var notes: [String] = []

    static func note(_ text: String) {
        lock.lock()
        notes.append(text)
        lock.unlock()
    }

    static func drainNotes() -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard !notes.isEmpty else { return nil }
        let joined = notes.joined(separator: " ")
        notes.removeAll()
        return joined
    }

    static func wasLaunched(_ pid: pid_t) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return launched[pid] != nil
    }

    static func launchHidden(at appURL: URL) throws -> NSRunningApplication {
        let bundleIdentifier = Bundle(url: appURL)?.bundleIdentifier
        let fallbackName = appURL.deletingPathExtension().lastPathComponent
        try refuseIfSelfActivating(bundleIdentifier, name: fallbackName, action: "open")
        let before = FocusGuard.currentFront()
        let started = Date()
        let tick = TimingLog.now()
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = false
        configuration.hides = true
        configuration.addsToRecentItems = false
        configuration.promptsUserIfNeeded = false
        let target = appURL.standardizedFileURL
        let watch = ActivationWatch(before: before, rehide: true) { pid in
            NSRunningApplication(processIdentifier: pid)?.bundleURL?.standardizedFileURL == target
        }
        watch.start { markSelfActivating(bundleIdentifier) }
        defer { watch.finish(after: tailWatch) }
        let box = LaunchBox()
        let semaphore = DispatchSemaphore(value: 0)
        NSWorkspace.shared.openApplication(at: appURL, configuration: configuration) { app, error in
            box.app = app
            box.error = error
            semaphore.signal()
        }
        wait(semaphore)
        if let error = box.error { throw error }
        guard let app = box.app else {
            throw ComputerUseError.stateUnavailable("\(fallbackName) could not be opened.")
        }
        let name = app.localizedName ?? fallbackName
        let owner = SessionContext.current
        lock.lock()
        if var existing = launched[app.processIdentifier] {
            existing.owners.insert(owner)
            launched[app.processIdentifier] = existing
        } else {
            launched[app.processIdentifier] = Launched(pid: app.processIdentifier, name: name, owners: [owner])
        }
        lock.unlock()

        var finishedAt: Date?
        var reopened = false
        let deadline = started.addingTimeInterval(readyTimeout)
        while Date() < deadline {
            if app.isTerminated {
                throw ComputerUseError.stateUnavailable("\(name) quit while starting.")
            }
            if app.isFinishedLaunching {
                let now = Date()
                finishedAt = finishedAt ?? now
                if hasUsableWindow(pid: app.processIdentifier) {
                    let ms = Int(Date().timeIntervalSince(started) * 1000)
                    settle(watch, name: name, bundleIdentifier: bundleIdentifier)
                    TimingLog.log("app.launch_hidden", since: tick)
                    note("Opened \(name) hidden (it was not running; ready in \(ms) ms); cua.finalize() quits it.")
                    return app
                }
                if !reopened, now.timeIntervalSince(finishedAt ?? now) >= reopenAfter {
                    hideAndWait(app)
                    reopened = sendReopen(to: app.processIdentifier)
                }
            }
            Thread.sleep(forTimeInterval: poll)
        }
        settle(watch, name: name, bundleIdentifier: bundleIdentifier)
        throw ComputerUseError.stateUnavailable("\(name) was opened hidden but showed no window within \(Int(readyTimeout)) s. It keeps starting in the background (cua.finalize() quits it); retry getApp, or ask the user.")
    }

    private static func settle(_ watch: ActivationWatch, name: String, bundleIdentifier: String?) {
        Thread.sleep(forTimeInterval: settleWatch)
        if let returnedTo = watch.returnedTo {
            note("\(name) activated itself; focus went back to \(returnedTo) at once. cua will not open it again while the user is active.")
        }
    }

    @discardableResult
    private static func hideAndWait(_ app: NSRunningApplication) -> Bool {
        guard !isHidden(app.processIdentifier) else { return false }
        _ = app.hide()
        return waitFor(0.5) { isHidden(app.processIdentifier) }
    }

    static func unhideFresh(_ pid: pid_t) {
        _ = NSRunningApplication(processIdentifier: pid)?.unhide()
        if !waitFor(0.5, { !isHidden(pid) }) {
            FileHandle.standardError.write(Data("[open-computer-use] could not unhide pid \(pid)\n".utf8))
        }
    }

    static func isFront(_ pid: pid_t) -> Bool {
        FocusGuard.frontProcessPID() == pid
    }

    static func isHidden(_ pid: pid_t) -> Bool {
        NSRunningApplication(processIdentifier: pid)?.isHidden == true
    }

    static func hasUsableWindow(pid: pid_t) -> Bool {
        WindowTargeting.windows(appElement: AXUIElementCreateApplication(pid)).contains { candidate in
            role(of: candidate.element) == kAXWindowRole as String && !isMinimized(candidate.element)
        }
    }

    static func openWindow(for app: RunningAppDescriptor) throws -> AXUIElement? {
        let running = app.runningApplication
        guard !isFront(app.pid) else { return nil }
        let appElement = AXUIElementCreateApplication(app.pid)
        guard WindowTargeting.windows(appElement: appElement).isEmpty else { return nil }
        try refuseIfSelfActivating(app.bundleIdentifier, name: app.name, action: "open a window of")
        let hid = hideAndWait(running)
        let watch = ActivationWatch(pid: app.pid, before: FocusGuard.currentFront(), rehide: true)
        let bundleIdentifier = app.bundleIdentifier
        watch.start { markSelfActivating(bundleIdentifier) }
        defer { watch.finish(after: tailWatch) }
        guard sendReopen(to: app.pid) else {
            if hid { unhideFresh(app.pid) }
            return nil
        }
        let window = firstValue(within: windowTimeout) { () -> AXUIElement? in
            WindowTargeting.windows(appElement: appElement).first { role(of: $0.element) == kAXWindowRole as String }?.element
        }
        settle(watch, name: app.name, bundleIdentifier: app.bundleIdentifier)
        guard let window else {
            if hid { unhideFresh(app.pid) }
            return nil
        }
        let owner = SessionContext.current
        lock.lock()
        let ours = launched[app.pid] != nil
        if !ours { opened.append(OpenedWindow(pid: app.pid, name: app.name, element: window, hidApp: hid, owner: owner)) }
        lock.unlock()
        note(ours ? "\(app.name) had no window; opened one in the background." : "\(app.name) had no window; opened one in the background (cua.finalize() closes it).")
        return window
    }

    static let settleWatch: TimeInterval = 0.5
    static let tailWatch: TimeInterval = 4
    static let activeWithin: TimeInterval = 600
    static let knownSelfActivating: Set<String> = ["com.apple.notes"]

    static func userIdleSeconds() -> TimeInterval {
        CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
    }

    static func refuseIfSelfActivating(_ bundleIdentifier: String?, name: String, action: String) throws {
        guard let bundleIdentifier, isSelfActivating(bundleIdentifier) else { return }
        let idle = userIdleSeconds()
        guard idle < activeWithin else { return }
        throw ComputerUseError.permissionDenied("Refused: \(name) activates itself when cua opens it, so cua does not \(action) it while the user is active (idle \(Int(idle)) s). Nothing was opened. Ask the user to open it, or retry when they have been idle 10 min.")
    }

    static var selfActivatingFile: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/open-computer-use/self-activating.json")
    }

    static func learnedSelfActivating() -> Set<String> {
        guard let data = try? Data(contentsOf: selfActivatingFile),
              let list = try? JSONSerialization.jsonObject(with: data) as? [String] else { return [] }
        return Set(list.map { $0.lowercased() })
    }

    static func isSelfActivating(_ bundleIdentifier: String) -> Bool {
        let key = bundleIdentifier.lowercased()
        return knownSelfActivating.contains(key) || learnedSelfActivating().contains(key)
    }

    static func markSelfActivating(_ bundleIdentifier: String?) {
        guard let bundleIdentifier else { return }
        lock.lock()
        defer { lock.unlock() }
        var list = learnedSelfActivating()
        guard list.insert(bundleIdentifier.lowercased()).inserted else { return }
        try? FileManager.default.createDirectory(at: selfActivatingFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let data = try? JSONSerialization.data(withJSONObject: list.sorted()) { try? data.write(to: selfActivatingFile, options: .atomic) }
        AgentEventLog.write("self_activating", ["app": bundleIdentifier])
    }

    @discardableResult
    static func sendReopen(to pid: pid_t) -> Bool {
        let target = NSAppleEventDescriptor(processIdentifier: pid)
        let event = NSAppleEventDescriptor(
            eventClass: AEEventClass(kCoreEventClass), eventID: AEEventID(kAEReopenApplication),
            targetDescriptor: target, returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
        return (try? event.sendEvent(options: [.noReply, .dontExecute], timeout: 2)) != nil
    }

    static func noteUse(pid: pid_t, owner: UUID = SessionContext.current) {
        lock.lock()
        if var existing = launched[pid] {
            existing.owners.insert(owner)
            launched[pid] = existing
        }
        lock.unlock()
    }

    static func release(owner: UUID? = nil) -> String {
        lock.lock()
        let windows: [OpenedWindow]
        var apps: [Launched] = []
        if let owner {
            windows = opened.filter { $0.owner == owner }
            opened.removeAll { $0.owner == owner }
            for (pid, var entry) in launched {
                guard entry.owners.remove(owner) != nil else { continue }
                if entry.owners.isEmpty {
                    launched.removeValue(forKey: pid)
                    apps.append(entry)
                } else {
                    launched[pid] = entry
                }
            }
        } else {
            windows = opened
            apps = Array(launched.values)
            opened.removeAll()
            launched.removeAll()
        }
        lock.unlock()

        var done: [String] = []
        for window in windows {
            guard let running = NSRunningApplication(processIdentifier: window.pid), !running.isTerminated else { continue }
            if !isFront(window.pid), closeWindow(window.element) { done.append("closed the \(window.name) window it opened") }
            if window.hidApp, !isFront(window.pid) { unhideFresh(window.pid) }
        }
        for app in apps {
            guard let running = NSRunningApplication(processIdentifier: app.pid), !running.isTerminated else { continue }
            try? AgentDisplay.shared.restoreAll(pid: app.pid, owner: owner)
            if isFront(app.pid) || hasWindowOnUserScreen(pid: app.pid) {
                done.append("left \(app.name) running (the user is using it)")
                continue
            }
            _ = running.terminate()
            let quit = waitFor(quitTimeout) { running.isTerminated }
            done.append(quit ? "quit \(app.name) (cua opened it)" : "\(app.name) did not quit (it may be asking to save)")
        }
        return done.joined(separator: "; ")
    }

    private static func closeWindow(_ window: AXUIElement) -> Bool {
        var button: CFTypeRef?
        guard AXUIElementCopyAttributeValue(window, kAXCloseButtonAttribute as CFString, &button) == .success,
              let button, CFGetTypeID(button) == AXUIElementGetTypeID() else { return false }
        return AXUIElementPerformAction(button as! AXUIElement, kAXPressAction as CFString) == .success
    }

    private static func hasWindowOnUserScreen(pid: pid_t) -> Bool {
        let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
        let parked = Set(AgentDisplay.shared.parkedWindowIDs(pid: pid))
        let screens = WindowCaptureGeometry.activeDisplayBounds()
        return info.contains { window in
            guard (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
                  (window[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                  !parked.contains(CGWindowID((window[kCGWindowNumber as String] as? NSNumber)?.uint32Value ?? 0)),
                  let dictionary = window[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: dictionary) else { return false }
            return screens.contains { $0.intersects(bounds) }
        }
    }

    private static func role(of element: AXUIElement) -> String? {
        var value: CFTypeRef?
        AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &value)
        return value as? String
    }

    static func isMinimized(_ element: AXUIElement) -> Bool {
        var value: CFTypeRef?
        AXUIElementCopyAttributeValue(element, kAXMinimizedAttribute as CFString, &value)
        return (value as? Bool) == true
    }

    private static func firstValue<T>(within timeout: TimeInterval, _ body: () -> T?) -> T? {
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            if let value = body() { return value }
            Thread.sleep(forTimeInterval: poll)
        } while Date() < deadline
        return nil
    }

    private static func waitFor(_ timeout: TimeInterval, _ body: () -> Bool) -> Bool {
        firstValue(within: timeout) { body() ? true : nil } ?? false
    }

    private static func wait(_ semaphore: DispatchSemaphore) {
        if Thread.isMainThread {
            while semaphore.wait(timeout: .now()) == .timedOut {
                RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
            }
            return
        }
        semaphore.wait()
    }

    final class LaunchBox: @unchecked Sendable {
        var app: NSRunningApplication?
        var error: Error?
    }
}

final class ActivationWatch: @unchecked Sendable {
    static let poll: TimeInterval = 0.005
    private let matches: (pid_t) -> Bool
    private let rehide: Bool
    private let lock = NSLock()
    private var userFront: FocusGuard.FrontState?
    private var seenFront: pid_t?
    private var verdicts: [pid_t: Bool] = [:]
    private var returned: String?

    init(before: FocusGuard.FrontState?, rehide: Bool, matches: @escaping (pid_t) -> Bool) {
        self.matches = matches
        self.rehide = rehide
        userFront = before
        seenFront = before?.pid
    }

    convenience init(pid: pid_t, before: FocusGuard.FrontState?, rehide: Bool) {
        self.init(before: before, rehide: rehide) { $0 == pid }
    }

    var returnedTo: String? {
        lock.lock()
        defer { lock.unlock() }
        return returned
    }

    @discardableResult
    func check() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard let front = FocusGuard.frontProcessPID() else { return false }
        let isTarget = verdicts[front] ?? matches(front)
        verdicts[front] = isTarget
        if !isTarget {
            if front != seenFront {
                userFront = FocusGuard.currentFront() ?? userFront
                seenFront = front
            }
            return false
        }
        guard let userFront, userFront.pid != front else { return false }
        FocusGuard.restore(userFront)
        if rehide { _ = NSRunningApplication(processIdentifier: front)?.hide() }
        seenFront = userFront.pid
        returned = FocusGuard.appName(userFront.pid)
        return true
    }

    private var until = Date.distantFuture

    func start(onRevert: @escaping @Sendable () -> Void) {
        Thread.detachNewThread { [self] in
            while Date() < deadline {
                if check() { onRevert() }
                Thread.sleep(forTimeInterval: Self.poll)
            }
        }
    }

    func finish(after seconds: TimeInterval) {
        lock.lock()
        until = Date().addingTimeInterval(seconds)
        lock.unlock()
    }

    private var deadline: Date {
        lock.lock()
        defer { lock.unlock() }
        return until
    }
}
