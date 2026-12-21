import Foundation

enum TimingLog {
    nonisolated(unsafe) static var enabled: Bool = {
        let value = ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_DEBUG_TIMING"]?
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        return ["1", "true", "yes", "on"].contains(value)
    }()

    static func now() -> TimeInterval {
        ProcessInfo.processInfo.systemUptime
    }

    static func log(_ label: String, since start: TimeInterval) {
        guard enabled else { return }
        fputs(String(format: "[open-computer-use] timing %@ %.1fms\n", label, (now() - start) * 1000), stderr)
    }

    static func measure<T>(_ label: String, _ body: () throws -> T) rethrows -> T {
        let start = now()
        defer { log(label, since: start) }
        return try body()
    }
}

enum InputTiming {
    static let typeChunkDelayDefaultMilliseconds = 20.0
    static let pressKeySettleDefaultMilliseconds = 100.0

    static func milliseconds(
        _ variable: String,
        default fallback: Double,
        environment: [String: String] = ProcessInfo.processInfo.environment
    ) -> TimeInterval {
        guard let raw = environment[variable], let ms = Double(raw) else { return fallback / 1000 }
        return max(0, ms) / 1000
    }

    static let focusRecordSettle = milliseconds("OPEN_COMPUTER_USE_FOCUS_RECORD_SETTLE_MS", default: 10)
    static let skyClickDelayScale: Double = {
        guard let raw = ProcessInfo.processInfo.environment["OPEN_COMPUTER_USE_SKY_CLICK_DELAY_SCALE"], let scale = Double(raw) else { return 0.2 }
        return max(0, scale)
    }()
    static let typeChunkDelay = milliseconds(
        "OPEN_COMPUTER_USE_TYPE_CHUNK_DELAY_MS",
        default: typeChunkDelayDefaultMilliseconds
    )
    static let pressKeySettle = milliseconds(
        "OPEN_COMPUTER_USE_PRESS_KEY_SETTLE_MS",
        default: pressKeySettleDefaultMilliseconds
    )
}

@discardableResult
func waitUntil(timeout: TimeInterval, interval: TimeInterval = 0.01, _ condition: () -> Bool) -> TimeInterval? {
    let start = TimingLog.now()
    while TimingLog.now() - start < timeout {
        if condition() {
            return TimingLog.now() - start
        }
        Thread.sleep(forTimeInterval: interval)
    }
    return nil
}
