import AppKit
import WebKit

final class OffscreenWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
    override var canBecomeMain: Bool { true }
    override var canBecomeKey: Bool { true }
}

final class Host: NSObject, NSApplicationDelegate {
    var window: OffscreenWindow!

    func applicationDidFinishLaunching(_ notification: Notification) {
        if !NSApp.isHidden { NSApp.hide(nil) }
        let url = URL(string: CommandLine.arguments.dropFirst().first ?? "about:blank")!
        let frame = NSRect(x: -30000, y: -30000, width: 900, height: 820)
        window = OffscreenWindow(contentRect: frame, styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
        window.title = "OCU focus gate"
        window.isReleasedWhenClosed = false
        let config = WKWebViewConfiguration()
        let web = WKWebView(frame: NSRect(origin: .zero, size: frame.size), configuration: config)
        web.autoresizingMask = [.width, .height]
        window.contentView = web
        if url.isFileURL {
            web.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
        } else {
            web.load(URLRequest(url: url))
        }
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.setFrame(frame, display: false)
        window.orderBack(nil)
        for name in [NSWindow.didMoveNotification, NSWindow.didChangeScreenNotification, NSApplication.didChangeScreenParametersNotification] {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in self?.guardPlacement() }
        }
        Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { [weak self] _ in self?.guardPlacement() }
    }

    private func agentScreenFrame() -> NSRect? {
        NSScreen.screens.first { $0.localizedName == "Open Computer Use" }?.frame
    }

    func guardPlacement() {
        let frame = window.frame
        let onAgent = agentScreenFrame().map { $0.intersects(frame) } ?? false
        let onUserScreen = NSScreen.screens.contains { $0.localizedName != "Open Computer Use" && $0.frame.intersects(frame) }
        if onAgent && !onUserScreen {
            if window.alphaValue != 1 { window.alphaValue = 1; window.ignoresMouseEvents = false }
        } else {
            if window.alphaValue != 0 { window.alphaValue = 0; window.ignoresMouseEvents = true }
            if onUserScreen { window.setFrameOrigin(NSPoint(x: -30000, y: -30000)) }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = Host()
app.delegate = delegate
app.run()
