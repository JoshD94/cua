import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as keys from "../keys.mjs";
import * as guard from "../pilot-guard.mjs";
import { appFacts, isVaultApp, isVaultUrl, judgeAction, needsConfirmLabel } from "../pilot-guard.mjs";
import { allowCovers, destructiveShortcut, isDestructiveAction, parseKeySpec } from "../../skydive/schema.mjs";

const never = async () => { throw new Error("lookup must not run"); };
const focusFacts = focus => async () => ({ focus: { none: false, editable: false, multiline: false, secret: false, control: false, label: "", hints: "", submit: "", nearby: [], ...focus } });
const hitFacts = hit => async () => ({ hit, focus: { none: true } });

test("labels of the send, post, pay and delete class need approval, ordinary ones do not", () => {
  for (const label of ["Send", "Send message", "Post", "Publish", "Pay now", "Place order", "Checkout", "Buy", "Delete", "Delete forever", "Move to Trash", "Remove", "Transfer", "Reset password"]) {
    assert.equal(needsConfirmLabel(label), true, label);
  }
  for (const label of ["", "Search", "Next", "Save draft", "Cancel", "Open", "Postal code", "Sender name", "Payment history"]) {
    assert.equal(needsConfirmLabel(label), false, label);
  }
});

test("password manager apps and pages are recognised", () => {
  assert.equal(isVaultApp("Bitwarden"), true);
  assert.equal(isVaultApp("Fake", "com.bitwarden.desktop"), true);
  assert.equal(isVaultApp("Passwords"), true);
  assert.equal(isVaultApp("Notes", "com.apple.Notes"), false);
  assert.equal(isVaultUrl("https://vault.bitwarden.com/#/vault"), true);
  assert.equal(isVaultUrl("brave://password-manager/passwords"), true);
  assert.equal(isVaultUrl("https://example.com/bitwarden.com"), false);
  assert.equal(isVaultUrl("https://notbitwarden.com/"), false);
});

test("a click is judged by the control under it", async () => {
  const pay = await judgeAction("click", {}, hitFacts({ control: true, label: "Pay now", hints: "" }));
  assert.deepEqual([pay.confirmable, pay.label], [true, "Pay now"]);
  assert.equal(await judgeAction("click", {}, hitFacts({ control: true, label: "Next", hints: "" })), null);
  assert.equal(await judgeAction("click", {}, hitFacts({ control: false, label: "Total: 12", hints: "" })), null);
  const text = await judgeAction("click", {}, hitFacts({ control: false, label: "Delete", hints: "" }));
  assert.equal(text.label, "Delete");
  const hinted = await judgeAction("click", {}, hitFacts({ control: true, label: "", hints: "btn trash icon" }));
  assert.deepEqual([hinted.confirmable, hinted.label], [true, "btn trash icon"]);
  const blank = await judgeAction("click", {}, hitFacts({ control: true, label: "", hints: "x1 y2" }));
  assert.deepEqual([blank.confirmable, blank.label], [true, "unlabelled control"]);
  const frameHit = await judgeAction("click", {}, hitFacts({ unreadable: "cross-origin frame" }));
  assert.deepEqual([frameHit.confirmable, frameHit.label], [true, "unreadable area"]);
});

test("a click the guard cannot read is refused, never run", async () => {
  for (const lookup of [async () => { throw new Error("timeout"); }, async () => null, async () => ({ error: "no isolated page context" }), async () => ({ hit: null, focus: {} }), async () => ({ vault: true, hit: { control: true, label: "Next" } })]) {
    const verdict = await judgeAction("click", {}, lookup);
    assert.equal(verdict.confirmable, false);
    assert.ok(verdict.reason);
  }
});

test("keys: send and delete shortcuts, Enter on a held control, and Enter in a message box need approval", async () => {
  for (const key of ["cmd+Return", "ctrl+Enter", "super+BackSpace", "cmd+Delete", "cmd+shift+d"]) {
    const verdict = await judgeAction("press_key", { key }, never);
    assert.equal(verdict.confirmable, true, key);
  }
  for (const key of ["a", "Tab", "Escape", "cmd+c", "cmd+a", "Down"]) {
    assert.equal(await judgeAction("press_key", { key }, never), null, key);
  }
  assert.equal((await judgeAction("press_key", { key: "Return" }, focusFacts({ editable: true, submit: "Send" }))).label, "Send");
  assert.equal(await judgeAction("press_key", { key: "Enter" }, focusFacts({ editable: true, submit: "Search" })), null);
  assert.equal((await judgeAction("press_key", { key: "Enter" }, focusFacts({ control: true, label: "Delete forever" }))).label, "Delete forever");
  assert.equal((await judgeAction("press_key", { key: "space" }, focusFacts({ control: true, label: "Pay" }))).label, "Pay");
  assert.equal(await judgeAction("press_key", { key: "space" }, focusFacts({ editable: true, submit: "Send" })), null);
  assert.equal((await judgeAction("press_key", { key: "Enter" }, focusFacts({ editable: true, nearby: ["Attach", "Send now"] }))).label, "Send now");
  assert.equal((await judgeAction("press_key", { key: "Enter" }, focusFacts({ editable: true, multiline: true }))).label, "enter in a text box");
  assert.equal(await judgeAction("press_key", { key: "shift+Enter" }, focusFacts({ editable: true, multiline: true })), null);
  assert.equal(await judgeAction("press_key", { key: "BackSpace" }, focusFacts({ editable: true })), null);
  assert.equal(await judgeAction("press_key", { key: "Delete" }, async () => ({ focus: { none: true } })), null);
  assert.equal((await judgeAction("press_key", { key: "Delete" }, focusFacts({ control: true, label: "Row 3" }))).label, "delete key");
  assert.equal((await judgeAction("press_key", { key: "Enter" }, async () => ({ focus: { unreadable: "cross-origin frame" } }))).label, "unreadable area");
  assert.equal((await judgeAction("press_key", { key: "Enter" }, async () => ({ focus: null }))).confirmable, false);
});

