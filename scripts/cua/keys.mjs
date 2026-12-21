const MODIFIERS = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

const MODIFIER_NAMES = {
  cmd: "meta", command: "meta", meta: "meta", super: "meta", win: "meta",
  ctrl: "ctrl", control: "ctrl",
  alt: "alt", option: "alt", opt: "alt",
  shift: "shift",
};

const MODIFIER_KEYS = {
  meta: { key: "Meta", code: "MetaLeft", keyCode: 91 },
  ctrl: { key: "Control", code: "ControlLeft", keyCode: 17 },
  alt: { key: "Alt", code: "AltLeft", keyCode: 18 },
  shift: { key: "Shift", code: "ShiftLeft", keyCode: 16 },
};

const PRINTABLE = new Map();
const addPair = (plain, shifted, code, keyCode) => {
  PRINTABLE.set(plain, { key: plain, code, keyCode, shift: false });
  PRINTABLE.set(shifted, { key: shifted, code, keyCode, shift: true });
};
for (let i = 0; i < 26; i++) {
  const lower = String.fromCharCode(97 + i);
  addPair(lower, lower.toUpperCase(), `Key${lower.toUpperCase()}`, 65 + i);
}
")!@#$%^&*(".split("").forEach((shifted, digit) => addPair(String(digit), shifted, `Digit${digit}`, 48 + digit));
[
  ["`", "~", "Backquote", 192], ["-", "_", "Minus", 189], ["=", "+", "Equal", 187],
  ["[", "{", "BracketLeft", 219], ["]", "}", "BracketRight", 221], ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186], ["'", "\"", "Quote", 222], [",", "<", "Comma", 188],
  [".", ">", "Period", 190], ["/", "?", "Slash", 191],
].forEach(([plain, shifted, code, keyCode]) => addPair(plain, shifted, code, keyCode));
PRINTABLE.set(" ", { key: " ", code: "Space", keyCode: 32, shift: false });

const NAMED = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  forwarddelete: { key: "Delete", code: "Delete", keyCode: 46 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  insert: { key: "Insert", code: "Insert", keyCode: 45 },
};
for (let i = 1; i <= 12; i++) NAMED[`f${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };

const ALIASES = {
  return: "enter", numpadenter: "enter", kp_enter: "enter", esc: "escape", delete: "backspace", del: "forwarddelete",
  arrowup: "up", arrowdown: "down", arrowleft: "left", arrowright: "right",
  page_up: "pageup", page_down: "pagedown", prior: "pageup", next: "pagedown",
  space: " ", spacebar: " ",
  comma: ",", period: ".", dot: ".", fullstop: ".", semicolon: ";", colon: ":", slash: "/", forwardslash: "/",
  backslash: "\\", quote: "'", apostrophe: "'", singlequote: "'", doublequote: "\"", minus: "-", dash: "-", hyphen: "-",
  underscore: "_", equal: "=", equals: "=", plus: "+", bracketleft: "[", leftbracket: "[", bracketright: "]",
  rightbracket: "]", braceleft: "{", leftbrace: "{", braceright: "}", rightbrace: "}", backquote: "`",
  backtick: "`", grave: "`", tilde: "~", exclamation: "!", bang: "!", at: "@", hash: "#", pound: "#", dollar: "$",
  percent: "%", caret: "^", ampersand: "&", asterisk: "*", star: "*", parenleft: "(", leftparen: "(",
  parenright: ")", rightparen: ")", question: "?", questionmark: "?", less: "<", lessthan: "<", greater: ">",
  greaterthan: ">", pipe: "|", bar: "|",
};

const MAC_COMMANDS = {
  "meta+a": "selectAll", "meta+c": "copy", "meta+x": "cut", "meta+v": "paste",
  "meta+z": "undo", "meta+shift+z": "redo",
};

function splitSpec(spec) {
  if (spec === "+") return ["+"];
  if (spec.endsWith("++")) return [...spec.slice(0, -2).split("+"), "+"];
  return spec.split("+");
}

