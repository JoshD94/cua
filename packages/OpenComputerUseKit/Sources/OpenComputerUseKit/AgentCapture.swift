import AppKit
import AVFoundation
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ScreenCaptureKit

enum AgentCapture {
    struct WindowInfo {
        let id: CGWindowID
        let pid: pid_t
        let owner: String
        let bundleID: String?
        let title: String
        let bounds: CGRect
        let onScreen: Bool
        let order: Int

        var line: String {
            "\(id) \(owner) \"\(title)\" \(Int(bounds.width))x\(Int(bounds.height)) at \(Int(bounds.minX)),\(Int(bounds.minY))\(onScreen ? "" : " (off-screen or other Space)")"
        }
    }

    static func windows(pid: pid_t? = nil) -> [WindowInfo] {
        let onScreenIDs = Set((CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? [])
            .compactMap { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value })
        let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
        var bundles: [pid_t: String?] = [:]
        return list.enumerated().compactMap { offset, info in
            guard
                let number = info[kCGWindowNumber as String] as? NSNumber,
                let ownerPID = info[kCGWindowOwnerPID as String] as? pid_t,
                pid == nil || ownerPID == pid,
                let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
                let boundsDictionary = info[kCGWindowBounds as String] as? NSDictionary,
                let bounds = CGRect(dictionaryRepresentation: boundsDictionary),
                bounds.width >= 80, bounds.height >= 60
            else { return nil }
            let alpha = info[kCGWindowAlpha as String] as? Double ?? 1
            guard alpha > 0 else { return nil }
            if bundles[ownerPID] == nil {
                bundles[ownerPID] = .some(NSRunningApplication(processIdentifier: ownerPID)?.bundleIdentifier)
            }
            return WindowInfo(
                id: number.uint32Value, pid: ownerPID,
                owner: info[kCGWindowOwnerName as String] as? String ?? "?",
                bundleID: bundles[ownerPID] ?? nil,
                title: info[kCGWindowName as String] as? String ?? "",
                bounds: bounds, onScreen: onScreenIDs.contains(number.uint32Value), order: offset)
        }
    }

    static func resolve(_ arguments: [String: Any]) throws -> WindowInfo {
        if let raw = arguments["window_id"] {
            guard let number = (raw as? NSNumber)?.uint32Value ?? (raw as? String).flatMap({ UInt32($0) }) else {
                throw ComputerUseError.invalidArguments("window_id must be an integer")
            }
            guard let window = windows().first(where: { $0.id == number }) else {
                throw ComputerUseError.message("No window \(number). List windows with window_list.")
            }
            if AppSafetyPolicy.isBlocked(bundleIdentifier: window.bundleID) {
                throw AppSafetyPolicy.permissionDenied(bundleIdentifier: window.bundleID ?? "")
            }
            return window
        }
        guard let app = arguments["app"] as? String, !app.isEmpty else {
            throw ComputerUseError.invalidArguments("Pass window_id, or app with an optional title")
        }
        let descriptor = try AppDiscovery.resolveRunning(app)
        let candidates = windows(pid: descriptor.pid)
        guard !candidates.isEmpty else { throw ComputerUseError.message("\(descriptor.name) has no capturable windows") }
        if let title = (arguments["title"] as? String)?.lowercased(), !title.isEmpty {
            let matches = candidates.filter { $0.title.lowercased().contains(title) }
            guard let first = matches.first else {
                throw ComputerUseError.message("No \(descriptor.name) window title contains \"\(title)\". Windows:\n" + candidates.map(\.line).joined(separator: "\n"))
            }
            return first
        }
        return candidates.first(where: \.onScreen) ?? candidates[0]
    }