const MAC_SOURCE = readFileSync(new URL("../../../packages/OpenComputerUseKit/Sources/OpenComputerUseKit/KeyMapping.swift", import.meta.url), "utf8");
const macTable = name => {
  const body = new RegExp(`static let ${name}: \\[String: \\w+\\] = \\[([\\s\\S]*?)\\n    \\]`).exec(MAC_SOURCE)[1];
  const plain = text => text.replace(/\\(.)/g, "$1");
  return new Map([...body.matchAll(/"((?:\\.|[^"\\])*)":\s*(?:CGKeyCode\((kVK_\w+)\)|"((?:\\.|[^"\\])*)")/g)].map(found => [plain(found[1]), found[2] ?? plain(found[3])]));
};
const MAC_ALIASES = macTable("keyNameAliases");
const MAC_SHIFTED = macTable("shiftedSymbols");
const MAC_CODES = macTable("keyCodeMap");
const MAC_MODIFIERS = { cmd: "cmd", command: "cmd", super: "cmd", meta: "cmd", control: "ctrl", ctrl: "ctrl", option: "alt", alt: "alt", shift: "shift" };
const MOD_ORDER = ["cmd", "ctrl", "alt", "shift"];

function macKey(spec) {
  const plus = spec !== "+" && spec.endsWith("++");
  const tokens = spec === "+" ? ["+"] : (plus ? spec.slice(0, -2) : spec).split("+").map(part => part.replace(/^[ \t]+|[ \t]+$/g, "")).filter(Boolean);
  if (plus) tokens.push("+");
  if (!tokens.length) return "THROWS";
  const normal = value => value.trim().toLowerCase().replaceAll(" ", "");
  const mods = new Set();
  for (const token of tokens.slice(0, -1)) {
    if (!MAC_MODIFIERS[normal(token)]) return "THROWS";
    mods.add(MAC_MODIFIERS[normal(token)]);
  }
  const last = tokens.at(-1);
  const token = [...last].length === 1 ? last.toLowerCase() : normal(last);
  const name = MAC_ALIASES.get(token) ?? token;
  if (!MAC_CODES.has(name) && !MAC_SHIFTED.has(name)) return "THROWS";
  if (!MAC_CODES.has(name)) mods.add("shift");
  return [...MOD_ORDER.filter(mod => mods.has(mod)), MAC_CODES.get(name) ?? MAC_SHIFTED.get(name)].join("+");
}

const MAC_KEY_OF = {
  enter: "kVK_Return", tab: "kVK_Tab", space: "kVK_Space", backspace: "kVK_Delete", forwarddelete: "kVK_ForwardDelete", escape: "kVK_Escape",
  up: "kVK_UpArrow", down: "kVK_DownArrow", left: "kVK_LeftArrow", right: "kVK_RightArrow", home: "kVK_Home", end: "kVK_End",
  pageup: "kVK_PageUp", pagedown: "kVK_PageDown", insert: "kVK_Help",
  "`": "kVK_ANSI_Grave", "-": "kVK_ANSI_Minus", "=": "kVK_ANSI_Equal", "[": "kVK_ANSI_LeftBracket", "]": "kVK_ANSI_RightBracket", "\\": "kVK_ANSI_Backslash",
  ";": "kVK_ANSI_Semicolon", "'": "kVK_ANSI_Quote", ",": "kVK_ANSI_Comma", ".": "kVK_ANSI_Period", "/": "kVK_ANSI_Slash",
};
for (let i = 1; i <= 12; i++) MAC_KEY_OF[`f${i}`] = `kVK_F${i}`;
for (let i = 0; i < 10; i++) MAC_KEY_OF[String(i)] = `kVK_ANSI_${i}`;
for (let i = 0; i < 26; i++) MAC_KEY_OF[String.fromCharCode(97 + i)] = `kVK_ANSI_${String.fromCharCode(65 + i)}`;

