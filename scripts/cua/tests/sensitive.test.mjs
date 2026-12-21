import test from "node:test";
import assert from "node:assert/strict";
import { createCua } from "../api.mjs";
import { createRouter } from "../backends.mjs";
import { createHostOps } from "../host-ops.mjs";
import { createRecipes } from "../recipes.mjs";
import { createShield, looksLikeCard, maskAppState, redactCards } from "../sensitive.mjs";
import { compactTabParts, renderTabParts, renderTabSnapshot } from "../tab.mjs";

const CARD = "4111111111111111";
const field = (index, extra) => ({ index, tag: "input", type: "text", visible: true, ...extra });
const page = (elements, text = "") => ({ url: "https://pay.test/add", title: "Add card", visibility: "hidden", text, elements });
const shown = e => renderTabSnapshot(1, page([field(0, e)])).split("\n").at(-1);

const MASKED = [
  ["password shown as text, by name", { name: "password", label: "Enter yours", value: "Planted!pw" }],
  ["password shown as text, by label", { label: "New password", value: "Planted!pw" }],
  ["password, camel case id", { id: "loginPasswordInput", label: "", value: "Planted!pw" }],
  ["password by placeholder", { label: "Secure", placeholder: "Password", value: "Planted!pw" }],
  ["password by autocomplete", { autocomplete: "section-a current-password", value: "Planted!pw" }],
  ["password, Chinese", { label: "密码", value: "Planted!pw" }],
  ["password, Japanese", { label: "パスワード", value: "Planted!pw" }],
  ["password, Spanish", { label: "Contraseña", value: "Planted!pw" }],
  ["password, Indonesian", { label: "Kata sandi", value: "Planted!pw" }],
  ["card number with a label", { label: "Card number", value: "4111 1111" }],
  ["card number by label abbreviation", { label: "Card No.", value: "4111 1111" }],
  ["card number by autocomplete", { label: "Number", autocomplete: "cc-number", value: "4111" }],
  ["card number, Chinese", { label: "信用卡卡号", value: "41111" }],
  ["Luhn value without any label", { label: CARD, value: CARD }],
  ["Luhn value with spaces", { label: "Reference", value: "4111 1111 1111 1111" }],
  ["Luhn value with dashes", { label: "Reference", value: "3782-822463-10005" }],
  ["cvv", { label: "CVV", value: "739" }],
  ["cvc2 by name", { name: "cardCvc2", label: "3 digits", value: "739" }],
  ["security digits", { label: "Security", value: "7391" }],
  ["cc name with digits", { name: "cc", label: "", value: "4111" }],
  ["expiry", { label: "Expiration date", value: "11/31" }],
  ["expiry by placeholder label", { label: "MM / YY", value: "11/31" }],
  ["expiry by name", { name: "expDate", label: "Date", value: "11/31" }],
  ["otp", { name: "otp", label: "Enter it", value: "604211" }],
  ["otp by autocomplete", { label: "Six digits", autocomplete: "one-time-code", value: "604211" }],
  ["verification code", { label: "Verification code", value: "604211" }],
  ["a plain digit code", { label: "Enter the code we sent", value: "604211" }],
  ["pin", { label: "PIN", value: "8841" }],
  ["token", { name: "access_token", label: "Paste", value: "abc.def" }],
  ["secret", { label: "Client secret", value: "abc.def" }],
  ["iban", { label: "IBAN", value: "DE89370400440532013000" }],
  ["account number", { label: "Account number", value: "12345" }],
];

const VISIBLE = [
  ["search box", { type: "search", label: "Search", value: "mouse" }],
  ["name", { label: "Full name", name: "fullName", value: "Ada Lovelace" }],
  ["email", { type: "email", label: "Email", name: "email", autocomplete: "username", value: "ada@site.test" }],
  ["Cc recipients", { label: "Cc", name: "cc", value: "ada@site.test" }],
  ["shipping", { label: "Shipping", name: "shippingAddress", value: "1 Pinter Street" }],
  ["phone", { type: "tel", label: "Phone", value: "+1 212 555 0100" }],
  ["postal code", { label: "Postal code", value: "10115" }],
  ["promo code", { label: "Promo code", value: "2026" }],
  ["order number", { label: "Order", value: "4111111111111112" }],
  ["a value that only talks about passwords", { label: "reset my password", value: "reset my password" }],
];

for (const [name, e] of MASKED) test(`masked: ${name}`, () => {
  const line = shown(e);
  assert.match(line, /\(sensitive, filled\)$/);
  assert.ok(!line.includes(e.value), line);
});

for (const [name, e] of VISIBLE) test(`visible: ${name}`, () => assert.ok(shown(e).includes(`value="${e.value}"`), shown(e)));

