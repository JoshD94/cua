import Foundation

package extension Date {
    func isBefore(_ other: Date) -> Bool {
        timeIntervalSinceReferenceDate < other.timeIntervalSinceReferenceDate
    }

    func isAtOrAfter(_ other: Date) -> Bool {
        timeIntervalSinceReferenceDate >= other.timeIntervalSinceReferenceDate
    }
}
