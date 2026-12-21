import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

struct SkyKeyboardTarget {
    let windowID: CGWindowID
    let pid: pid_t
}

struct SkyMenuKeyEquivalent: Equatable, Sendable {
    let character: String
    let modifiers: Int
}

func skyMenuKeyEquivalent(for parsed: ParsedKeyPress) -> SkyMenuKeyEquivalent? {
    guard parsed.modifiers.contains(where: { $0.flag == .maskCommand }),
          parsed.displayValue.count == 1
    else {
        return nil
    }

    var modifiers = 0
    for modifier in parsed.modifiers {
        switch modifier.flag {
        case .maskShift:
            modifiers |= 1
        case .maskAlternate:
            modifiers |= 2
        case .maskControl:
            modifiers |= 4
        default:
            break
        }
    }
    return SkyMenuKeyEquivalent(character: parsed.displayValue.uppercased(), modifiers: modifiers)
}

func skyMenuItemMatches(cmdChar: String?, cmdModifiers: Int?, enabled: Bool?, equivalent: SkyMenuKeyEquivalent) -> Bool {
    guard let cmdChar, enabled != false else {
        return false
    }
    return cmdChar.uppercased() == equivalent.character && (cmdModifiers ?? 0) == equivalent.modifiers
}

func skyKeyWindowMatchesTarget(
    windowInfo: [[String: Any]],
    windowID: CGWindowID,
    pid: pid_t
) -> Bool {
    windowInfo.contains { info in
        guard
            let number = info[kCGWindowNumber as String] as? NSNumber,
            number.uint32Value == windowID,
            let ownerPID = info[kCGWindowOwnerPID as String] as? NSNumber
        else {
            return false
        }

        return ownerPID.int32Value == pid
    }
}

enum SkyKeyboardDispatcher {
    private static let dispatchLock = NSLock()
    static let keyWindowFallbackSettleDefaultMilliseconds = 10.0
    static let releaseSettleDefaultMilliseconds = 10.0
    static let keyWindowFallbackSettle = InputTiming.milliseconds(
        "OPEN_COMPUTER_USE_SKY_KEY_SETTLE_MS",
        default: keyWindowFallbackSettleDefaultMilliseconds
    )
    static let releaseSettle = InputTiming.milliseconds(
        "OPEN_COMPUTER_USE_SKY_KEY_RELEASE_MS",
        default: releaseSettleDefaultMilliseconds
    )

    static func typeText(
        target: SkyKeyboardTarget,
        text: String,
        spi: SkyLightSPI = .shared
    ) throws {
        try deliver(to: target, spi: spi) {
            try InputSimulation.typeText(text, pid: target.pid)
        }
    }

    static func pressKey(
        target: SkyKeyboardTarget,
        key: String,
        spi: SkyLightSPI = .shared
    ) throws {
        let parsed = try KeyPressParser.parse(key)
        try deliver(to: target, spi: spi) {
            if let equivalent = skyMenuKeyEquivalent(for: parsed),
               let item = menuItem(matching: equivalent, pid: target.pid) {
                try requireUsableComputerUseSession()
                let result = AXUIElementPerformAction(item, kAXPressAction as CFString)
                guard result == .success else {
                    throw ComputerUseError.message(
                        "sky_key could not press the menu item for '\(key)' (AXError \(result.rawValue))"
                    )
                }
                Thread.sleep(forTimeInterval: 0.1)
                return
            }

            try InputSimulation.pressKey(key, pid: target.pid)
        }
    }

    private static func deliver(
        to target: SkyKeyboardTarget,
        spi: SkyLightSPI,
        _ body: () throws -> Void
    ) throws {
        try requireUsableComputerUseSession()
        guard spi.capability.isAvailable else {
            throw ComputerUseError.message(
                "key_method 'sky_key' is unavailable: \(spi.capability.unavailableReason)"
            )
        }

        dispatchLock.lock()
        defer {
            dispatchLock.unlock()
        }

        try validate(target: target)

        if NSWorkspace.shared.frontmostApplication?.processIdentifier == target.pid {
            try body()
            return
        }

        let start = TimingLog.now()
        let focusContext = try spi.beginSyntheticTargetFocus(
            targetPID: target.pid,
            targetWindowID: target.windowID
        )
        do {
            try spi.makeSyntheticTargetWindowKey(focusContext)
            TimingLog.log("sky_key.activate", since: start)
            let keyStart = TimingLog.now()
            waitForKeyWindow(target, spi: spi)
            TimingLog.log("sky_key.key_window", since: keyStart)
            let deliverStart = TimingLog.now()
            try body()
            TimingLog.log("sky_key.deliver", since: deliverStart)
            if releaseSettle > 0 {
                Thread.sleep(forTimeInterval: releaseSettle)
            }
        } catch {
            try? spi.endSyntheticTargetFocus(focusContext)
            throw error
        }
        try spi.endSyntheticTargetFocus(focusContext)
        TimingLog.log("sky_key.total", since: start)
    }

    private static func waitForKeyWindow(_ target: SkyKeyboardTarget, spi: SkyLightSPI) {
        if keyWindowFallbackSettle > 0 {
            Thread.sleep(forTimeInterval: keyWindowFallbackSettle)
        }
    }

    private static func validate(target: SkyKeyboardTarget) throws {
        if NSRunningApplication(processIdentifier: target.pid)?.isHidden == true {
            throw ComputerUseError.stateUnavailable(
                "sky_key target app is hidden. Unhide it first; sky_key does not change window visibility."
            )
        }

        let windowInfo = CGWindowListCopyWindowInfo(
            [.optionAll],
            kCGNullWindowID
        ) as? [[String: Any]] ?? []
        guard skyKeyWindowMatchesTarget(
            windowInfo: windowInfo,
            windowID: target.windowID,
            pid: target.pid
        ) else {
            throw ComputerUseError.stateUnavailable(
                "sky_key target window no longer exists or is no longer owned by the target app. Run get_app_state again."
            )
        }
    }

    // MARK: - Menu-bar key equivalents

    private static func menuItem(matching equivalent: SkyMenuKeyEquivalent, pid: pid_t) -> AXUIElement? {
        let application = AXUIElementCreateApplication(pid)
        guard let menuBar = copyValue(application, kAXMenuBarAttribute) else {
            return nil
        }
        return firstMenuItem(in: menuBar as! AXUIElement, matching: equivalent, depth: 0)
    }

    private static func firstMenuItem(in element: AXUIElement, matching equivalent: SkyMenuKeyEquivalent, depth: Int) -> AXUIElement? {
        guard depth < 6 else {
            return nil
        }

        for child in copyValue(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
            let role = copyValue(child, kAXRoleAttribute) as? String
            if role == kAXMenuItemRole as String,
               skyMenuItemMatches(
                   cmdChar: copyValue(child, "AXMenuItemCmdChar") as? String,
                   cmdModifiers: (copyValue(child, "AXMenuItemCmdModifiers") as? NSNumber)?.intValue,
                   enabled: (copyValue(child, kAXEnabledAttribute) as? NSNumber)?.boolValue,
                   equivalent: equivalent
               ) {
                return child
            }

            if let nested = firstMenuItem(in: child, matching: equivalent, depth: depth + 1) {
                return nested
            }
        }

        return nil
    }

    private static func copyValue(_ element: AXUIElement, _ attribute: String) -> CFTypeRef? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else {
            return nil
        }
        return value
    }
}