test("labels stay, empty sensitive fields carry no mask, buttons and links are untouched", () => {
  const out = renderTabSnapshot(1, page([
    field(0, { label: "Card number", value: "" }), field(1, { label: "Password", value: "x" }),
    { index: 2, tag: "a", label: "Forgot password?", href: "https://pay.test/forgot", visible: true },
    { index: 3, tag: "input", type: "submit", label: "Change password", value: "Change password", visible: true },
  ]));
  assert.match(out, /0 textbox "Card number"\n1 textbox "Password" \(sensitive, filled\)\n2 link "Forgot password\?" → \/forgot\n3 button "Change password"$/);
});

test("state, full display and compact digest never carry a filled card form, in fields, labels or page text", () => {
  const snap = page([
    field(0, { name: "a1", label: "4111 1111 1111 1111", value: "4111 1111 1111 1111" }),
    field(1, { name: "a2", label: "", value: "11/31" }), field(2, { name: "a3", label: "", value: "739" }),
    { index: 3, tag: "button", label: "Pay with 4111-1111-1111-1111", visible: true },
    field(4, { label: "Password", value: "Planted pw" }),
  ], "Preview 4111 1111 1111 1111\nexp 11/31 cvv 739\nYour password is Planted   pw now");
  const { state, display } = renderTabParts(1, snap, { all: true });
  for (const out of [state, display, compactTabParts(1, snap)]) assert.doesNotMatch(out, /1111|11\/31|739|Planted/);
  assert.match(display, /Preview \(sensitive\) exp \(sensitive\) cvv \(sensitive\) Your password is \(sensitive\) now/);
});

test("card detection needs Luhn, and free text also needs a card prefix", () => {
  assert.equal(looksLikeCard("4111 1111 1111 1111"), true);
  assert.equal(looksLikeCard("4111 1111 1111 1112"), false);
  assert.equal(redactCards("ref 2024 5555 5555 5555 4444, amex 3782 822463 10005."), "ref 2024 (sensitive), amex (sensitive).");
  for (const text of ["id 1234567890123452", "at 1797465600000", "call +1 212 555 0100", "4111111111111112"]) assert.equal(redactCards(text), text);
});

function session({ elements, text = "", values = {}, appState = () => "", matches = [] }) {
  const live = page(elements, text);
  const calls = [];
  const obu = {
    async request(method, params) {
      calls.push({ method, params });
      if (method === "getUserTabs" || method === "getTabs") return [{ id: 1, url: live.url, title: live.title }];
      if (method === "tabStatus") return { status: "complete", active: false };
      if (method === "executeCdp") return { result: { value: live.elements.map(e => e.value).join("|") } };
      if (method !== "quietAction") return {};
      if (params.action === "snapshot") return structuredClone({ ...live, readyState: "complete" });
      if (params.action === "read") return { url: live.url, text: live.text, value: "Planted-read-value" };
      const el = live.elements[params.selector];
      if (params.action === "fill") { el.value = params.value; live.text += `\nYou typed ${params.value}`; return { url: live.url, filled: { ...el } }; }
      return { clicked: { ...el } };
    },
    onNotification: () => () => {},
  };
  const ocu = { async call(name, params) {
    if (name === "element_facts") return { content: [{ type: "text", text: JSON.stringify({ app_id: "x", element_kind: "text" }) }] };
    if (name === "query") return { content: [{ type: "text", text: JSON.stringify({ matches }) }] };
    if (name === "get_app_state") return { content: [{ type: "text", text: appState() }] };
    if (name === "set_value") live.appValue = params.value;
    return { content: [{ type: "text", text: "ok" }] };
  } };
  const secrets = { ask: async r => (r.op === "resolve" ? { ok: true, value: values[r.field] } : { ok: true }), close() {} };
  const shield = createShield();
  const host = createHostOps({ obu, ocu, secrets, shield });
  const router = createRouter({ ocu, obu, host, shield });
  let lines = [];
  const output = { write: value => lines.push(String(value)), emitImage: async () => {} };
  const { api: cua, flushDirty, beginCall, endCall } = createCua({ rpc: router.request, output: () => output, recipes: createRecipes({ file: "off" }) });
  const call = async fn => {
    lines = [];
    beginCall();
    try { const value = await fn(); await flushDirty(); if (typeof value === "string") lines.push(value); } finally { await endCall(); }
    return lines.join("\n");
  };
  return { cua, call, live, shield };
}

