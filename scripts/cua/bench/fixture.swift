import AppKit

final class Fixture: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    let status = NSTextField(labelWithString: "Selected: none")
    let counter = NSTextField(labelWithString: "Clicks: 0")
    var clicks = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        window = NSWindow(contentRect: NSRect(x: 200, y: 200, width: 520, height: 760),
                          styleMask: [.titled], backing: .buffered, defer: false)
        window.title = "CUA Bench Fixture"
        window.isReleasedWhenClosed = false
        window.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) - 1)
        window.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 2
        let field = NSTextField(string: "")
        field.placeholderString = "Name"
        field.setAccessibilityLabel("Name")
        let check = NSButton(checkboxWithTitle: "I agree", target: nil, action: nil)
        stack.addArrangedSubview(status)
        stack.addArrangedSubview(counter)
        stack.addArrangedSubview(field)
        stack.addArrangedSubview(check)
        for i in 1...30 {
            let button = NSButton(title: "Item \(i)", target: self, action: #selector(pick(_:)))
            button.tag = i
            stack.addArrangedSubview(button)
        }
        let scroll = NSScrollView(frame: window.contentView!.bounds)
        scroll.autoresizingMask = [.width, .height]
        scroll.hasVerticalScroller = true
        scroll.documentView = stack
        stack.frame = NSRect(x: 0, y: 0, width: 500, height: 30 * 26 + 120)
        window.contentView = scroll
        window.orderFront(nil)
        let ttl = Double(CommandLine.arguments.dropFirst().first(where: { Double($0) != nil }) ?? "900") ?? 900
        DispatchQueue.main.asyncAfter(deadline: .now() + ttl) { NSApp.terminate(nil) }
    }

    @objc func pick(_ sender: NSButton) {
        clicks += 1
        status.stringValue = "Selected: \(sender.title)"
        counter.stringValue = "Clicks: \(clicks)"
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = Fixture()
app.delegate = delegate
app.run()
