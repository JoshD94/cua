import AppKit
import CoreGraphics
import Foundation

struct SkyClickTarget {
    let screenPoint: CGPoint
    let windowPoint: CGPoint
    let windowBounds: CGRect
    let windowID: CGWindowID
    let pid: pid_t
}

enum SkyClickEventKind: Equatable, Sendable {
    case moved
    case down(MouseButtonKind)
    case up(MouseButtonKind)
    case dragged(MouseButtonKind)

    var cgEventType: CGEventType {
        switch self {
        case .moved:
            return .mouseMoved
        case let .down(button):
            return button.downEvent
        case let .up(button):
            return button.upEvent
        case let .dragged(button):
            return button.draggedEvent
        }
    }

    var button: MouseButtonKind {
        switch self {
        case .moved:
            return .left
        case let .down(button), let .up(button), let .dragged(button):
            return button
        }
    }
}

enum SkyClickPointKind: Equatable, Sendable {
    case target
    case primer
}

struct SkyClickEventStep: Equatable, Sendable {
    let kind: SkyClickEventKind
    let pointKind: SkyClickPointKind
    let clickState: Int64
    let phase: Int64
    let delayAfter: TimeInterval
}

func skyClickEventRecipe(clickCount: Int) throws -> [SkyClickEventStep] {
    try skyClickEventRecipe(button: .left, clickCount: clickCount)
}

func skyClickEventRecipe(button: MouseButtonKind, clickCount: Int) throws -> [SkyClickEventStep] {
    guard (1...3).contains(clickCount) else {
        throw ComputerUseError.message(
            "click_method 'sky_click' supports click_count 1 to 3"
        )
    }

    var steps = [
        SkyClickEventStep(kind: .moved, pointKind: .target, clickState: 0, phase: 2, delayAfter: 0.015),
        SkyClickEventStep(kind: .down(.left), pointKind: .primer, clickState: 1, phase: 1, delayAfter: 0.001),
        SkyClickEventStep(kind: .up(.left), pointKind: .primer, clickState: 1, phase: 2, delayAfter: 0.100),
    ]

    for pairIndex in 1...clickCount {
        steps.append(
            SkyClickEventStep(
                kind: .down(button),
                pointKind: .target,
                clickState: Int64(pairIndex),
                phase: 3,
                delayAfter: 0.001
            )
        )
        steps.append(
            SkyClickEventStep(
                kind: .up(button),
                pointKind: .target,
                clickState: Int64(pairIndex),
                phase: 3,
                delayAfter: pairIndex < clickCount ? 0.080 : 0
            )
        )
    }

    return steps
}

func skyClickWindowMatchesTarget(
    windowInfo: [[String: Any]],
    windowID: CGWindowID,
    pid: pid_t
) -> Bool {
    skyKeyWindowMatchesTarget(windowInfo: windowInfo, windowID: windowID, pid: pid)
}

enum SkyClickDispatcher {
    private static let primerScreenPoint = CGPoint(x: -1, y: -1)
    private static let primerWindowPoint = CGPoint(x: -1, y: -1)
    private static let dispatchLock = NSLock()

    private enum EventField {
        static let gesturePhase: UInt32 = 0
        static let clickState: UInt32 = 1
        static let buttonNumber: UInt32 = 3
        static let subtype: UInt32 = 7
        static let targetPID: UInt32 = 40
        static let windowNumber: UInt32 = 51
        static let clickGroupID: UInt32 = 58
        static let windowUnderPointer: UInt32 = 91
        static let handlingWindowUnderPointer: UInt32 = 92
    }