const tabKey = spec => { try { return keys.parseKey(spec); } catch { return "THROWS"; } };
const REFUSED = null;
const KEY_SPELLINGS = [
  ["space", "space", "kVK_Space"],
  ["Space", "space", "kVK_Space"],
  [" ", "space", "THROWS"],
  [" space ", "space", "kVK_Space"],
  ["SPACEBAR", "space", "kVK_Space"],
  ["shift+ ", "shift+space", "THROWS"],
  ["option + space", "alt+space", "alt+kVK_Space"],
  ["ctrl+alt+Spacebar", "ctrl+alt+space", "ctrl+alt+kVK_Space"],
  ["Return", "enter", "kVK_Return"],
  ["Enter", "enter", "kVK_Return"],
  [" return ", "enter", "kVK_Return"],
  ["KP_Enter", "enter", "kVK_ANSI_KeypadEnter"],
  ["NumpadEnter", "enter", "THROWS"],
  ["shift+KP_Enter", "shift+enter", "shift+kVK_ANSI_KeypadEnter"],
  ["Tab", "tab", "kVK_Tab"],
  ["Shift+Tab", "shift+tab", "shift+kVK_Tab"],
  ["Esc", "escape", "kVK_Escape"],
  ["BackSpace", "backspace", "kVK_Delete"],
  ["Delete", "backspace", "kVK_Delete"],
  ["del", "forwarddelete", "kVK_ForwardDelete"],
  ["super+BackSpace", "cmd+backspace", "cmd+kVK_Delete"],
  ["cmd+Delete", "cmd+backspace", "cmd+kVK_Delete"],
  ["Command+Return", "cmd+enter", "cmd+kVK_Return"],
  ["cmd+shift+D", "cmd+shift+d", "cmd+shift+kVK_ANSI_D"],
  ["win+a", "cmd+a", "THROWS"],
  ["opt+a", "alt+a", "THROWS"],
  ["a", "a", "kVK_ANSI_A"],
  ["A", "shift+a", "kVK_ANSI_A"],
  ["?", "shift+/", "shift+kVK_ANSI_Slash"],
  ["+", "shift+=", "shift+kVK_ANSI_Equal"],
  ["cmd++", "cmd+shift+=", "cmd+shift+kVK_ANSI_Equal"],
  ["Down", "down", "kVK_DownArrow"],
  ["Next", "pagedown", "kVK_PageDown"],
  ["F5", "f5", "kVK_F5"],
  ["space+", REFUSED, "kVK_Space"],
  ["+space", REFUSED, "kVK_Space"],
  ["s pace", REFUSED, "kVK_Space"],
  ["space bar", REFUSED, "kVK_Space"],
  ["alt+s pace", REFUSED, "alt+kVK_Space"],
  ["return+", REFUSED, "kVK_Return"],
  ["enter+", REFUSED, "kVK_Return"],
  ["re turn", REFUSED, "kVK_Return"],
  ["en ter", REFUSED, "kVK_Return"],
  ["kp_ enter", REFUSED, "kVK_ANSI_KeypadEnter"],
  ["shift+re turn", REFUSED, "shift+kVK_Return"],
  ["cmd+return+", REFUSED, "cmd+kVK_Return"],
  ["c md+return", REFUSED, "cmd+kVK_Return"],
  ["cmd+shift+d+", REFUSED, "cmd+shift+kVK_ANSI_D"],
  ["c md+shift+d", REFUSED, "cmd+shift+kVK_ANSI_D"],
  ["cmd+backspace+", REFUSED, "cmd+kVK_Delete"],
  ["cmd+delete+", REFUSED, "cmd+kVK_Delete"],
  ["c md+backspace", REFUSED, "cmd+kVK_Delete"],
  ["cmd+del ete", REFUSED, "cmd+kVK_Delete"],
  ["de lete", REFUSED, "kVK_Delete"],
  ["t ab", REFUSED, "kVK_Tab"],
  ["kp_5", REFUSED, "kVK_ANSI_Keypad5"],
  ["caps_lock", REFUSED, "kVK_CapsLock"],
  ["\n", REFUSED, "THROWS"],
  ["\r", REFUSED, "THROWS"],
  ["\t", REFUSED, "THROWS"],
  ["alt+\n", REFUSED, "THROWS"],
  ["a+b", REFUSED, "THROWS"],
  ["hyper+a", REFUSED, "THROWS"],
  ["", REFUSED, "THROWS"],
];

test("every key spelling has one reading: the gate, the tab sender and the Mac key parser get the same key or none", async () => {
  const focused = focusFacts({ control: true, label: "Delete account" });
  for (const [spec, canonical, macRaw] of KEY_SPELLINGS) {
    const row = JSON.stringify(spec);
    const read = parseKeySpec(spec);
    assert.equal(macKey(spec), macRaw, `${row}: what the Mac key parser does with the raw spelling`);
    if (canonical === REFUSED) {
      assert.ok(read.error, `${row}: the gate must not read it`);
      assert.equal(tabKey(spec), "THROWS", `${row}: the tab sender must not send it`);
      const verdict = await judgeAction("press_key", { key: spec }, never);
      assert.equal(verdict?.confirmable, false, `${row}: refused before any other key rule`);
      assert.match(verdict.reason, /cannot be read exactly/, row);
      if (spec) assert.match(isDestructiveAction({ op: "press_key_screen", keys: ["up", spec] }, []) ?? "", /cannot be read exactly/, `${row}: screen-level key`);
      continue;
    }
    assert.equal(read.canonical, canonical, `${row}: the gate reading`);
    assert.deepEqual([read.key, [...read.mods].join("+")], [canonical.split("+").at(-1), canonical.split("+").slice(0, -1).join("+")], row);
    assert.deepEqual(tabKey(spec), tabKey(canonical), `${row}: the tab sender gets the same key from the canonical form`);
    assert.equal(macKey(canonical), [...read.mods, MAC_KEY_OF[read.key]].join("+"), `${row}: the Mac key parser gets the same key from the canonical form`);
    if ((read.key === "space" || read.key === "enter") && !destructiveShortcut(spec)) {
      const verdict = await judgeAction("press_key", { key: spec }, focused);
      assert.deepEqual([verdict?.confirmable, verdict?.label], [true, "Delete account"], `${row}: held on a focused control`);
    }
  }
});

test("every canonical key form means the same key to all three readers", () => {
  const names = Object.keys(MAC_KEY_OF);
  assert.equal(names.length, 15 + 11 + 12 + 10 + 26);
  for (const name of names) {
    for (let bits = 0; bits < 16; bits++) {
      const mods = MOD_ORDER.filter((_, at) => bits & (1 << at));
      const canonical = [...mods, name].join("+");
      assert.equal(keys.readKey(canonical).canonical, canonical, canonical);
      assert.equal(macKey(canonical), [...mods, MAC_KEY_OF[name]].join("+"), canonical);
      assert.equal(tabKey(canonical).code, tabKey(name).code, canonical);
      assert.deepEqual(tabKey(canonical).held, mods.map(mod => (mod === "cmd" ? "meta" : mod)), canonical);
    }
  }
});

