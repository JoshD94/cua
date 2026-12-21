import AppKit
import Darwin

typealias GetFrontProcess = @convention(c) (UnsafeMutableRawPointer) -> Int32
typealias GetProcessPID = @convention(c) (UnsafeRawPointer, UnsafeMutablePointer<pid_t>) -> Int32

let skyLight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
let carbon = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY)
let getFront: GetFrontProcess? = dlsym(skyLight, "_SLPSGetFrontProcess").map { unsafeBitCast($0, to: GetFrontProcess.self) }
let getPID: GetProcessPID? = dlsym(carbon, "GetProcessPID").map { unsafeBitCast($0, to: GetProcessPID.self) }

func frontPID() -> pid_t? {
    guard let getFront, let getPID else { return NSWorkspace.shared.frontmostApplication?.processIdentifier }
    var psn = [UInt8](repeating: 0, count: 8)
    guard psn.withUnsafeMutableBytes({ getFront($0.baseAddress!) }) == 0 else { return nil }
    var pid: pid_t = 0
    guard psn.withUnsafeBytes({ getPID($0.baseAddress!, &pid) }) == 0, pid > 0 else { return nil }
    return pid
}

func describe(_ pid: pid_t?) -> String {
    guard let pid else { return "none" }
    let bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? "?"
    return "\(bundle)(\(pid))"
}

func displayCount() -> Int {
    var count: UInt32 = 0
    return CGGetActiveDisplayList(0, nil, &count) == .success ? Int(count) : -1
}

let args = Array(CommandLine.arguments.dropFirst())
let seconds = args.first(where: { Double($0) != nil }).flatMap(Double.init) ?? 60
let withPointer = args.contains("--pointer")
let fmt = DateFormatter()
fmt.dateFormat = "HH:mm:ss.SSS"
setvbuf(stdout, nil, _IOLBF, 0)

func line() -> String {
    var text = "front=\(describe(frontPID())) displays=\(displayCount())"
    if withPointer {
        let m = NSEvent.mouseLocation
        text += " pointer=\(Int(m.x)),\(Int(m.y))"
    }
    return text
}

if let i = args.firstIndex(of: "--windows"), i + 1 < args.count, let pid = Int32(args[i + 1]) {
    var count: UInt32 = 0
    var ids = [CGDirectDisplayID](repeating: 0, count: 16)
    CGGetActiveDisplayList(16, &ids, &count)
    let screens = ids.prefix(Int(count)).map { CGDisplayBounds($0) }
    let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    for w in info where (w[kCGWindowOwnerPID as String] as? Int32) == pid && (w[kCGWindowLayer as String] as? Int) == 0 {
        let b = (w[kCGWindowBounds as String] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0) } ?? .zero
        guard screens.contains(where: { $0.intersects(b) }) else { continue }
        print("\(w[kCGWindowNumber as String] ?? 0) \(Int(b.minX)),\(Int(b.minY)) \(Int(b.width))x\(Int(b.height))")
    }
    exit(0)
}

if args.contains("--once") {
    print(line())
    exit(0)
}

signal(SIGTERM) { _ in exit(0) }
signal(SIGINT) { _ in exit(0) }
signal(SIGHUP, SIG_IGN)
let end = Date().addingTimeInterval(seconds)
var last = ""
while Date() < end {
    let current = line()
    if current != last {
        print("\(fmt.string(from: Date())) \(current)")
        last = current
    }
    usleep(10_000)
}