    static func click(
        target: SkyClickTarget,
        button: MouseButtonKind = .left,
        clickCount: Int,
        spi: SkyLightSPI = .shared
    ) throws {
        try withLockedFocus(target: target, spi: spi, logLabel: "sky_click.total") { source in
            let recipe = try skyClickEventRecipe(button: button, clickCount: clickCount)
            let clickGroupID = Int64(DispatchTime.now().uptimeNanoseconds % 1_000_000_000)

            for step in recipe {
                try requireUsableComputerUseSession()
                let screenPoint = step.pointKind == .target ? target.screenPoint : primerScreenPoint
                let windowPoint = step.pointKind == .target ? target.windowPoint : primerWindowPoint
                guard let event = CGEvent(
                    mouseEventSource: source,
                    mouseType: step.kind.cgEventType,
                    mouseCursorPosition: screenPoint,
                    mouseButton: step.kind.button.cgButton
                ) else {
                    throw ComputerUseError.message(
                        "Failed to create sky_click mouse event \(step.kind.cgEventType.rawValue)."
                    )
                }

                try stamp(
                    event,
                    target: target,
                    windowPoint: windowPoint,
                    button: step.kind.button,
                    clickState: step.clickState,
                    phase: step.phase,
                    clickGroupID: clickGroupID,
                    spi: spi
                )

                try spi.postToPid(event, pid: target.pid)
                event.postToPid(target.pid)

                let delay = step.delayAfter * InputTiming.skyClickDelayScale
                if delay > 0 {
                    Thread.sleep(forTimeInterval: delay)
                }
            }
        }
    }

    static func hover(
        target: SkyClickTarget,
        spi: SkyLightSPI = .shared
    ) throws {
        try requireUsableComputerUseSession()
        guard spi.capability.isAvailable else {
            throw ComputerUseError.message(
                "sky_hover is unavailable: \(spi.capability.unavailableReason)"
            )
        }

        dispatchLock.lock()
        let start = TimingLog.now()
        defer {
            TimingLog.log("sky_hover.total", since: start)
            dispatchLock.unlock()
        }

        try validate(target: target)
        guard let source = CGEventSource(stateID: .hidSystemState) else {
            throw ComputerUseError.message("Failed to create SkyLight HID event source.")
        }
        guard let event = CGEvent(
            mouseEventSource: source,
            mouseType: .mouseMoved,
            mouseCursorPosition: target.screenPoint,
            mouseButton: .left
        ) else {
            throw ComputerUseError.message("Failed to create sky_hover mouse event.")
        }
        let clickGroupID = Int64(DispatchTime.now().uptimeNanoseconds % 1_000_000_000)
        try stamp(
            event,
            target: target,
            windowPoint: target.windowPoint,
            button: .left,
            clickState: 0,
            phase: 2,
            clickGroupID: clickGroupID,
            spi: spi
        )
        try spi.postToPid(event, pid: target.pid)
        event.postToPid(target.pid)
    }