test("a key that activates the focused control is judged like a click on that control", async () => {
  const del = focusFacts({ control: true, label: "Delete account" });
  for (const key of [" ", "space", "Spacebar", "shift+ ", "alt+ ", "shift+space", "alt+space", "option+space", "ctrl+space", "cmd+space", "super+space", "alt+shift+space", "Enter", "Return", "shift+Enter", "alt+Enter", "alt+shift+Return"]) {
    const verdict = await judgeAction("press_key", { key }, del);
    assert.deepEqual([verdict?.confirmable, verdict?.label], [true, "Delete account"], JSON.stringify(key));
  }
  const next = focusFacts({ control: true, label: "Next" });
  for (const key of [" ", "space", "alt+space", "shift+ ", "Enter", "alt+Enter"]) assert.equal(await judgeAction("press_key", { key }, next), null, JSON.stringify(key));
  const text = focusFacts({ label: "Delete" });
  for (const key of [" ", "alt+space", "Enter"]) assert.equal((await judgeAction("press_key", { key }, text))?.label, "Delete", JSON.stringify(key));
  assert.equal((await judgeAction("press_key", { key: " " }, focusFacts({ control: true })))?.label, "unlabelled control");
  assert.equal((await judgeAction("press_key", { key: " " }, focusFacts({ control: true, hints: "btn trash" })))?.label, "btn trash");
  for (const key of [" ", "space", "alt+space", "ctrl+space"]) {
    assert.equal((await judgeAction("press_key", { key }, async () => ({ focus: { unreadable: "cross-origin frame" } })))?.label, "unreadable area", JSON.stringify(key));
    assert.equal((await judgeAction("press_key", { key }, async () => ({ focus: null })))?.confirmable, false, JSON.stringify(key));
    assert.equal(await judgeAction("press_key", { key }, async () => ({ focus: { none: true } })), null, JSON.stringify(key));
    assert.equal(await judgeAction("press_key", { key }, focusFacts({ editable: true, submit: "Pay now" })), null, JSON.stringify(key));
  }
  assert.equal(await judgeAction("press_key", { key: " " }, focusFacts({ control: true, label: "Cancel", submit: "Pay now", hasSubmit: true })), null);
  assert.equal(await judgeAction("press_key", { key: " " }, focusFacts({ submit: "Pay now", hasSubmit: true })), null);
});

test("Enter with a modifier still submits, so it is judged by the form it would submit", async () => {
  const pay = focusFacts({ editable: true, submit: "Pay now", hasSubmit: true });
  for (const key of ["Enter", "shift+Enter", "alt+Enter", "option+Return", "alt+shift+Enter", "shift+KP_Enter"]) {
    assert.equal((await judgeAction("press_key", { key }, pay))?.label, "Pay now", key);
  }
  const search = focusFacts({ editable: true, submit: "Search", hasSubmit: true });
  for (const key of ["Enter", "shift+Enter", "alt+Enter"]) assert.equal(await judgeAction("press_key", { key }, search), null, key);
  assert.equal((await judgeAction("press_key", { key: "Enter" }, focusFacts({ submit: "Pay now", hasSubmit: true })))?.label, "Pay now");
  const box = focusFacts({ editable: true, multiline: true });
  assert.equal(await judgeAction("press_key", { key: "shift+Enter" }, box), null);
  assert.equal(await judgeAction("press_key", { key: "shift+Return" }, box), null);
  for (const key of ["alt+Enter", "alt+shift+Enter"]) assert.equal((await judgeAction("press_key", { key }, box))?.label, "enter in a text box", key);
  assert.equal(await judgeAction("press_key", { key: "shift+Enter" }, focusFacts({ editable: true, multiline: true, submit: "Send", hasSubmit: true })), null);
  assert.equal((await judgeAction("press_key", { key: "alt+shift+Enter" }, focusFacts({ editable: true, multiline: true, submit: "Send", hasSubmit: true })))?.label, "Send");
  for (const key of ["alt+BackSpace", "ctrl+Delete"]) {
    assert.equal(await judgeAction("press_key", { key }, focusFacts({ editable: true })), null, key);
    assert.equal((await judgeAction("press_key", { key }, focusFacts({ control: true, label: "Row 3" })))?.confirmable, true, key);
  }
});

test("typed text is refused when focus is not on a text field, whatever the control is called", async () => {
  for (const focus of [{ control: true, label: "Delete account" }, { control: true, label: "Next" }, { control: true }, { label: "Delete" }, { label: "Inbox" }, { control: true, label: "Next", submit: "Pay now", hasSubmit: true }]) {
    for (const text of [" ", "ok ", "x", "\n", "\t", "  ", "\u00a0", " \n"]) {
      const verdict = await judgeAction("type_text", { text }, focusFacts(focus));
      assert.equal(verdict?.confirmable, false, `${JSON.stringify(focus)} ${JSON.stringify(text)}`);
      assert.match(verdict.reason, /not on a text field.*press_key/, JSON.stringify(text));
    }
  }
  assert.equal(await judgeAction("type_text", { text: "a b" }, async () => ({ focus: { none: true } })), null);
  assert.equal(await judgeAction("type_text", { text: "a b " }, focusFacts({ editable: true, submit: "Pay now", hasSubmit: true })), null);
  assert.equal((await judgeAction("press_key", { key: "space" }, focusFacts({ control: true, label: "Delete account" })))?.label, "Delete account");
  assert.equal(await judgeAction("press_key", { key: "space" }, focusFacts({ control: true, label: "Next" })), null);
});

const heldProbe = /cuaFocusHeld/;
function fakePage(leaveAfter, fail = {}) {
  const sent = [];
  let units = 0;
  const batch = async commands => {
    assert.match(commands.at(-1).params.expression, heldProbe);
    assert.equal(commands.at(-1).params.contextId, 7);
    const input = commands.slice(0, -1);
    if (input.some(command => command.method.startsWith("Input."))) units++;
    if (fail.at === units && fail.before) throw new Error(fail.before);
    sent.push(...input);
    if (fail.at === units && fail.after) throw new Error(fail.after);
    return [...input.map(() => ({})), { result: { value: units < leaveAfter } }];
  };
  const typed = () => sent.filter(command => command.method === "Input.insertText" || command.params?.type === "keyDown").map(command => command.params.text ?? "").join("");
  return { batch, sent, typed };
}