export function parseKey(spec) {
  if (typeof spec !== "string" || spec === "") throw new Error(`tab.press takes a key like "cmd+b", "shift+down" or ",", got ${JSON.stringify(spec)}`);
  const parts = spec.length === 1 ? [spec] : splitSpec(spec);
  const keyToken = parts.pop();
  const modifiers = new Set();
  for (const raw of parts) {
    const name = MODIFIER_NAMES[raw.trim().toLowerCase()];
    if (!name) throw new Error(`Unknown modifier "${raw}" in "${spec}" (use cmd, ctrl, alt/option, shift)`);
    modifiers.add(name);
  }
  let token = keyToken.length === 1 ? keyToken : keyToken.trim();
  if (token.length > 1) token = ALIASES[token.toLowerCase()] ?? token.toLowerCase();
  let base;
  if (token.length === 1) {
    const chord = modifiers.has("meta") || modifiers.has("ctrl") || modifiers.has("alt");
    const lower = /[A-Z]/.test(token) && (chord || modifiers.has("shift")) ? token.toLowerCase() : token;
    const printable = PRINTABLE.get(lower);
    if (!printable) throw new Error(`Unsupported key "${keyToken}" in "${spec}"; type other characters with tab.type(text)`);
    if (printable.shift) modifiers.add("shift");
    const shifted = modifiers.has("shift") && !printable.shift ? [...PRINTABLE.values()].find(p => p.code === printable.code && p.shift) : null;
    const key = shifted ? shifted.key : printable.key;
    base = { key, code: printable.code, keyCode: printable.keyCode, text: key };
  } else {
    base = NAMED[token];
    if (!base) throw new Error(`Unsupported key "${keyToken}" in "${spec}"; known names: ${Object.keys(NAMED).concat(Object.keys(ALIASES)).slice(0, 40).join(", ")}, …`);
  }
  const mask = [...modifiers].reduce((sum, m) => sum | MODIFIERS[m], 0);
  const order = ["meta", "ctrl", "alt", "shift"].filter(m => modifiers.has(m));
  const command = MAC_COMMANDS[[...order, base.key.toLowerCase()].join("+")];
  const typesText = base.text !== undefined && !modifiers.has("meta") && !modifiers.has("ctrl") && !modifiers.has("alt");
  return { ...base, modifiers: mask, held: order, text: typesText ? base.text : undefined, ...(command ? { commands: [command] } : {}) };
}

const CODE_NAMES = new Map([
  ...Object.entries(NAMED).map(([name, named]) => [named.code, name]),
  ...[...PRINTABLE.values()].filter(printable => !printable.shift).map(printable => [printable.code, printable.key === " " ? "space" : printable.key]),
]);
const SPEC_MODIFIERS = { meta: "cmd", ctrl: "ctrl", alt: "alt", shift: "shift" };

export function readKey(spec) {
  let parsed;
  try { parsed = parseKey(spec); }
  catch (error) { return { error: String(error?.message ?? error) }; }
  const key = CODE_NAMES.get(parsed.code);
  const mods = parsed.held.map(name => SPEC_MODIFIERS[name]);
  return { key, mods, canonical: [...mods, key].join("+") };
}

function modifierEvent(name, type, modifiers) {
  const { key, code, keyCode } = MODIFIER_KEYS[name];
  return { type, key, code, windowsVirtualKeyCode: keyCode, modifiers };
}

function modifierEvents(held, type) {
  if (type === "rawKeyDown") {
    let mask = 0;
    return held.map(name => modifierEvent(name, type, mask |= MODIFIERS[name]));
  }
  let mask = held.reduce((sum, name) => sum | MODIFIERS[name], 0);
  return [...held].reverse().map(name => modifierEvent(name, type, mask &= ~MODIFIERS[name]));
}

export function keyEvents(spec) {
  const k = typeof spec === "string" ? parseKey(spec) : spec;
  const shared = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, modifiers: k.modifiers };
  const down = k.text !== undefined
    ? { type: "keyDown", ...shared, text: k.text, unmodifiedText: k.text }
    : { type: "rawKeyDown", ...shared, ...(k.commands ? { commands: k.commands } : {}) };
  return [...modifierEvents(k.held, "rawKeyDown"), down, { type: "keyUp", ...shared }, ...modifierEvents(k.held, "keyUp")];
}

export function typingUnits(text) {
  const units = [];
  let pending = "";
  const flush = () => {
    if (pending) units.push({ text: pending, commands: [{ method: "Input.insertText", params: { text: pending } }] });
    pending = "";
  };
  for (const char of String(text).replace(/\r\n?/g, "\n")) {
    const spec = char === "\n" ? "enter" : char === "\t" ? "tab" : PRINTABLE.has(char) ? char : null;
    if (spec === null) { pending += char; continue; }
    flush();
    units.push({ text: char, commands: keyEvents(spec).map(params => ({ method: "Input.dispatchKeyEvent", params })) });
  }
  flush();
  return units;
}

export function typingCommands(text) {
  return typingUnits(text).flatMap(unit => unit.commands);
}
