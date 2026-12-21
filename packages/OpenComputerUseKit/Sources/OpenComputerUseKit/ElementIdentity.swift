import ApplicationServices
import Foundation

struct ElementIdentity: Equatable {
    let role: String?
    let subrole: String?
    let name: String?
    let identifier: String?
    let value: String?

    static let valueIsName: Set<String> = [kAXStaticTextRole as String, kAXPopUpButtonRole as String]

    init(role: String?, subrole: String?, title: String?, description: String?, identifier: String?, value: String?) {
        func text(_ string: String?) -> String? {
            string.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
        }
        self.role = text(role)
        self.subrole = text(subrole)
        name = text(title) ?? text(description)
        self.identifier = text(identifier)
        self.value = role.map(Self.valueIsName.contains) == true ? text(value) : nil
    }

    var described: String {
        [role, name.map { "\"\($0)\"" }].compactMap { $0 }.joined(separator: " ")
    }

    static func validate(index: String, recorded: ElementIdentity, now: ElementIdentity?) throws {
        guard recorded.role != nil, now == recorded else {
            throw ComputerUseError.stateUnavailable(
                "element \(index) no longer has the identity the snapshot showed, or could not be checked; call get_app_state again (nothing was sent)"
            )
        }
    }

    static func read(_ element: AXUIElement) throws -> ElementIdentity? {
        let names = [kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXIdentifierAttribute] as [String]
        var values: CFArray?
        let result = AXUIElementCopyMultipleAttributeValues(element, names as CFArray, AXCopyMultipleAttributeOptions(), &values)
        guard result == .success, let list = values as? [AnyObject], list.count == names.count else { return nil }
        var read: [String: String] = [:]
        for (name, value) in zip(names, list) {
            if CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == .axError {
                var error = AXError.failure
                guard AXValueGetValue(value as! AXValue, .axError, &error), error == .attributeUnsupported || error == .noValue else { return nil }
            } else if let text = value as? String { read[name] = text }
            else if !(value is NSNull) { return nil }
        }
        let role = read[kAXRoleAttribute], subrole = read[kAXSubroleAttribute]
        guard role != nil else { return nil }
        var value: String?
        if valueIsName.contains(role!), !isSecureTextField(subrole: subrole) {
            var raw: CFTypeRef?
            let error = AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &raw)
            guard error == .success || error == .attributeUnsupported || error == .noValue else { return nil }
            value = raw as? String
        }
        return ElementIdentity(role: role, subrole: subrole, title: read[kAXTitleAttribute],
                               description: read[kAXDescriptionAttribute], identifier: read[kAXIdentifierAttribute], value: value)
    }
}
