import test from "node:test";
import assert from "node:assert/strict";
import { ReplHost } from "../repl.mjs";
import { createRouter } from "../backends.mjs";
import { rewriteTopLevel } from "../rewrite.mjs";

function host() {
  const sent = [];
  const obu = { request: async (name, params) => { sent.push([name, params.tabId]); return name === "createTab" ? { id: 7, url: "https://x.test/" } : {}; } };
  const router = createRouter({ ocu: { call: async () => ({ content: [] }), endSession() {} }, obu, host: {} });
  const repl = new ReplHost({ native: router });
  const run = async (code, timeout = 5000) => {
    const result = await repl.run(code, timeout);
    return { text: result.content.filter(c => c.type === "text").map(c => c.text), isError: result.isError };
  };
  return { repl, run, sent, router };
}

test("returned values, console.log and print reach the tool result", async () => {
  const { repl, run } = host();
  try {
    assert.deepEqual((await run('console.log("a", { b: 1 }); print("c"); console.error("d"); 5')).text, ["a { b: 1 }\nc\nd", "5"]);
    assert.deepEqual((await run('nodeRepl.write("w"); return "r"')).text, ["w", "r"]);
    assert.deepEqual((await run("var z = await Promise.resolve(2); if (z) { return z * 2 }")).text, ["4"]);
    assert.deepEqual((await run("z")).text, ["2"]);
    assert.deepEqual((await run("try { throw new Error('x') } catch (e) { return 'caught' }")).text, ["caught"]);
    assert.deepEqual((await run("try { return 'early' } catch (e) { return 'wrong' } finally { print('fin') }")).text, ["fin", "early"]);
    assert.deepEqual((await run("function f() { return 9 }; const o = { m() { return 1 } }; return f() + o.m()")).text, ["10"]);
    assert.deepEqual((await run("Promise.resolve(7)")).text, ["7"]);
    assert.deepEqual((await run("return")).text, ["(no output)"]);
    assert.deepEqual((await run("setTimeout(() => console.log('late'), 50); 1")).text, ["1"]);
  } finally { await repl.close(); }
});

test("top-level const and let can be redeclared across calls", async () => {
  const { repl, run } = host();
  try {
    await run("const a = 1; let b = await Promise.resolve(1); const { c, d: [e] } = { c: 1, d: [2] }");
    assert.deepEqual((await run("const a = 2; let b = await Promise.resolve(3); const { c, d: [e] } = { c: 4, d: [5] }; a + b + c + e")).text, ["14"]);
    assert.deepEqual((await run("for (const q of [1, 2]) { const w = q * 2 }; let s = `x ${ { y: 1 }.y } const`; s")).text, ["x 1 const"]);
  } finally { await repl.close(); }
});

test("await inside a forEach or Promise.all(map) callback just works; other cases get a hint", async () => {
  const { repl, run } = host();
  try {
    assert.deepEqual((await run("var seen = []; [3, 1, 2].forEach(x => { await cua.sleep(x * 20); seen.push(x) }); seen")).text, ["[ 3, 1, 2 ]"]);
    assert.deepEqual((await run("new Map([[1, 'a']]).forEach((v, k) => { await cua.sleep(1); print(k + v) })")).text, ["1a"]);
    assert.deepEqual((await run("const got = await Promise.all([1, 2].map(x => { return await Promise.resolve(x * 2) })); got")).text, ["[ 2, 4 ]"]);
    const r = await run("[1].map(x => { await cua.sleep(x) })");
    assert.equal(r.isError, true);
    assert.match(r.text[1], /^Hint: await only works at the top level or inside an async function/);
    assert.deepEqual((await run("throw new Error('boom')")).text, ["Error: boom"]);
  } finally { await repl.close(); }
});

test("a call that times out while waiting keeps its bindings and stops its unfinished steps", async () => {
  const { repl, run, sent } = host();
  try {
    await run("var keep = 5");
    const r = await run("await cua.sleep(400); await cua.listTabs({ emit: false }); globalThis.after = 1", 150);
    assert.equal(r.isError, true);
    assert.match(r.text.at(-1), /timed out after 150 ms; its unfinished steps were stopped and your bindings are kept/);
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.deepEqual((await run("[keep, typeof after]")).text, ["[ 5, 'undefined' ]"]);
    assert.equal(sent.some(([name]) => name === "getUserTabs"), false);
  } finally { await repl.close(); }
});

test("errors say where they came from: agent code gets a hint about undefined values", async () => {
  const { repl } = host();
  try {
    const r = await repl.run("var t; t.click(1)", 5000);
    assert.equal(r.isError, true);
    assert.equal(r.content[0]._meta.src, "code");
    assert.match(r.content[1].text, /^Hint: a value here is undefined/);
    const bad = await repl.run('await cua.getApp("X", { initialState: false }).then(a => a.getAXState(5))', 5000);
    const item = bad.content.find(c => c.text.startsWith("Error: "));
    assert.equal(item._meta.src, "api");
    assert.match(item._meta.at, /^app\.mjs:\d+$/);
  } finally { await repl.close(); }
});

test("the host detaches the debugger after each call, also after a timeout", async () => {
  const { repl, run, sent } = host();
  try {
    await run('await cua.listTabs({ emit: false }); 1');
    await repl.native.request("obu:attach", { tabId: 7 });
    await run("1");
    assert.deepEqual(sent.filter(([name]) => name === "detach"), [["detach", 7]]);
    await repl.native.request("obu:attach", { tabId: 8 });
    const r = await run("while (true) {}", 300);
    assert.match(r.text[0], /timed out after 300 ms/);
    assert.deepEqual(sent.filter(([name]) => name === "detach").map(([, id]) => id), [7, 8]);
    await run("2");
    assert.equal(sent.filter(([name]) => name === "detach").length, 2);
  } finally { await repl.close(); }
});

test("the rewrite leaves nested declarations, strings, regexes and member names alone", () => {
  assert.equal(rewriteTopLevel("const a = 1"), "var a = 1");
  assert.equal(rewriteTopLevel("x.const = 1; let\ny = 2"), "x.const = 1; var\ny = 2");
  assert.equal(rewriteTopLevel("if (x) { const a = 1 }"), "if (x) { const a = 1 }");
  assert.equal(rewriteTopLevel("'const a'; /return/.test(s); `${a} let b`"), "'const a'; /return/.test(s); `${a} let b`");
  assert.equal(rewriteTopLevel("items.map(x => { return x })"), "items.map(x => { return x })");
  assert.equal(rewriteTopLevel("for await (const x of y) { return x }"), "for await (const x of y) { throw __cuaReturn = x }");
  assert.equal(rewriteTopLevel("let = 5"), "let = 5");
  assert.equal(rewriteTopLevel("return ("), "return (");
  assert.equal(rewriteTopLevel("[1].forEach(x => { await f(x) })"), "await [1].__cuaEach(async x => { await f(x) })");
  assert.equal(rewriteTopLevel("ids.forEach(function (id) { await f(id) }); 1"), "await ids.__cuaEach(async function (id) { await f(id) }); 1");
  assert.equal(rewriteTopLevel("tabs.forEach(async t => { await t.click(1) })"), "tabs.forEach(async t => { await t.click(1) })");
  assert.equal(rewriteTopLevel("if (x) { list.forEach(x => { await f(x) }) }"), "if (x) { list.forEach(x => { await f(x) }) }");
});
