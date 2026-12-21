import CoreGraphics
import XCTest
@testable import OpenComputerUseKit

final class SkyLightInputTests: XCTestCase {
    func testSkyClickRecipeSupportsAllButtonsAndTripleClick() throws {
        let singleRight = try skyClickEventRecipe(button: .right, clickCount: 1)
        XCTAssertEqual(singleRight.count, 5)
        XCTAssertEqual(singleRight[3].kind, .down(.right))
        XCTAssertEqual(singleRight[4].kind, .up(.right))

        let tripleLeft = try skyClickEventRecipe(button: .left, clickCount: 3)
        XCTAssertEqual(tripleLeft.count, 9)
        XCTAssertEqual(tripleLeft[7].clickState, 3)
        XCTAssertEqual(tripleLeft[8].clickState, 3)

        XCTAssertThrowsError(try skyClickEventRecipe(button: .left, clickCount: 0))
        XCTAssertThrowsError(try skyClickEventRecipe(button: .left, clickCount: 4))
    }

    func testValidateSkyClickArgumentsAllowsRightMiddleAndTripleClick() throws {
        XCTAssertNoThrow(try validateSkyClickArguments(method: .skyClick, mouseButton: "left", clickCount: 1))
        XCTAssertNoThrow(try validateSkyClickArguments(method: .skyClick, mouseButton: "right", clickCount: 1))
        XCTAssertNoThrow(try validateSkyClickArguments(method: .skyClick, mouseButton: "middle", clickCount: 2))
        XCTAssertNoThrow(try validateSkyClickArguments(method: .skyClick, mouseButton: "left", clickCount: 3))
        XCTAssertThrowsError(try validateSkyClickArguments(method: .skyClick, mouseButton: "side", clickCount: 1))
        XCTAssertThrowsError(try validateSkyClickArguments(method: .skyClick, mouseButton: "left", clickCount: 4))
    }

    func testMapCoordinateToWindowPointSupportsNormalizedAndImageScaling() throws {
        let bounds = CGRect(x: 100, y: 50, width: 1200, height: 800)
        let norm = try mapCoordinateToWindowPoint(x: 500, y: 250, imageWidth: nil, imageHeight: nil, normalized: true, windowBounds: bounds)
        XCTAssertEqual(norm.x, 600, accuracy: 0.01)
        XCTAssertEqual(norm.y, 200, accuracy: 0.01)

        let scaled = try mapCoordinateToWindowPoint(x: 300, y: 100, imageWidth: 600, imageHeight: 400, normalized: false, windowBounds: bounds)
        XCTAssertEqual(scaled.x, 600, accuracy: 0.01)
        XCTAssertEqual(scaled.y, 200, accuracy: 0.01)

        let clamped = try mapCoordinateToWindowPoint(x: 1200, y: -50, imageWidth: nil, imageHeight: nil, normalized: true, windowBounds: bounds)
        XCTAssertEqual(clamped.x, 1199, accuracy: 0.01)
        XCTAssertEqual(clamped.y, 0, accuracy: 0.01)
    }

    func testDragDeliveryPathPrefersSkyDragByDefault() {
        XCTAssertEqual(dragDeliveryPath(environment: [:], skyLightAvailable: true), .skyDrag)
        XCTAssertEqual(dragDeliveryPath(environment: [:], skyLightAvailable: false), .appPost)
        XCTAssertEqual(dragDeliveryPath(environment: ["OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS": "1"], skyLightAvailable: true), .global)
    }
}
