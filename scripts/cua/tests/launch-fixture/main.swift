import AppKit

typealias SetFront = @convention(c) (UnsafeRawPointer?, UInt32, UInt32) -> Int32
typealias ProcessForPID = @convention(c) (pid_t, UnsafeMutableRawPointer?) -> Int32

func forceFront() {
    NSApp.activate(ignoringOtherApps: true)
    guard let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY),
          let services = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY),
          let setSymbol = dlsym(sky, "SLPSSetFrontProcessWithOptions"), let psnSymbol = dlsym(services, "GetProcessForPID") else { return }
    let setFront = unsafeBitCast(setSymbol, to: SetFront.self)
    let processForPID = unsafeBitCast(psnSymbol, to: ProcessForPID.self)
    var psn = [UInt8](repeating: 0, count: 8)
    guard psn.withUnsafeMutableBytes({ processForPID(getpid(), $0.baseAddress) }) == 0 else { return }
    _ = psn.withUnsafeBytes { setFront($0.baseAddress, 0, 0x200) }
}

final class OffscreenWindow: NSWindow {
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

final class Fixture: NSObject, NSApplicationDelegate {
    let mode = Bundle.main.bundleIdentifier?.components(separatedBy: ".").last ?? "quiet"
    var windows: [NSWindow] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        if mode != "nowindow" && mode != "reopenactivates" { openWindow() }
        if mode == "activates" {
            forceFront()
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { forceFront() }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 300) { NSApp.terminate(nil) }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if windows.allSatisfy({ !$0.isVisible }) { openWindow() }
        if mode == "reopenactivates" { forceFront() }
        return false
    }

    func openWindow() {
        let window = OffscreenWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 300),
                                     styleMask: [.titled, .closable, .miniaturizable], backing: .buffered, defer: false)
        window.title = "Launch Fixture \(mode)"
        window.isReleasedWhenClosed = false
        let label = NSTextField(labelWithString: "Fixture ready: \(mode)")
        label.frame = NSRect(x: 20, y: 240, width: 380, height: 24)
        let button = NSButton(title: "Ping", target: nil, action: nil)
        button.frame = NSRect(x: 20, y: 200, width: 100, height: 30)
        window.contentView?.addSubview(label)
        window.contentView?.addSubview(button)
        window.setFrameOrigin(NSPoint(x: -20000, y: -20000))
        window.orderFront(nil)
        windows.append(window)
    }
}

let app = NSApplication.shared
let delegate = Fixture()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
