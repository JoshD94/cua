import assert from "node:assert/strict";
import test from "node:test";
import { createCua } from "../api.mjs";

const PIXEL = Buffer.from([0]).toString("base64");
const text = value => ({ content: [{ type: "text", text: value }] });

function modelSocket(script, replies) {
  return class {
    constructor() { queueMicrotask(() => this.onopen?.()); }
    send(payload) {
      const message = JSON.parse(payload);
      for (const reply of message.toolResponse?.functionResponses ?? []) replies.push(reply.response);
      const next = message.setup ? { setupComplete: {} } : script.shift();
      if (next) queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(next) }));
    }
    close() {}
  };
}

async function pilot(calls, rpc, start, options = {}) {
  const replies = [];
  const script = [...calls.map((call, at) => ({ toolCall: { functionCalls: [{ id: `c${at}`, ...call }] } })), { toolCall: { functionCalls: [{ id: "end", name: "done", args: { summary: "finished" } }] } }];
  const real = globalThis.WebSocket;
  globalThis.WebSocket = modelSocket(script, replies);
  try {
    const run = { echoed: new Set(), write: () => {}, emitImage: () => {} };
    const { api, beginCall } = createCua({ rpc, output: () => run, budget: () => 30_000 });
    beginCall();
    const target = await start(api);
    const result = await target.pilot("fill the form", { apiKey: "test-key", settleMs: 0, emit: false, ...options });
    return { result, replies };
  } finally {
    globalThis.WebSocket = real;
  }
}

function fakeTab(focus, leaveAfter = Infinity) {
  const sent = [];
  let units = 0;
  async function rpc(method, params = {}) {
    const [, name] = method.split(/:(.*)/s);
    if (name === "createTab") return { id: 77, url: "https://shop.test/pay", title: "Pay", active: false, loaded: true, status: "complete" };
    if (name === "tabStatus") return { id: 77, url: "https://shop.test/pay", title: "Pay", active: false, status: "complete" };
    if (name === "isSealed") return false;
    if (name === "executeCdp") {
      if (params.method === "Page.captureScreenshot") return { data: PIXEL };
      if (params.method === "Page.createIsolatedWorld") return { executionContextId: 41 };
      if (params.method === "Runtime.evaluate" && params.commandParams.contextId === 41) return { result: { value: { url: "https://shop.test/pay", focus } } };
      return {};
    }
    if (name === "cdpBatch") {
      const probe = params.commands.at(-1);
      const watched = /cuaFocusHeld/.test(probe?.params?.expression ?? "") && probe.params.contextId === 41;
      const input = params.commands.filter(command => command.method.startsWith("Input."));
      if (input.length) units++;
      sent.push({ input, watched });
      return { count: params.commands.length, results: params.results ? params.commands.map((_, at) => (at === params.commands.length - 1 ? { result: { value: units < leaveAfter } } : {})) : undefined };
    }
    return {};
  }
  const typed = () => sent.flatMap(entry => entry.input).filter(command => command.method === "Input.insertText" || command.params.type === "keyDown").map(command => command.params.text ?? command.params.key);
  const pressed = () => sent.flatMap(entry => entry.input).filter(command => command.method === "Input.dispatchKeyEvent" && command.params.type !== "keyUp").map(command => command.params.key);
  return { rpc, sent, typed, pressed };
}

const FIELD = { none: false, editable: true, multiline: false, secret: false, control: false, label: "", hints: "", submit: "", nearby: [] };