test("watched typing stops as soon as focus leaves the element the call started on", async () => {
  const stays = fakePage(Infinity);
  assert.deepEqual(await guard.typeWatched("12 50", 7, stays.batch, [{ method: "Runtime.evaluate", params: { expression: "1" } }]), { ok: true, typed: 5 });
  assert.equal(stays.typed(), "12 50");
  assert.equal(stays.sent[0].method, "Runtime.evaluate");

  for (const [text, leaveAfter, typed, kept] of [["1 ", 1, 1, "1"], ["ab cd", 2, 2, "ab"], ["5\t ", 2, 2, "5"], ["q\n ", 2, 2, "q\r"], ["héllo wörld ", 3, 3, "hél"]]) {
    const page = fakePage(leaveAfter);
    const out = await guard.typeWatched(text, 7, page.batch);
    assert.deepEqual([out.ok, out.typed], [false, typed], JSON.stringify(text));
    assert.match(out.error, /focus left the field the text started in/, JSON.stringify(text));
    assert.equal(page.typed(), kept, JSON.stringify(text));
  }

  const last = fakePage(2);
  assert.deepEqual(await guard.typeWatched("a\n", 7, last.batch), { ok: true, typed: 2 });

  const gone = fakePage(0);
  const early = await guard.typeWatched("x ", 7, gone.batch);
  assert.deepEqual([early.ok, early.typed, gone.sent.length], [false, 0, 0]);

  for (const context of [null, undefined, "7", 1.5]) {
    const unchecked = fakePage(Infinity);
    const out = await guard.typeWatched("x", context, async commands => { unchecked.sent.push(...commands); return []; });
    assert.deepEqual([out.ok, out.typed, unchecked.sent.length], [false, 0, 0], String(context));
  }

  const navigated = fakePage(Infinity, { at: 2, after: "Cannot find context with specified id" });
  const left = await guard.typeWatched("a\nb", 7, navigated.batch);
  assert.deepEqual([left.ok, left.typed, navigated.typed()], [false, 2, "a\r"]);

  const broken = fakePage(Infinity, { at: 2, before: "Debugger unattached" });
  const lost = await guard.typeWatched("abc", 7, broken.batch);
  assert.deepEqual([lost.ok, lost.typed, broken.typed()], [false, 1, "a"]);
  assert.deepEqual(await guard.typeWatched("", null, async () => { throw new Error("nothing to send"); }), { ok: true, typed: 0 });
});

test("typing units keep the same key events as before, one unit per key", () => {
  for (const text of ["12 50", "a\tb\r\nc", "héllo ", "A?", ""]) {
    const units = keys.typingUnits(text);
    assert.deepEqual(units.flatMap(unit => unit.commands), keys.typingCommands(text), JSON.stringify(text));
    assert.equal(units.map(unit => unit.text).join(""), text.replace(/\r\n?/g, "\n"), JSON.stringify(text));
  }
  assert.deepEqual(keys.typingUnits("hé wo").map(unit => unit.text), ["h", "é", " ", "w", "o"]);
});

test("native watched typing looks again before every space, tab and line break", async () => {
  const field = { bundle_id: "com.example.app", focused: [{ role: "AXTextField", title: "Amount", secure: false }, { role: "AXGroup", secure: false }], default_button: "" };
  const button = { bundle_id: "com.example.app", focused: [{ role: "AXButton", title: "Pay now", secure: false }, { role: "AXGroup", secure: false }] };
  const run = async (text, looks, options = {}) => {
    const sent = [];
    const seen = [...looks];
    const out = await guard.typeAppWatched(text, {
      start: options.start ?? field,
      asked: options.asked,
      look: async () => { const next = seen.length > 1 ? seen.shift() : seen[0]; if (next instanceof Error) throw next; return next; },
      send: async piece => { sent.push(piece); return `typed ${piece.length}`; },
    });
    return { out, sent };
  };
  const steady = await run("pay the  bill\t\r\n", [field]);
  assert.deepEqual(steady.sent, ["pay", " the", " ", " bill", "\t", "\r\n"]);
  assert.equal(steady.out, "typed 2");
  const tabbed = await run("a\tb c", [field]);
  assert.deepEqual(tabbed.sent, ["a"]);
  assert.match(tabbed.out.error, /tab or line break/);

  const moved = await run("1 2", [button]);
  assert.deepEqual(moved.sent, ["1"]);
  assert.deepEqual([moved.out.ok, moved.out.typed], [false, 1]);
  assert.match(moved.out.error, /typed 1 of 3 characters, then stopped: focus is not on a text field/);

  const other = await run("ab cd ef", [field, { ...field, focused: [{ role: "AXTextField", title: "Card number", secure: false }, { role: "AXGroup", secure: false }] }]);
  assert.deepEqual(other.sent, ["ab", " cd"]);
  assert.match(other.out.error, /focus left the field the text started in/);

  const secret = await run("ab cd", [{ ...field, focused: [{ role: "AXTextField", subrole: "AXSecureTextField", title: "Amount", secure: true }] }]);
  assert.deepEqual(secret.sent, ["ab"]);
  assert.match(secret.out.error, /password, one-time-code or card field/);

  const blind = await run("ab cd", [new Error("timeout")]);
  assert.deepEqual(blind.sent, ["ab"]);
  assert.equal(blind.out.ok, false);

  const vault = await run("ab cd", [{ ...field, bundle_id: "com.bitwarden.desktop" }]);
  assert.deepEqual(vault.sent, ["ab"]);

  const send = { ...field, default_button: "Send" };
  const unasked = await run("hi\n", [send], { start: send });
  assert.deepEqual(unasked.sent, ["hi"]);
  assert.equal(unasked.out.ok, false);
  const approved = await run("hi\n", [send], { start: send, asked: "Send" });
  assert.deepEqual(approved.sent, ["hi", "\n"]);
  const swapped = await run("hi\n", [{ ...field, default_button: "Delete" }], { start: send, asked: "Send" });
  assert.deepEqual(swapped.sent, ["hi"]);

  const one = await run("word", [new Error("must not look")]);
  assert.deepEqual(one.sent, ["word"]);
  assert.equal((await run("", [field])).out, "ok");
});