    static func drag(
        from startTarget: SkyClickTarget,
        to endTarget: SkyClickTarget,
        button: MouseButtonKind = .left,
        steps: Int = 12,
        spi: SkyLightSPI = .shared
    ) throws {
        guard startTarget.windowID == endTarget.windowID, startTarget.pid == endTarget.pid else {
            throw ComputerUseError.message("sky_drag start and end points must belong to the same window")
        }
        try validate(target: endTarget)

        try withLockedFocus(target: startTarget, spi: spi, logLabel: "sky_drag.total") { source in
            let clickGroupID = Int64(DispatchTime.now().uptimeNanoseconds % 1_000_000_000)
            let clampedSteps = min(max(steps, 4), 40)
            let stepDelay = 0.012 * InputTiming.skyClickDelayScale

            func send(_ kind: SkyClickEventKind, screen: CGPoint, window: CGPoint, clickState: Int64, phase: Int64, delta: CGSize? = nil) throws {
                try requireUsableComputerUseSession()
                guard let event = CGEvent(
                    mouseEventSource: source,
                    mouseType: kind.cgEventType,
                    mouseCursorPosition: screen,
                    mouseButton: kind.button.cgButton
                ) else {
                    throw ComputerUseError.message("Failed to create sky_drag mouse event \(kind.cgEventType.rawValue).")
                }
                if let delta {
                    let dx = Int64(delta.width.rounded())
                    let dy = Int64(delta.height.rounded())
                    event.setIntegerValueField(.mouseEventDeltaX, value: dx)
                    event.setIntegerValueField(.mouseEventDeltaY, value: dy)
                    event.setDoubleValueField(.mouseEventDeltaX, value: Double(dx))
                    event.setDoubleValueField(.mouseEventDeltaY, value: Double(dy))
                }
                try stamp(
                    event,
                    target: startTarget,
                    windowPoint: window,
                    button: kind.button,
                    clickState: clickState,
                    phase: phase,
                    clickGroupID: clickGroupID,
                    spi: spi
                )
                try spi.postToPid(event, pid: startTarget.pid)
                event.postToPid(startTarget.pid)
            }

            try send(.moved, screen: startTarget.screenPoint, window: startTarget.windowPoint, clickState: 0, phase: 2)
            let primerDelay = 0.015 * InputTiming.skyClickDelayScale
            if primerDelay > 0 { Thread.sleep(forTimeInterval: primerDelay) }
            try send(.down(.left), screen: primerScreenPoint, window: primerWindowPoint, clickState: 1, phase: 1)
            try send(.up(.left), screen: primerScreenPoint, window: primerWindowPoint, clickState: 1, phase: 2)
            let primeSettle = 0.060 * InputTiming.skyClickDelayScale
            if primeSettle > 0 { Thread.sleep(forTimeInterval: primeSettle) }

            try send(.down(button), screen: startTarget.screenPoint, window: startTarget.windowPoint, clickState: 1, phase: 3)
            if stepDelay > 0 { Thread.sleep(forTimeInterval: stepDelay) }

            var prevScreen = startTarget.screenPoint
            for index in 1...clampedSteps {
                let t = CGFloat(index) / CGFloat(clampedSteps)
                let screen = CGPoint(
                    x: startTarget.screenPoint.x + (endTarget.screenPoint.x - startTarget.screenPoint.x) * t,
                    y: startTarget.screenPoint.y + (endTarget.screenPoint.y - startTarget.screenPoint.y) * t
                )
                let window = CGPoint(
                    x: startTarget.windowPoint.x + (endTarget.windowPoint.x - startTarget.windowPoint.x) * t,
                    y: startTarget.windowPoint.y + (endTarget.windowPoint.y - startTarget.windowPoint.y) * t
                )
                let delta = CGSize(width: screen.x - prevScreen.x, height: screen.y - prevScreen.y)
                try send(.dragged(button), screen: screen, window: window, clickState: 1, phase: 3, delta: delta)
                prevScreen = screen
                if stepDelay > 0 { Thread.sleep(forTimeInterval: stepDelay) }
            }

            try send(.up(button), screen: endTarget.screenPoint, window: endTarget.windowPoint, clickState: 1, phase: 3)
        }
    }

    static func scroll(
        target: SkyClickTarget,
        direction: String,
        pages: Double,
        spi: SkyLightSPI = .shared
    ) throws {
        try requireUsableComputerUseSession()
        guard spi.capability.isAvailable else {
            throw ComputerUseError.message(
                "sky_scroll is unavailable: \(spi.capability.unavailableReason)"
            )
        }

        dispatchLock.lock()
        let start = TimingLog.now()
        defer {
            TimingLog.log("sky_scroll.total", since: start)
            dispatchLock.unlock()
        }

        try validate(target: target)
        guard let source = CGEventSource(stateID: .hidSystemState) else {
            throw ComputerUseError.message("Failed to create SkyLight HID event source.")
        }
        guard let event = CGEvent(
            scrollWheelEvent2Source: source,
            units: .line,
            wheelCount: 2,
            wheel1: InputSimulation.wheel1(direction: direction, pages: pages),
            wheel2: InputSimulation.wheel2(direction: direction, pages: pages),
            wheel3: 0
        ) else {
            throw ComputerUseError.message("Failed to create sky_scroll wheel event.")
        }

        event.location = target.screenPoint
        let windowID = Int64(target.windowID)
        try spi.setIntegerField(event, field: EventField.targetPID, value: Int64(target.pid))
        try spi.setIntegerField(event, field: EventField.windowNumber, value: windowID)
        try spi.setIntegerField(event, field: EventField.windowUnderPointer, value: windowID)
        try spi.setIntegerField(event, field: EventField.handlingWindowUnderPointer, value: windowID)
        try spi.setWindowLocation(event, point: target.windowPoint)
        try spi.postToPid(event, pid: target.pid)
        event.postToPid(target.pid)
        let settle = 0.040 * InputTiming.skyClickDelayScale
        if settle > 0 {
            Thread.sleep(forTimeInterval: settle)
        }
    }