test("the tab pilot types through the watched sender and stops when focus leaves the field", async () => {
  const steady = fakeTab(FIELD);
  const done = await pilot([{ name: "type_text", args: { text: "12 50" } }], steady.rpc, api => api.open("https://shop.test/pay", { state: false }));
  assert.equal(done.result.status, "done");
  assert.deepEqual(done.replies[0], { ok: true, typed: 5 });
  assert.deepEqual(steady.typed(), ["1", "2", " ", "5", "0"]);
  assert.ok(steady.sent.every(entry => entry.watched && entry.input.filter(command => command.params.type === "keyDown").length <= 1));

  const moving = fakeTab(FIELD, 1);
  const halted = await pilot([{ name: "type_text", args: { text: "1 " } }], moving.rpc, api => api.open("https://shop.test/pay", { state: false }));
  assert.deepEqual(moving.typed(), ["1"]);
  assert.deepEqual([halted.replies[0].ok, halted.replies[0].typed], [false, 1]);
  assert.match(halted.replies[0].error, /focus left the field the text started in/);
  assert.equal(halted.result.trace[0].ok, false);

  const button = fakeTab({ ...FIELD, editable: false, control: true, label: "Next" });
  const refused = await pilot([{ name: "type_text", args: { text: " " } }], button.rpc, api => api.open("https://shop.test/pay", { state: false }));
  assert.equal(refused.result.status, "refused");
  assert.match(refused.result.summary, /not on a text field/);
  assert.deepEqual(button.sent, []);
});

test("the tab pilot sends a key only in its canonical form, and refuses a key it cannot read", async () => {
  const tab = fakeTab(FIELD);
  const done = await pilot([{ name: "press_key", args: { key: "super+a" } }, { name: "press_key", args: { key: "KP_Enter" } }], tab.rpc, api => api.open("https://shop.test/pay", { state: false }));
  assert.equal(done.result.status, "done");
  assert.deepEqual(tab.pressed(), ["Meta", "a", "Enter"]);
  for (const key of ["space+", "s pace", "cmd+return+", "\n", ""]) {
    const odd = fakeTab(FIELD);
    const refused = await pilot([{ name: "press_key", args: { key } }], odd.rpc, api => api.open("https://shop.test/pay", { state: false }));
    assert.equal(refused.result.status, "refused", JSON.stringify(key));
    assert.match(refused.result.summary, /cannot be read exactly/, JSON.stringify(key));
    assert.deepEqual(odd.sent, [], JSON.stringify(key));
  }
});

function fakeApp(looks) {
  const sent = [];
  let seen = 0;
  async function rpc(method, params = {}) {
    const [, name] = method.split(/:(.*)/s);
    if (name === "element_at") return text(JSON.stringify(looks[Math.min(seen++, looks.length - 1)]));
    if (name === "window_capture") return { content: [{ type: "image", data: PIXEL, mimeType: "image/jpeg" }, { type: "text", text: "window 9" }] };
    if (name === "type_text" || name === "press_key") { sent.push([name, params.text ?? params.key]); return text("ok"); }
    return text("");
  }
  return { rpc, sent };
}

const APP_FIELD = { bundle_id: "com.example.app", focused: [{ role: "AXTextField", title: "Amount", secure: false }], default_button: "", nearby_buttons: [] };
const APP_BUTTON = { bundle_id: "com.example.app", focused: [{ role: "AXButton", title: "Pay now", secure: false }] };
const openApp = api => api.getApp("Fake", { initialState: false });

test("the app pilot sends a key only in its canonical form, and refuses a key it cannot read", async () => {
  const app = fakeApp([APP_FIELD]);
  const done = await pilot([{ name: "press_key", args: { key: "super+BackSpace" } }, { name: "press_key", args: { key: "A" } }, { name: "press_key", args: { key: " Tab " } }, { name: "press_key", args: { key: "KP_Enter" } }], app.rpc, openApp);
  assert.equal(done.result.status, "confirm_required");
  assert.equal(done.result.label, "cmd+backspace");
  const plain = fakeApp([APP_FIELD]);
  await pilot([{ name: "press_key", args: { key: "A" } }, { name: "press_key", args: { key: " Tab " } }, { name: "press_key", args: { key: "KP_Enter" } }, { name: "press_key", args: { key: "option + space" } }], plain.rpc, openApp);
  assert.deepEqual(plain.sent, [["press_key", "shift+a"], ["press_key", "tab"], ["press_key", "enter"], ["press_key", "alt+space"]]);
  for (const key of ["space+", "+space", "s pace", "re turn", "kp_ enter", "cmd+return+", "c md+backspace", "cmd+shift+d+", ""]) {
    for (const facts of [APP_FIELD, APP_BUTTON]) {
      const odd = fakeApp([facts]);
      const refused = await pilot([{ name: "press_key", args: { key } }], odd.rpc, openApp);
      assert.equal(refused.result.status, "refused", JSON.stringify(key));
      assert.match(refused.result.summary, /cannot be read exactly/, JSON.stringify(key));
      assert.deepEqual(odd.sent, [], JSON.stringify(key));
    }
  }
});

