import AppKit
import ApplicationServices
import Foundation
import ImageIO

public enum ClickMethod: String, CaseIterable, Sendable {
    case auto
    case accessibility
    case appPost = "app_post"
    case skyClick = "sky_click"
    case global
}

func clickActionSnapshotRecoveryPolicy(for method: ClickMethod) -> SnapshotRecoveryPolicy {
    method == .skyClick ? .readOnly : .allowActivation
}

func parseClickMethod(_ rawValue: String?) throws -> ClickMethod {
    let normalized = rawValue?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased() ?? ClickMethod.auto.rawValue

    guard let method = ClickMethod(rawValue: normalized) else {
        let expected = ClickMethod.allCases.map(\.rawValue).joined(separator: ", ")
        throw ComputerUseError.message(
            "Invalid click_method '\(rawValue ?? "")'. Expected one of: \(expected)"
        )
    }

    return method
}

func validateClickMethod(
    _ method: ClickMethod,
    hasElementIndex: Bool,
    environment: [String: String]
) throws {
    if method == .accessibility, !hasElementIndex {
        throw ComputerUseError.message("click_method 'accessibility' requires element_index")
    }

    if method == .global, !globalPointerFallbacksEnabled(environment: environment) {
        throw ComputerUseError.message(
            "click_method 'global' requires OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS=1 because it may move the system pointer and change foreground focus"
        )
    }
}

public enum KeyMethod: String, CaseIterable, Sendable {
    case auto
    case skyKey = "sky_key"
}

func keyActionSnapshotRecoveryPolicy(for method: KeyMethod) -> SnapshotRecoveryPolicy {
    method == .skyKey ? .readOnly : .allowActivation
}

func parseKeyMethod(_ rawValue: String?) throws -> KeyMethod {
    let normalized = rawValue?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased() ?? KeyMethod.auto.rawValue

    guard let method = KeyMethod(rawValue: normalized) else {
        let expected = KeyMethod.allCases.map(\.rawValue).joined(separator: ", ")
        throw ComputerUseError.message(
            "Invalid key_method '\(rawValue ?? "")'. Expected one of: \(expected)"
        )
    }

    return method
}

func validateSkyClickArguments(
    method: ClickMethod,
    mouseButton: String,
    clickCount: Int
) throws {
    guard method == .skyClick else {
        return
    }

    let normalizedButton = mouseButton.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard MouseButtonKind(rawValue: normalizedButton) != nil else {
        throw ComputerUseError.message(
            "click_method 'sky_click' requires mouse_button left, right, or middle"
        )
    }

    guard (1...3).contains(clickCount) else {
        throw ComputerUseError.message(
            "click_method 'sky_click' supports click_count 1 to 3"
        )
    }
}

func mapCoordinateToWindowPoint(
    x: Double,
    y: Double,
    imageWidth: Double?,
    imageHeight: Double?,
    normalized: Bool,
    windowBounds: CGRect
) throws -> CGPoint {
    guard x.isFinite, y.isFinite else {
        throw ComputerUseError.invalidArguments("Coordinates must be finite numbers")
    }
    guard windowBounds.width > 0, windowBounds.height > 0 else {
        throw ComputerUseError.stateUnavailable("Target window has empty bounds")
    }
    let scaleWidth: Double
    let scaleHeight: Double
    if normalized {
        scaleWidth = 1000
        scaleHeight = 1000
    } else if let imageWidth, let imageHeight, imageWidth > 0, imageHeight > 0 {
        scaleWidth = imageWidth
        scaleHeight = imageHeight
    } else {
        scaleWidth = Double(windowBounds.width)
        scaleHeight = Double(windowBounds.height)
    }
    let maxX = max(0, Double(windowBounds.width) - 1)
    let maxY = max(0, Double(windowBounds.height) - 1)
    let mappedX = min(max(0, x / scaleWidth * Double(windowBounds.width)), maxX)
    let mappedY = min(max(0, y / scaleHeight * Double(windowBounds.height)), maxY)
    return CGPoint(x: mappedX, y: mappedY)
}

func inputFallbackDebugEnabled(environment: [String: String]) -> Bool {
    guard let rawValue = environment["OPEN_COMPUTER_USE_DEBUG_INPUT_FALLBACKS"]?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
    else {
        return false
    }

    return ["1", "true", "yes", "on"].contains(rawValue)
}

func globalPointerFallbacksEnabled(environment: [String: String]) -> Bool {
    guard let rawValue = environment["OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS"]?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
    else {
        return false
    }

    return ["1", "true", "yes", "on"].contains(rawValue)
}

enum DragDeliveryPath: String, CaseIterable {
    case skyDrag = "sky_drag"
    case appPost = "app_post"
    case global
}

func dragDeliveryPath(environment: [String: String], skyLightAvailable: Bool = true) -> DragDeliveryPath {
    if globalPointerFallbacksEnabled(environment: environment) {
        return .global
    }
    return skyLightAvailable ? .skyDrag : .appPost
}

func dragDeliveryNote(for path: DragDeliveryPath) -> String {
    switch path {
    case .skyDrag:
        return "Drag delivered via sky_drag (SkyLight background window path; no focus or pointer change)."
    case .appPost:
        return "Drag delivered via app_post: mouse events were posted directly to the target process and the system pointer did not move. This path cannot drive window-server drag sessions such as window moves, text selection, or Finder drag-and-drop. If the drag had no effect, set OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS=1 in the server process environment to use the global pointer path, which may move the real pointer and change foreground focus."
    case .global:
        return "Drag delivered via global pointer path: OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS is enabled, so the real pointer may have moved and foreground focus may have changed."
    }
}

func appendingDragDeliveryNote(to result: ToolCallResult, path: DragDeliveryPath) -> ToolCallResult {
    var content = result.content
    let insertIndex = content.firstIndex { $0.dictionary["type"] as? String == "image" } ?? content.endIndex
    content.insert(.text(dragDeliveryNote(for: path)), at: insertIndex)
    return ToolCallResult(content: content, isError: result.isError)
}

func appendingResultNote(_ note: String, to result: ToolCallResult) -> ToolCallResult {
    var content = result.content
    let insertIndex = content.firstIndex { $0.dictionary["type"] as? String == "image" } ?? content.endIndex
    content.insert(.text(note), at: insertIndex)
    return ToolCallResult(content: content, isError: result.isError)
}

let clickFocusDeliveredUnverifiedNote = "Click delivered a focus request to the text field, but the app did not "
    + "confirm the focus within 300 ms. Run get_app_state before typing."
let clickRowSelectionDeliveredUnverifiedNote = "Click delivered a row selection, but the app did not confirm it "
    + "within 400 ms. Run get_app_state to verify the selection."

enum AccessibilityWriteOutcome: Equatable {
    case verified
    case delivered
    case notApplied
}

enum AccessibilityWriteDelivery: Equatable {
    case delivered
    case notApplied
}

func accessibilityWriteProvesNothingApplied(_ error: AXError) -> Bool {
    switch error {
    case .attributeUnsupported, .actionUnsupported, .illegalArgument, .noValue, .notImplemented, .invalidUIElement:
        return true
    default:
        return false
    }
}

func clickShouldSelectContainingRow(role: String?, actions: [String]) -> Bool {
    if role == kAXRowRole as String || role == kAXCellRole as String {
        return true
    }
    return !actions.contains { $0.caseInsensitiveCompare(kAXPressAction as String) == .orderedSame }
}

func selectTextErrorMessage(_ error: TextSelectionResolverError, elementIndex: String) -> String {
    switch error {
    case .emptyText:
        return "select_text requires non-empty text"
    case .notFound:
        return "select_text could not find the requested text in element \(elementIndex); pass text exactly as it appears in the accessibility tree"
    case .ambiguous(let occurrenceCount):
        return "select_text found \(occurrenceCount) matches in element \(elementIndex); provide prefix or suffix to disambiguate the target"
    }
}

func selectTextUnreadableValueErrorMessage(elementIndex: String) -> String {
    return "element \(elementIndex) has no readable accessibility text value, so select_text cannot locate the requested text"
}

func screenshotPixelScale(
    screenshotPixelSize: CGSize?,
    windowBounds: CGRect?
) -> CGSize {
    guard
        let screenshotPixelSize,
        let windowBounds,
        windowBounds.width > 0,
        windowBounds.height > 0,
        screenshotPixelSize.width > 0,
        screenshotPixelSize.height > 0
    else {
        return CGSize(width: 1, height: 1)
    }

    return CGSize(
        width: screenshotPixelSize.width / windowBounds.width,
        height: screenshotPixelSize.height / windowBounds.height
    )
}

func screenshotPixelToWindowPoint(
    _ point: CGPoint,
    screenshotPixelSize: CGSize?,
    windowBounds: CGRect?
) -> CGPoint {
    let scale = screenshotPixelScale(
        screenshotPixelSize: screenshotPixelSize,
        windowBounds: windowBounds
    )
    return CGPoint(
        x: point.x / scale.width,
        y: point.y / scale.height
    )
}

func typedTextLanded(_ text: String, before: String, after: String) -> Bool {
    func normalized(_ value: String) -> String {
        value.replacingOccurrences(of: "\u{00A0}", with: " ")
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .replacingOccurrences(of: "\u{2029}", with: "\n")
    }
    let typed = normalized(text), now = normalized(after)
    guard !typed.isEmpty else { return true }
    if now.contains(typed) { return true }
    let lines = typed.split(separator: "\n").map(String.init).filter { !$0.isEmpty }
    return !lines.isEmpty && lines.allSatisfy { now.contains($0) } && now.count > normalized(before).count
}

func typedTextReplacement(value: String, selection: CFRange, text: String) -> (value: String, caret: Int)? {
    let units = Array(value.utf16)
    guard selection.location >= 0, selection.location <= units.count,
          selection.length >= 0, selection.length <= units.count - selection.location
    else { return nil }
    let end = selection.location + selection.length
    func splitsSurrogate(_ offset: Int) -> Bool {
        offset > 0 && offset < units.count
            && (0xD800...0xDBFF).contains(units[offset - 1]) && (0xDC00...0xDFFF).contains(units[offset])
    }
    guard !splitsSurrogate(selection.location), !splitsSurrogate(end) else { return nil }
    let range = NSRange(location: selection.location, length: selection.length)
    return ((value as NSString).replacingCharacters(in: range, with: text), selection.location + text.utf16.count)
}

let nonSettableSetValueErrorMessage = "Cannot set a value for an element that is not settable"

func setValueAttributeIsSettable(result: AXError, settable: Bool, attribute: String) throws -> Bool {
    guard result == .success else {
        throw ComputerUseError.message("AXUIElementIsAttributeSettable(\(attribute)) failed with \(result.rawValue)")
    }

    return settable
}

func invalidSecondaryActionErrorMessage(action: String, elementIndex: Int) -> String {
    "\(action) is not a valid secondary action for \(elementIndex)"
}

func localClickActionPoints(frame: CGRect, isSyntheticText: Bool) -> [CGPoint] {
    let center = CGPoint(x: frame.midX, y: frame.midY)
    let leading = CGPoint(
        x: frame.minX + min(max(frame.width * 0.3, 20), max(frame.width - 4, 20)),
        y: frame.midY
    )

    if isSyntheticText {
        return [leading]
    }

    if abs(leading.x - center.x) < 1 {
        return [center]
    }

    return [center, leading]
}

func isLikelySyntheticSideActionCandidate(
    parentFrame: CGRect?,
    candidateFrame: CGRect?,
    hasPrimaryAction: Bool,
    labels: [String]
) -> Bool {
    let hasSideActionLabel = labels.contains { label in
        let normalized = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !normalized.isEmpty else {
            return false
        }

        if normalized == "完成" || normalized == "done" || normalized == "complete" || normalized == "archive" {
            return true
        }

        if normalized.count <= 24 {
            if normalized.contains("完成") {
                return true
            }

            if normalized.contains("mark") && (normalized.contains("done") || normalized.contains("complete")) {
                return true
            }
        }

        return false
    }

    guard let parentFrame, let candidateFrame else {
        return false
    }

    let trailingBandWidth = min(max(parentFrame.width * 0.22, 56), 140)
    let isTrailing = candidateFrame.midX >= parentFrame.maxX - trailingBandWidth
    let compactWidth = candidateFrame.width <= max(88, parentFrame.width * 0.18)
    let compactHeight = candidateFrame.height <= max(44, parentFrame.height * 1.2)
    let isCompact = compactWidth && compactHeight

    if hasSideActionLabel && hasPrimaryAction && isCompact {
        return true
    }

    return isTrailing && isCompact && (hasPrimaryAction || hasSideActionLabel)
}

func shouldScanDescendantsOfHitRecord(originalFrame: CGRect?, hitFrame: CGRect?) -> Bool {
    guard let originalFrame, let hitFrame else {
        return true
    }

    let originalArea = max(originalFrame.width * originalFrame.height, 1)
    let hitArea = hitFrame.width * hitFrame.height
    if hitArea > max(originalArea * 12, 20_000) {
        return false
    }

    if hitFrame.height > max(originalFrame.height * 4, 96),
       hitFrame.width > max(originalFrame.width * 2, 240)
    {
        return false
    }

    return true
}