    private static func withLockedFocus(
        target: SkyClickTarget,
        spi: SkyLightSPI,
        logLabel: String,
        body: (CGEventSource) throws -> Void
    ) throws {
        try requireUsableComputerUseSession()
        guard spi.capability.isAvailable else {
            throw ComputerUseError.message(
                "click_method 'sky_click' is unavailable: \(spi.capability.unavailableReason)"
            )
        }

        dispatchLock.lock()
        let start = TimingLog.now()
        defer {
            TimingLog.log(logLabel, since: start)
            dispatchLock.unlock()
        }

        try validate(target: target)
        guard let source = CGEventSource(stateID: .hidSystemState) else {
            throw ComputerUseError.message("Failed to create SkyLight HID event source.")
        }

        let frontmostPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let focusContext: SkyLightSyntheticFocusContext?
        if frontmostPID == target.pid {
            focusContext = nil
        } else {
            focusContext = try spi.beginSyntheticTargetFocus(
                targetPID: target.pid,
                targetWindowID: target.windowID
            )
        }

        do {
            try body(source)
        } catch {
            if let focusContext {
                try? spi.endSyntheticTargetFocus(focusContext)
            }
            throw error
        }

        if let focusContext {
            let rendererSettle = 0.100 * InputTiming.skyClickDelayScale
            if rendererSettle > 0 {
                Thread.sleep(forTimeInterval: rendererSettle)
            }
            try spi.endSyntheticTargetFocus(focusContext)
        }
    }

    private static func validate(target: SkyClickTarget) throws {
        guard
            target.screenPoint.x.isFinite,
            target.screenPoint.y.isFinite,
            target.windowPoint.x.isFinite,
            target.windowPoint.y.isFinite,
            target.windowBounds.width > 0,
            target.windowBounds.height > 0
        else {
            throw ComputerUseError.message("sky_click requires finite target coordinates and window bounds")
        }

        let localBounds = CGRect(origin: .zero, size: target.windowBounds.size)
        guard localBounds.contains(target.windowPoint) else {
            throw ComputerUseError.message("sky_click target is outside the snapshot window bounds")
        }

        if NSRunningApplication(processIdentifier: target.pid)?.isHidden == true {
            throw ComputerUseError.stateUnavailable(
                "sky_click target app is hidden. Unhide it first; sky_click does not change window visibility."
            )
        }
        let windowInfo = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
        guard skyClickWindowMatchesTarget(
            windowInfo: windowInfo,
            windowID: target.windowID,
            pid: target.pid
        ) else {
            throw ComputerUseError.stateUnavailable(
                "sky_click target window no longer exists or is no longer owned by the target app. Run get_app_state again."
            )
        }
    }

    private static func stamp(
        _ event: CGEvent,
        target: SkyClickTarget,
        windowPoint: CGPoint,
        button: MouseButtonKind,
        clickState: Int64,
        phase: Int64,
        clickGroupID: Int64,
        spi: SkyLightSPI
    ) throws {
        let windowID = Int64(target.windowID)
        try spi.setIntegerField(event, field: EventField.gesturePhase, value: phase)
        try spi.setIntegerField(event, field: EventField.clickState, value: clickState)
        try spi.setIntegerField(event, field: EventField.buttonNumber, value: button.buttonNumber)
        try spi.setIntegerField(event, field: EventField.subtype, value: 3)
        try spi.setIntegerField(event, field: EventField.targetPID, value: Int64(target.pid))
        try spi.setIntegerField(event, field: EventField.windowNumber, value: windowID)
        try spi.setIntegerField(event, field: EventField.clickGroupID, value: clickGroupID)
        try spi.setIntegerField(event, field: EventField.windowUnderPointer, value: windowID)
        try spi.setIntegerField(event, field: EventField.handlingWindowUnderPointer, value: windowID)
        try spi.setWindowLocation(event, point: windowPoint)
    }
}