test("typed text that goes on after a tab or line break is refused, because focus may have moved", async () => {
  const field = focusFacts({ editable: true, submit: "Search", hasSubmit: true });
  for (const text of ["5\t ", "5\t\t\t ", "a\tb", "\t\n", "q\n ", "q\r\nx", "q\n\n", "q\n\t "]) {
    const verdict = await judgeAction("type_text", { text }, field);
    assert.equal(verdict?.confirmable, false, JSON.stringify(text));
    assert.match(verdict.reason, /tab or line break/, JSON.stringify(text));
  }
  for (const text of ["5", "5 6", "5\t", "5\t\t", "q\n", "q\r\n", "q\n\t"]) assert.equal(await judgeAction("type_text", { text }, field), null, JSON.stringify(text));
  assert.equal((await judgeAction("type_text", { text: "5\t " }, focusFacts({ editable: true, submit: "Pay now", hasSubmit: true })))?.confirmable, false);
  assert.equal((await judgeAction("type_text", { text: "a\nb" }, focusFacts({ editable: true, multiline: true })))?.confirmable, false);
  assert.equal((await judgeAction("type_text", { text: "a\n" }, focusFacts({ editable: true, multiline: true })))?.label, "enter in a text box");
  assert.equal((await judgeAction("type_text", { text: "a\tb" }, focusFacts({ editable: true, multiline: true })))?.confirmable, false);
});

test("typing: never into a secret field, and a line break counts as Enter", async () => {
  const secret = await judgeAction("type_text", { text: "x" }, focusFacts({ editable: true, secret: true }));
  assert.equal(secret.confirmable, false);
  assert.match(secret.reason, /password, one-time-code or card field/);
  assert.equal(await judgeAction("type_text", { text: "hello" }, focusFacts({ editable: true })), null);
  assert.equal((await judgeAction("type_text", { text: "hello\n" }, focusFacts({ editable: true, submit: "Send" }))).label, "Send");
  assert.equal((await judgeAction("type_text", { text: "a\n" }, focusFacts({ editable: true, multiline: true }))).label, "enter in a text box");
  assert.equal((await judgeAction("type_text", { text: "x" }, async () => ({ focus: { unreadable: "cross-origin frame" } }))).confirmable, false);
  assert.equal((await judgeAction("type_text", { text: "x" }, async () => { throw new Error("gone"); })).confirmable, false);
  assert.equal(await judgeAction("scroll", {}, never), null);
  assert.equal(await judgeAction("hover", {}, never), null);
});

test("native element facts map to the same verdicts", async () => {
  const send = appFacts({ bundle_id: "com.example.chat", hit: [{ role: "AXStaticText", value: "Send" }, { role: "AXButton" }, { role: "AXGroup" }], focused: [] }, true);
  assert.deepEqual(send.hit, { control: true, label: "Send", hints: "" });
  assert.equal((await judgeAction("click", {}, async () => send)).label, "Send");
  const icon = appFacts({ hit: [{ role: "AXImage" }, { role: "AXButton", description: "Move to Trash" }], focused: [] }, true);
  assert.equal((await judgeAction("click", {}, async () => icon)).label, "Move to Trash");
  const help = appFacts({ hit: [{ role: "AXButton", help: "Delete the selected conversation" }], focused: [] }, true);
  assert.equal((await judgeAction("click", {}, async () => help)).confirmable, true);
  const bare = appFacts({ hit: [{ role: "AXButton" }], focused: [] }, true);
  assert.equal((await judgeAction("click", {}, async () => bare)).label, "unlabelled control");
  const row = appFacts({ hit: [{ role: "AXStaticText", value: "Inbox" }, { role: "AXRow" }], focused: [] }, true);
  assert.equal(await judgeAction("click", {}, async () => row), null);
  const covered = appFacts({ hit_error: "the element at that point is not in the target window", focused: [] }, true);
  assert.equal((await judgeAction("click", {}, async () => covered)).label, "unreadable area");
  assert.equal((await judgeAction("click", {}, async () => appFacts({ focused: [] }, true))).label, "unreadable area");
  assert.equal((await judgeAction("click", {}, async () => appFacts({ bundle_id: "com.bitwarden.desktop", hit: [{ role: "AXButton", title: "Next" }], focused: [] }, true))).confirmable, false);

  const chat = appFacts({ focused: [{ role: "AXTextArea" }, { role: "AXGroup" }], nearby_buttons: ["Emoji"] }, false);
  assert.equal(chat.focus.multiline, true);
  assert.equal((await judgeAction("press_key", { key: "Return" }, async () => chat)).label, "enter in a text box");
  const dialog = appFacts({ focused: [{ role: "AXTextField" }], default_button: "Delete" }, false);
  assert.equal((await judgeAction("press_key", { key: "Return" }, async () => dialog)).label, "Delete");
  const search = appFacts({ focused: [{ role: "AXTextField" }], default_button: "OK", nearby_buttons: ["Cancel", "OK"] }, false);
  assert.equal(await judgeAction("press_key", { key: "Return" }, async () => search), null);
  const password = appFacts({ focused: [{ role: "AXTextField", subrole: "AXSecureTextField", secure: true }] }, false);
  assert.equal((await judgeAction("type_text", { text: "x" }, async () => password)).confirmable, false);
  assert.equal((await judgeAction("type_text", { text: "x" }, async () => appFacts({}, false))).confirmable, false);
  assert.equal(await judgeAction("type_text", { text: "x" }, async () => appFacts({ focused: [] }, false)), null);
  assert.equal((await judgeAction("type_text", { text: "x" }, async () => appFacts(null, false))).confirmable, false);

  const focusedDelete = () => appFacts({ bundle_id: "com.example.app", focused: [{ role: "AXButton", title: "Delete", secure: false }] }, false);
  for (const key of ["space", " ", "Spacebar", "alt+space", "shift+ ", "Return", "alt+Return"]) {
    assert.equal((await judgeAction("press_key", { key }, async () => focusedDelete()))?.label, "Delete", JSON.stringify(key));
  }
  for (const text of [" ", "ok ", "\n"]) assert.equal((await judgeAction("type_text", { text }, async () => focusedDelete()))?.confirmable, false, JSON.stringify(text));
  const focusedNext = () => appFacts({ focused: [{ role: "AXButton", title: "Next" }] }, false);
  assert.equal(await judgeAction("press_key", { key: " " }, async () => focusedNext()), null);
  assert.equal((await judgeAction("type_text", { text: " " }, async () => focusedNext()))?.confirmable, false);
  const field = () => appFacts({ focused: [{ role: "AXTextField" }], default_button: "Delete" }, false);
  for (const key of ["shift+Return", "alt+Return"]) assert.equal((await judgeAction("press_key", { key }, async () => field()))?.label, "Delete", key);
  assert.equal(await judgeAction("press_key", { key: " " }, async () => field()), null);
  assert.equal(await judgeAction("type_text", { text: "a b" }, async () => field()), null);
  assert.equal((await judgeAction("type_text", { text: "a\tb" }, async () => field()))?.confirmable, false);
});

