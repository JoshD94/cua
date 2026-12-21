import AppKit
import CoreGraphics
import Foundation

func windowLooksUnoccluded(bounds: CGRect, coveringBounds: [CGRect], grid: Int = 16) -> Bool {
    guard bounds.width > 0, bounds.height > 0 else {
        return false
    }
    for row in 0..<grid {
        for column in 0..<grid {
            let point = CGPoint(
                x: bounds.minX + bounds.width * (CGFloat(column) + 0.5) / CGFloat(grid),
                y: bounds.minY + bounds.height * (CGFloat(row) + 0.5) / CGFloat(grid)
            )
            if !coveringBounds.contains(where: { $0.contains(point) }) {
                return true
            }
        }
    }
    return false
}

func appHasLazyWebAccessibility(bundleURL: URL?) -> Bool {
    guard let bundleURL else {
        return false
    }
    let frameworks = bundleURL.appendingPathComponent("Contents/Frameworks")
    let names = (try? FileManager.default.contentsOfDirectory(atPath: frameworks.path)) ?? []
    return names.contains { name in
        let lowered = name.lowercased()
        return lowered.contains("chrom") || lowered.contains("electron") || lowered.contains("cef")
    }
}

func windowIsOnscreen(_ windowID: CGWindowID) -> Bool {
    let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], windowID) as? [[String: Any]] ?? []
    return info.first?[kCGWindowIsOnscreen as String] as? Bool == true
}

enum SessionContext {
    static let defaultOwner = UUID()
    private static let key = "ocu.sessionID"

    static var current: UUID {
        Thread.current.threadDictionary[key] as? UUID ?? defaultOwner
    }

    static func withSession<T>(_ id: UUID, _ body: () throws -> T) rethrows -> T {
        let dict = Thread.current.threadDictionary
        let previous = dict[key]
        dict[key] = id
        defer {
            if let previous { dict[key] = previous } else { dict.removeObject(forKey: key) }
        }
        return try body()
    }
}

final class WindowOcclusionKeepAlive: @unchecked Sendable {
    static let shared = WindowOcclusionKeepAlive()
    static let idleRelease = InputTiming.milliseconds("OPEN_COMPUTER_USE_OCCLUSION_IDLE_RELEASE_MS", default: 30_000)

    private let lock = NSLock()
    private var pinnedOwners: [CGWindowID: Set<UUID>] = [:]
    private var lastUse: TimeInterval = 0
    private var idleTimer: DispatchSourceTimer?
    private var exitHookInstalled = false

    @discardableResult
    func keepVisible(
        windowID: CGWindowID,
        bounds: CGRect,
        owner: UUID = SessionContext.current,
        spi: any WindowOcclusionControlling = SkyLightSPI.shared,
        isOnscreen: (CGWindowID) -> Bool = windowIsOnscreen,
        covering: (CGWindowID) -> [CGRect] = coveringWindowBounds(above:),
        now: TimeInterval = TimingLog.now()
    ) -> Bool {
        guard spi.occlusionCapability.isAvailable else {
            return false
        }

        lock.lock()
        defer {
            lock.unlock()
        }

        if pinnedOwners[windowID] != nil {
            pinnedOwners[windowID]?.insert(owner)
            lastUse = now
            return true
        }
        guard isOnscreen(windowID), windowLooksUnoccluded(bounds: bounds, coveringBounds: covering(windowID)) else {
            return false
        }
        do {
            try spi.setWindowOcclusionNotificationsEnabled(false, windowID: windowID)
            pinnedOwners[windowID] = [owner]
        } catch {
            return false
        }
        lastUse = now
        installExitHookIfNeeded()
        if spi === SkyLightSPI.shared {
            startIdleTimerIfNeeded()
        }
        return true
    }

    func isPinned(windowID: CGWindowID) -> Bool {
        lock.lock()
        defer {
            lock.unlock()
        }
        return pinnedOwners[windowID] != nil
    }

    func releaseIfIdle(
        now: TimeInterval = TimingLog.now(),
        limit: TimeInterval = WindowOcclusionKeepAlive.idleRelease,
        spi: any WindowOcclusionControlling = SkyLightSPI.shared
    ) {
        lock.lock()
        let idle = limit > 0 && !pinnedOwners.isEmpty && now - lastUse > limit
        lock.unlock()
        if idle {
            releaseAll(spi: spi)
        }
    }

    func releaseAll(owner: UUID? = nil, spi: any WindowOcclusionControlling = SkyLightSPI.shared) {
        lock.lock()
        defer { lock.unlock() }
        if let owner {
            for (windowID, var owners) in pinnedOwners {
                guard owners.remove(owner) != nil else { continue }
                if owners.isEmpty {
                    _ = try? spi.setWindowOcclusionNotificationsEnabled(true, windowID: windowID)
                    pinnedOwners.removeValue(forKey: windowID)
                } else {
                    pinnedOwners[windowID] = owners
                }
            }
        } else {
            for windowID in pinnedOwners.keys {
                _ = try? spi.setWindowOcclusionNotificationsEnabled(true, windowID: windowID)
            }
            pinnedOwners.removeAll()
        }
        if pinnedOwners.isEmpty {
            idleTimer?.cancel()
            idleTimer = nil
        }
    }

    private func startIdleTimerIfNeeded() {
        guard idleTimer == nil, Self.idleRelease > 0 else {
            return
        }
        let timer = DispatchSource.makeTimerSource(queue: .global(qos: .utility))
        timer.schedule(deadline: .now() + 5, repeating: 5)
        timer.setEventHandler { [weak self] in
            self?.releaseIfIdle()
        }
        idleTimer = timer
        timer.resume()
    }

    private func installExitHookIfNeeded() {
        guard !exitHookInstalled else {
            return
        }
        exitHookInstalled = true
        atexit {
            WindowOcclusionKeepAlive.shared.releaseAll()
        }
    }

}

public func resetOpenComputerUseBackgroundWindowState() {
    resetOpenComputerUseBackgroundWindowState(owner: nil)
}

public func resetOpenComputerUseBackgroundWindowState(owner: UUID?) {
    WindowOcclusionKeepAlive.shared.releaseAll(owner: owner)
    AgentDisplay.shared.restoreAll(owner: owner, reason: "session_end")
    _ = AppLauncher.release(owner: owner)
}