test("the app pilot types word by word and stops when focus leaves the field", async () => {
  const steady = fakeApp([APP_FIELD]);
  const done = await pilot([{ name: "type_text", args: { text: "pay the bill" } }], steady.rpc, openApp);
  assert.equal(done.result.status, "done");
  assert.deepEqual(steady.sent, [["type_text", "pay"], ["type_text", " the"], ["type_text", " bill"]]);

  const moving = fakeApp([APP_FIELD, APP_FIELD, APP_BUTTON]);
  const halted = await pilot([{ name: "type_text", args: { text: "1 2" } }], moving.rpc, openApp);
  assert.deepEqual(moving.sent, [["type_text", "1"]]);
  assert.deepEqual([halted.replies[0].ok, halted.replies[0].typed], [false, 1]);
  assert.match(halted.replies[0].error, /focus is not on a text field/);

  const button = fakeApp([APP_BUTTON]);
  const refused = await pilot([{ name: "type_text", args: { text: " " } }], button.rpc, openApp);
  assert.equal(refused.result.status, "refused");
  assert.match(refused.result.summary, /not on a text field/);
  assert.deepEqual(button.sent, []);
});

const PAY_BUTTON = { ...FIELD, editable: false, control: true, label: "Pay now" };
const openTab = api => api.open("https://shop.test/pay", { state: false });

test("the tab pilot does a pay the user asked for in one call when allow names it, and holds it otherwise", async () => {
  const held = fakeTab(PAY_BUTTON);
  const first = await pilot([{ name: "press_key", args: { key: "space" } }], held.rpc, openTab);
  assert.equal(first.result.status, "confirm_required");
  assert.equal(first.result.label, "Pay now");
  assert.deepEqual(held.sent, []);

  const wrong = fakeTab(PAY_BUTTON);
  const other = await pilot([{ name: "press_key", args: { key: "space" } }], wrong.rpc, openTab, { allow: "send" });
  assert.equal(other.result.status, "confirm_required");
  assert.deepEqual(wrong.sent, []);

  const asked = fakeTab(PAY_BUTTON);
  const done = await pilot([{ name: "press_key", args: { key: "space" } }], asked.rpc, openTab, { allow: ["pay"] });
  assert.equal(done.result.status, "done");
  assert.equal(done.result.confirm, undefined);
  assert.deepEqual(asked.pressed(), [" "]);
  assert.equal(done.result.trace[0].allowed, "Pay now");
});

test("the app pilot does a pay or delete the user asked for in one call when allow names it", async () => {
  const held = fakeApp([APP_BUTTON]);
  const first = await pilot([{ name: "press_key", args: { key: "space" } }], held.rpc, openApp);
  assert.equal(first.result.status, "confirm_required");
  assert.deepEqual(held.sent, []);

  const pay = fakeApp([APP_BUTTON]);
  const paid = await pilot([{ name: "press_key", args: { key: "space" } }], pay.rpc, openApp, { allow: "pay" });
  assert.equal(paid.result.status, "done");
  assert.deepEqual(pay.sent, [["press_key", "space"]]);

  const erase = fakeApp([APP_FIELD]);
  const deleted = await pilot([{ name: "press_key", args: { key: "cmd+backspace" } }], erase.rpc, openApp, { allow: "delete" });
  assert.equal(deleted.result.status, "done");
  assert.deepEqual(erase.sent, [["press_key", "cmd+backspace"]]);

  const blind = fakeApp([APP_FIELD]);
  const refused = await pilot([{ name: "press_key", args: { key: "s pace" } }], blind.rpc, openApp, { allow: ["send", "post", "pay", "delete"] });
  assert.equal(refused.result.status, "refused");
  assert.deepEqual(blind.sent, []);
});

const LONG_SEND = `Send this reply to everyone on the thread ${"and keep the notes going ".repeat(4)}`.trim();