test("a focused native element is labelled by the same rule as a clicked one", async () => {
  for (const role of ["AXButton", "AXGroup", "AXCell", "AXStaticText", "AXImage", "AXRow", "AXSegmentedControl", "AXToolbarButton", "AXUnknown", "AXOutline"]) {
    const facts = wantsHit => appFacts({ bundle_id: "com.example.app", hit: [{ role, title: "Delete" }], focused: [{ role, title: "Delete" }] }, wantsHit);
    assert.deepEqual({ ...facts(false).focus, none: 0, editable: 0, multiline: 0, secret: 0, submit: 0, nearby: 0 }, { ...facts(true).hit, none: 0, editable: 0, multiline: 0, secret: 0, submit: 0, nearby: 0 }, role);
    const click = await judgeAction("click", {}, async () => facts(true));
    for (const key of ["space", "Return"]) {
      const pressed = await judgeAction("press_key", { key }, async () => facts(false));
      assert.deepEqual([pressed?.confirmable, pressed?.label], [click?.confirmable, click?.label], `${role} ${key}`);
      assert.deepEqual([pressed?.confirmable, pressed?.label], [true, "Delete"], `${role} ${key}`);
    }
    assert.equal((await judgeAction("type_text", { text: " " }, async () => facts(false)))?.confirmable, false, role);
  }
  const nested = appFacts({ focused: [{ role: "AXStaticText", value: "Move to Trash" }, { role: "AXCell" }, { role: "AXButton" }] }, false);
  assert.deepEqual([nested.focus.control, nested.focus.label], [true, "Move to Trash"]);
  assert.equal((await judgeAction("press_key", { key: "space" }, async () => nested))?.label, "Move to Trash");
  const plain = appFacts({ focused: [{ role: "AXRow", title: "Inbox" }] }, false);
  assert.equal(await judgeAction("press_key", { key: "space" }, async () => plain), null);
  const field = appFacts({ focused: [{ role: "AXTextField", title: "Delete" }, { role: "AXButton", title: "Delete" }] }, false);
  assert.deepEqual([field.focus.editable, field.focus.control, field.focus.label], [true, false, ""]);
  assert.equal(await judgeAction("press_key", { key: "space" }, async () => field), null);
});

test("Skydive element clicks use the same label list as the pilot", () => {
  const els = [{ index: 0, label: "Post" }, { index: 1, label: "Pay" }, { index: 2, label: "Remove" }, { index: 3, label: "Buy" }, { index: 4, label: "Move to Trash" }, { index: 5, label: "Save draft" }, { index: 6, label: "Postal code" }, { index: 7, text: "Donate" }, { index: 8, value: "Transfer" }];
  for (const el of [0, 1, 2, 3, 4, 7, 8]) assert.match(isDestructiveAction({ op: "click_el", el }, els) ?? "", /Refused destructive click/, String(el));
  for (const el of [5, 6]) assert.equal(isDestructiveAction({ op: "click_el", el }, els), null, String(el));
});

test("screen-level shortcuts are refused like binding shortcuts", () => {
  assert.equal(destructiveShortcut("cmd+BackSpace"), "delete");
  assert.equal(destructiveShortcut("Command+Return"), "send");
  assert.equal(destructiveShortcut("cmd+n"), null);
  assert.equal(destructiveShortcut("Return"), null);
  assert.match(isDestructiveAction({ op: "press_key_screen", key: "cmd+Backspace" }, []), /cmd\+Backspace/);
  assert.match(isDestructiveAction({ op: "press_key_screen", keys: ["cmd+a", "cmd+Delete"] }, []), /cmd\+Delete/);
  assert.match(isDestructiveAction({ op: "press_key_screen", keys: ["cmd+Enter"] }, []), /cmd\+Enter/);
  assert.equal(isDestructiveAction({ op: "press_key_screen", keys: ["cmd+n"] }, []), null);
});