func isDescendantClickCandidateAtTarget(candidateFrame: CGRect?, clickPoint: CGPoint?, targetFrame: CGRect?) -> Bool {
    guard let candidateFrame, !candidateFrame.isEmpty, !candidateFrame.isInfinite,
          candidateFrame.minX.isFinite, candidateFrame.minY.isFinite,
          candidateFrame.width.isFinite, candidateFrame.height.isFinite else {
        return false
    }

    if let clickPoint {
        return candidateFrame.contains(clickPoint)
    }

    return targetFrame.map(candidateFrame.intersects) ?? false
}

func isLikelyContainingRowActionFrame(
    targetFrame: CGRect,
    candidateFrame: CGRect?,
    hasPrimaryAction: Bool
) -> Bool {
    let targetCenter = CGPoint(x: targetFrame.midX, y: targetFrame.midY)
    guard
        hasPrimaryAction,
        let candidateFrame,
        candidateFrame.insetBy(dx: -2, dy: -2).contains(targetCenter),
        candidateFrame.width >= targetFrame.width,
        candidateFrame.height >= targetFrame.height,
        candidateFrame.height <= max(targetFrame.height + 32, targetFrame.height * 2)
    else {
        return false
    }

    return true
}

func clickActionRan(_ result: AXError, action: String) throws -> Bool {
    switch result {
    case .success:
        return true
    case .attributeUnsupported where action.caseInsensitiveCompare("AXOpen") == .orderedSame:
        return true
    case .actionUnsupported, .illegalArgument, .notImplemented, .invalidUIElement:
        return false
    case .failure, .cannotComplete, .attributeUnsupported, .noValue:
        throw ComputerUseError.message(clickMayHaveActedMessage(what: action, result: result))
    default:
        throw ComputerUseError.message("AXUIElementPerformAction(\(action)) failed with \(result.rawValue)")
    }
}

func clickAttributeWasSet(_ result: AXError, attribute: String) throws -> Bool {
    switch result {
    case .success:
        return true
    case .attributeUnsupported, .actionUnsupported, .illegalArgument, .noValue, .notImplemented, .invalidUIElement:
        return false
    case .failure, .cannotComplete:
        throw ComputerUseError.message(clickMayHaveActedMessage(what: "setting \(attribute)", result: result))
    default:
        throw ComputerUseError.message("AXUIElementSetAttributeValue(\(attribute)) failed with \(result.rawValue)")
    }
}

func clickMayHaveActedMessage(what: String, result: AXError) -> String {
    let answer = result == .cannotComplete ? "the app did not answer in time" : "the app answered AXError \(result.rawValue)"
    return "click: \(what) went out and \(answer); it may have acted, so no other click method was tried. Read the app state before retrying; a repeat could act twice."
}

func performClickActionSequence(action: String, repeatCount: Int,
                                send: () throws -> AXError,
                                pause: () -> Void = { Thread.sleep(forTimeInterval: 0.05) }) throws -> Bool {
    let attempts = max(repeatCount, 1)
    for index in 0..<attempts {
        let result = try send()
        guard try clickActionRan(result, action: action) else {
            guard index == 0 else {
                throw ComputerUseError.message("click: \(action) \(index + 1) of \(attempts) was refused after \(index) went out; no other click method was tried. Read the app state before retrying.")
            }
            return false
        }
        if result != .success { return true }
        if index < attempts - 1 {
            pause()
        }
    }

    return true
}

func disabledControlRefusal(enabled: Bool?, role: String?, elementIndex: String) -> String? {
    guard enabled == false, role != kAXMenuItemRole as String, role != kAXMenuBarItemRole as String else {
        return nil
    }
    return "element \(elementIndex) is disabled, so nothing was sent. Wait for it to be enabled, or act on another element."
}

func canUseActivationOnlyClickFallback(role: String?) -> Bool {
    guard let role else {
        return false
    }

    return isSnapshotRootRole(role)
}

func canUseKeyboardTextFallback(role: String?, roleDescription: String?, isValueSettable: Bool) -> Bool {
    if isValueSettable {
        return true
    }

    guard let role else {
        return false
    }

    if role == kAXTextFieldRole as String || role == "AXTextArea" || role == "AXTextView" {
        return true
    }

    guard let roleDescription = roleDescription?.lowercased() else {
        return false
    }

    return roleDescription.contains("text field")
        || roleDescription.contains("text area")
        || roleDescription.contains("text entry")
}

func isElectronScopedWebRowClickOptimizationTarget(appName: String, bundleIdentifier: String?) -> Bool {
    let normalizedBundleIdentifier = bundleIdentifier?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
    let normalizedName = appName
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()

    if let normalizedBundleIdentifier,
       normalizedBundleIdentifier.hasPrefix("com.electron.")
            || normalizedBundleIdentifier.contains(".electron.")
            || normalizedBundleIdentifier.contains("lark")
            || normalizedBundleIdentifier.contains("feishu")
    {
        return true
    }

    return normalizedName == "lark" || normalizedName == "feishu" || normalizedName == "飞书"
}

func shouldPreferContainingWebRowAXClickCandidate(
    role: String?,
    isSyntheticText: Bool,
    hasWebAreaAncestor: Bool,
    appName: String,
    bundleIdentifier: String?
) -> Bool {
    guard hasWebAreaAncestor,
          isElectronScopedWebRowClickOptimizationTarget(
            appName: appName,
            bundleIdentifier: bundleIdentifier
          )
    else {
        return false
    }

    guard let role else {
        return isSyntheticText
    }

    return role == kAXStaticTextRole as String || role == kAXGroupRole as String || isSyntheticText
}

public final class ComputerUseService {
    public let sessionID = UUID()
    private var snapshotsByApp: [String: AppSnapshot] = [:]
    private var pendingClickDeliveryNote: String?
    private var invalidatedSnapshotAliases: Set<String> = []

    private struct TargetedElement {
        let record: ElementRecord
        let context: TargetedAX.WindowContext
        let criteria: TargetedAX.Criteria
    }
    private let targetedElements = TargetedElementRegistry<TargetedElement>()

    public func clearQueryIndexes() { targetedElements.clear() }

    private func unhideIfOnlyParkedWindows(_ app: RunningAppDescriptor) {
        let running = app.runningApplication
        guard running.isHidden else { return }
        let windows = WindowTargeting.windows(appElement: AXUIElementCreateApplication(app.pid))
        guard !windows.isEmpty, windows.allSatisfy({ $0.windowID.map(AgentDisplay.shared.isParked) ?? false }) else { return }
        AgentDisplay.shared.noteUnhidden(pid: app.pid)
        _ = running.unhide()
        _ = pollUntil(timeout: 1.0) { !running.isHidden }
    }

    private var windowTargets: [pid_t: CGWindowID] = [:]

    private var screenshotPreference: [pid_t: Bool] = [:]

    private var axTextInsertIgnored: Set<String> = []

    public func targetWindow(app query: String, _ target: WindowTarget) throws {
        guard !target.isEmpty else { return }
        let app = try AppDiscovery.resolveRunning(query)
        guard let windowID = try WindowTargeting.windowID(for: target, pid: app.pid) else { return }
        windowTargets[app.pid] = windowID
    }

    public init() {}

    public func listApps() -> ToolCallResult {
        ToolCallResult.text(
            AppDiscovery.listCatalog()
                .map(\.renderedLine)
                .joined(separator: "\n")
        )
    }

    public func getAppState(
        app query: String,
        textLimit: SnapshotTextLimit = .defaults,
        treeLimits: AccessibilityTreeLimits = .defaults,
        windowPlacement: WindowPlacement = .keep,
        observation: SnapshotObservationOptions = .defaults,
        window: WindowTarget = .none
    ) throws -> ToolCallResult {
        if windowPlacement == .agentDisplay { try VirtualDisplayConfig.current.requireEnabled() }
        try observation.validate()
        guard windowPlacement != .keep else {
            return snapshotResult(for: try refreshSnapshot(for: query, textLimit: textLimit, treeLimits: treeLimits, observation: observation, window: window), style: .fullState)
        }

        let snapshot = try refreshSnapshot(for: query, textLimit: textLimit, treeLimits: treeLimits, recoveryPolicy: .readOnly, observation: observation, window: window)
        switch windowPlacement {
        case .agentDisplay:
            guard var windowID = snapshot.targetWindowID, var windowElement = snapshot.windowElement else {
                throw ComputerUseError.stateUnavailable("window_placement 'agent_display' requires a current target window. Run get_app_state again.")
            }
            if stringValue(of: windowElement, attribute: kAXRoleAttribute) == kAXSheetRole as String {
                guard let parent = copyParent(of: windowElement),
                      stringValue(of: parent, attribute: kAXRoleAttribute) == kAXWindowRole as String,
                      let parentID = SkyLightSPI.shared.windowID(for: parent), parentID != windowID
                else {
                    throw ComputerUseError.stateUnavailable("window_placement 'agent_display' requires the sheet's parent window. Run get_app_state again.")
                }
                windowElement = parent
                windowID = parentID
            }
            try AgentDisplay.shared.park(windowID: windowID, pid: snapshot.app.pid, window: windowElement)
            unhideIfOnlyParkedWindows(snapshot.app)
        case .restore:
            try AgentDisplay.shared.restoreAll(pid: snapshot.app.pid, owner: SessionContext.current)
        case .keep:
            break
        }

        let placed = snapshot.targetWindowID.map { WindowTarget(windowID: $0) } ?? window
        return snapshotResult(for: try refreshSnapshot(for: query, textLimit: textLimit, treeLimits: treeLimits, recoveryPolicy: .readOnly, observation: observation, window: placed), style: .fullState)
    }

    private func resolveFastWindow(for query: String) throws -> (pid: pid_t, windowID: CGWindowID, windowBounds: CGRect) {
        try requireUsableComputerUseSession()
        let app = try AppDiscovery.resolveRunning(query)
        let windows = AgentCapture.windows(pid: app.pid)
        if let pinnedID = windowTargets[app.pid], let match = windows.first(where: { $0.id == pinnedID }) {
            return (app.pid, match.id, match.bounds)
        }
        if let cached = snapshotsByApp[query.lowercased()], let wid = cached.targetWindowID,
           let match = windows.first(where: { $0.id == wid }) {
            return (app.pid, match.id, match.bounds)
        }
        if let first = windows.first(where: \.onScreen) ?? windows.first {
            return (app.pid, first.id, first.bounds)
        }
        throw ComputerUseError.stateUnavailable("\(app.name) has no capturable windows")
    }

