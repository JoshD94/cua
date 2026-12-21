import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { allowCovers, readAllow } from "../../skydive/schema.mjs";
import { keyEvents, typingCommands } from "../keys.mjs";
import * as guard from "../pilot-guard.mjs";
import { judgeAction, readPageFacts } from "../pilot-guard.mjs";

function headlessBinary() {
  if (process.env.CUA_TEST_CHROMIUM) return existsSync(process.env.CUA_TEST_CHROMIUM) ? process.env.CUA_TEST_CHROMIUM : null;
  if (process.platform !== "linux") return null;
  const cache = path.join(os.homedir(), ".cache/ms-playwright");
  if (!existsSync(cache)) return null;
  const found = readdirSync(cache).filter(name => name.startsWith("chromium_headless_shell-")).sort().reverse()
    .flatMap(name => readdirSync(path.join(cache, name)).map(sub => path.join(cache, name, sub, "chrome-headless-shell")))
    .filter(candidate => existsSync(candidate));
  return found[0] ?? null;
}

const ROWS = [
  ["button", 'id="pay"', "Pay now"],
  ["button", "", "<span><b>Send</b></span>"],
  ["button", 'aria-label="Delete conversation"', '<svg width="16" height="16"></svg>'],
  ["button", 'data-testid="btn-trash-2"', ""],
  ["a", 'href="/docs"', "Docs"],
  ["div", 'id="host"', ""],
  ["iframe", `srcdoc="<body style='margin:0'><button style='position:absolute;left:0;top:0;width:200px;height:30px'>Delete account</button></body>"`, ""],
  ["iframe", 'src="data:text/html,<button style=width:200px;height:30px>Next</button>"', ""],
  ["div", 'id="plain"', "Order summary"],
  ["button", "", ""],
];
const PAGE = `<!doctype html><meta charset="utf-8"><title>guard fixture</title>
<style>body{margin:0} .row{position:absolute;left:20px;width:200px;height:30px;border:0;padding:0;display:block} iframe.row{border:0}</style>
${ROWS.map(([tag, attrs, inner], i) => `<${tag} class="row" style="top:${i * 40 + 5}px" ${attrs}>${inner}</${tag}>`).join("\n")}
<div style="position:absolute;top:500px;left:20px">
<input id="pw" type="password"><input id="otp" autocomplete="one-time-code">
<form><input id="q" name="q"><button>Search</button></form>
<form><input id="to" name="to"><button type="submit">Send</button></form>
<form><input id="bare" name="bare"><button></button></form>
<div><textarea id="msg"></textarea><button aria-label="Send message"></button></div>
<form><label for="cash">Amount (USD)</label><input id="cash" name="amount"><button id="sendcash">Send</button></form>
<form><input id="note" name="note" placeholder="Say something"><button id="sendnote">Send</button></form>
<button id="longsend">Send this reply to everyone on the thread ${"and keep the weekly notes going ".repeat(8)}— Delete account</button>
<button id="icons">Send${'<img alt="icon">'.repeat(9)}<img alt="Delete all"></button>
</div>
<section style="position:absolute;top:1200px;left:20px"><div><div><input id="loose" placeholder="$0.00"></div><button>Send</button></div></section>
<section style="position:absolute;top:1240px;left:20px"><div><div><input id="reply" placeholder="Reply"></div><button>Send</button></div></section>
<section style="position:absolute;top:760px;left:20px"><p><span><b><i><u><span id="ed" contenteditable="true">draft</span></u></i></b></span></p></section>
<div style="position:absolute;top:820px;left:20px">
<button id="del" onclick="window.__hit='del'">Delete account</button>
<a id="lnk" href="#x" onclick="window.__hit='lnk'">Delete repository</a>
<div id="key" tabindex="0">Delete</div>
<button id="more" type="button" onclick="window.__hit='more'">More</button>
<form onsubmit="window.__hit='pay';return false"><input id="amt"><input id="agree" type="checkbox"><button id="back" type="button" onclick="window.__hit='back'">Back</button><button id="paynow">Pay now</button></form>
<form onsubmit="window.__hit='find';return false"><input id="find"><button>Search</button></form>
<button id="hand" type="button" onclick="document.getElementById('del').focus()">More options</button>
<input id="pin" maxlength="1" oninput="if (this.value.length === 1) document.getElementById('adv').focus()">
<input id="hop" onkeyup="if (event.key === 'x') document.getElementById('adv').focus()">
<button id="adv" type="button" onclick="window.__hit='adv'">Pay now</button>
<form id="tied" onsubmit="window.__hit='tied';return false"><input id="tiedq"></form>
<button form="mixed">Place order</button>
<form id="mixed" onsubmit="window.__hit='mixed';return false"><input id="mixedq"><div><button>Search</button></div></form>
<form onsubmit="window.__hit='pic';return false"><input id="picq"><input type="image" alt="Delete account" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></form>
<form onsubmit="window.__hit='off';return false"><input id="offq"><button disabled>Pay now</button><button>Search</button></form>
</div>
<button form="tied" style="position:absolute;top:1100px;left:20px">Pay now</button>
<script>
document.getElementById("key").addEventListener("keydown", event => { if (event.key === " " || event.key === "Enter") window.__hit = "key"; });
document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = '<button style="width:200px;height:30px;border:0">Post</button>';
document.elementFromPoint = () => document.getElementById("plain");
Element.prototype.getAttribute = () => "";
Object.defineProperty(HTMLElement.prototype, "innerText", { get: () => "Next" });
</script>`;