    static func captureFrame(_ window: WindowInfo, timeout: TimeInterval = 5) -> (CGImage, String)? {
        if let image = SkyLightSPI.shared.hardwareCaptureWindow(window.id) { return (image, "hw") }
        let id = window.id
        let bounds = window.bounds
        let scale = NSScreen.screens.first(where: { $0.frame.intersects(bounds) })?.backingScaleFactor ?? 2
        let image = try? BlockingAsyncBridge.run(timeout: timeout) { () async throws -> CGImage? in
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            guard let scWindow = content.windows.first(where: { $0.windowID == id }) else { return nil }
            let configuration = SCStreamConfiguration()
            configuration.width = max(1, Int(bounds.width * scale))
            configuration.height = max(1, Int(bounds.height * scale))
            configuration.showsCursor = false
            configuration.ignoreShadowsSingleWindow = true
            return try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: scWindow), configuration: configuration)
        }
        return image.flatMap { $0 }.map { ($0, "sck") }
    }

    static func list(_ arguments: [String: Any]) throws -> ToolCallResult {
        var pid: pid_t?
        if let app = arguments["app"] as? String, !app.isEmpty { pid = try AppDiscovery.resolveRunning(app).pid }
        let found = windows(pid: pid).filter { !AppSafetyPolicy.isBlocked(bundleIdentifier: $0.bundleID) }
        return .text(found.isEmpty ? "(no windows)" : "id app \"title\" size at x,y (front to back)\n" + found.map(\.line).joined(separator: "\n"))
    }

    static func capture(_ arguments: [String: Any]) throws -> ToolCallResult {
        let started = Date()
        let window = try resolve(arguments)
        guard let frame = captureFrame(window) else {
            throw ComputerUseError.message("Could not capture window \(window.id); Screen Recording permission may be missing")
        }
        let (image, engine) = frame
        var config = ImageCaptureConfig.defaults
        config.format = (arguments["format"] as? String).map { $0 == "jpeg" ? "jpg" : $0 } ?? "jpg"
        config.jpegQuality = CGFloat((arguments["quality"] as? NSNumber)?.doubleValue ?? 0.75)
        config.maxDimension = CGFloat((arguments["max_edge"] as? NSNumber)?.doubleValue ?? 1280)
        let encoded = encodeScreenshot(for: image, config: config)
        guard let data = encoded.data else { throw ComputerUseError.message(encoded.note ?? "encoding failed") }
        let ms = Int(Date().timeIntervalSince(started) * 1000)
        let scale = min(1, (config.maxDimension ?? CGFloat(max(image.width, image.height))) / CGFloat(max(image.width, image.height)))
        let note = "window \(window.id) \(window.owner) \"\(window.title)\" \(Int(window.bounds.width))x\(Int(window.bounds.height)) pt; image \(Int(CGFloat(image.width) * scale))x\(Int(CGFloat(image.height) * scale)) px; \(engine) \(ms) ms"
        return ToolCallResult(content: [.screenshotImage(data), .text(note)])
    }

    static func record(_ arguments: [String: Any]) throws -> ToolCallResult {
        let action = arguments["action"] as? String ?? "start"
        switch action {
        case "start":
            let window = try resolve(arguments)
            let number = { (key: String, fallback: Double) in (arguments[key] as? NSNumber)?.doubleValue ?? fallback }
            let recorder = try WindowRecorder(
                window: window,
                fps: min(30, max(1, number("fps", 8))),
                maxSeconds: min(1800, max(1, number("max_seconds", 120))),
                maxBytes: Int64(min(2000, max(1, number("max_mb", 100))) * 1_000_000),
                maxEdge: min(3840, max(160, number("max_edge", 1600))),
                path: arguments["path"] as? String)
            RecorderRegistry.shared.add(recorder)
            try recorder.start()
            return .text(json(recorder.summary()))
        case "stop":
            guard let id = arguments["id"] as? String, let recorder = RecorderRegistry.shared.get(id) else {
                throw ComputerUseError.invalidArguments("stop needs the id of a running or finished recording")
            }
            return .text(json(recorder.stop()))
        case "status":
            guard let id = arguments["id"] as? String, let recorder = RecorderRegistry.shared.get(id) else {
                throw ComputerUseError.invalidArguments("status needs a recording id")
            }
            return .text(json(recorder.summary()))
        case "list":
            return .text(json(RecorderRegistry.shared.all().map { $0.summary() }))
        default:
            throw ComputerUseError.invalidArguments("action must be start, stop, status or list")
        }
    }

    static func json(_ value: Any) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]),
              let text = String(data: data, encoding: .utf8) else { return "{}" }
        return text
    }
}

final class RecorderRegistry: @unchecked Sendable {
    static let shared = RecorderRegistry()
    private let lock = NSLock()
    private var recorders: [String: WindowRecorder] = [:]

    func add(_ recorder: WindowRecorder) { lock.withLock { recorders[recorder.id] = recorder } }
    func get(_ id: String) -> WindowRecorder? { lock.withLock { recorders[id] } }
    func all() -> [WindowRecorder] { lock.withLock { Array(recorders.values) }.sorted { $0.id < $1.id } }
}

final class WindowRecorder: @unchecked Sendable {
    let id: String
    let path: String
    private let window: AgentCapture.WindowInfo
    private let fps: Double
    private let maxSeconds: Double
    private let maxBytes: Int64
    private let queue: DispatchQueue
    private var timer: DispatchSourceTimer?
    private var writer: AVAssetWriter?
    private var input: AVAssetWriterInput?
    private var adaptor: AVAssetWriterInputPixelBufferAdaptor?
    private let size: CGSize
    private var startTime: CFAbsoluteTime = 0
    private var frames = 0
    private var droppedFrames = 0
    private var lastFrameTime: CFAbsoluteTime = 0
    private var state = "starting"
    private var stopReason: String?
    private var finishedAt: CFAbsoluteTime?
    private let finished = DispatchSemaphore(value: 0)

