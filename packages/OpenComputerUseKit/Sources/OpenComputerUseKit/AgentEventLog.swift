import Foundation

enum AgentEventLog {
    private static let queue = DispatchQueue(label: "ocu.event-log", qos: .utility)

    static var directory: URL? {
        let environment = ProcessInfo.processInfo.environment
        if let custom = environment["CUA_LOG_DIR"], !custom.isEmpty {
            return custom == "off" ? nil : URL(fileURLWithPath: custom, isDirectory: true)
        }
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/cua", isDirectory: true)
    }

    static func line(_ event: String, fields: [String: Any], date: Date = Date()) -> Data? {
        var record = fields
        record["src"] = "ocu"
        record["ev"] = event
        record["ts"] = timestamp(date)
        guard JSONSerialization.isValidJSONObject(record),
              var data = try? JSONSerialization.data(withJSONObject: record, options: [.sortedKeys]) else { return nil }
        data.append(0x0A)
        return data
    }

    static func timestamp(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    static func fileName(for date: Date) -> String {
        let parts = Calendar.current.dateComponents([.year, .month, .day], from: date)
        return String(format: "cua-%04d-%02d-%02d.jsonl", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    static func write(_ event: String, _ fields: [String: Any] = [:]) {
        guard let directory else { return }
        let date = Date()
        guard let data = line(event, fields: fields, date: date) else { return }
        queue.async {
            let url = directory.appendingPathComponent(fileName(for: date))
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let fd = open(url.path, O_WRONLY | O_APPEND | O_CREAT, 0o644)
            guard fd >= 0 else { return }
            defer { close(fd) }
            _ = data.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
        }
    }
}