    public func click(
        app query: String,
        elementIndex: String?,
        x: Double?,
        y: Double?,
        clickCount: Int,
        mouseButton: String,
        clickMethod: ClickMethod = .auto,
        imageWidth: Double? = nil,
        imageHeight: Double? = nil,
        normalized: Bool = false
    ) throws -> ToolCallResult {
        try validateClickMethod(
            clickMethod,
            hasElementIndex: elementIndex != nil,
            environment: ProcessInfo.processInfo.environment
        )
        try validateSkyClickArguments(
            method: clickMethod,
            mouseButton: mouseButton,
            clickCount: clickCount
        )

        let button = MouseButtonKind(rawValue: mouseButton.lowercased()) ?? .left
        pendingClickDeliveryNote = nil

        if elementIndex == nil, let x, let y, normalized || (imageWidth != nil && imageHeight != nil) {
            let win = try resolveFastWindow(for: query)
            let windowPoint = try mapCoordinateToWindowPoint(
                x: x,
                y: y,
                imageWidth: imageWidth,
                imageHeight: imageHeight,
                normalized: normalized,
                windowBounds: win.windowBounds
            )
            let screenPoint = CGPoint(x: win.windowBounds.minX + windowPoint.x, y: win.windowBounds.minY + windowPoint.y)
            switch clickMethod {
            case .accessibility:
                throw ComputerUseError.message("click_method 'accessibility' requires element_index")
            case .appPost:
                try InputSimulation.clickTargeted(at: screenPoint, button: button, clickCount: clickCount, pid: win.pid)
            case .global:
                guard globalPointerFallbacksEnabled(environment: ProcessInfo.processInfo.environment) else {
                    throw ComputerUseError.message("click_method 'global' requires OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS=1")
                }
                try InputSimulation.clickGlobally(at: screenPoint, button: button, clickCount: clickCount)
            case .auto, .skyClick:
                if SkyLightSPI.shared.capability.isAvailable {
                    try InputSimulation.clickWithSkyLight(
                        at: screenPoint,
                        windowPoint: windowPoint,
                        windowBounds: win.windowBounds,
                        windowID: win.windowID,
                        button: button,
                        clickCount: clickCount,
                        pid: win.pid
                    )
                } else {
                    try InputSimulation.clickTargeted(at: screenPoint, button: button, clickCount: clickCount, pid: win.pid)
                }
            }
            return ToolCallResult.text("ok")
        }

        let snapshot = try snapshotForAction(app: query, elementIndex: elementIndex)
        if elementIndex == nil, !snapshot.observation.includeScreenshot {
            throw ComputerUseError.stateUnavailable(SnapshotObservationOptions.screenshotOmittedNote + "; request a screenshot before screenshot-coordinate actions")
        }
        if let elementIndex {
            let record = try lookupElement(snapshot: snapshot, index: elementIndex)
            try refuseDisabledControl(record, elementIndex: elementIndex)
            guard let windowPoint = clickPoint(for: record, snapshot: snapshot) else {
                throw ComputerUseError.stateUnavailable("element \(elementIndex) has no clickable frame")
            }
            let targetPoint = try windowPointToGlobalPoint(snapshot: snapshot, point: windowPoint)
            switch clickMethod {
            case .auto:
                if !(try performAXClickSequence(
                    on: record,
                    snapshot: snapshot,
                    button: button,
                    clickCount: clickCount,
                    includeNearbyHitTesting: true,
                    allowActivationFallback: true
                )) {
                    try performNonAXClickFallback(
                        at: targetPoint,
                        button: button,
                        clickCount: clickCount,
                        targetDescription: "element_index=\(elementIndex)",
                        snapshot: snapshot
                    )
                }
            case .accessibility:
                guard try performAXClickSequence(
                    on: record,
                    snapshot: snapshot,
                    button: button,
                    clickCount: clickCount,
                    includeNearbyHitTesting: true,
                    allowActivationFallback: true
                ) else {
                    throw ComputerUseError.message(
                        "click_method 'accessibility' could not click element_index=\(elementIndex)"
                    )
                }
            case .appPost, .skyClick, .global:
                try performExplicitMouseClick(
                    method: clickMethod,
                    at: targetPoint,
                    windowPoint: windowPoint,
                    button: button,
                    clickCount: clickCount,
                    targetDescription: "element_index=\(elementIndex)",
                    snapshot: snapshot
                )
            }
        } else if let x, let y {
            let screenshotPoint = CGPoint(x: x, y: y)
            let point = try screenshotPixelToWindowPointInSnapshot(snapshot: snapshot, point: screenshotPoint)
            let targetPoint = try windowPointToGlobalPoint(snapshot: snapshot, point: point)
            switch clickMethod {
            case .auto:
                let candidates = try clickCandidates(at: point, in: snapshot)
                var handled = false
                for record in candidates {
                    if try performAXClickSequence(
                        on: record,
                        snapshot: snapshot,
                        button: button,
                        clickCount: clickCount,
                        includeNearbyHitTesting: false,
                        allowActivationFallback: false,
                        clickPoint: point
                    ) {
                        handled = true
                        break
                    }
                }

                if !handled {
                    try performNonAXClickFallback(
                        at: targetPoint,
                        button: button,
                        clickCount: clickCount,
                        targetDescription: "x=\(Int(screenshotPoint.x)) y=\(Int(screenshotPoint.y))",
                        snapshot: snapshot
                    )
                }
            case .accessibility:
                throw ComputerUseError.message("click_method 'accessibility' requires element_index")
            case .appPost, .skyClick, .global:
                try performExplicitMouseClick(
                    method: clickMethod,
                    at: targetPoint,
                    windowPoint: point,
                    button: button,
                    clickCount: clickCount,
                    targetDescription: "x=\(Int(screenshotPoint.x)) y=\(Int(screenshotPoint.y))",
                    snapshot: snapshot
                )
            }
        } else {
            throw ComputerUseError.invalidArguments("click requires either element_index or x/y")
        }

        let result = ToolCallResult.text("ok")
        guard let note = pendingClickDeliveryNote else { return result }
        pendingClickDeliveryNote = nil
        return appendingResultNote(note, to: result)
    }

    public func performSecondaryAction(app query: String, elementIndex: String, action: String) throws -> ToolCallResult {
        let snapshot = try snapshotForAction(app: query, elementIndex: elementIndex)
        let record = try lookupElement(snapshot: snapshot, index: elementIndex)

        guard let rawAction = matchingAction(requested: action, record: record) else {
            throw ComputerUseError.message(invalidSecondaryActionMessage(action: action, record: record))
        }

        guard let element = record.element else {
            throw ComputerUseError.stateUnavailable("element \(elementIndex) has no backing accessibility object")
        }
        try refuseDisabledControl(record, elementIndex: elementIndex)

        try requireUsableComputerUseSession()
        let result = AXUIElementPerformAction(element, rawAction as CFString)
        guard result == .success else {
            throw ComputerUseError.message("AXUIElementPerformAction failed with \(result.rawValue)")
        }

        return .text("ok")
    }

    public func hover(
        app query: String,
        x: Double,
        y: Double,
        imageWidth: Double? = nil,
        imageHeight: Double? = nil,
        normalized: Bool = false
    ) throws -> ToolCallResult {
        let win = try resolveFastWindow(for: query)
        let windowPoint = try mapCoordinateToWindowPoint(
            x: x,
            y: y,
            imageWidth: imageWidth,
            imageHeight: imageHeight,
            normalized: normalized,
            windowBounds: win.windowBounds
        )
        let screenPoint = CGPoint(x: win.windowBounds.minX + windowPoint.x, y: win.windowBounds.minY + windowPoint.y)
        try InputSimulation.hoverWithSkyLight(
            at: screenPoint,
            windowPoint: windowPoint,
            windowBounds: win.windowBounds,
            windowID: win.windowID,
            pid: win.pid
        )
        return .text("ok")
    }

    public func scroll(
        app query: String,
        direction: String,
        elementIndex: String? = nil,
        x: Double? = nil,
        y: Double? = nil,
        imageWidth: Double? = nil,
        imageHeight: Double? = nil,
        normalized: Bool = false,
        pages: Double
    ) throws -> ToolCallResult {
        let normalizedDir = direction.lowercased()
        guard ["up", "down", "left", "right"].contains(normalizedDir) else {
            throw ComputerUseError.message("Invalid scroll direction: \(direction)")
        }
        guard pages.isFinite, pages > 0 else {
            throw ComputerUseError.message("pages must be > 0")
        }

        if elementIndex == nil, let x, let y {
            let win = try resolveFastWindow(for: query)
            let windowPoint = try mapCoordinateToWindowPoint(
                x: x,
                y: y,
                imageWidth: imageWidth,
                imageHeight: imageHeight,
                normalized: normalized,
                windowBounds: win.windowBounds
            )
            let screenPoint = CGPoint(x: win.windowBounds.minX + windowPoint.x, y: win.windowBounds.minY + windowPoint.y)
            if SkyLightSPI.shared.capability.isAvailable {
                try InputSimulation.scrollWithSkyLight(
                    at: screenPoint,
                    windowPoint: windowPoint,
                    windowBounds: win.windowBounds,
                    windowID: win.windowID,
                    direction: normalizedDir,
                    pages: pages,
                    pid: win.pid
                )
            } else {
                try InputSimulation.scrollTargeted(at: screenPoint, direction: normalizedDir, pages: pages, pid: win.pid)
            }
            return .text("ok")
        }

        guard let elementIndex else {
            throw ComputerUseError.invalidArguments("scroll requires element_index or x/y coordinates")
        }

        let snapshot = try snapshotForAction(app: query, elementIndex: elementIndex)
        let record = try lookupElement(snapshot: snapshot, index: elementIndex)

        if let repeatCount = integralScrollPageCount(pages),
           let rawAction = record.rawActions.first(where: { $0.caseInsensitiveCompare("AXScroll\(normalizedDir.capitalized)ByPage") == .orderedSame }),
           let element = record.element {
            for _ in 0..<repeatCount {
                try requireUsableComputerUseSession()
                _ = AXUIElementPerformAction(element, rawAction as CFString)
                Thread.sleep(forTimeInterval: 0.05)
            }
        } else if let point = try globalPoint(for: record, snapshot: snapshot) {
            try performScrollEvent(
                at: point,
                direction: normalizedDir,
                pages: pages,
                targetDescription: "element_index=\(elementIndex)",
                snapshot: snapshot
            )
        } else {
            throw ComputerUseError.stateUnavailable("element \(elementIndex) has no scrollable frame")
        }

        return .text("ok")
    }

    public func drag(
        app query: String,
        fromX: Double,
        fromY: Double,
        toX: Double,
        toY: Double,
        imageWidth: Double? = nil,
        imageHeight: Double? = nil,
        normalized: Bool = false,
        mouseButton: String = "left",
        steps: Int? = nil
    ) throws -> ToolCallResult {
        let button = MouseButtonKind(rawValue: mouseButton.lowercased()) ?? .left
        if normalized || (imageWidth != nil && imageHeight != nil) {
            let win = try resolveFastWindow(for: query)
            let startWindow = try mapCoordinateToWindowPoint(
                x: fromX,
                y: fromY,
                imageWidth: imageWidth,
                imageHeight: imageHeight,
                normalized: normalized,
                windowBounds: win.windowBounds
            )
            let endWindow = try mapCoordinateToWindowPoint(
                x: toX,
                y: toY,
                imageWidth: imageWidth,
                imageHeight: imageHeight,
                normalized: normalized,
                windowBounds: win.windowBounds
            )
            let startScreen = CGPoint(x: win.windowBounds.minX + startWindow.x, y: win.windowBounds.minY + startWindow.y)
            let endScreen = CGPoint(x: win.windowBounds.minX + endWindow.x, y: win.windowBounds.minY + endWindow.y)
            let path = dragDeliveryPath(
                environment: ProcessInfo.processInfo.environment,
                skyLightAvailable: SkyLightSPI.shared.capability.isAvailable
            )
            switch path {
            case .skyDrag:
                try InputSimulation.dragWithSkyLight(
                    from: startScreen,
                    startWindow: startWindow,
                    to: endScreen,
                    endWindow: endWindow,
                    windowBounds: win.windowBounds,
                    windowID: win.windowID,
                    button: button,
                    steps: steps,
                    pid: win.pid
                )
            case .appPost:
                try InputSimulation.dragTargeted(from: startScreen, to: endScreen, pid: win.pid)
            case .global:
                try InputSimulation.dragGlobally(from: startScreen, to: endScreen)
            }
            return appendingDragDeliveryNote(to: .text("ok"), path: path)
        }

        let snapshot = try currentSnapshot(for: query)
        guard snapshot.observation.includeScreenshot else {
            throw ComputerUseError.stateUnavailable(SnapshotObservationOptions.screenshotOmittedNote + "; request a screenshot before screenshot-coordinate actions")
        }
        let start = try screenshotToGlobalPoint(snapshot: snapshot, x: fromX, y: fromY)
        let end = try screenshotToGlobalPoint(snapshot: snapshot, x: toX, y: toY)
        let path = try performDragEvent(
            from: start,
            to: end,
            button: button,
            steps: steps,
            targetDescription: "from=(\(Int(fromX)), \(Int(fromY))) to=(\(Int(toX)), \(Int(toY)))",
            snapshot: snapshot
        )
        return appendingDragDeliveryNote(
            to: .text("ok"),
            path: path
        )
    }

    public func typeText(app query: String, text: String, keyMethod: KeyMethod = .auto, elementIndex: String? = nil, refresh: Bool = true) throws -> ToolCallResult {
        if let elementIndex, keyMethod == .auto {
            return try typeText(app: query, text: text, intoElement: elementIndex)
        }
        if text.isEmpty { return .text("ok") }

        if keyMethod == .skyKey {
            let win = try resolveFastWindow(for: query)
            try InputSimulation.typeTextWithSkyLight(text, windowID: win.windowID, pid: win.pid)
            if !refresh { return .text("ok") }
            return snapshotResult(
                for: try refreshSnapshot(for: query, recoveryPolicy: keyActionSnapshotRecoveryPolicy(for: keyMethod)),
                style: .actionResult
            )
        }
        if keyMethod == .auto, snapshotsByApp[query.lowercased()] == nil, SkyLightSPI.shared.capability.isAvailable {
            let win = try resolveFastWindow(for: query)
            if let focused = Self.focusedElement(pid: win.pid),
               isSecureTextField(subrole: stringValue(of: focused, attribute: kAXSubroleAttribute)) {
                throw ComputerUseError.permissionDenied("type_text refuses password fields. Ask the user to enter it.")
            }
            try InputSimulation.typeTextWithSkyLight(text, windowID: win.windowID, pid: win.pid)
            return .text("ok")
        }
        let snapshot = try currentSnapshot(for: query)

        guard let focused = Self.focusedElement(pid: snapshot.app.pid) else {
            if keyMethod == .auto, SkyLightSPI.shared.capability.isAvailable, let windowID = snapshot.targetWindowID {
                try InputSimulation.typeTextWithSkyLight(text, windowID: windowID, pid: snapshot.app.pid)
                return .text("ok")
            }
            throw ComputerUseError.stateUnavailable("type_text could not read the app's current focused element. Focus a text entry area and try again.")
        }
        try requireFocusInTargetWindow(focused, snapshot: snapshot, tool: "type_text")
        let before = stringValue(of: focused, attribute: kAXValueAttribute)
        let changed = { (timeout: TimeInterval) -> Bool in
            guard let before else { return true }
            return self.pollUntil(timeout: timeout) { (self.stringValue(of: focused, attribute: kAXValueAttribute) ?? before) != before }
        }
        if try typeTextUsingAccessibility(text, on: focused, pid: snapshot.app.pid) {
            guard changed(1.0) else {
                throw ComputerUseError.stateUnavailable("type_text: accessibility accepted the text but the focused element did not change. Read the app state before retrying; for a web page in Brave use tab.type in an agent tab.")
            }
            return .text("ok")
        }

        guard canTypeTextUsingKeyboardFallback(on: focused) else {
            throw ComputerUseError.stateUnavailable("type_text requires a focused editable text element. Click a text entry area first, or use set_value on a settable text element.")
        }

        try requireCurrentTextFocus(focused, pid: snapshot.app.pid)
        try InputSimulation.typeText(text, pid: snapshot.app.pid)
        guard changed(0.5) else {
            throw ComputerUseError.stateUnavailable("type_text: keys were sent but the focused element's text did not change. Read the app state before retrying; for a web page in Brave use tab.type in an agent tab.")
        }
        return .text("ok")
    }