test("the tab pilot judges the whole label, counts money as pay and refuses text after a line break, even with an allow", async () => {
  const hidden = fakeTab({ ...FIELD, editable: false, control: true, label: `${LONG_SEND} — Delete account` });
  const long = await pilot([{ name: "press_key", args: { key: "space" } }], hidden.rpc, openTab, { allow: "send" });
  assert.equal(long.result.status, "confirm_required");
  assert.deepEqual(hidden.pressed(), []);

  for (const label of ["Send money", "Send $500"]) {
    const money = fakeTab({ ...FIELD, editable: false, control: true, label });
    const held = await pilot([{ name: "press_key", args: { key: "space" } }], money.rpc, openTab, { allow: "send" });
    assert.equal(held.result.status, "confirm_required", label);
    assert.match(held.result.summary, /\{ allow: \["send","pay"\] \}/);
    assert.deepEqual(money.pressed(), [], label);
    const paid = fakeTab({ ...FIELD, editable: false, control: true, label });
    assert.equal((await pilot([{ name: "press_key", args: { key: "space" } }], paid.rpc, openTab, { allow: ["send", "pay"] })).result.status, "done", label);
  }

  const flow = fakeTab({ ...FIELD, submit: "Send", hasSubmit: true, money: true });
  assert.equal((await pilot([{ name: "type_text", args: { text: "25\n" } }], flow.rpc, openTab, { allow: "send" })).result.status, "confirm_required");
  assert.deepEqual(flow.typed(), []);

  for (const text of ["1\n2", "1\r2", "1\u20282", "25\n\n"]) {
    const form = fakeTab({ ...FIELD, submit: "Pay now", hasSubmit: true });
    const refused = await pilot([{ name: "type_text", args: { text } }], form.rpc, openTab, { allow: ["send", "post", "pay", "delete"] });
    assert.equal(refused.result.status, "refused", JSON.stringify(text));
    assert.match(refused.result.summary, /tab or line break/);
    assert.deepEqual(form.typed(), [], JSON.stringify(text));
  }
});

test("the app pilot judges the whole chain, counts money as pay and refuses a second Enter, even with an allow", async () => {
  const chain = fakeApp([{ bundle_id: "com.example.app", focused: [{ role: "AXStaticText", value: LONG_SEND }, { role: "AXButton", title: "Delete" }] }]);
  const long = await pilot([{ name: "press_key", args: { key: "space" } }], chain.rpc, openApp, { allow: "send" });
  assert.equal(long.result.status, "confirm_required");
  assert.deepEqual(chain.sent, []);

  const capped = fakeApp([{ bundle_id: "com.example.app", focused: [{ role: "AXButton", title: `Send ${"x".repeat(195)}` }] }]);
  assert.equal((await pilot([{ name: "press_key", args: { key: "space" } }], capped.rpc, openApp, { allow: "send" })).result.status, "confirm_required");
  assert.deepEqual(capped.sent, []);

  const money = fakeApp([{ bundle_id: "com.example.app", focused: [{ role: "AXButton", title: "Send money" }] }]);
  assert.equal((await pilot([{ name: "press_key", args: { key: "space" } }], money.rpc, openApp, { allow: "send" })).result.status, "confirm_required");
  assert.deepEqual(money.sent, []);

  const form = { ...APP_FIELD, default_button: "Send" };
  const flow = fakeApp([form]);
  assert.equal((await pilot([{ name: "type_text", args: { text: "25\n" } }], flow.rpc, openApp, { allow: "send" })).result.status, "confirm_required");
  assert.deepEqual(flow.sent, []);
  const paid = fakeApp([form]);
  assert.equal((await pilot([{ name: "type_text", args: { text: "25\n" } }], paid.rpc, openApp, { allow: ["send", "pay"] })).result.status, "done");
  assert.deepEqual(paid.sent, [["type_text", "25"], ["type_text", "\n"]]);
  const twice = fakeApp([form]);
  const refused = await pilot([{ name: "type_text", args: { text: "25\n\n" } }], twice.rpc, openApp, { allow: ["send", "pay"] });
  assert.equal(refused.result.status, "refused");
  assert.deepEqual(twice.sent, []);
});
