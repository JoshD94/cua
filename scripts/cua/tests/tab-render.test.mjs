import test from "node:test";
import assert from "node:assert/strict";
import { renderTabSnapshot } from "../tab.mjs";
import { diffStates } from "../tree-diff.mjs";

const snap = {
  url: "https://example.com/inbox", title: "Inbox", visibility: "hidden", hasFocus: false,
  text: "Inbox  3 unread\nHello world",
  elements: [
    { index: 0, tag: "a", label: "Home", href: "https://example.com/", visible: true },
    { index: 1, tag: "input", type: "text", label: "Search", value: "", visible: true },
    { index: 2, tag: "input", type: "checkbox", label: "Select all", checked: false, visible: true },
    { index: 3, tag: "button", label: "Archive", visible: false },
  ],
};

test("tab snapshot renders as numbered elements in the app format", () => {
  const text = renderTabSnapshot(7, snap);
  assert.equal(text, [
    'Tab 7 "Inbox" https://example.com/inbox [hidden]',
    "Text (untrusted): Inbox 3 unread Hello world",
    '0 link "Home" → /',
    '1 textbox "Search"',
    '2 checkbox "Select all" unchecked',
    "(1 hidden elements omitted; getAXState({ all: true }) shows them)",
  ].join("\n"));
  assert.match(renderTabSnapshot(7, snap, { all: true }), /3 button "Archive" \(hidden\)/);
});

test("password values never render, even from an extension that sends them", () => {
  const leaky = { ...snap, elements: [
    { index: 0, tag: "input", type: "password", label: "hunter2", value: "hunter2", visible: true },
    { index: 1, tag: "input", type: "password", label: "Password", filled: true, visible: true },
    { index: 2, tag: "input", type: "password", label: "Password", visible: true },
  ] };
  const text = renderTabSnapshot(7, leaky);
  assert.doesNotMatch(text, /hunter2/);
  assert.match(text, /0 textbox \(password, filled\)/);
  assert.match(text, /1 textbox "Password" \(password, filled\)/);
  assert.match(text, /2 textbox "Password" \(password\)/);
});

test("viewport option keeps only on-screen elements", () => {
  const view = { ...snap, elements: [
    { index: 0, tag: "button", label: "Top", visible: true, inViewport: true },
    { index: 1, tag: "button", label: "Footer", visible: true, inViewport: false },
  ] };
  const text = renderTabSnapshot(7, view, { viewport: true });
  assert.match(text, /0 button "Top"/);
  assert.doesNotMatch(text, /Footer/);
  assert.match(text, /1 off-screen or hidden elements omitted/);
});

test("tab diffs work like app diffs", () => {
  const a = renderTabSnapshot(7, snap);
  const b = renderTabSnapshot(7, { ...snap, elements: snap.elements.map(e => e.index === 2 ? { ...e, checked: true } : e) });
  const d = diffStates(a, b);
  assert.match(d.text, /~ 2 checkbox "Select all" checked/);
  assert.doesNotMatch(d.text, /Archive/);
});
