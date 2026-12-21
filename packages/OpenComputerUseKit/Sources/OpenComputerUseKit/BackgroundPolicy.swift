import AppKit
import Foundation

struct BackgroundPolicy: Equatable {
    static let allowActivationKey = "OPEN_COMPUTER_USE_ALLOW_ACTIVATION"
    static let allowAppLaunchKey = "OPEN_COMPUTER_USE_ALLOW_APP_LAUNCH"
    static let launchHiddenKey = "OPEN_COMPUTER_USE_LAUNCH_HIDDEN"
    static let focusGuardKey = "OPEN_COMPUTER_USE_FOCUS_GUARD"
    static let refuseSecurePromptsKey = "OPEN_COMPUTER_USE_REFUSE_SECURE_PROMPTS"
    static let blockedAppsKey = "OPEN_COMPUTER_USE_BLOCKED_APPS"
    static let allowedAppsKey = "OPEN_COMPUTER_USE_ALLOWED_APPS"
    static let environmentKeys: Set<String> = [
        allowActivationKey, allowAppLaunchKey, launchHiddenKey, focusGuardKey, refuseSecurePromptsKey,
        blockedAppsKey, allowedAppsKey,
    ]

    var allowActivation = false
    var allowAppLaunch = false
    var launchHidden = true
    var focusGuard = true
    var refuseSecurePrompts = true
    var blockedApps: Set<String> = []
    var allowedApps: Set<String> = []

    static var current: BackgroundPolicy {
        resolve(document: OCUConfiguration.document(), environment: ProcessInfo.processInfo.environment)
    }

    static func resolve(document: [String: Any], environment: [String: String]) -> BackgroundPolicy {
        let section = document["background"] as? [String: Any] ?? [:]
        let apps = document["apps"] as? [String: Any] ?? [:]
        func flag(_ env: String, _ key: String, _ fallback: Bool) -> Bool {
            if let raw = environment[env]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !raw.isEmpty {
                if ["1", "true", "yes", "on"].contains(raw) { return true }
                if ["0", "false", "no", "off"].contains(raw) { return false }
            }
            if let number = section[key] as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() {
                return number.boolValue
            }
            return fallback
        }
        func list(_ env: String, _ key: String) -> Set<String> {
            var values = Set((apps[key] as? [Any] ?? []).compactMap { ($0 as? String)?.lowercased() })
            for item in (environment[env] ?? "").split(separator: ",") {
                let trimmed = item.trimmingCharacters(in: .whitespaces).lowercased()
                if !trimmed.isEmpty { values.insert(trimmed) }
            }
            return values
        }
        var policy = BackgroundPolicy()
        policy.allowActivation = flag(allowActivationKey, "allowActivation", false)
        policy.allowAppLaunch = flag(allowAppLaunchKey, "allowAppLaunch", false)
        policy.launchHidden = flag(launchHiddenKey, "launchHidden", true)
        policy.focusGuard = flag(focusGuardKey, "focusGuard", true)
        policy.refuseSecurePrompts = flag(refuseSecurePromptsKey, "refuseSecurePrompts", true)
        policy.blockedApps = list(blockedAppsKey, "blocked")
        policy.allowedApps = list(allowedAppsKey, "allowed")
        return policy
    }
}

extension OCUConfiguration {
    static func document() -> [String: Any] {
        guard let url = try? fileURL(environment: environment) else { return [:] }
        let modified = (try? FileManager.default.attributesOfItem(atPath: url.path))?[.modificationDate] as? Date
        documentCache.lock.lock()
        defer { documentCache.lock.unlock() }
        if let cached = documentCache.entry, cached.path == url.path, cached.modified == modified {
            return cached.document
        }
        var root: [String: Any] = [:]
        if modified != nil, let data = try? Data(contentsOf: url),
           let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            root = parsed
        }
        documentCache.entry = (url.path, modified, root)
        return root
    }

    private final class DocumentCache: @unchecked Sendable {
        let lock = NSLock()
        var entry: (path: String, modified: Date?, document: [String: Any])?
    }
    private static let documentCache = DocumentCache()
}

enum SecurePromptGuard {
    static let promptOwners: [(bundle: String, name: String)] = [
        ("com.apple.UserNotificationCenter", "UserNotificationCenter"),
        ("com.apple.SecurityAgent", "SecurityAgent"),
        ("com.apple.accessibility.universalAccessAuthWarn", "universalAccessAuthWarn"),
        ("com.apple.LocalAuthentication.UIAgent", "coreautha"),
        ("com.apple.coreservices.uiagent", "CoreServicesUIAgent"),
        ("com.apple.CoreLocationAgent", "CoreLocationAgent"),
    ]

    static func isPromptOwner(bundleIdentifier: String?, processName: String?) -> Bool {
        promptOwners.contains { owner in
            bundleIdentifier?.caseInsensitiveCompare(owner.bundle) == .orderedSame || processName == owner.name
        }
    }

    static func secureInputPID() -> pid_t? {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return nil }
        if let pid = (session["kCGSSessionSecureInputPID"] as? NSNumber)?.int32Value, pid > 0 { return pid }
        return nil
    }

    static func visiblePromptOwner(windowInfo: [[String: Any]]? = nil) -> String? {
        let info = windowInfo ?? (CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? [])
        for window in info {
            guard let pid = (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value else { continue }
            let name = window[kCGWindowOwnerName as String] as? String
            let bounds = (window[kCGWindowBounds as String] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0) } ?? .zero
            guard bounds.width > 40, bounds.height > 40, (window[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1 > 0 else { continue }
            let bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
            if isPromptOwner(bundleIdentifier: bundle, processName: name) {
                return name ?? bundle ?? "pid \(pid)"
            }
        }
        return nil
    }

    static func refusal() -> String? {
        if let pid = secureInputPID() {
            let owner = NSRunningApplication(processIdentifier: pid)
            let name = owner?.localizedName ?? owner?.bundleIdentifier ?? "pid \(pid)"
            return "Refused: secure keyboard input is on (held by \(name)); a password field or auth prompt has the keyboard. Nothing was sent. Ask the user to finish it, then retry."
        }
        if let owner = visiblePromptOwner() {
            return "Refused: \(owner) is showing a system security or consent prompt. Nothing was sent. The user must answer it; then retry."
        }
        return nil
    }

    static func check() throws {
        guard BackgroundPolicy.current.refuseSecurePrompts, let message = refusal() else { return }
        throw ComputerUseError.permissionDenied(message)
    }
}
