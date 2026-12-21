import CoreGraphics
import Foundation
import XCTest
@testable import OpenComputerUseKit

final class AgentDisplayGuardTests: XCTestCase {
    func testTouchesCountsSharedEdgesAndCornersButNotGaps() {
        let main = CGRect(x: 0, y: 0, width: 1470, height: 956)
        XCTAssertTrue(AgentDisplay.touches(CGRect(x: 1470, y: 956, width: 960, height: 540), [main]))
        XCTAssertTrue(AgentDisplay.touches(CGRect(x: 1470, y: 100, width: 960, height: 540), [main]))
        XCTAssertTrue(AgentDisplay.touches(CGRect(x: 200, y: 956, width: 960, height: 540), [main]))
        XCTAssertFalse(AgentDisplay.touches(CGRect(x: 1670, y: 1156, width: 960, height: 540), [main]))
    }

    func testTransientBoundsOverlappingTheUserDisplayAreNotAPlacement() {
        let main = CGRect(x: 0, y: 0, width: 1470, height: 956)
        XCTAssertTrue(AgentDisplay.overlaps(main, CGRect(x: 0, y: 0, width: 960, height: 540)))
        XCTAssertTrue(AgentDisplay.overlaps(main, CGRect(x: 0, y: 0, width: 1920, height: 1080)))
        XCTAssertFalse(AgentDisplay.overlaps(main, CGRect(x: -1920, y: 956, width: 1920, height: 1080)))
        XCTAssertFalse(AgentDisplay.overlaps(main, CGRect(x: 1470, y: 0, width: 1920, height: 1080)))
    }

    func testCornerAvoidsHotCornersAndPrefersBottomLeft() {
        XCTAssertEqual(AgentDisplayCorner.preferred(hotCorners: ["tr": 2, "bl": 1, "br": 2]), .bottomLeft)
        XCTAssertEqual(AgentDisplayCorner.preferred(hotCorners: ["bl": 4, "br": 2]), .topLeft)
        XCTAssertEqual(AgentDisplayCorner.preferred(hotCorners: ["bl": 4, "tl": 5, "br": 2]), .topRight)
        XCTAssertEqual(AgentDisplayCorner.preferred(hotCorners: ["bl": 4, "tl": 5, "br": 2, "tr": 3]), .bottomLeft)
    }

    func testCornerOriginsTouchOnlyAtOnePoint() throws {
        let main = CGRect(x: 0, y: 0, width: 1470, height: 956)
        let size = CGSize(width: 1920, height: 1080)
        let expected: [AgentDisplayCorner: CGPoint] = [
            .bottomLeft: CGPoint(x: -1920, y: 956), .topLeft: CGPoint(x: -1920, y: -1080),
            .bottomRight: CGPoint(x: 1470, y: 956), .topRight: CGPoint(x: 1470, y: -1080),
        ]
        for (corner, origin) in expected {
            let placed = try XCTUnwrap(agentDisplayCornerOrigin(userDisplays: [main], size: size, corner: corner))
            XCTAssertEqual(placed, origin)
            XCTAssertFalse(AgentDisplay.overlaps(main, CGRect(origin: placed, size: size)))
        }
    }

    func testPointerDistanceToTheAgentDisplay() {
        let agent = CGRect(x: -1920, y: 956, width: 1920, height: 1080)
        XCTAssertEqual(pointerDistance(CGPoint(x: -10, y: 1000), to: agent), 0)
        XCTAssertEqual(pointerDistance(CGPoint(x: 0, y: 955), to: agent), 1)
        XCTAssertEqual(pointerDistance(CGPoint(x: 150, y: 756), to: agent), 250)
        XCTAssertGreaterThan(pointerDistance(CGPoint(x: 1469, y: 955), to: agent), 1000)
    }

    func testEventLineIsOneJSONObjectWithSourceEventAndTime() throws {
        let date = Date(timeIntervalSince1970: 1_800_000_000)
        let data = try XCTUnwrap(AgentEventLog.line("pointer_on_agent_display", fields: ["parked": 1, "pointer": "1619,1219"], date: date))
        XCTAssertEqual(data.last, 0x0A)
        XCTAssertEqual(data.filter { $0 == 0x0A }.count, 1)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(object["src"] as? String, "ocu")
        XCTAssertEqual(object["ev"] as? String, "pointer_on_agent_display")
        XCTAssertEqual(object["parked"] as? Int, 1)
        XCTAssertEqual(object["ts"] as? String, AgentEventLog.timestamp(date))
        XCTAssertTrue(AgentEventLog.timestamp(date).hasPrefix("2027-01-15T"))
        XCTAssertTrue(AgentEventLog.fileName(for: date).hasPrefix("cua-20"))
        XCTAssertTrue(AgentEventLog.fileName(for: date).hasSuffix(".jsonl"))
    }
}
