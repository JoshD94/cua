import test from "node:test";
import assert from "node:assert/strict";
import { keyEvents, parseKey, typingCommands } from "../keys.mjs";

const brief = spec => keyEvents(spec).map(e => [e.type, e.key, e.code, e.modifiers, e.text ?? null]);

test("punctuation keys that app.pressKey refused map to real key events", () => {
  assert.deepEqual(brief(","), [["keyDown", ",", "Comma", 0, ","], ["keyUp", ",", "Comma", 0, null]]);
  assert.deepEqual(brief("comma"), brief(","));
  assert.deepEqual(brief(";"), brief("semicolon"));
  assert.deepEqual(brief("shift+;"), [["rawKeyDown", "Shift", "ShiftLeft", 8, null], ["keyDown", ":", "Semicolon", 8, ":"], ["keyUp", ":", "Semicolon", 8, null], ["keyUp", "Shift", "ShiftLeft", 0, null]]);
  assert.deepEqual(brief(":"), brief("shift+;"));
  assert.deepEqual(brief("cmd+\\"), brief("cmd+backslash"));
  assert.equal(parseKey("cmd+\\").code, "Backslash");
  assert.equal(parseKey("(").key, "(");
  assert.equal(parseKey("(").code, "Digit9");
  assert.equal(parseKey("shift+9").key, "(");
});

test("modifiers press in order, release in reverse, and cmd shortcuts type no text", () => {
  assert.deepEqual(brief("cmd+alt+0"), [
    ["rawKeyDown", "Meta", "MetaLeft", 4, null], ["rawKeyDown", "Alt", "AltLeft", 5, null],
    ["rawKeyDown", "0", "Digit0", 5, null], ["keyUp", "0", "Digit0", 5, null],
    ["keyUp", "Alt", "AltLeft", 4, null], ["keyUp", "Meta", "MetaLeft", 0, null],
  ]);
  assert.equal(parseKey("cmd+b").text, undefined);
  assert.equal(parseKey("ctrl+shift+a").modifiers, 10);
  assert.equal(parseKey("option+x").modifiers, 1);
  assert.deepEqual(parseKey("cmd+a").commands, ["selectAll"]);
  assert.deepEqual(parseKey("cmd+shift+z").commands, ["redo"]);
});

test("named keys, aliases and the plus key", () => {
  assert.equal(parseKey("shift+down").key, "ArrowDown");
  assert.equal(parseKey("return").key, "Enter");
  assert.equal(parseKey("return").text, "\r");
  assert.equal(parseKey("delete").key, "Backspace");
  assert.equal(parseKey("del").key, "Delete");
  assert.equal(parseKey("cmd+up").modifiers, 4);
  assert.equal(parseKey("+").key, "+");
  assert.equal(parseKey("cmd++").key, "+");
  assert.equal(parseKey("cmd++").modifiers, 12);
  assert.equal(parseKey("F5").key, "F5");
  assert.equal(parseKey("A").modifiers, 8);
  assert.equal(parseKey("cmd+Z").modifiers, 4);
  assert.deepEqual(parseKey("cmd+Z").commands, ["undo"]);
  assert.deepEqual(parseKey("cmd+A").commands, ["selectAll"]);
  assert.equal(parseKey("alt+e").text, undefined);
  assert.equal(parseKey("shift+A").key, "A");
  assert.throws(() => parseKey("cmd+nope"), /Unsupported key "nope"/);
  assert.throws(() => parseKey("é"), /tab\.type/);
  assert.throws(() => parseKey(""), /tab\.press takes a key/);
});

test("typing turns text into key events, newlines into Enter, and the rest into insertText", () => {
  const commands = typingCommands("A: (b),\r\nc é");
  const typed = commands.filter(c => c.params.text !== undefined).map(c => c.params.text).join("");
  assert.equal(typed, "A: (b),\rc é");
  assert.deepEqual(commands.filter(c => c.method === "Input.insertText").map(c => c.params.text), ["é"]);
  assert.equal(commands.filter(c => c.params.key === "Enter" && c.params.type === "keyDown").length, 1);
});