const binary = headlessBinary();

test("the page guard reads real controls from an isolated world", { skip: binary ? false : "no headless Chromium on this machine (set CUA_TEST_CHROMIUM)" }, async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-guard-page-"));
  const file = path.join(dir, "fixture.html");
  writeFileSync(file, PAGE);
  const child = spawn(binary, ["--headless", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0", `--user-data-dir=${path.join(dir, "profile")}`, "--window-size=800,900", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  let socket;
  t.after(() => {
    try { socket?.close(); } catch {}
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });
  const port = await new Promise((resolve, reject) => {
    let log = "";
    const timer = setTimeout(() => reject(new Error(`headless Chromium did not start: ${log.slice(-300)}`)), 15_000);
    child.stderr.on("data", chunk => {
      log += chunk;
      const hit = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(log);
      if (hit) { clearTimeout(timer); resolve(Number(hit[1])); }
    });
    child.once("exit", code => { clearTimeout(timer); reject(new Error(`headless Chromium exited ${code}: ${log.slice(-300)}`)); });
  });
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  socket = new WebSocket(targets.find(target => target.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error("CDP socket failed")); });
  let nextId = 0;
  const waiting = new Map();
  socket.onmessage = event => {
    const message = JSON.parse(event.data);
    const entry = waiting.get(message.id);
    if (!entry) return;
    waiting.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message)); else entry.resolve(message.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    waiting.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const inMain = async expression => (await send("Runtime.evaluate", { expression, returnByValue: true })).result.value;
  await send("Page.navigate", { url: pathToFileURL(file).href });
  for (let i = 0; i < 100 && await inMain("document.readyState + ':' + document.title") !== "complete:guard fixture"; i++) await new Promise(r => setTimeout(r, 50));
  for (let i = 0; i < 100 && await inMain("document.querySelectorAll('iframe')[0].contentDocument?.querySelector('button') ? 1 : 0") !== 1; i++) await new Promise(r => setTimeout(r, 50));

  assert.equal(await inMain("document.elementFromPoint(120, 20).id"), "plain");
  const click = async row => {
    const facts = await readPageFacts(send, [120, row * 40 + 20]);
    assert.equal(facts.error, undefined);
    assert.equal(facts.vault, false);
    assert.match(facts.url, /^file:/);
    return judgeAction("click", {}, async () => facts);
  };
  const held = async (row, pattern) => {
    const verdict = await click(row);
    assert.equal(verdict?.confirmable, true, `row ${row}`);
    assert.match(verdict.label, pattern, `row ${row}`);
  };
  await held(0, /^Pay now$/);
  await held(1, /^Send$/);
  await held(2, /^Delete conversation$/);
  await held(3, /trash/);
  assert.equal(await click(4), null);
  await held(5, /^Post$/);
  await held(6, /^Delete account$/);
  await held(7, /^unreadable area$/);
  assert.equal(await click(8), null);
  await held(9, /^unlabelled control$/);
  const covered = async (row, allow, expected) => assert.equal(allowCovers(readAllow(allow), (await click(row)).label), expected, `row ${row} allow ${allow}`);
  const every = ["send", "post", "pay", "delete"];
  await covered(0, "pay", true);
  await covered(0, "send", false);
  await covered(1, "send", true);
  await covered(1, "pay", false);
  await covered(2, "delete", true);
  await covered(3, "delete", true);
  await covered(5, "post", true);
  await covered(6, "delete", true);
  await covered(6, "send", false);
  await covered(7, every, false);
  await covered(9, every, false);

  const withFocus = async (id, action, args) => {
    await inMain(`document.getElementById(${JSON.stringify(id)}).focus()`);
    const facts = await readPageFacts(send, null);
    return judgeAction(action, args, async () => facts);
  };
  assert.equal((await withFocus("pw", "type_text", { text: "x" })).confirmable, false);
  assert.equal((await withFocus("otp", "type_text", { text: "1" })).confirmable, false);
  assert.equal(await withFocus("q", "type_text", { text: "mouse" }), null);
  assert.equal(await withFocus("q", "press_key", { key: "Enter" }), null);
  assert.equal((await withFocus("to", "press_key", { key: "Return" })).label, "Send");
  assert.equal((await withFocus("bare", "press_key", { key: "Enter" })).label, "unlabelled control");
  assert.equal((await withFocus("to", "type_text", { text: "a@b.c\n" })).label, "Send");
  assert.equal((await withFocus("msg", "press_key", { key: "Enter" })).label, "Send message");
  assert.equal((await withFocus("ed", "press_key", { key: "Enter" })).label, "enter in a text box");
  assert.equal(await withFocus("ed", "press_key", { key: "shift+Enter" }), null);
  assert.equal(await withFocus("ed", "type_text", { text: "more words" }), null);
  assert.equal((await withFocus("pay", "press_key", { key: "space" })).label, "Pay now");
  const allowed = async (id, action, args, allow) => { const verdict = await withFocus(id, action, args); return allowCovers(readAllow(allow), verdict.label, verdict); };
  for (const [id, action, args] of [["cash", "press_key", { key: "Enter" }], ["cash", "type_text", { text: "25\n" }], ["sendcash", "press_key", { key: "space" }], ["loose", "press_key", { key: "cmd+Enter" }]]) {
    assert.equal(await allowed(id, action, args, "send"), false, `${id} ${JSON.stringify(args)}`);
    assert.equal(await allowed(id, action, args, ["send", "pay"]), true, `${id} ${JSON.stringify(args)}`);
  }
  assert.equal(await allowed("note", "press_key", { key: "Enter" }, "send"), true);
  assert.equal(await allowed("reply", "press_key", { key: "Enter" }, "send"), true);
  assert.equal(await allowed("reply", "press_key", { key: "cmd+Enter" }, "send"), true);
  assert.equal(await allowed("loose", "press_key", { key: "Enter" }, "send"), false);
  assert.equal(await allowed("sendnote", "press_key", { key: "space" }, "send"), true);
  const whole = await withFocus("longsend", "press_key", { key: "space" });
  assert.ok(whole.label.length > 200);
  assert.match(whole.label, /Delete account$/);
  assert.equal(await allowed("longsend", "press_key", { key: "space" }, "send"), false);
  assert.match((await withFocus("icons", "press_key", { key: "space" })).label, /Delete all/);
  assert.equal(await allowed("icons", "press_key", { key: "space" }, "send"), false);
  assert.equal((await withFocus("cash", "type_text", { text: "1\n2" })).confirmable, false);

  const keyboard = async (id, action, args) => {
    await inMain(`window.__hit = null; document.getElementById(${JSON.stringify(id)}).focus(); 1`);
    const verdict = await judgeAction(action, args, () => readPageFacts(send, null));
    const commands = action === "press_key" ? keyEvents(args.key).map(params => ({ method: "Input.dispatchKeyEvent", params })) : typingCommands(args.text);
    for (const command of commands) await send(command.method, command.params);
    await send("Runtime.evaluate", { expression: "new Promise(resolve => setTimeout(resolve, 30))", awaitPromise: true });
    return { verdict, fired: await inMain("window.__hit") };
  };
  const HELD = [
    ["del", "press_key", { key: " " }, /^Delete account$/, "del"],
    ["del", "press_key", { key: "shift+ " }, /^Delete account$/, "del"],
    ["del", "press_key", { key: "alt+ " }, /^Delete account$/, "del"],
    ["del", "press_key", { key: "alt+space" }, /^Delete account$/, "del"],
    ["del", "press_key", { key: "ctrl+space" }, /^Delete account$/, "del"],
    ["del", "press_key", { key: "cmd+space" }, /^Delete account$/, "del"],
    ["del", "press_key", { key: "alt+shift+space" }, /^Delete account$/, "del"],
    ["del", "press_key", { key: "Enter" }, /^Delete account$/, "del"],
    ["del", "press_key", { key: "shift+Enter" }, /^Delete account$/, "del"],
    ["del", "press_key", { key: "alt+Enter" }, /^Delete account$/, null],
    ["lnk", "press_key", { key: "Enter" }, /^Delete repository$/, "lnk"],
    ["lnk", "press_key", { key: "alt+Enter" }, /^Delete repository$/, "lnk"],
    ["key", "press_key", { key: " " }, /^Delete$/, "key"],
    ["key", "press_key", { key: "Enter" }, /^Delete$/, "key"],
    ["paynow", "press_key", { key: " " }, /^Pay now$/, "pay"],
    ["amt", "press_key", { key: "Enter" }, /^Pay now$/, "pay"],
    ["amt", "press_key", { key: "shift+Enter" }, /^Pay now$/, "pay"],
    ["amt", "press_key", { key: "alt+Enter" }, /^Pay now$/, null],
    ["amt", "type_text", { text: "5\n" }, /^Pay now$/, "pay"],
    ["agree", "press_key", { key: "Enter" }, /^Pay now$/, "pay"],
    ["agree", "press_key", { key: "shift+Enter" }, /^Pay now$/, "pay"],
    ["tiedq", "press_key", { key: "Enter" }, /^Pay now$/, "tied"],
    ["tiedq", "type_text", { text: "5\n" }, /^Pay now$/, "tied"],
    ["mixedq", "press_key", { key: "Enter" }, /^Place order$/, "mixed"],
    ["picq", "press_key", { key: "Enter" }, /^Delete account$/, "pic"],
    ["offq", "press_key", { key: "Enter" }, /^Pay now$/, null],
  ];
  for (const [id, action, args, label, fires] of HELD) {
    const { verdict, fired } = await keyboard(id, action, args);
    const row = `${id} ${action} ${JSON.stringify(args)}`;
    assert.equal(fired, fires, `${row}: what the same keys do on the page`);
    assert.equal(verdict?.confirmable, true, row);
    assert.match(verdict.label, label, row);
  }
  const moved = await keyboard("amt", "type_text", { text: "5\t\t\t " });
  assert.equal(moved.fired, "pay");
  assert.equal(moved.verdict?.confirmable, false);
  assert.match(moved.verdict.reason, /tab or line break/);
  const PASSED = [
    ["more", "press_key", { key: " " }, "more"],
    ["more", "press_key", { key: "Enter" }, "more"],
    ["back", "press_key", { key: " " }, "back"],
    ["agree", "press_key", { key: " " }, null],
    ["amt", "press_key", { key: " " }, null],
    ["amt", "type_text", { text: "12 50" }, null],
    ["amt", "type_text", { text: "5\t" }, null],
    ["find", "press_key", { key: "shift+Enter" }, "find"],
    ["find", "type_text", { text: "mouse pad\n" }, "find"],
  ];
  for (const [id, action, args, fires] of PASSED) {
    const { verdict, fired } = await keyboard(id, action, args);
    const row = `${id} ${action} ${JSON.stringify(args)}`;
    assert.equal(verdict, null, row);
    assert.equal(fired, fires, `${row}: what the same keys do on the page`);
  }
  const NOT_A_FIELD = [
    ["del", { text: " " }, "del"],
    ["del", { text: "ok " }, "del"],
    ["key", { text: " " }, "key"],
    ["paynow", { text: " " }, "pay"],
    ["more", { text: " " }, "more"],
    ["hand", { text: "  " }, "del"],
    ["agree", { text: " " }, null],
    ["lnk", { text: "x" }, null],
  ];
  for (const [id, args, fires] of NOT_A_FIELD) {
    const { verdict, fired } = await keyboard(id, "type_text", args);
    const row = `${id} type_text ${JSON.stringify(args)}`;
    assert.equal(fired, fires, `${row}: what the same keys do on the page`);
    assert.equal(verdict?.confirmable, false, row);
    assert.match(verdict.reason, /not on a text field/, row);
  }

  const batch = async commands => {
    const results = [];
    for (const command of commands) results.push(await send(command.method, command.params));
    return results;
  };
  const watched = async (id, text) => {
    await inMain(`window.__hit = null; for (const field of document.querySelectorAll("#pin, #hop, #amt, #find")) field.value = ""; document.getElementById(${JSON.stringify(id)}).focus(); 1`);
    const facts = await readPageFacts(send, null);
    const verdict = await judgeAction("type_text", { text }, async () => facts);
    const out = await guard.typeWatched(text, facts.context, batch);
    await send("Runtime.evaluate", { expression: "new Promise(resolve => setTimeout(resolve, 30))", awaitPromise: true });
    return { verdict, out, fired: await inMain("window.__hit"), value: await inMain(`document.getElementById(${JSON.stringify(id)}).value`), focus: await inMain("document.activeElement.id") };
  };
  for (const [id, text] of [["pin", "1 "], ["hop", "x "]]) {
    const loose = await keyboard(id, "type_text", { text });
    assert.deepEqual([loose.verdict, loose.fired], [null, "adv"], `${id}: the gate cannot see the move, and the same keys sent in one go press the button`);
    const kept = await watched(id, text);
    assert.deepEqual([kept.verdict, kept.out.ok, kept.out.typed, kept.fired, kept.value, kept.focus], [null, false, 1, null, text[0], "adv"], id);
    assert.match(kept.out.error, /typed 1 of 2 characters, then stopped: focus left the field the text started in/, id);
  }
  const tabbed = await watched("amt", "5\t ");
  assert.deepEqual([tabbed.out.ok, tabbed.out.typed, tabbed.fired, tabbed.value, tabbed.focus], [false, 2, null, "5", "agree"]);
  assert.equal(await inMain("document.getElementById('agree').checked"), false);
  const plain = await watched("amt", "12 50");
  assert.deepEqual([plain.verdict, plain.out, plain.fired, plain.value, plain.focus], [null, { ok: true, typed: 5 }, null, "12 50", "amt"]);
  const search = await watched("find", "mouse pad\n");
  assert.deepEqual([search.verdict, search.out, search.fired, search.value], [null, { ok: true, typed: 10 }, "find", "mouse pad"]);
  await inMain("document.getElementById('amt').focus(); 1");
  const stale = await readPageFacts(send, null);
  await inMain("window.__hit = null; document.getElementById('adv').focus(); 1");
  assert.deepEqual([(await guard.typeWatched(" ", stale.context, batch)).typed, await inMain("window.__hit")], [0, null]);
});