    private func typeText(app query: String, text: String, intoElement elementIndex: String) throws -> ToolCallResult {
        let snapshot = try snapshotForAction(app: query, elementIndex: elementIndex)
        let record = try lookupElement(snapshot: snapshot, index: elementIndex)
        guard let element = record.element else {
            throw ComputerUseError.stateUnavailable("element \(elementIndex) is not an accessibility element")
        }
        if isSecureTextField(subrole: stringValue(of: element, attribute: kAXSubroleAttribute)) {
            throw ComputerUseError.permissionDenied("type_text refuses password fields. Ask the user to enter it.")
        }
        if text.isEmpty { return .text("ok") }
        let pid = snapshot.app.pid
        let before = stringValue(of: element, attribute: kAXValueAttribute) ?? ""
        _ = try? focusTextEntry(element, verifyTimeout: 0.1)
        var delivery = "accessibility"
        let current = { self.stringValue(of: element, attribute: kAXValueAttribute) ?? "" }
        let landedCheck = { (now: String) in now != before && typedTextLanded(text, before: before, after: now) }
        var landed = false
        let engineKey = "\(pid):\(stringValue(of: element, attribute: kAXRoleAttribute) ?? "?")"
        if !axTextInsertIgnored.contains(engineKey), try typeTextUsingAccessibility(text, on: element, pid: pid, requireFocus: false) {
            landed = pollUntil(timeout: 0.15) { landedCheck(current()) }
            if !landed, current() == before { axTextInsertIgnored.insert(engineKey) }
        }
        if !landed, current() == before {
            guard let windowID = snapshot.targetWindowID else {
                throw ComputerUseError.stateUnavailable("type_text could not insert into element \(elementIndex) through accessibility and has no target window for key events. Use set_value.")
            }
            try InputSimulation.typeTextWithSkyLight(text, windowID: windowID, pid: pid)
            delivery = "sky_key"
            landed = pollUntil(timeout: 0.5) { landedCheck(current()) }
        }
        guard landed else {
            throw ComputerUseError.stateUnavailable("type_text (\(delivery)) could not confirm the text in element \(elementIndex). Read the app state before retrying.")
        }
        return .text("ok")
    }

    private func requireFocusInTargetWindow(_ focused: AXUIElement, snapshot: AppSnapshot, tool: String) throws {
        guard windowTargets[snapshot.app.pid] != nil, let target = snapshot.targetWindowID else { return }
        var window: CFTypeRef?
        guard AXUIElementCopyAttributeValue(focused, kAXWindowAttribute as CFString, &window) == .success,
              let window, CFGetTypeID(window) == AXUIElementGetTypeID() else { return }
        if let focusedWindow = SkyLightSPI.shared.windowID(for: window as! AXUIElement), focusedWindow != target {
            throw ComputerUseError.stateUnavailable("\(tool): the app's keyboard focus is in another of its windows (\(focusedWindow)), not the targeted window \(target). Pass element_index to type into an element of the targeted window, or key_method=sky_key.")
        }
    }