test("text that goes on after any kind of line break is refused before Enter is judged, so no allow can release it", async () => {
  const pay = focusFacts({ editable: true, submit: "Pay now", hasSubmit: true });
  for (const text of ["1\n2", "1\r2", "1\r\n2", "1\n\r\n2", "1\u20282", "1\u20292", "1\u00852", "1\v2", "1\f2", "25\n\n", "25\r\r", "25\r\n\r\n", "25\u2028\n"]) {
    const verdict = await judgeAction("type_text", { text }, pay);
    assert.equal(verdict?.confirmable, false, JSON.stringify(text));
    assert.match(verdict.reason, /tab or line break/, JSON.stringify(text));
  }
  for (const text of ["25\n", "25\r", "25\r\n", "25\u2028", "25\u2029"]) assert.equal((await judgeAction("type_text", { text }, pay))?.label, "Pay now", JSON.stringify(text));
});

test("a label is judged whole, so a long send label cannot hide a delete from the allow", async () => {
  const send = new Set(["send"]);
  const long = `Send this reply to everyone on the thread ${"and keep the notes going ".repeat(8)}then Delete account`;
  const page = await judgeAction("click", {}, hitFacts({ control: true, label: long, hints: "" }));
  assert.equal(page.label, long);
  assert.equal(allowCovers(send, page.label, page), false);
  assert.equal(allowCovers(new Set(["send", "delete"]), page.label, page), true);
  const text = `Send this reply to everyone on the thread ${"and keep the notes going ".repeat(4)}`.trim();
  const app = appFacts({ hit: [{ role: "AXStaticText", value: text }, { role: "AXButton", title: "Delete" }], focused: [] }, true);
  const held = await judgeAction("click", {}, async () => app);
  assert.equal(held.label, `${text} Delete`);
  assert.equal(allowCovers(send, held.label, held), false);
});

test("native text at the 200 character cap may be cut, so no allow covers it, but it can still be confirmed", async () => {
  const send = new Set(["send", "post", "pay", "delete"]);
  const capped = `Send ${"x".repeat(195)}`;
  const hit = await judgeAction("click", {}, async () => appFacts({ hit: [{ role: "AXButton", title: capped }], focused: [] }, true));
  assert.deepEqual([hit.confirmable, hit.cut], [true, true]);
  assert.equal(allowCovers(send, hit.label, hit), false);
  const enter = await judgeAction("press_key", { key: "Return" }, async () => appFacts({ focused: [{ role: "AXTextField" }], default_button: capped }, false));
  assert.deepEqual([enter.confirmable, enter.cut], [true, true]);
  assert.equal(allowCovers(send, enter.label, enter), false);
  const fits = await judgeAction("click", {}, async () => appFacts({ hit: [{ role: "AXButton", title: `Send ${"x".repeat(150)}` }], focused: [] }, true));
  assert.equal(fits.cut, undefined);
  assert.equal(allowCovers(send, fits.label, fits), true);
});

test("a control or flow that moves money needs pay, whatever its verb", async () => {
  const send = new Set(["send"]);
  const both = new Set(["send", "pay"]);
  for (const label of ["Send money", "Send $500", "Send €20 to Ana", "Send £5", "Send ¥100", "Send ₹100", "Send Rp 50.000", "Send Rp50000", "Send USD", "Send 20 EUR", "Send IDR 50000", "Send gift card", "Send funds", "Send cash", "Post $5 tip"]) {
    assert.equal(allowCovers(send, label), false, label);
    assert.equal(allowCovers(new Set(["send", "post", "pay"]), label), true, label);
  }
  for (const label of ["Send", "Send message", "Send reply to Ana"]) assert.equal(allowCovers(send, label), true, label);
  assert.equal(allowCovers(send, "Send", { money: true }), false);
  assert.equal(allowCovers(both, "Send", { money: true }), true);
  assert.equal(allowCovers(new Set(["delete"]), "Delete draft", { money: true }), true);

  const flow = () => appFacts({ focused: [{ role: "AXTextField", title: "Amount" }], default_button: "Send" }, false);
  const enter = await judgeAction("press_key", { key: "Return" }, async () => flow());
  assert.deepEqual([enter.label, enter.money], ["Send", true]);
  assert.equal(allowCovers(send, enter.label, enter), false);
  assert.equal(allowCovers(both, enter.label, enter), true);
  const shortcut = await judgeAction("press_key", { key: "cmd+Return" }, async () => flow());
  assert.equal(allowCovers(send, shortcut.label, shortcut), false);
  assert.equal(allowCovers(both, shortcut.label, shortcut), true);
  const erase = await judgeAction("press_key", { key: "cmd+backspace" }, async () => flow());
  assert.equal(allowCovers(new Set(["delete"]), erase.label, erase), true);
  const unread = await judgeAction("press_key", { key: "cmd+Return" }, async () => { throw new Error("gone"); });
  assert.deepEqual([unread.confirmable, unread.cut], [true, true]);
  const chat = await judgeAction("press_key", { key: "Return" }, async () => appFacts({ focused: [{ role: "AXTextField", title: "Message" }], default_button: "Send" }, false));
  assert.equal(allowCovers(send, chat.label, chat), true);
  const button = await judgeAction("click", {}, async () => appFacts({ hit: [{ role: "AXButton", title: "Send" }, { role: "AXGroup", description: "Send money to Ana" }], focused: [] }, true));
  assert.equal(allowCovers(send, button.label, button), false);
});
