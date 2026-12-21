import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const logDir = mkdtempSync(path.join(os.tmpdir(), "cua-srv-log-"));

function start(extraEnv = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../cua-mcp.mjs", import.meta.url))], {
    env: { ...process.env, CUA_OCU_COMMAND: process.execPath, CUA_OCU_ARGS: fileURLToPath(new URL("./fake-ocu.mjs", import.meta.url)), OPEN_BROWSER_USE_SOCKET_DIR: "/nonexistent", CUA_LOG_DIR: logDir, ...extraEnv },
    stdio: ["pipe", "pipe", "inherit"] });
  const pending = new Map(); let next = 1;
  readline.createInterface({ input: child.stdout }).on("line", l => { const m = JSON.parse(l); pending.get(m.id)?.(m); });
  const rpc = (method, params = {}) => new Promise(r => { const id = next++; pending.set(id, r); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  const call = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result;
  return { child, rpc, call };
}
const text = r => r.content.filter(c => c.type === "text").map(c => c.text).join("\n");

test("unified server: app state, batching, auto re-read diff, capture, tabs unavailable", async () => {
  const s = start();
  try {
    const init = await s.rpc("initialize", { protocolVersion: "2025-06-18" });
    assert.equal(init.result.serverInfo.name, "cua");
    const tools = (await s.rpc("tools/list")).result.tools.map(t => t.name);
    assert.deepEqual(tools, ["cua", "cua_status", "cua_reset"]);

    let r = await s.call("cua", { code: 'var app = await cua.getApp("Fake")' });
    assert.match(text(r), /## cua API/);
    assert.match(text(r), /2 row \(selected\) Item 2/);

    r = await s.call("cua", { code: "await app.click(7)" });
    assert.equal(r.isError, false);
    assert.match(text(r), /diff: 2 changed/);
    assert.match(text(r), /~ \t7 row \(selected\) Item 7/);
    assert.doesNotMatch(text(r), /Item 20/);

    r = await s.call("cua", { code: "await app.getAXState()" });
    assert.match(text(r), /no change: /);

    r = await s.call("cua", { code: "1 + 1" });
    assert.equal(text(r), "2");

    r = await s.call("cua", { code: 'await cua.screenshot({ app: "Fake" })' });
    assert.equal(r.content[0].type, "image");

    r = await s.call("cua", { code: 'var rec = await app.record({ maxSeconds: 5 }); nodeRepl.write(rec.id)' });
    assert.equal(text(r), "r1");
    r = await s.call("cua", { code: "await rec.stop()" });
    assert.match(text(r), /seconds/);

    r = await s.call("cua", { code: "await cua.sleep(5000)", timeout_ms: 300 });
    assert.match(text(r), /timed out after 300 ms; .*bindings are kept/);
    r = await s.call("cua", { code: "typeof app" });
    assert.equal(text(r), "object");
    r = await s.call("cua", { code: "while (true) {}", timeout_ms: 300 });
    assert.match(text(r), /timed out after 300 ms and kept the CPU busy; session reset/);
    r = await s.call("cua", { code: "typeof app" });
    assert.equal(text(r), "undefined");

    r = await s.call("cua", { code: "setTimeout(() => { throw new Error('late') }, 5); await cua.sleep(50)" });
    assert.match(text(r), /Error: late/);

    r = await s.call("cua", { code: 'await cua.getTab("x")' });
    assert.equal(r.isError, true);
    assert.match(text(r), /Browser bridge is not running/);

    r = await s.call("cua", { code: "await cua.listApps()" });
    assert.match(text(r), /Fake — com.example.fake/);

    r = await s.call("cua_status", {});
    assert.match(text(r), /apps: Open Computer Use, \d+ tools/);
    assert.match(text(r), /tabs: unavailable \(Browser bridge is not running/);
  } finally { s.child.stdin.end(); await new Promise(r => s.child.once("exit", r)); }
  const lines = readdirSync(logDir).flatMap(f => readFileSync(path.join(logDir, f), "utf8").trim().split("\n")).map(l => JSON.parse(l));
  rmSync(logDir, { recursive: true, force: true });
  assert.equal(lines.length, 15);
  assert.deepEqual(lines.map(l => l.outcome), ["ok", "ok", "ok", "ok", "ok", "ok", "ok", "timeout", "ok", "timeout", "ok", "error", "error", "ok", "ok"]);
  assert.deepEqual(lines[0].methods, { "ocu:get_app_state": 1 });
  assert.deepEqual(lines[0].targets, ["app:Fake"]);
  assert.equal(lines[12].error, "Browser bridge is not running: no live Open Browser Use host socket (Brave with the extension).");
  assert.equal(lines[12].src, "obu:getUserTabs");
  assert.deepEqual(lines[12].events, [{ ev: "bridge_down" }]);
  assert.equal(lines[11].src, "code");
  assert.ok(lines.every(l => l.session && l.client && l.tool && Number.isInteger(l.ms) && Number.isInteger(l.tokens)));
  assert.equal(lines.at(-1).tool, "cua_status");
});

test("an app cua opened hidden is quit by finalize, and by session end when finalize was skipped", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-release-"));
  const releaseLog = path.join(dir, "release.log");
  let s = start({ CUA_FAKE_RELEASE_LOG: releaseLog, CUA_LOG_DIR: dir });
  try {
    await s.rpc("initialize", { protocolVersion: "2025-06-18" });
    let r = await s.call("cua", { code: 'var app = await cua.getApp("Closed")' });
    assert.match(text(r), /Opened Closed hidden \(it was not running; ready in 900 ms\); cua\.finalize\(\) quits it\./);
    r = await s.call("cua", { code: "await cua.finalize()" });
    assert.equal(r.isError, false);
    assert.equal(text(r), "ok; quit Closed (cua opened it)");
    r = await s.call("cua", { code: "await cua.finalize()" });
    assert.equal(text(r), "ok");
    r = await s.call("cua", { code: 'await cua.getApp("Eager")' });
    assert.equal(r.isError, true);
    assert.match(text(r), /Refused: Eager activates itself when cua opens it, .*Ask the user to open it/);
  } finally { s.child.stdin.end(); await new Promise(r => s.child.once("exit", r)); }
  const logged = readdirSync(dir).filter(f => f.endsWith(".jsonl")).flatMap(f => readFileSync(path.join(dir, f), "utf8").trim().split("\n")).map(l => JSON.parse(l));
  assert.equal(logged.at(-1).outcome, "refused");

  s = start({ CUA_FAKE_RELEASE_LOG: releaseLog, CUA_LOG_DIR: dir });
  try {
    await s.rpc("initialize", { protocolVersion: "2025-06-18" });
    await s.call("cua", { code: 'await cua.getApp("Closed")' });
  } finally { s.child.stdin.end(); await new Promise(r => s.child.once("exit", r)); }
  const released = readFileSync(releaseLog, "utf8").trim().split("\n");
  rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(released, ["release launched=true", "release launched=false", "release launched=false", "release launched=true"]);
});

test("coordinate click and drag take their own screenshot and map from the image the agent saw", async () => {
  const s = start();
  try {
    await s.rpc("initialize", { protocolVersion: "2025-06-18" });
    let r = await s.call("cua", { code: 'var app = await cua.getApp("Fake", { initialState: false }); await app.screenshot({ maxEdge: 1000 }); return await app.click([100, 50])' });
    assert.equal(r.isError, false);
    assert.match(text(r), /clicked at 200,100/);
    r = await s.call("cua", { code: "return await app.drag([10, 20], [30, 40])" });
    assert.match(text(r), /dragged 20,40 to 60,80/);
    r = await s.call("cua", { code: 'var a = await cua.getApp("Fake", { windowTitle: "A", initialState: false }); var b = await cua.getApp("Fake", { windowTitle: "B", initialState: false }); await a.screenshot({ maxEdge: 1000 }); await b.screenshot({ maxEdge: 500 }); return [await a.click([100, 50]), await b.click([100, 50])]' });
    assert.match(text(r), /clicked at 200,100[\s\S]*clicked at 400,200/);
    r = await s.call("cua", { code: 'await cua.screenshot({ windowId: 42, maxEdge: 500 }); return await cua.getApp("Fake", { initialState: false }).then(f => f.click([100, 50]))' });
    assert.match(text(r), /clicked at 400,200/);
    r = await s.call("cua", { code: 'await cua.screenshot({ app: "Fake", maxEdge: 1000 }); return await cua.getApp("Fake", { windowId: 42, initialState: false }).then(f => f.click([100, 50]))' });
    assert.match(text(r), /clicked at 200,100/);
    r = await s.call("cua", { code: 'var other = await cua.getApp("Other", { windowId: 99, initialState: false }); return await other.click({ x: 7, y: 9 })' });
    assert.match(text(r), /clicked at 7,9/);
    r = await s.call("cua", { code: 'return [await app.hover([10, 20]), await app.scroll([30, 40], "down", 2), await app.batch([{ action: "click", x: 10, y: 10, normalized: true }, { action: "press_key", key: "Return", key_method: "sky_key" }])]' });
    assert.match(text(r), /hovered at 10,20[\s\S]*scrolled down at 30,40[\s\S]*batched 2/);
    r = await s.call("cua", { code: 'await cua.pilot("Fake", "")' });
    assert.equal(r.isError, true);
    assert.match(text(r), /requires a non-empty goal string/);
    r = await s.call("cua", { code: 'await cua.pilot("Fake", "Tidy the list", { allowDestructive: true })' });
    assert.equal(r.isError, true);
    assert.match(text(r), /no longer takes allowDestructive[\s\S]*confirm_required/);
    r = await s.call("cua", { code: 'await cua.pilot("Fake", "Tidy the list", { allow: "everything" })' });
    assert.equal(r.isError, true);
    assert.match(text(r), /allow does not know "everything"; use send, post, pay, delete/);
    r = await s.call("cua", { code: 'await cua.pilot("Fake", "Tidy the list", { confirm: true })' });
    assert.match(text(r), /confirm must be the confirm value/);
    r = await s.call("cua", { code: 'await cua.pilot("Fake", "Tidy the list", { confirm: "confirm-0000000000000000" })' });
    assert.match(text(r), /unknown, used, expired or from another target/);
    r = await s.call("cua", { code: 'await cua.pilot("Old", "Tidy the list")' });
    assert.equal(r.isError, true);
    assert.match(text(r), /element_at safety check and will not run without it/);
    r = await s.call("cua", { code: 'await cua.pilot("Notes Helper", "Tidy the list")' });
    assert.match(text(r), /pilot is off for password manager apps/);
    r = await s.call("cua", { code: 'await cua.pilot("Bitwarden", "Tidy the list")' });
    assert.match(text(r), /pilot is off for password manager apps/);
  } finally { s.child.stdin.end(); await new Promise(r => s.child.once("exit", r)); }
});

test("app labels match loosely when one candidate is equal, and a miss lists the nearest", async () => {
  const s = start({ CUA_RECIPES_FILE: "off" });
  try {
    await s.rpc("initialize", { protocolVersion: "2025-06-18" });
    let r = await s.call("cua", { code: 'var rows = await cua.getApp("Rows", { initialState: false }); return await rows.click("item-7")' });
    assert.equal(r.isError, false, text(r));
    r = await s.call("cua", { code: 'await rows.click("Item 77")' });
    assert.equal(r.isError, true);
    assert.match(text(r), /No element labeled "Item 77"; similar: 7 row "Item 7"/);
    assert.ok((text(r).split("similar: ")[1].match(/\d+ row/g) ?? []).length <= 5);
    r = await s.call("cua", { code: 'await rows.click("Zebra")' });
    assert.match(text(r), /No element labeled "Zebra"; read the state/);
  } finally {
    s.child.stdin.end();
    await new Promise(r => s.child.once("exit", r));
  }
});

test("secrets in an app's fields never leave the server, even when the code prints them", async () => {
  const s = start();
  try {
    const r = await s.call("cua", { code: 'var form = await cua.getApp("Form"); print("Planted-" + "hunter2"); print("4111 1111 1111 " + "1111"); throw new Error("typed Planted-" + "hunter2")' });
    assert.doesNotMatch(JSON.stringify(r), /Planted-hunter2|4111/);
    assert.match(text(r), /1 text field \(settable, string\) Search Value: mouse/);
    assert.match(text(r), /2 text field \(settable, string\) Description: Password \(sensitive, filled\), Secondary Actions: Raise/);
    assert.match(text(r), /Error: typed \(sensitive\)/);
  } finally { s.child.stdin.end(); }
});
