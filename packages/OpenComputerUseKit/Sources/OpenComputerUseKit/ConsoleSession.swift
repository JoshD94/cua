import CoreGraphics
import Darwin
import Foundation
import Security

enum ConsoleSessionState: Equatable {
    case locked, unlocked, unavailable

    static func current() -> ConsoleSessionState {
        var sessionID = SecuritySessionId()
        var attributes = SessionAttributeBits()
        guard SessionGetInfo(callerSecuritySession, &sessionID, &attributes) == errSecSuccess,
              attributes.contains(.sessionHasGraphicAccess) else { return .unavailable }
        return from(dictionary: CGSessionCopyCurrentDictionary() as? [String: Any], effectiveUserID: geteuid(), securitySessionID: sessionID)
    }

    static func from(dictionary: [String: Any]?, effectiveUserID: UInt32, securitySessionID: UInt32?) -> ConsoleSessionState {
        guard let dictionary,
              boolean(dictionary[kCGSessionOnConsoleKey as String]) == true,
              boolean(dictionary[kCGSessionLoginDoneKey as String]) == true,
              let uid = unsignedNumber(dictionary[kCGSessionUserIDKey as String]),
              let auditID = securitySessionID, auditID != 0,
              uid == effectiveUserID, uid != 0 else { return .unavailable }
        if let observedAuditID = dictionary["kCGSSessionAuditIDKey"], unsignedNumber(observedAuditID) != auditID { return .unavailable }
        guard let value = dictionary["CGSSessionScreenIsLocked"] else { return .unlocked }
        guard let locked = boolean(value) else { return .unavailable }
        return locked ? .locked : .unlocked
    }

    private static func boolean(_ value: Any?) -> Bool? {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }

    private static func unsignedNumber(_ value: Any?) -> UInt32? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
        let value = number.doubleValue
        guard value.isFinite, value >= 0, value <= Double(UInt32.max), value.rounded(.towardZero) == value else { return nil }
        return UInt32(value)
    }
}

func requireUsableComputerUseSession(_ state: ConsoleSessionState = .current()) throws {
    switch state {
    case .unlocked:
        return
    case .locked:
        throw ComputerUseError.stateUnavailable("The Mac is locked; unlock it to use Computer Use.")
    case .unavailable:
        throw ComputerUseError.stateUnavailable("No completed GUI session for the current console user is available. Computer Use cannot operate a login, switched-user, or unknown session.")
    }
}

public let openComputerUseTurnEndedNotificationName = Notification.Name("com.ifuryst.opencomputeruse.turn-ended")

public func postOpenComputerUseTurnEndedNotification() {
    DistributedNotificationCenter.default().postNotificationName(openComputerUseTurnEndedNotificationName, object: nil, userInfo: nil, deliverImmediately: true)
}