    private static func focusedElement(pid: pid_t) -> AXUIElement? {
        var focused: CFTypeRef?
        let appElement = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElement, 0.2)
        guard AXUIElementCopyAttributeValue(appElement, kAXFocusedUIElementAttribute as CFString, &focused) == .success,
              let focused, CFGetTypeID(focused) == AXUIElementGetTypeID() else { return nil }
        return (focused as! AXUIElement)
    }

    public func pressKey(app query: String, key: String, keyMethod: KeyMethod = .auto, refresh: Bool = true) throws -> ToolCallResult {
        if keyMethod == .skyKey {
            let win = try resolveFastWindow(for: query)
            try InputSimulation.pressKeyWithSkyLight(key, windowID: win.windowID, pid: win.pid)
            if !refresh { return .text("ok") }
            return snapshotResult(
                for: try refreshSnapshot(for: query, recoveryPolicy: keyActionSnapshotRecoveryPolicy(for: keyMethod)),
                style: .actionResult
            )
        }
        if keyMethod == .auto, snapshotsByApp[query.lowercased()] == nil, SkyLightSPI.shared.capability.isAvailable {
            let win = try resolveFastWindow(for: query)
            try InputSimulation.pressKeyWithSkyLight(key, windowID: win.windowID, pid: win.pid)
            return .text("ok")
        }
        let snapshot = try currentSnapshot(for: query)

        if windowTargets[snapshot.app.pid] != nil, let target = snapshot.targetWindowID,
           FocusGuard.keyWindowID(of: snapshot.app.pid) != target {
            try InputSimulation.pressKeyWithSkyLight(key, windowID: target, pid: snapshot.app.pid)
            return .text("ok")
        }
        try InputSimulation.pressKey(key, pid: snapshot.app.pid)
        return .text("ok")
    }

    private func skyKeyTarget(for snapshot: AppSnapshot) throws -> SkyKeyboardTarget {
        guard let windowID = snapshot.targetWindowID else {
            throw ComputerUseError.stateUnavailable(
                "key_method 'sky_key' requires a current on-screen target window. Run get_app_state again."
            )
        }

        return SkyKeyboardTarget(windowID: windowID, pid: snapshot.app.pid)
    }

    public func elementFacts(app query: String, elementIndex: String) throws -> ToolCallResult {
        let snapshot = try snapshotForAction(app: query, elementIndex: elementIndex)
        let record = try lookupElement(snapshot: snapshot, index: elementIndex)
        guard let element = record.element else {
            throw ComputerUseError.stateUnavailable("element \(elementIndex) is not an accessibility element")
        }
        let role = stringValue(of: element, attribute: kAXRoleAttribute)
        let kind = isSecureTextField(subrole: stringValue(of: element, attribute: kAXSubroleAttribute)) ? "secure"
            : Self.isTextEntryRole(role) ? "text" : "other"
        var webArea: AXUIElement?
        var current = element
        for _ in 0..<64 {
            if stringValue(of: current, attribute: kAXRoleAttribute) == "AXWebArea" { webArea = current; break }
            guard let parent = copyParent(of: current) else { break }
            current = parent
        }
        var url: String?
        if let webArea {
            var value: CFTypeRef?
            if AXUIElementCopyAttributeValue(webArea, "AXURL" as CFString, &value) == .success, let value {
                url = (value as? URL)?.absoluteString ?? (value as? String)
            }
            guard url != nil else {
                throw ComputerUseError.stateUnavailable("element \(elementIndex) is in web content whose URL cannot be read")
            }
        }
        let facts: [String: Any] = [
            "app_id": snapshot.app.bundleIdentifier ?? NSNull(),
            "element_kind": kind,
            "role": role ?? NSNull(),
            "url": url ?? NSNull(),
        ]
        let data = try JSONSerialization.data(withJSONObject: facts, options: [.sortedKeys])
        return .text(String(decoding: data, as: UTF8.self))
    }

    public func elementAt(
        app query: String,
        window: WindowTarget = .none,
        x: Double?,
        y: Double?,
        imageWidth: Double? = nil,
        imageHeight: Double? = nil,
        normalized: Bool = false,
        nearby: Bool = false
    ) throws -> ToolCallResult {
        guard (x == nil) == (y == nil) else {
            throw ComputerUseError.invalidArguments("element_at needs both x and y, or neither")
        }
        var win = try resolveFastWindow(for: query)
        if let wanted = try WindowTargeting.windowID(for: window, pid: win.pid), wanted != win.windowID {
            guard let match = AgentCapture.windows(pid: win.pid).first(where: { $0.id == wanted }) else {
                throw ComputerUseError.stateUnavailable("window \(wanted) is not a window of this app")
            }
            win = (win.pid, match.id, match.bounds)
        }
        let appElement = AXUIElementCreateApplication(win.pid)
        AXUIElementSetMessagingTimeout(appElement, 0.5)
        var facts: [String: Any] = [
            "bundle_id": NSRunningApplication(processIdentifier: win.pid)?.bundleIdentifier ?? NSNull(),
            "window_id": Int(win.windowID),
        ]

        if let x, let y {
            let local = try mapCoordinateToWindowPoint(
                x: x,
                y: y,
                imageWidth: imageWidth,
                imageHeight: imageHeight,
                normalized: normalized,
                windowBounds: win.windowBounds
            )
            var found: AXUIElement?
            let status = AXUIElementCopyElementAtPosition(
                appElement,
                Float(win.windowBounds.minX + local.x),
                Float(win.windowBounds.minY + local.y),
                &found
            )
            if status == .success, let found {
                if owningWindowID(of: found) == win.windowID {
                    facts["hit"] = guardChain(from: found, limit: 6)
                } else {
                    facts["hit_error"] = "the element at that point is not in the target window"
                }
            } else {
                facts["hit_error"] = "no accessibility element at that point"
            }
        }

        var focusedValue: CFTypeRef?
        let focusStatus = AXUIElementCopyAttributeValue(appElement, kAXFocusedUIElementAttribute as CFString, &focusedValue)
        var focused: AXUIElement?
        if focusStatus == .success, let focusedValue, CFGetTypeID(focusedValue) == AXUIElementGetTypeID() {
            focused = (focusedValue as! AXUIElement)
        }
        if let focused {
            facts["focused"] = guardChain(from: focused, limit: 4)
            if nearby { facts["nearby_buttons"] = nearbyButtonLabels(around: focused) }
        } else if focusStatus == .noValue || focusStatus == .attributeUnsupported {
            facts["focused"] = [[String: Any]]()
        }
        if let label = defaultButtonLabel(from: focused, fallback: axWindow(of: appElement, windowID: win.windowID)) {
            facts["default_button"] = label
        }

        let data = try JSONSerialization.data(withJSONObject: facts, options: [.sortedKeys])
        return .text(String(decoding: data, as: UTF8.self))
    }

    private func owningWindowID(of element: AXUIElement) -> CGWindowID? {
        var value: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, kAXWindowAttribute as CFString, &value) == .success,
           let value, CFGetTypeID(value) == AXUIElementGetTypeID(),
           let windowID = SkyLightSPI.shared.windowID(for: value as! AXUIElement) {
            return windowID
        }
        return SkyLightSPI.shared.windowID(for: element)
    }

    private func axWindow(of appElement: AXUIElement, windowID: CGWindowID) -> AXUIElement? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &value) == .success,
              let windows = value as? [AXUIElement] else { return nil }
        return windows.first { SkyLightSPI.shared.windowID(for: $0) == windowID }
    }

    private func guardLabel(of element: AXUIElement) -> String {
        [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute]
            .compactMap { stringValue(of: element, attribute: $0) }
            .filter { !$0.isEmpty }
            .map { String($0.prefix(200)) }
            .joined(separator: " ")
    }

    private func guardChain(from element: AXUIElement, limit: Int) -> [[String: Any]] {
        var chain: [[String: Any]] = []
        var current: AXUIElement? = element
        while let node = current, chain.count < limit {
            let role = stringValue(of: node, attribute: kAXRoleAttribute)
            let subrole = stringValue(of: node, attribute: kAXSubroleAttribute)
            var entry: [String: Any] = ["secure": isSecureTextField(subrole: subrole)]
            if let role { entry["role"] = role }
            if let subrole { entry["subrole"] = subrole }
            for (key, attribute) in [("title", kAXTitleAttribute), ("description", kAXDescriptionAttribute), ("help", kAXHelpAttribute)] {
                if let text = stringValue(of: node, attribute: attribute), !text.isEmpty { entry[key] = String(text.prefix(200)) }
            }
            if role == kAXStaticTextRole as String, let text = stringValue(of: node, attribute: kAXValueAttribute), !text.isEmpty {
                entry["value"] = String(text.prefix(200))
            }
            chain.append(entry)
            if role == kAXWindowRole as String { break }
            current = copyParent(of: node)
        }
        return chain
    }

    private func defaultButtonLabel(from start: AXUIElement?, fallback: AXUIElement?) -> String? {
        var current = start
        var steps = 0
        while let node = current, steps < 16 {
            if let label = defaultButtonLabel(of: node) { return label }
            current = copyParent(of: node)
            steps += 1
        }
        return fallback.flatMap { defaultButtonLabel(of: $0) }
    }

    private func defaultButtonLabel(of element: AXUIElement) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXDefaultButtonAttribute as CFString, &value) == .success,
              let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        let label = guardLabel(of: value as! AXUIElement)
        return label.isEmpty ? nil : label
    }

    private func nearbyButtonLabels(around element: AXUIElement) -> [String] {
        var labels: [String] = []
        var visited = 0
        var hops = 0
        var current = copyParent(of: element)
        while let node = current, hops < 4, visited < 60, labels.count < 24 {
            var level = copyChildren(of: node)
            var depth = 0
            while !level.isEmpty, depth < 2 {
                var next: [AXUIElement] = []
                for child in level where visited < 60 && labels.count < 24 {
                    visited += 1
                    if stringValue(of: child, attribute: kAXRoleAttribute) == kAXButtonRole as String {
                        let label = guardLabel(of: child)
                        if !label.isEmpty { labels.append(label) }
                    } else if depth == 0 {
                        next.append(contentsOf: copyChildren(of: child))
                    }
                }
                level = next
                depth += 1
            }
            current = copyParent(of: node)
            hops += 1
        }
        return labels
    }

    public func setValue(app query: String, elementIndex: String, value: String) throws -> ToolCallResult {
        let snapshot = try snapshotForAction(app: query, elementIndex: elementIndex)
        let record = try lookupElement(snapshot: snapshot, index: elementIndex)

        guard let element = record.element else {
            throw ComputerUseError.stateUnavailable("element \(elementIndex) has no backing accessibility object")
        }

        guard try isSettableForSetValue(element: element, attribute: kAXValueAttribute) else {
            throw ComputerUseError.message(nonSettableSetValueErrorMessage)
        }

        try requireUsableComputerUseSession()
        let result = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString)
        guard result == .success else {
            throw ComputerUseError.message("AXUIElementSetAttributeValue failed with \(result.rawValue)")
        }

        try requireUsableComputerUseSession()
        if !isSecureTextField(subrole: stringValue(of: element, attribute: kAXSubroleAttribute)) {
            try verifySetValueReadBack(requested: value, elementIndex: elementIndex, read: {
                var actual: CFTypeRef?
                return AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &actual) == .success ? actual : nil
            }, validate: { try requireUsableComputerUseSession() })
        }
        return .text("ok")
    }

    public func selectText(
        app query: String,
        elementIndex: String,
        text: String,
        prefix: String?,
        suffix: String?,
        selection: TextSelectionMode
    ) throws -> ToolCallResult {
        let snapshot = try snapshotForAction(app: query, elementIndex: elementIndex)
        let record = try lookupElement(snapshot: snapshot, index: elementIndex)

        try requireUsableComputerUseSession()
        guard let element = record.element else {
            throw ComputerUseError.stateUnavailable("element \(elementIndex) has no backing accessibility object")
        }
        guard let value = stringValue(of: element, attribute: kAXValueAttribute) else {
            throw ComputerUseError.message(selectTextUnreadableValueErrorMessage(elementIndex: elementIndex))
        }
        let target = try resolveTextSelection(value: value, text: text, prefix: prefix, suffix: suffix,
                                             selection: selection, elementIndex: elementIndex)
        var settable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(element, kAXSelectedTextRangeAttribute as CFString, &settable) == .success,
              settable.boolValue else {
            throw ComputerUseError.message("element \(elementIndex) does not support setting an accessibility text range")
        }
        try applyVerifiedTextSelection(
            target: target, originalValue: value,
            validate: { try requireUsableComputerUseSession() },
            readValue: { stringValue(of: element, attribute: kAXValueAttribute) },
            writeRange: { try AccessibilityTextSelection.writeRange($0, to: element) },
            readRange: { AccessibilityTextSelection.readRange(of: element) }
        )
        return .text("ok")
    }

    private func resolveTextSelection(value: String, text: String, prefix: String?, suffix: String?,
                                      selection: TextSelectionMode, elementIndex: String) throws -> TextSelectionTarget {
        do {
            return try TextSelectionResolver.resolve(value: value, text: text, prefix: prefix, suffix: suffix, selection: selection)
        } catch let error as TextSelectionResolverError {
            throw ComputerUseError.message(selectTextErrorMessage(error, elementIndex: elementIndex))
        }
    }

    public func query(
        app query: String,
        text: String? = nil,
        role: String? = nil,
        exact: Bool = false,
        limit: Int = 20,
        maxNodes: Int = 500,
        windowID: CGWindowID? = nil
    ) throws -> [String: Any] {
        guard (text.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false) || (role.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false) else {
            throw ComputerUseError.invalidArguments("query requires at least one of text or role")
        }

        guard text.map({ $0.utf16.count <= 1000 }) ?? true, role.map({ $0.utf16.count <= 1000 }) ?? true else {
            throw ComputerUseError.invalidArguments("query text and role must be at most 1000 UTF-16 code units")
        }
        try requireUsableComputerUseSession()
        let app = try AppDiscovery.resolveRunning(query)
        let context = try SnapshotBuilder.resolveTargetWindow(for: app, windowID: windowID)
        let criteria = TargetedAX.Criteria(text: text, exact: exact, role: role,
                                          limit: min(100, max(1, limit)), maxNodes: min(5000, max(1, maxNodes)))
        let result = try SnapshotBuilder.targetedSearch(criteria, in: context)
        try requireUsableComputerUseSession()
        let matches = result.records.map { registerTargetedElement(record: $0, context: context, criteria: criteria) }
        return ["matches": matches, "truncated": result.truncated,
                "stop_reason": result.stopReason ?? "complete", "visited_nodes": result.visitedNodes,
                "window_id": context.windowID.map { Int($0) } ?? 0,
                "max_nodes": criteria.maxNodes, "limit": criteria.limit]
    }

    private func liteSnapshot(context: TargetedAX.WindowContext, elements: [Int: ElementRecord]) -> AppSnapshot {
        AppSnapshot(
            app: context.app,
            windowTitle: nil,
            windowBounds: context.windowBounds,
            targetWindowID: context.windowID,
            targetWindowLayer: context.windowLayer,
            screenshotData: nil,
            treeLines: [],
            focusedSummary: nil,
            focusedElement: context.focusedElement,
            selectedText: nil,
            windowElement: context.windowElement,
            elements: elements
        )
    }

    private func snapshotForAction(app query: String, elementIndex: String?) throws -> AppSnapshot {
        if let elementIndex, let index = Int(elementIndex), index > TargetedElementRegistry<TargetedElement>.indexBase {
            try requireUsableComputerUseSession()
            let app = try AppDiscovery.resolveRunning(query)
            let target = try targetedElements.resolve(index, app: TargetedAppIdentity(app: app))
            do {
                let (context, record) = try SnapshotBuilder.currentGeometry(of: target.record, in: target.context, criteria: target.criteria)
                return liteSnapshot(context: context, elements: [index: record])
            } catch {
                targetedElements.remove(index)
                throw error
            }
        }
        return try currentSnapshot(for: query)
    }

    private func registerTargetedElement(record source: ElementRecord, context: TargetedAX.WindowContext,
                                         criteria: TargetedAX.Criteria) -> [String: Any] {
        var record: ElementRecord!
        _ = targetedElements.insert(app: TargetedAppIdentity(app: context.app)) { index in
            record = ElementRecord(index: index, identifier: source.identifier, element: source.element,
                                   localFrame: source.localFrame, role: source.role, title: source.title, value: source.value,
                                   rawActions: source.rawActions, prettyActions: source.prettyActions, isSyntheticText: source.isSyntheticText)
            return TargetedElement(record: record, context: context, criteria: criteria)
        }
        return compactRecordDictionary(record)
    }

    private func compactRecordDictionary(_ record: ElementRecord) -> [String: Any] {
        var dict: [String: Any] = ["index": record.index]
        if let role = record.role, !role.isEmpty { dict["role"] = role }
        if let title = record.title, !title.isEmpty { dict["title"] = title }
        if let value = record.value, !value.isEmpty { dict["value"] = value }
        if let identifier = record.identifier, !identifier.isEmpty { dict["identifier"] = identifier }
        if let frame = record.localFrame {
            dict["bounds"] = ["x": frame.origin.x, "y": frame.origin.y, "w": frame.size.width, "h": frame.size.height]
        }
        if !record.prettyActions.isEmpty { dict["actions"] = record.prettyActions }
        return dict
    }

    func currentSnapshot(for query: String) throws -> AppSnapshot {
        if let snapshot = snapshotsByApp[query.lowercased()] {
            if let target = windowTargets[snapshot.app.pid], target != snapshot.targetWindowID {
                return try refreshSnapshot(for: query)
            }
            do {
                try requireUsableComputerUseSession()
            } catch {
                snapshotsByApp.removeAll()
                throw error
            }
            return snapshot
        }

        if invalidatedSnapshotAliases.contains(query.lowercased()) {
            throw ComputerUseError.stateUnavailable(SnapshotObservationOptions.accessibilityOmittedNote)
        }
        return try refreshSnapshot(for: query)
    }

    @discardableResult
    private func refreshSnapshot(
        for query: String,
        textLimit: SnapshotTextLimit = .defaults,
        treeLimits: AccessibilityTreeLimits = .defaults,
        recoveryPolicy: SnapshotRecoveryPolicy = .allowActivation,
        observation explicitObservation: SnapshotObservationOptions? = nil,
        window: WindowTarget? = nil
    ) throws -> AppSnapshot {
        let app = try AppDiscovery.resolve(query)
        let observation = explicitObservation
            ?? SnapshotObservationOptions(includeAX: true, includeScreenshot: screenshotPreference[app.pid] ?? true)
        if let explicitObservation { screenshotPreference[app.pid] = explicitObservation.includeScreenshot }
        if let window, window.isEmpty { windowTargets.removeValue(forKey: app.pid) }
        let target = window ?? windowTargets[app.pid].map { WindowTarget(windowID: $0) } ?? .none
        let snapshot: AppSnapshot
        do {
            snapshot = try SnapshotBuilder.build(
                for: app,
                textLimit: textLimit,
                treeLimits: treeLimits,
                recoveryPolicy: recoveryPolicy,
                observation: observation,
                window: target
            )
        } catch let error as ComputerUseError where window == nil && !target.isEmpty {
            throw ComputerUseError.stateUnavailable("\(error.errorDescription ?? "Window target unavailable.") The targeted window may have closed: call get_app_state with window_id or window_title, or without them to use the app's key window.")
        }
        if !target.isEmpty, let windowID = snapshot.targetWindowID { windowTargets[app.pid] = windowID }

        rememberSnapshot(snapshot, for: query)
        return snapshot
    }

    func rememberSnapshot(_ snapshot: AppSnapshot, for query: String) {
        let app = snapshot.app
        if !snapshot.observation.includeAX {
            var pids: Set<Int32> = [app.pid]
            if let previous = snapshotsByApp[query.lowercased()] { pids.insert(previous.app.pid) }
            let aliases = snapshotsByApp.compactMap { pids.contains($0.value.app.pid) ? $0.key : nil }
            for alias in aliases {
                snapshotsByApp.removeValue(forKey: alias)
                invalidatedSnapshotAliases.insert(alias)
            }
            targetedElements.removeAll(forPIDs: pids)
        }

        let keys = Set([
            query.lowercased(),
            String(app.pid),
            app.name.lowercased(),
            (app.bundleIdentifier ?? "").lowercased(),
        ].filter { !$0.isEmpty })

        for key in keys {
            snapshotsByApp[key] = snapshot
            invalidatedSnapshotAliases.remove(key)
        }

    }

    private func lookupElement(snapshot: AppSnapshot, index: String) throws -> ElementRecord {
        guard let parsedIndex = Int(index), let record = snapshot.elements[parsedIndex] else {
            throw ComputerUseError.invalidArguments("unknown element_index '\(index)'")
        }

        return try keptRecord(record, index: index, snapshot: snapshot)
    }

    private func keptRecord(_ record: ElementRecord, index: String, snapshot: AppSnapshot) throws -> ElementRecord {
        guard let recorded = record.identity, let element = record.element else { return record }
        let now = try ElementIdentity.read(element)
        try ElementIdentity.validate(index: index, recorded: recorded, now: now)
        return record
    }

    private func refuseDisabledControl(_ record: ElementRecord, elementIndex: String) throws {
        guard let element = record.element else { return }
        var enabled: CFTypeRef?
        _ = AXUIElementCopyAttributeValue(element, kAXEnabledAttribute as CFString, &enabled)
        if let refusal = disabledControlRefusal(enabled: enabled as? Bool, role: record.role, elementIndex: elementIndex) {
            throw ComputerUseError.message(refusal)
        }
    }

    func matchingAction(requested: String, record: ElementRecord) -> String? {
        if let exact = record.rawActions.first(where: { $0.caseInsensitiveCompare(requested) == .orderedSame }) {
            return exact
        }
        let visibleActions = record.role.map { meaningfulRawActions(record.rawActions, role: $0) } ?? record.rawActions
        let matches = visibleActions.filter { rawAction in
            secondaryActionNamesEquivalent(requested, secondaryActionDisplayName(rawAction))
        }
        return matches.count == 1 ? matches[0] : nil
    }

    private func invalidSecondaryActionMessage(action: String, record: ElementRecord) -> String {
        invalidSecondaryActionErrorMessage(action: action, elementIndex: record.index)
    }

    private func performPreferredClick(on record: ElementRecord, button: MouseButtonKind, clickCount: Int) throws -> Bool {
        guard let element = record.element else {
            return false
        }

        switch button {
        case .left:
            if clickCount <= 1,
               !hasAncestorRole("AXWebArea", of: element),
               try selectContainingListItem(for: element)
            {
                return true
            }

            if clickCount <= 1, Self.isTextEntryRole(record.role) {
                switch try focusTextEntry(element) {
                case .verified:
                    return true
                case .delivered:
                    pendingClickDeliveryNote = clickFocusDeliveredUnverifiedNote
                    return true
                case .notApplied:
                    break
                }
            }

            let rowTarget = clickShouldSelectContainingRow(role: record.role, actions: record.rawActions)
            if clickCount <= 1, rowTarget, !hasAncestorRole("AXWebArea", of: element) {
                switch try selectContainingRow(for: element) {
                case .verified:
                    return true
                case .delivered:
                    pendingClickDeliveryNote = clickRowSelectionDeliveredUnverifiedNote
                    return true
                case .notApplied:
                    break
                }
            }

            if try performAction(named: kAXPressAction as String, on: element, availableActions: record.rawActions, repeatCount: clickCount) {
                return true
            }

            if try performAction(named: kAXConfirmAction as String, on: element, availableActions: record.rawActions, repeatCount: clickCount) {
                return true
            }

            if try performAction(named: "AXOpen", on: element, availableActions: record.rawActions, repeatCount: clickCount) {
                return true
            }
        case .right:
            if try performAction(named: kAXShowMenuAction as String, on: element, availableActions: record.rawActions, repeatCount: clickCount) {
                return true
            }
        case .middle:
            break
        }

        return false
    }

    private func clickCandidates(at point: CGPoint, in snapshot: AppSnapshot) throws -> [ElementRecord] {
        var candidates: [ElementRecord] = []

        if let bestRecord = bestElement(containing: point, in: snapshot) {
            candidates.append(bestRecord)
        }

        if let hitRecord = try hitTestElement(at: point, in: snapshot) {
            candidates.append(hitRecord)
        }

        return candidates.reduce(into: []) { uniqueCandidates, candidate in
            if !uniqueCandidates.contains(where: { sameElement($0.element, candidate.element) }) {
                uniqueCandidates.append(candidate)
            }
        }
    }

    private func sameElement(_ lhs: AXUIElement?, _ rhs: AXUIElement?) -> Bool {
        guard let lhs, let rhs else {
            return false
        }

        return CFEqual(lhs, rhs)
    }

    private func selectContainingListItem(for element: AXUIElement) throws -> Bool {
        guard let target = selectableListItem(containing: element) else {
            return false
        }

        try requireUsableComputerUseSession()
        let result = AXUIElementSetAttributeValue(
            target.list,
            kAXSelectedChildrenAttribute as CFString,
            [target.item] as CFArray
        )

        guard try clickAttributeWasSet(result, attribute: kAXSelectedChildrenAttribute) else {
            return false
        }
        return true
    }

    private func selectContainingRow(for element: AXUIElement) throws -> AccessibilityWriteOutcome {
        var current = element
        for _ in 0..<8 {
            if stringValue(of: current, attribute: kAXRoleAttribute) == kAXRowRole as String {
                return try selectRow(current)
            }
            guard let parent = copyParent(of: current) else { return .notApplied }
            current = parent
        }
        return .notApplied
    }

    private func selectRow(_ row: AXUIElement) throws -> AccessibilityWriteOutcome {
        if isSettable(element: row, attribute: kAXSelectedAttribute) {
            let delivery = try writeAttribute(named: kAXSelectedAttribute, value: kCFBooleanTrue, on: row)
            guard delivery == .delivered else { return .notApplied }
            let verified = pollUntil(timeout: 0.4) {
                var value: CFTypeRef?
                return AXUIElementCopyAttributeValue(row, kAXSelectedAttribute as CFString, &value) == .success
                    && (value as? Bool) == true
            }
            return verified ? .verified : .delivered
        }

        guard let container = rowSelectionContainer(of: row) else { return .notApplied }
        let settableAttributes = [kAXSelectedRowsAttribute, kAXSelectedChildrenAttribute]
            .filter { isSettable(element: container, attribute: $0) }
        for attribute in settableAttributes {
            let delivery = try writeAttribute(named: attribute, value: [row] as CFArray, on: container)
            guard delivery == .delivered else { continue }
            let verified = pollUntil(timeout: 0.4) {
                var value: CFTypeRef?
                guard AXUIElementCopyAttributeValue(container, attribute as CFString, &value) == .success,
                      let members = value as? [AXUIElement] else { return false }
                return members.contains { CFEqual($0, row) }
            }
            return verified ? .verified : .delivered
        }
        return .notApplied
    }

    private func rowSelectionContainer(of row: AXUIElement) -> AXUIElement? {
        var current = row
        for _ in 0..<4 {
            guard let parent = copyParent(of: current) else { return nil }
            let role = stringValue(of: parent, attribute: kAXRoleAttribute)
            if role == kAXOutlineRole as String || role == kAXTableRole as String {
                return parent
            }
            current = parent
        }
        return nil
    }

    private func writeAttribute(
        named attribute: String, value: CFTypeRef, on element: AXUIElement
    ) throws -> AccessibilityWriteDelivery {
        try requireUsableComputerUseSession()
        let result = AXUIElementSetAttributeValue(element, attribute as CFString, value)
        return accessibilityWriteProvesNothingApplied(result) ? .notApplied : .delivered
    }

    private func pollUntil(timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
        let deadline = ProcessInfo.processInfo.systemUptime + timeout
        while true {
            if condition() { return true }
            guard ProcessInfo.processInfo.systemUptime < deadline else { return false }
            Thread.sleep(forTimeInterval: 0.005)
        }
    }

    private func selectableListItem(containing element: AXUIElement) -> (list: AXUIElement, item: AXUIElement)? {
        var current = element
        var directChild = element

        for _ in 0..<8 {
            guard let parent = copyParent(of: current) else {
                return nil
            }

            if stringValue(of: parent, attribute: kAXRoleAttribute) == kAXListRole as String,
               isSettable(element: parent, attribute: kAXSelectedChildrenAttribute)
            {
                return (parent, directChild)
            }

            directChild = parent
            current = parent
        }

        return nil
    }

    private func performAXClickSequence(
        on record: ElementRecord,
        snapshot: AppSnapshot,
        button: MouseButtonKind,
        clickCount: Int,
        includeNearbyHitTesting: Bool,
        allowActivationFallback: Bool,
        clickPoint: CGPoint? = nil
    ) throws -> Bool {
        let targetFrame = clickFrame(for: record, snapshot: snapshot)
        let isAtTarget = { (candidate: ElementRecord) in
            isDescendantClickCandidateAtTarget(candidateFrame: candidate.localFrame, clickPoint: clickPoint, targetFrame: targetFrame)
        }
        let preferContainingWebRowAXClick = shouldPreferContainingWebRowAXClick(record, in: snapshot)
        debugClickDecision("record=\(clickDebugDescription(record)) preferContainingWebRowAXClick=\(preferContainingWebRowAXClick)")

        if preferContainingWebRowAXClick,
           try performContainingWebRowClick(for: record, snapshot: snapshot, button: button, clickCount: clickCount)
        {
            return true
        }

        let windowIndexClick = clickPoint == nil && record.element.map {
            canUseActivationOnlyClickFallback(role: stringValue(of: $0, attribute: kAXRoleAttribute))
        } == true
        if !preferContainingWebRowAXClick && !windowIndexClick {
            if try performPreferredClick(on: record, button: button, clickCount: clickCount) {
                debugClickDecision("handled by preferred target \(clickDebugDescription(record))")
                return true
            }

            for candidate in descendantClickCandidates(for: record, snapshot: snapshot) where isAtTarget(candidate) {
                if try performPreferredClick(on: candidate, button: button, clickCount: clickCount) {
                    debugClickDecision("handled by descendant \(clickDebugDescription(candidate))")
                    return true
                }
            }

            if includeNearbyHitTesting {
                for localPoint in clickActionPoints(for: record, snapshot: snapshot) {
                    guard let hitRecord = try hitTestElement(at: localPoint, in: snapshot) ?? bestElement(containing: localPoint, in: snapshot) else {
                        continue
                    }

                    if !isLikelySyntheticSideAction(hitRecord, in: record),
                       try performPreferredClick(on: hitRecord, button: button, clickCount: clickCount)
                    {
                        debugClickDecision("handled by hit record \(clickDebugDescription(hitRecord))")
                        return true
                    }

                    if shouldScanDescendantsOfHitRecord(
                        originalFrame: targetFrame,
                        hitFrame: hitRecord.localFrame
                    ) {
                        for candidate in descendantClickCandidates(
                            for: hitRecord,
                            snapshot: snapshot,
                            sideActionScope: record
                        ) where isAtTarget(candidate) {
                            if try performPreferredClick(on: candidate, button: button, clickCount: clickCount) {
                                debugClickDecision("handled by hit descendant \(clickDebugDescription(candidate))")
                                return true
                            }
                        }
                    }
                }
            }
        }

        guard
            allowActivationFallback,
            !record.isSyntheticText,
            button == .left,
            let element = record.element,
            canUseActivationOnlyClickFallback(role: stringValue(of: element, attribute: kAXRoleAttribute))
        else {
            return false
        }

        if try activateClickTarget(element: element, availableActions: record.rawActions) {
            debugClickDecision("handled by activation fallback \(clickDebugDescription(record))")
            return true
        }

        return false
    }

    private func performAction(named action: String, on element: AXUIElement, availableActions: [String], repeatCount: Int = 1) throws -> Bool {
        guard availableActions.contains(where: { $0.caseInsensitiveCompare(action) == .orderedSame }) else {
            return false
        }

        return try performClickActionSequence(action: action, repeatCount: repeatCount, send: {
            try requireUsableComputerUseSession()
            return AXUIElementPerformAction(element, action as CFString)
        })
    }

    private func focusTextEntry(_ element: AXUIElement, verifyTimeout: TimeInterval = 0.3) throws -> AccessibilityWriteOutcome {
        guard isSettable(element: element, attribute: kAXFocusedAttribute) else { return .notApplied }
        var pid: pid_t = 0
        guard AXUIElementGetPid(element, &pid) == .success else { return .notApplied }
        guard try writeAttribute(named: kAXFocusedAttribute, value: kCFBooleanTrue, on: element) == .delivered else {
            return .notApplied
        }
        let verified = pollUntil(timeout: verifyTimeout) {
            if self.boolValue(of: element, attribute: kAXFocusedAttribute) == true { return true }
            guard let focused = Self.focusedElement(pid: pid) else { return false }
            return self.isElement(element, ancestorOrSelfOf: focused, maximumDepth: 4)
        }
        return verified ? .verified : .delivered
    }

    private func isElement(_ element: AXUIElement, ancestorOrSelfOf candidate: AXUIElement, maximumDepth: Int) -> Bool {
        var current = candidate
        for _ in 0...maximumDepth {
            if CFEqual(current, element) { return true }
            guard let parent = copyParent(of: current) else { return false }
            current = parent
        }
        return false
    }

    static func isTextEntryRole(_ role: String?) -> Bool {
        guard let role else { return false }
        return role == kAXTextFieldRole as String || role == kAXTextAreaRole as String
    }

    private func activateClickTarget(element: AXUIElement, availableActions: [String]) throws -> Bool {
        var activated = false

        if BackgroundPolicy.current.allowActivation {
            if try performAction(named: kAXRaiseAction as String, on: element, availableActions: availableActions) {
                activated = true
            }

            if try setBoolAttribute(named: kAXMainAttribute, on: element) {
                activated = true
            }
        }

        if try setBoolAttribute(named: kAXFocusedAttribute, on: element) {
            activated = true
        }

        return activated
    }

    private func setBoolAttribute(named attribute: String, on element: AXUIElement) throws -> Bool {
        try requireUsableComputerUseSession()
        return try clickAttributeWasSet(AXUIElementSetAttributeValue(element, attribute as CFString, kCFBooleanTrue), attribute: attribute)
    }

    private func isSettable(element: AXUIElement, attribute: String) -> Bool {
        var settable: DarwinBoolean = false
        let result = AXUIElementIsAttributeSettable(element, attribute as CFString, &settable)
        return result == .success && settable.boolValue
    }

    private func isSettableForSetValue(element: AXUIElement, attribute: String) throws -> Bool {
        var settable = DarwinBoolean(false)
        let result = AXUIElementIsAttributeSettable(element, attribute as CFString, &settable)
        return try setValueAttributeIsSettable(
            result: result,
            settable: settable.boolValue,
            attribute: attribute
        )
    }

    private func bestElement(containing point: CGPoint, in snapshot: AppSnapshot) -> ElementRecord? {
        snapshot.elements.values
            .filter { $0.localFrame?.contains(point) ?? false }
            .sorted { lhs, rhs in
                let lhsPriority = clickPriority(for: lhs)
                let rhsPriority = clickPriority(for: rhs)
                if lhsPriority != rhsPriority {
                    return lhsPriority < rhsPriority
                }

                return frameArea(of: lhs) < frameArea(of: rhs)
            }
            .first
    }

    private func hitTestElement(at point: CGPoint, in snapshot: AppSnapshot) throws -> ElementRecord? {
        let appElement = AXUIElementCreateApplication(snapshot.app.pid)
        let globalPoint = try windowPointToGlobalPoint(snapshot: snapshot, point: point)
        var hitElement: AXUIElement?
        let result = AXUIElementCopyElementAtPosition(appElement, Float(globalPoint.x), Float(globalPoint.y), &hitElement)
        debugClickDecision("hit test window=\(point) screen=\(globalPoint) result=\(result.rawValue)")
        guard result == .success, let hitElement else {
            return nil
        }

        let rawActions = copyActions(for: hitElement) ?? []
        return ElementRecord(
            index: -1,
            identifier: nil,
            element: hitElement,
            localFrame: localFrame(of: hitElement, windowBounds: snapshot.windowBounds),
            rawActions: rawActions,
            prettyActions: rawActions
        )
    }

    private func clickPriority(for record: ElementRecord) -> Int {
        if record.rawActions.contains(where: {
            $0.caseInsensitiveCompare(kAXPressAction as String) == .orderedSame ||
            $0.caseInsensitiveCompare(kAXConfirmAction as String) == .orderedSame ||
            $0.caseInsensitiveCompare(kAXShowMenuAction as String) == .orderedSame ||
            $0.caseInsensitiveCompare(kAXRaiseAction as String) == .orderedSame
        }) {
            return 0
        }

        if let element = record.element,
           isSettable(element: element, attribute: kAXMainAttribute) ||
           isSettable(element: element, attribute: kAXFocusedAttribute) {
            return 1
        }

        return 2
    }

    private func frameArea(of record: ElementRecord) -> CGFloat {
        guard let frame = record.localFrame else {
            return .greatestFiniteMagnitude
        }

        return frame.width * frame.height
    }

    private func localCenter(for record: ElementRecord) -> CGPoint? {
        guard let frame = record.localFrame else {
            return nil
        }

        return CGPoint(x: frame.midX, y: frame.midY)
    }

    private func clickActionPoints(for record: ElementRecord, snapshot: AppSnapshot) -> [CGPoint] {
        guard let frame = clickFrame(for: record, snapshot: snapshot) else {
            return []
        }

        return localClickActionPoints(frame: frame, isSyntheticText: record.isSyntheticText)
    }

    private func descendantClickCandidates(
        for record: ElementRecord,
        snapshot: AppSnapshot,
        sideActionScope: ElementRecord? = nil
    ) -> [ElementRecord] {
        guard let element = record.element else {
            return []
        }

        let sideActionParent = sideActionScope ?? record
        return descendantClickCandidates(of: element, windowBounds: snapshot.windowBounds)
            .filter { candidate in
                !isLikelySyntheticSideAction(candidate, in: sideActionParent)
            }
            .sorted { lhs, rhs in
                let lhsPriority = clickPriority(for: lhs)
                let rhsPriority = clickPriority(for: rhs)
                if lhsPriority != rhsPriority {
                    return lhsPriority < rhsPriority
                }

                return frameArea(of: lhs) < frameArea(of: rhs)
            }
    }

    private func descendantClickCandidates(of element: AXUIElement, windowBounds: CGRect?, depth: Int = 0) -> [ElementRecord] {
        guard depth < 3 else {
            return []
        }

        var results: [ElementRecord] = []
        for child in copyChildren(of: element) {
            let rawActions = copyActions(for: child) ?? []
            results.append(
                ElementRecord(
                    index: -1,
                    identifier: nil,
                    element: child,
                    localFrame: localFrame(of: child, windowBounds: windowBounds),
                    rawActions: rawActions,
                    prettyActions: rawActions
                )
            )
            results.append(contentsOf: descendantClickCandidates(of: child, windowBounds: windowBounds, depth: depth + 1))
        }

        return results
    }

    private func isLikelySyntheticSideAction(_ candidate: ElementRecord, in parent: ElementRecord) -> Bool {
        isLikelySyntheticSideActionCandidate(
            parentFrame: parent.localFrame,
            candidateFrame: candidate.localFrame,
            hasPrimaryAction: hasPrimaryClickAction(candidate),
            labels: accessibilityLabels(for: candidate.element)
        )
    }

    private func hasPrimaryClickAction(_ record: ElementRecord) -> Bool {
        record.rawActions.contains { action in
            action.caseInsensitiveCompare(kAXPressAction as String) == .orderedSame ||
                action.caseInsensitiveCompare(kAXConfirmAction as String) == .orderedSame ||
                action.caseInsensitiveCompare("AXOpen") == .orderedSame ||
                action.caseInsensitiveCompare(kAXShowMenuAction as String) == .orderedSame
        }
    }

    private func shouldPreferContainingWebRowAXClick(_ record: ElementRecord, in snapshot: AppSnapshot) -> Bool {
        guard
            let element = record.element
        else {
            return false
        }

        return shouldPreferContainingWebRowAXClickCandidate(
            role: stringValue(of: element, attribute: kAXRoleAttribute),
            isSyntheticText: record.isSyntheticText,
            hasWebAreaAncestor: hasAncestorRole("AXWebArea", of: element),
            appName: snapshot.app.name,
            bundleIdentifier: snapshot.app.bundleIdentifier
        )
    }

    private func performContainingWebRowClick(
        for record: ElementRecord,
        snapshot: AppSnapshot,
        button: MouseButtonKind,
        clickCount: Int
    ) throws -> Bool {
        guard
            button == .left,
            clickCount <= 1,
            let element = record.element,
            let targetFrame = record.localFrame
        else {
            return false
        }

        var current = element

        for _ in 0..<6 {
            guard let parent = copyParent(of: current) else {
                return false
            }

            let rawActions = copyActions(for: parent) ?? []
            let candidate = ElementRecord(
                index: -1,
                identifier: nil,
                element: parent,
                localFrame: localFrame(of: parent, windowBounds: snapshot.windowBounds),
                rawActions: rawActions,
                prettyActions: rawActions
            )

            if isLikelyContainingWebRowAction(targetFrame: targetFrame, candidate: candidate),
               !isLikelySyntheticSideAction(candidate, in: record),
               try performAction(named: kAXPressAction as String, on: parent, availableActions: rawActions)
            {
                debugClickDecision("handled by containing web row \(clickDebugDescription(candidate))")
                return true
            }

            current = parent
        }

        return false
    }

    private func isLikelyContainingWebRowAction(
        targetFrame: CGRect,
        candidate: ElementRecord
    ) -> Bool {
        isLikelyContainingRowActionFrame(
            targetFrame: targetFrame,
            candidateFrame: candidate.localFrame,
            hasPrimaryAction: hasPrimaryClickAction(candidate)
        )
    }

    private func hasAncestorRole(_ role: String, of element: AXUIElement) -> Bool {
        var current = element

        for _ in 0..<12 {
            guard let parent = copyParent(of: current) else {
                return false
            }

            if stringValue(of: parent, attribute: kAXRoleAttribute) == role {
                return true
            }

            current = parent
        }

        return false
    }

    private func accessibilityLabels(for element: AXUIElement?) -> [String] {
        guard let element else {
            return []
        }

        return [
            kAXTitleAttribute as String,
            kAXDescriptionAttribute as String,
            kAXHelpAttribute as String,
            kAXValueAttribute as String,
            "AXIdentifier"
        ].compactMap { attribute in
            stringValue(of: element, attribute: attribute)
        }
    }

    private func requireCurrentTextFocus(_ element: AXUIElement, pid: pid_t) throws {
        try requireUsableComputerUseSession()
        guard let current = Self.focusedElement(pid: pid), CFEqual(element, current) else {
            throw ComputerUseError.stateUnavailable("type_text focus changed before input. Read the app state and try again.")
        }
    }

    private func selectedRange(of element: AXUIElement) -> CFRange? {
        var raw: CFTypeRef?
        var range = CFRange()
        guard AXUIElementCopyAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, &raw) == .success,
              let raw, CFGetTypeID(raw) == AXValueGetTypeID(),
              AXValueGetType(raw as! AXValue) == .cfRange,
              AXValueGetValue(raw as! AXValue, .cfRange, &range) else { return nil }
        return range
    }

    private func typeTextUsingAccessibility(_ text: String, on element: AXUIElement, pid: pid_t, requireFocus: Bool = true) throws -> Bool {
        if isSecureTextField(subrole: stringValue(of: element, attribute: kAXSubroleAttribute)) { return false }
        let attribute: String
        let value: String
        var caret: Int?
        if isSettable(element: element, attribute: kAXSelectedTextAttribute) {
            attribute = kAXSelectedTextAttribute
            value = text
        } else {
            let valueWritable = isSettable(element: element, attribute: kAXValueAttribute)
            let rangeWritable = isSettable(element: element, attribute: kAXSelectedTextRangeAttribute)
            let originalValue = stringValue(of: element, attribute: kAXValueAttribute)
            let currentSelection = selectedRange(of: element)
            if inputFallbackDebugEnabled(environment: ProcessInfo.processInfo.environment) {
                fputs("[open-computer-use] type_text value_writable=\(valueWritable) range_writable=\(rangeWritable) value_readable=\(originalValue != nil) selection_readable=\(currentSelection != nil)\n", stderr)
            }
            guard valueWritable, rangeWritable, let original = originalValue, let selection = currentSelection else { return false }
            let editable = editableBaseValue(for: element)
            let base = editable.isEmpty && !normalizeEditablePlaceholderText(original).isEmpty ? editable : original
            guard let replacement = typedTextReplacement(value: base, selection: selection, text: text) else { return false }
            guard stringValue(of: element, attribute: kAXValueAttribute) == original,
                  let current = selectedRange(of: element), current.location == selection.location, current.length == selection.length
            else { throw ComputerUseError.stateUnavailable("type_text text or selection changed before input. Read the app state and try again.") }
            attribute = kAXValueAttribute
            value = replacement.value
            caret = replacement.caret
        }

        if requireFocus { try requireCurrentTextFocus(element, pid: pid) }
        let result = AXUIElementSetAttributeValue(element, attribute as CFString, value as CFString)
        guard result == .success else {
            throw ComputerUseError.message("type_text AXUIElementSetAttributeValue(\(attribute)) failed with \(result.rawValue). Read the current text before retrying.")
        }
        if let caret {
            if requireFocus { try requireCurrentTextFocus(element, pid: pid) }
            guard stringValue(of: element, attribute: kAXValueAttribute) == value else {
                throw ComputerUseError.stateUnavailable("type_text value changed after writing; caret was not moved. Read the current text before retrying.")
            }
            var range = CFRange(location: caret, length: 0)
            guard let axRange = AXValueCreate(.cfRange, &range),
                  AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, axRange) == .success,
                  let applied = selectedRange(of: element), applied.location == caret, applied.length == 0
            else { throw ComputerUseError.stateUnavailable("type_text wrote the text but could not restore the caret. Read the current text before retrying.") }
        }
        return true
    }

    private func canTypeTextUsingKeyboardFallback(on element: AXUIElement) -> Bool {
        let role = stringValue(of: element, attribute: kAXRoleAttribute)
        let roleDescription = role.flatMap {
            stringValue(of: element, attribute: kAXRoleDescriptionAttribute) ?? humanizedRoleDescription(for: $0)
        }
        return canUseKeyboardTextFallback(
            role: role,
            roleDescription: roleDescription,
            isValueSettable: isSettable(element: element, attribute: kAXValueAttribute)
        )
    }

    private func humanizedRoleDescription(for role: String) -> String {
        if role == kAXTextFieldRole as String {
            return "text field"
        }

        switch role {
        case "AXTextArea", "AXTextView":
            return "text entry area"
        default:
            return ""
        }
    }

    private func editableBaseValue(for element: AXUIElement) -> String {
        let childTextValues = editableDescendantTextValues(in: element)
            .filter { !looksLikeEditablePlaceholder($0) }
        if !childTextValues.isEmpty {
            return childTextValues.joined()
        }

        guard let currentValue = stringValue(of: element, attribute: kAXValueAttribute) else {
            return ""
        }

        let normalizedValue = normalizeEditablePlaceholderText(currentValue)
        if normalizedValue.isEmpty || looksLikeEditablePlaceholder(normalizedValue) {
            return ""
        }

        for attribute in ["AXPlaceholderValue", "AXPlaceholder"] {
            guard let placeholder = stringValue(of: element, attribute: attribute) else {
                continue
            }

            if normalizedValue == normalizeEditablePlaceholderText(placeholder) {
                return ""
            }
        }

        return currentValue
    }

    private func editableDescendantTextValues(in element: AXUIElement, depth: Int = 0) -> [String] {
        guard depth < 4 else {
            return []
        }

        var values: [String] = []
        for child in copyChildren(of: element) {
            if stringValue(of: child, attribute: kAXRoleAttribute) == kAXStaticTextRole as String,
               let value = stringValue(of: child, attribute: kAXValueAttribute)
                    ?? stringValue(of: child, attribute: kAXTitleAttribute)
            {
                let normalized = normalizeEditablePlaceholderText(value)
                if !normalized.isEmpty {
                    values.append(normalized)
                }
            }

            values.append(contentsOf: editableDescendantTextValues(in: child, depth: depth + 1))
        }

        return values
    }

    private func looksLikeEditablePlaceholder(_ value: String) -> Bool {
        let normalized = normalizeEditablePlaceholderText(value)
        return normalized == "沟通时请保持“公开可接受”"
    }

    private func normalizeEditablePlaceholderText(_ value: String) -> String {
        value
            .replacingOccurrences(of: "\u{200B}", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func clickFrame(for record: ElementRecord, snapshot: AppSnapshot) -> CGRect? {
        guard let frame = record.localFrame else {
            return nil
        }

        guard
            !record.isSyntheticText,
            let element = record.element,
            stringValue(of: element, attribute: kAXRoleAttribute) == kAXStaticTextRole as String,
            let rowFrame = containingRowFrame(for: element, textFrame: frame, windowBounds: snapshot.windowBounds)
        else {
            return frame
        }

        return rowFrame
    }

    private func containingRowFrame(for element: AXUIElement, textFrame: CGRect, windowBounds: CGRect?) -> CGRect? {
        let textCenter = CGPoint(x: textFrame.midX, y: textFrame.midY)
        var current = element

        for _ in 0..<4 {
            guard let parent = copyParent(of: current) else {
                return nil
            }

            if let frame = localFrame(of: parent, windowBounds: windowBounds),
               frame.insetBy(dx: -2, dy: -2).contains(textCenter),
               frame.width >= textFrame.width + 40,
               frame.height >= textFrame.height,
               frame.height <= max(textFrame.height * 4, 96)
            {
                return frame
            }

            current = parent
        }

        return nil
    }

    private func copyActions(for element: AXUIElement) -> [String]? {
        var actions: CFArray?
        let result = AXUIElementCopyActionNames(element, &actions)
        guard result == .success else {
            return nil
        }

        return actions as? [String]
    }

    private func copyChildren(of element: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value)
        guard result == .success, let value else {
            return []
        }

        return value as? [AXUIElement] ?? []
    }

    private func copyParent(of element: AXUIElement) -> AXUIElement? {
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(element, kAXParentAttribute as CFString, &value)
        guard result == .success, let value else {
            return nil
        }

        return (value as! AXUIElement)
    }

    private func boolValue(of element: AXUIElement, attribute: String) -> Bool? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
        return value as? Bool
    }

    private func stringValue(of element: AXUIElement, attribute: String) -> String? {
        if attribute == kAXValueAttribute as String || attribute == kAXSelectedTextAttribute as String,
           isSecureTextField(subrole: stringValue(of: element, attribute: kAXSubroleAttribute)) {
            return nil
        }
        var value: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        guard result == .success, let value else {
            return nil
        }

        return value as? String
    }

    private func localFrame(of element: AXUIElement, windowBounds: CGRect?) -> CGRect? {
        var positionValue: CFTypeRef?
        var sizeValue: CFTypeRef?
        let positionResult = AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &positionValue)
        let sizeResult = AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeValue)

        guard
            positionResult == .success,
            sizeResult == .success,
            let positionValue,
            let sizeValue,
            CFGetTypeID(positionValue) == AXValueGetTypeID(),
            CFGetTypeID(sizeValue) == AXValueGetTypeID()
        else {
            return nil
        }

        let positionAXValue = positionValue as! AXValue
        let sizeAXValue = sizeValue as! AXValue
        var position = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(positionAXValue, .cgPoint, &position), AXValueGetValue(sizeAXValue, .cgSize, &size) else {
            return nil
        }

        return validatedAXFrame(position: position, size: size, windowBounds: windowBounds)
    }

    private func globalPoint(for record: ElementRecord, snapshot: AppSnapshot) throws -> CGPoint? {
        guard let frame = record.localFrame else {
            return nil
        }

        return try windowPointToGlobalPoint(
            snapshot: snapshot,
            point: CGPoint(x: frame.midX, y: frame.midY)
        )
    }

    private func clickPoint(for record: ElementRecord, snapshot: AppSnapshot) -> CGPoint? {
        clickActionPoints(for: record, snapshot: snapshot).first ?? localCenter(for: record)
    }

    private func screenshotToGlobalPoint(snapshot: AppSnapshot, x: Double, y: Double) throws -> CGPoint {
        try windowPointToGlobalPoint(
            snapshot: snapshot,
            point: try screenshotPixelToWindowPointInSnapshot(
                snapshot: snapshot,
                point: CGPoint(x: x, y: y)
            )
        )
    }

    private func screenshotPixelToWindowPointInSnapshot(snapshot: AppSnapshot, point: CGPoint) throws -> CGPoint {
        if snapshot.screenshotData == nil, let note = snapshot.screenshotNote {
            throw ComputerUseError.stateUnavailable(note + "; coordinate input requires a delivered screenshot")
        }
        return screenshotPixelToWindowPoint(
            point,
            screenshotPixelSize: screenshotPixelSize(snapshot: snapshot),
            windowBounds: snapshot.windowBounds
        )
    }

    private func screenshotPixelSize(snapshot: AppSnapshot) -> CGSize? {
        guard
            let screenshotData = snapshot.screenshotData,
            let imageSource = CGImageSourceCreateWithData(screenshotData as CFData, nil),
            let properties = CGImageSourceCopyPropertiesAtIndex(imageSource, 0, nil) as? [CFString: Any],
            let pixelWidth = properties[kCGImagePropertyPixelWidth] as? CGFloat,
            let pixelHeight = properties[kCGImagePropertyPixelHeight] as? CGFloat,
            pixelWidth > 0,
            pixelHeight > 0
        else {
            return nil
        }

        return CGSize(width: pixelWidth, height: pixelHeight)
    }

    private func windowPointToGlobalPoint(snapshot: AppSnapshot, point: CGPoint) throws -> CGPoint {
        guard let windowBounds = snapshot.windowBounds else {
            let appReference = snapshot.app.bundleIdentifier ?? snapshot.app.name
            throw ComputerUseError.stateUnavailable("No window bounds are available for \(appReference). Run get_app_state after bringing the app on screen.")
        }

        return CGPoint(x: windowBounds.minX + point.x, y: windowBounds.minY + point.y)
    }

    private func debugInputFallback(tool: String, targetDescription: String, snapshot: AppSnapshot) {
        guard inputFallbackDebugEnabled(environment: ProcessInfo.processInfo.environment) else {
            return
        }

        let appReference = snapshot.app.bundleIdentifier ?? snapshot.app.name
        fputs(
            "[open-computer-use] global pointer fallback tool=\(tool) app=\(appReference) target=\(targetDescription)\n",
            stderr
        )
    }

    private func debugClickDecision(_ message: String) {
        guard inputFallbackDebugEnabled(environment: ProcessInfo.processInfo.environment) else {
            return
        }

        fputs("[open-computer-use] click decision \(message)\n", stderr)
    }

    private func clickDebugDescription(_ record: ElementRecord) -> String {
        let role = record.element.flatMap { stringValue(of: $0, attribute: kAXRoleAttribute) } ?? "nil"
        let actions = record.rawActions.joined(separator: ",")
        let frame = record.localFrame.map { "x=\(Int($0.minX)) y=\(Int($0.minY)) w=\(Int($0.width)) h=\(Int($0.height))" } ?? "nil"
        return "index=\(record.index) role=\(role) synthetic=\(record.isSyntheticText) actions=[\(actions)] frame=\(frame)"
    }

    private func integralScrollPageCount(_ pages: Double) -> Int? {
        let rounded = pages.rounded(.toNearestOrAwayFromZero)
        guard abs(pages - rounded) < 0.000001 else {
            return nil
        }
        return max(Int(rounded), 1)
    }

    private func performScrollEvent(
        at point: CGPoint,
        direction: String,
        pages: Double,
        targetDescription: String,
        snapshot: AppSnapshot
    ) throws {
        let eventPoint = point

        if globalPointerFallbacksEnabled(environment: ProcessInfo.processInfo.environment) {
            debugInputFallback(
                tool: "scroll",
                targetDescription: targetDescription,
                snapshot: snapshot
            )
            InputSimulation.prepareAppForGlobalPointerInput(snapshot.app)
            try InputSimulation.scrollGlobally(at: eventPoint, direction: direction, pages: pages)
            return
        }

        try InputSimulation.scrollTargeted(at: eventPoint, direction: direction, pages: pages, pid: snapshot.app.pid)
    }

    private func performDragEvent(
        from start: CGPoint,
        to end: CGPoint,
        button: MouseButtonKind = .left,
        steps: Int? = nil,
        targetDescription: String,
        snapshot: AppSnapshot
    ) throws -> DragDeliveryPath {
        let eventStart = start
        let eventEnd = end
        let skyAvailable = SkyLightSPI.shared.capability.isAvailable && snapshot.windowBounds != nil && snapshot.targetWindowID != nil
        let path = dragDeliveryPath(environment: ProcessInfo.processInfo.environment, skyLightAvailable: skyAvailable)

        switch path {
        case .skyDrag:
            if let bounds = snapshot.windowBounds, let windowID = snapshot.targetWindowID {
                let startWindow = CGPoint(x: eventStart.x - bounds.minX, y: eventStart.y - bounds.minY)
                let endWindow = CGPoint(x: eventEnd.x - bounds.minX, y: eventEnd.y - bounds.minY)
                try InputSimulation.dragWithSkyLight(
                    from: eventStart,
                    startWindow: startWindow,
                    to: eventEnd,
                    endWindow: endWindow,
                    windowBounds: bounds,
                    windowID: windowID,
                    button: button,
                    steps: steps,
                    pid: snapshot.app.pid
                )
            } else {
                try InputSimulation.dragTargeted(from: eventStart, to: eventEnd, pid: snapshot.app.pid)
            }
        case .global:
            debugInputFallback(
                tool: "drag",
                targetDescription: targetDescription,
                snapshot: snapshot
            )
            InputSimulation.prepareAppForGlobalPointerInput(snapshot.app)
            try InputSimulation.dragGlobally(from: eventStart, to: eventEnd)
        case .appPost:
            try InputSimulation.dragTargeted(from: eventStart, to: eventEnd, pid: snapshot.app.pid)
        }

        return path
    }

    private func performNonAXClickFallback(
        at point: CGPoint,
        button: MouseButtonKind,
        clickCount: Int,
        targetDescription: String,
        snapshot: AppSnapshot
    ) throws {
        let eventPoint = point

        if globalPointerFallbacksEnabled(environment: ProcessInfo.processInfo.environment) {
            debugInputFallback(
                tool: "click",
                targetDescription: targetDescription,
                snapshot: snapshot
            )
            InputSimulation.prepareAppForGlobalPointerInput(snapshot.app)
            try InputSimulation.clickGlobally(at: eventPoint, button: button, clickCount: clickCount)
            return
        }

        if SkyLightSPI.shared.capability.isAvailable,
           let bounds = snapshot.windowBounds,
           let windowID = snapshot.targetWindowID,
           (1...3).contains(clickCount) {
            let windowPoint = CGPoint(x: eventPoint.x - bounds.minX, y: eventPoint.y - bounds.minY)
            if CGRect(origin: .zero, size: bounds.size).contains(windowPoint) {
                try InputSimulation.clickWithSkyLight(
                    at: eventPoint,
                    windowPoint: windowPoint,
                    windowBounds: bounds,
                    windowID: windowID,
                    button: button,
                    clickCount: clickCount,
                    pid: snapshot.app.pid
                )
                return
            }
        }

        do {
            try InputSimulation.clickTargeted(
                at: eventPoint,
                button: button,
                clickCount: clickCount,
                pid: snapshot.app.pid
            )
            return
        } catch {
            guard globalPointerFallbacksEnabled(environment: ProcessInfo.processInfo.environment) else {
                throw ComputerUseError.message(
                    "click could not be handled through accessibility, and global pointer fallback is disabled. Set OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS=1 to allow physical-pointer fallback for this process."
                )
            }
        }
    }

    private func performExplicitMouseClick(
        method: ClickMethod,
        at point: CGPoint,
        windowPoint: CGPoint,
        button: MouseButtonKind,
        clickCount: Int,
        targetDescription: String,
        snapshot: AppSnapshot
    ) throws {
        let eventPoint = point

        switch method {
        case .appPost:
            debugClickDecision("requested=app_post executed=pid_post target=\(targetDescription)")
            try InputSimulation.clickTargeted(
                at: eventPoint,
                button: button,
                clickCount: clickCount,
                pid: snapshot.app.pid
            )
        case .skyClick:
            guard let windowBounds = snapshot.windowBounds, let windowID = snapshot.targetWindowID else {
                throw ComputerUseError.stateUnavailable(
                    "click_method 'sky_click' requires a current on-screen target window. Run get_app_state again."
                )
            }
            debugClickDecision("requested=sky_click executed=skylight_pid_post target=\(targetDescription)")
            try InputSimulation.clickWithSkyLight(
                at: eventPoint,
                windowPoint: windowPoint,
                windowBounds: windowBounds,
                windowID: windowID,
                button: button,
                clickCount: clickCount,
                pid: snapshot.app.pid
            )
        case .global:
            guard globalPointerFallbacksEnabled(environment: ProcessInfo.processInfo.environment) else {
                throw ComputerUseError.message(
                    "click_method 'global' requires OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS=1 because it may move the system pointer and change foreground focus"
                )
            }
            debugClickDecision("requested=global executed=global_hid target=\(targetDescription)")
            InputSimulation.prepareAppForGlobalPointerInput(snapshot.app)
            try InputSimulation.clickGlobally(at: eventPoint, button: button, clickCount: clickCount)
        case .auto, .accessibility:
            throw ComputerUseError.message(
                "click_method '\(method.rawValue)' is not a direct mouse event method"
            )
        }
    }

    private func snapshotResult(for snapshot: AppSnapshot, style: SnapshotTextStyle) -> ToolCallResult {
        var content = [ToolResultContentItem.text(snapshot.renderedText(style: style))]
        if let note = snapshot.screenshotNote { content.append(.text(note)) }
        if let screenshotData = snapshot.screenshotData {
            content.append(.screenshotImage(screenshotData))
        }
        return ToolCallResult(content: content)
    }
}
