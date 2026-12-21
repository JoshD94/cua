import CoreGraphics
import XCTest
@testable import OpenComputerUseKit

final class ForkPolicyTests: XCTestCase {
    func testBackgroundPolicyDefaultsKeepEverythingInTheBackground() {
        let policy = BackgroundPolicy.resolve(document: [:], environment: [:])
        XCTAssertFalse(policy.allowActivation)
        XCTAssertFalse(policy.allowAppLaunch)
        XCTAssertTrue(policy.launchHidden)
        XCTAssertTrue(policy.focusGuard)
        XCTAssertTrue(policy.refuseSecurePrompts)
    }

    func testBackgroundPolicyEnvironmentWinsOverConfig() {
        let document: [String: Any] = ["background": ["allowActivation": true, "focusGuard": false],
                                       "apps": ["blocked": ["Com.Example.App"], "allowed": ["com.apple.Terminal"]]]
        let policy = BackgroundPolicy.resolve(document: document, environment: [BackgroundPolicy.allowActivationKey: "0",
                                                                                BackgroundPolicy.blockedAppsKey: "a.b, c.d"])
        XCTAssertFalse(policy.allowActivation)
        XCTAssertFalse(policy.focusGuard)
        XCTAssertEqual(policy.blockedApps, ["com.example.app", "a.b", "c.d"])
        XCTAssertEqual(policy.allowedApps, ["com.apple.terminal"])
    }

    func testForkBlocklistCoversPasswordManagersTerminalsAndSettings() {
        for bundle in ["com.apple.keychainaccess", "com.apple.Terminal", "com.googlecode.iterm2",
                       "com.apple.systempreferences", "com.apple.Passwords", "com.apple.SecurityAgent"] {
            XCTAssertTrue(AppSafetyPolicy.forkBlockedBundleIdentifiers.contains(bundle), bundle)
        }
    }

    func testPromptOwnersMatchByBundleOrName() {
        XCTAssertTrue(SecurePromptGuard.isPromptOwner(bundleIdentifier: "com.apple.SecurityAgent", processName: nil))
        XCTAssertTrue(SecurePromptGuard.isPromptOwner(bundleIdentifier: nil, processName: "coreautha"))
        XCTAssertFalse(SecurePromptGuard.isPromptOwner(bundleIdentifier: "com.google.Chrome", processName: "Google Chrome"))
    }

    func testWindowTargetMatching() {
        let windows: [(windowID: CGWindowID?, title: String)] = [(10, "Inbox - Brave"), (11, "Agent work - Brave"), (12, "Agent work 2 - Brave")]
        XCTAssertEqual(try WindowTargeting.match(WindowTarget(windowID: 11), among: windows).get(), 1)
        XCTAssertEqual(try WindowTargeting.match(WindowTarget(title: "inbox"), among: windows).get(), 0)
        XCTAssertEqual(try WindowTargeting.match(WindowTarget(title: "agent work - brave"), among: windows).get(), 1)
        XCTAssertThrowsError(try WindowTargeting.match(WindowTarget(title: "Agent"), among: windows).get())
        XCTAssertThrowsError(try WindowTargeting.match(WindowTarget(windowID: 99), among: windows).get())
        XCTAssertThrowsError(try WindowTargeting.match(WindowTarget(windowID: 10, title: "Agent"), among: windows).get())
        XCTAssertTrue(WindowTarget(title: "").isEmpty)
    }

    func testTypedTextLanded() {
        XCTAssertTrue(typedTextLanded("hello world", before: "", after: "hello\u{00A0}world"))
        XCTAssertTrue(typedTextLanded("a\nb", before: "x", after: "xa\u{2029}b"))
        XCTAssertFalse(typedTextLanded("hello", before: "", after: ""))
        XCTAssertFalse(typedTextLanded("hello", before: "", after: "help"))
    }

    func testLaunchHiddenCanBeTurnedOff() {
        XCTAssertFalse(BackgroundPolicy.resolve(document: ["background": ["launchHidden": false]], environment: [:]).launchHidden)
        XCTAssertFalse(BackgroundPolicy.resolve(document: [:], environment: [BackgroundPolicy.launchHiddenKey: "0"]).launchHidden)
    }

    func testRemoteWindowTokenLayout() {
        let token = RemoteWindows.token(pid: 0x0102_0304, elementID: 42)
        XCTAssertEqual(token.count, 20)
        XCTAssertEqual(Array(token.prefix(4)), [0x04, 0x03, 0x02, 0x01])
        XCTAssertEqual(Array(token[8..<12]), [0x6f, 0x63, 0x6f, 0x63])
        XCTAssertEqual(token[12], 42)
    }

    func testPidQuery() {
        XCTAssertEqual(AppDiscovery.pidQuery("pid:123"), 123)
        XCTAssertEqual(AppDiscovery.pidQuery("PID: 7"), 7)
        XCTAssertNil(AppDiscovery.pidQuery("Google Chrome"))
    }

    func testToolsAcceptWindowTargets() {
        for tool in ToolDefinitions.all where !["list_apps", "query", "release_apps", "element_facts", "window_list", "window_capture", "window_record"].contains(tool.name) {
            let properties = tool.inputSchema["properties"] as? [String: Any] ?? [:]
            XCTAssertNotNil(properties["window_id"], tool.name)
            XCTAssertNotNil(properties["window_title"], tool.name)
        }
        let elementAt = ToolDefinitions.all.first { $0.name == "element_at" }
        XCTAssertEqual(elementAt?.annotations["readOnlyHint"] as? Bool, true)
        XCTAssertFalse(ComputerUseToolDispatcher.inputTools.contains("element_at"))
        let typeText = ToolDefinitions.all.first { $0.name == "type_text" }
        XCTAssertNotNil((typeText?.inputSchema["properties"] as? [String: Any])?["element_index"])
    }
}