    init(window: AgentCapture.WindowInfo, fps: Double, maxSeconds: Double, maxBytes: Int64, maxEdge: Double, path: String?) throws {
        let stamp = ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "")
        id = "rec-\(stamp)-\(window.id)"
        let directory = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Caches/cua/recordings")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        self.path = path ?? directory.appendingPathComponent("\(id).mp4").path
        self.window = window
        self.fps = fps
        self.maxSeconds = maxSeconds
        self.maxBytes = maxBytes
        queue = DispatchQueue(label: "cua.record.\(window.id)", qos: .userInitiated)
        let scale = NSScreen.screens.first(where: { $0.frame.intersects(window.bounds) })?.backingScaleFactor ?? 2
        var width = window.bounds.width * scale, height = window.bounds.height * scale
        let factor = min(1, maxEdge / max(width, height))
        width = (width * factor / 2).rounded(.down) * 2
        height = (height * factor / 2).rounded(.down) * 2
        size = CGSize(width: max(2, width), height: max(2, height))
    }

    func start() throws {
        let url = URL(fileURLWithPath: path)
        try? FileManager.default.removeItem(at: url)
        let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        let bitrate = max(500_000, Int(size.width * size.height * fps * 0.08))
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264,
            AVVideoWidthKey: Int(size.width),
            AVVideoHeightKey: Int(size.height),
            AVVideoCompressionPropertiesKey: [
                AVVideoAverageBitRateKey: bitrate,
                AVVideoMaxKeyFrameIntervalKey: Int(fps * 4),
                AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
            ],
        ])
        input.expectsMediaDataInRealTime = true
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            kCVPixelBufferWidthKey as String: Int(size.width),
            kCVPixelBufferHeightKey as String: Int(size.height),
        ])
        guard writer.canAdd(input) else { throw ComputerUseError.message("cannot add video input") }
        writer.add(input)
        guard writer.startWriting() else { throw ComputerUseError.message("cannot start writer: \(writer.error?.localizedDescription ?? "?")") }
        writer.startSession(atSourceTime: .zero)
        self.writer = writer
        self.input = input
        self.adaptor = adaptor
        startTime = CFAbsoluteTimeGetCurrent()
        state = "recording"
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now(), repeating: 1 / fps, leeway: .milliseconds(5))
        timer.setEventHandler { [weak self] in self?.tick() }
        self.timer = timer
        timer.resume()
    }

    private func tick() {
        guard state == "recording", let input, let adaptor else { return }
        let now = CFAbsoluteTimeGetCurrent()
        let elapsed = now - startTime
        if elapsed >= maxSeconds { return finish(reason: "max_seconds") }
        if frames % Int(max(1, fps)) == 0, currentBytes() >= Int64(Double(maxBytes) * 0.97) { return finish(reason: "max_mb") }
        guard input.isReadyForMoreMediaData else { droppedFrames += 1; return }
        guard let image = AgentCapture.captureFrame(window, timeout: 1)?.0 else {
            droppedFrames += 1
            if now - max(lastFrameTime, startTime) > 1.5 { finish(reason: "window_unavailable") }
            return
        }
        guard let pool = adaptor.pixelBufferPool else { droppedFrames += 1; return }
        var buffer: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer)
        guard let buffer else { droppedFrames += 1; return }
        CVPixelBufferLockBaseAddress(buffer, [])
        if let context = CGContext(
            data: CVPixelBufferGetBaseAddress(buffer), width: Int(size.width), height: Int(size.height), bitsPerComponent: 8,
            bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
        {
            context.setFillColor(CGColor(gray: 0, alpha: 1))
            context.fill(CGRect(origin: .zero, size: size))
            let scale = min(size.width / CGFloat(image.width), size.height / CGFloat(image.height))
            let drawn = CGSize(width: CGFloat(image.width) * scale, height: CGFloat(image.height) * scale)
            context.interpolationQuality = .medium
            context.draw(image, in: CGRect(x: (size.width - drawn.width) / 2, y: (size.height - drawn.height) / 2, width: drawn.width, height: drawn.height))
        }
        CVPixelBufferUnlockBaseAddress(buffer, [])
        let time = CMTime(seconds: elapsed, preferredTimescale: 600)
        if adaptor.append(buffer, withPresentationTime: time) { frames += 1; lastFrameTime = now } else { droppedFrames += 1 }
    }

    private func currentBytes() -> Int64 {
        ((try? FileManager.default.attributesOfItem(atPath: path)[.size]) as? NSNumber)?.int64Value ?? 0
    }

    private func finish(reason: String) {
        guard state == "recording" else { return }
        state = "finishing"
        stopReason = reason
        timer?.cancel()
        timer = nil
        input?.markAsFinished()
        let end = CMTime(seconds: CFAbsoluteTimeGetCurrent() - startTime, preferredTimescale: 600)
        writer?.endSession(atSourceTime: end)
        writer?.finishWriting { [weak self] in
            guard let self else { return }
            self.queue.async {
                self.state = self.writer?.status == .completed ? "finished" : "failed"
                self.finishedAt = CFAbsoluteTimeGetCurrent()
                self.finished.signal()
            }
        }
    }

    func stop() -> [String: Any] {
        queue.sync { finish(reason: stopReason ?? "stopped") }
        _ = finished.wait(timeout: .now() + 30)
        finished.signal()
        return summary()
    }

    func summary() -> [String: Any] {
        queue.sync {
            var result: [String: Any] = [
                "id": id, "path": path, "state": state, "frames": frames, "dropped_frames": droppedFrames,
                "fps": fps, "width": Int(size.width), "height": Int(size.height), "bytes": currentBytes(),
                "seconds": ((finishedAt ?? CFAbsoluteTimeGetCurrent()) - startTime).rounded(toPlaces: 2),
                "window": ["id": Int(window.id), "app": window.owner, "title": window.title],
                "limits": ["max_seconds": maxSeconds, "max_mb": Double(maxBytes) / 1_000_000],
            ]
            if let stopReason { result["stop_reason"] = stopReason }
            if state == "failed" { result["error"] = writer?.error?.localizedDescription ?? "unknown" }
            return result
        }
    }
}