test("a text field filled by fillCredential is masked in every later output, whatever its label", async () => {
  const s = session({ elements: [field(0, { label: "Search", value: "mouse" }), field(1, { label: "Member", value: "" }), field(2, { label: "Reference", value: "" })],
    values: { username: "ada@site.test", "field:ref": "Planted ref/77" } });
  let tab;
  const first = await s.call(async () => {
    tab = await s.cua.getTab(1, { initialState: false });
    await tab.fillCredential("Member", { field: "username" });
    await tab.fillCredential("Reference", { field: "field:ref" });
    await tab.read();
  });
  const later = await s.call(async () => { await tab.getAXState({ full: true }); await tab.query(""); await tab.run([["click", 0]], { state: "full" }); });
  for (const out of [first, later]) {
    assert.doesNotMatch(out, /Planted/);
    assert.doesNotMatch(out, /value="ada@site\.test"/);
    assert.match(out, /0 textbox "Search" value="mouse"/);
    assert.match(out, /1 textbox "Member" \(sensitive, filled\)/);
    assert.match(out, /2 textbox "Reference" \(sensitive, filled\)/);
  }
  s.live.elements.unshift(field(0, { label: "New", value: "" }));
  s.live.elements.forEach((e, index) => { e.index = index; });
  assert.match(await s.call(() => tab.getAXState({ full: true, emit: false })), /3 textbox "Reference" \(sensitive, filled\)/);
  const printed = s.shield.cleanOutput({ content: [{ type: "text", text: 'raw "Planted ref/77" url ?r=Planted%20ref%2F77' }] });
  assert.equal(printed.content[0].text, 'raw "(sensitive)" url ?r=(sensitive)');
});

test("a password field switched to text by a show toggle stays masked without any hint in its name", async () => {
  const s = session({ elements: [field(0, { type: "password", id: "f7", label: "Enter yours", filled: true })] });
  let tab;
  await s.call(async () => { tab = await s.cua.getTab(1); });
  Object.assign(s.live.elements[0], { type: "text", value: "Planted-toggle1" });
  s.live.text = "Echo Planted-toggle1";
  const out = await s.call(async () => { await tab.getAXState({ full: true }); await tab.read(); });
  assert.doesNotMatch(out, /Planted/);
  assert.match(out, /0 textbox "Enter yours" \(sensitive, filled\)/);
  const raw = await s.call(() => tab.evaluate("1"));
  assert.match(raw, /Planted/);
  assert.doesNotMatch(JSON.stringify(s.shield.cleanOutput({ content: [{ type: "text", text: raw }] })), /Planted/);
});

test("app states mask sensitive values and keep the rest", () => {
  const state = [
    "App=com.example (pid 1)", "window_id=739", "0 standard window Form",
    "\t1 text field (settable, string) Search Value: mouse",
    "\t2 text field (settable, string) Description: Password ID: pw, Value: Planted pw, Placeholder: Yours, Secondary Actions: Raise",
    "\t3 text CVV", "\t4 text field (settable, string) Value: 739",
    `\t5 text field (settable, string) Reference Value: ${CARD}`,
    "\t6 text entry area (settable, string) my password draft",
    "\t7 text entry area (settable, string) Description: Private key ID: k abc def9",
    "\t8 text Planted pw", "\t9 checkbox Show password Value: off",
    "", "The focused UI element is 4 text field (settable, string) Value: 739.",
  ].join("\n");
  assert.equal(maskAppState(state), [
    "App=com.example (pid 1)", "window_id=739", "0 standard window Form",
    "\t1 text field (settable, string) Search Value: mouse",
    "\t2 text field (settable, string) Description: Password ID: pw (sensitive, filled), Placeholder: Yours, Secondary Actions: Raise",
    "\t3 text CVV", "\t4 text field (settable, string) (sensitive, filled)",
    "\t5 text field (settable, string) Reference (sensitive, filled)",
    "\t6 text entry area (settable, string) my password draft",
    "\t7 text entry area (settable, string) (sensitive, filled)",
    "\t8 text (sensitive)", "\t9 checkbox Show password Value: off",
    "", "The focused UI element is 4 text field (settable, string) (sensitive, filled).",
  ].join("\n"));
});

test("selected text inside a masked field is masked", () => {
  const state = "0 window A\n\t1 text field Password Value: Planted-pw1\n\nSelected text: [anted-p]";
  assert.match(maskAppState(state), /Selected text: \[\(sensitive\)\]$/);
});

test("app fillCredential and app.query never show the value", async () => {
  const s = session({ elements: [], values: { password: "Planted-app1" },
    appState: () => `0 window A\n\t1 text field Reference Value: ${s.live.appValue ?? ""}\n\t2 text field Name Value: Ada`,
    matches: [{ index: 1, role: "AXTextField", title: "Password", value: "Planted-two2" }, { index: 2, role: "AXTextField", value: "Planted-app1" },
      { index: 3, role: "AXTextField", value: "Zq81planted" }, { index: 4, role: "AXTextField", title: "Name", value: "Ada" }, { index: 5, role: "AXTextField", value: "hello there" }] });
  const out = await s.call(async () => {
    const app = await s.cua.getApp("Form", { initialState: false });
    await app.fillCredential(1);
    await app.query({ role: "text field" });
    return JSON.stringify(await app.query({ role: "text field", emit: false }));
  });
  assert.doesNotMatch(out, /planted/i);
  assert.match(out, /1 text field Reference \(sensitive, filled\)/);
  assert.match(out, /2 text field Name Value: Ada/);
  assert.match(out, /5 AXTextField "hello there"/);
});
