import Carbon.HIToolbox
import CoreGraphics
import XCTest
@testable import OpenComputerUseKit

final class KeyPressParserTests: XCTestCase {
    private func parse(_ spec: String) throws -> (CGKeyCode, Set<UInt64>) {
        let parsed = try KeyPressParser.parse(spec)
        return (parsed.keyCode, Set(parsed.modifiers.map { $0.flag.rawValue }))
    }

    func testPunctuationThatWasRefusedNowMaps() throws {
        XCTAssertEqual(try parse(",").0, CGKeyCode(kVK_ANSI_Comma))
        XCTAssertEqual(try parse("comma").0, CGKeyCode(kVK_ANSI_Comma))
        XCTAssertEqual(try parse(";").0, CGKeyCode(kVK_ANSI_Semicolon))
        XCTAssertEqual(try parse("semicolon").0, CGKeyCode(kVK_ANSI_Semicolon))
        XCTAssertEqual(try parse("cmd+\\").0, CGKeyCode(kVK_ANSI_Backslash))
        XCTAssertEqual(try parse("cmd+backslash").1, [CGEventFlags.maskCommand.rawValue])
        XCTAssertEqual(try parse("shift+;").1, [CGEventFlags.maskShift.rawValue])
    }

    func testShiftedSymbolsAddShiftOnce() throws {
        let colon = try parse(":")
        XCTAssertEqual(colon.0, CGKeyCode(kVK_ANSI_Semicolon))
        XCTAssertEqual(colon.1, [CGEventFlags.maskShift.rawValue])
        XCTAssertEqual(try KeyPressParser.parse("shift+(").modifiers.count, 1)
        XCTAssertEqual(try parse("(").0, CGKeyCode(kVK_ANSI_9))
    }

    func testPlusKeyAndExistingKeysStillWork() throws {
        let plus = try parse("cmd++")
        XCTAssertEqual(plus.0, CGKeyCode(kVK_ANSI_Equal))
        XCTAssertEqual(plus.1, [CGEventFlags.maskCommand.rawValue, CGEventFlags.maskShift.rawValue])
        XCTAssertEqual(try parse("+").0, CGKeyCode(kVK_ANSI_Equal))
        XCTAssertEqual(try parse("Return").0, CGKeyCode(kVK_Return))
        XCTAssertEqual(try parse("cmd+alt+0").1, [CGEventFlags.maskCommand.rawValue, CGEventFlags.maskAlternate.rawValue])
        XCTAssertEqual(try parse("Shift + Down").0, CGKeyCode(kVK_DownArrow))
        XCTAssertThrowsError(try KeyPressParser.parse("cmd+nope"))
        XCTAssertThrowsError(try KeyPressParser.parse(""))
    }
}