private extension Double {
    func rounded(toPlaces places: Int) -> Double {
        let factor = pow(10, Double(places))
        return (self * factor).rounded() / factor
    }
}

extension AgentCapture {
    static let toolNames: Set<String> = ["window_list", "window_capture", "window_record"]

    static func dispatch(name: String, arguments: [String: Any]) throws -> ToolCallResult? {
        switch name {
        case "window_list": return try list(arguments)
        case "window_capture": return try capture(arguments)
        case "window_record": return try record(arguments)
        default: return nil
        }
    }

    static var toolDefinitions: [ToolDefinition] {
        let target: [String: Any] = [
            "app": ["type": "string", "description": "App name or bundle identifier"],
            "title": ["type": "string", "description": "Case-insensitive window title substring; default is the front-most window of the app"],
            "window_id": ["type": "integer", "description": "CGWindowID from window_list"],
        ]
        func schema(_ extra: [String: Any], required: [String] = []) -> [String: Any] {
            ["type": "object", "properties": target.merging(extra) { $1 }, "required": required, "additionalProperties": false]
        }
        return [
            ToolDefinition(
                name: "window_list",
                description: "List capturable windows (all apps, or one app) front to back with ids, titles and sizes. Read-only.",
                annotations: ["readOnlyHint": true, "destructiveHint": false, "openWorldHint": false],
                inputSchema: ["type": "object", "properties": ["app": target["app"]!], "additionalProperties": false]),
            ToolDefinition(
                name: "window_capture",
                description: "Capture one window as an image without activating, raising or focusing it; works for covered windows and other Spaces.",
                annotations: ["readOnlyHint": true, "destructiveHint": false, "openWorldHint": false],
                inputSchema: schema([
                    "format": ["type": "string", "enum": ["jpg", "png"], "description": "Default jpg"],
                    "quality": ["type": "number", "minimum": 0.1, "maximum": 1, "description": "JPEG quality, default 0.75"],
                    "max_edge": ["type": "integer", "minimum": 64, "maximum": 8192, "description": "Longest side in pixels, default 1280"],
                ])),
            ToolDefinition(
                name: "window_record",
                description: "Record one window to an H.264 MP4 without focusing it. action=start (returns id and path), stop, status or list. Stops by itself at max_seconds, max_mb or when the window goes away.",
                annotations: ["destructiveHint": false, "openWorldHint": false],
                inputSchema: schema([
                    "action": ["type": "string", "enum": ["start", "stop", "status", "list"]],
                    "id": ["type": "string", "description": "Recording id for stop/status"],
                    "fps": ["type": "number", "minimum": 1, "maximum": 30, "description": "Default 8"],
                    "max_seconds": ["type": "number", "minimum": 1, "maximum": 1800, "description": "Default 120"],
                    "max_mb": ["type": "number", "minimum": 1, "maximum": 2000, "description": "Default 100"],
                    "max_edge": ["type": "integer", "minimum": 160, "maximum": 3840, "description": "Longest output side in pixels, default 1600"],
                    "path": ["type": "string", "description": "Output .mp4 path; default ~/Library/Caches/cua/recordings/<id>.mp4"],
                ], required: ["action"])),
        ]
    }
}
