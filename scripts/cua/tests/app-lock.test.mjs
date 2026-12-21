import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { createAppLockManager, normalizeAppKey } from "../app-lock.mjs";
import { createRouter } from "../backends.mjs";

const MCP_PATH = fileURLToPath(new URL("../cua-mcp.mjs", import.meta.url));
const FAKE_OCU_PATH = fileURLToPath(new URL("./fake-ocu.mjs", import.meta.url));

function startMcp(extraEnv = {}) {
  const child = spawn(process.execPath, [MCP_PATH], {
    env: { ...process.env, CUA_OCU_COMMAND: process.execPath, CUA_OCU_ARGS: FAKE_OCU_PATH, OPEN_BROWSER_USE_SOCKET_DIR: "/nonexistent", ...extraEnv },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const pending = new Map();
  let next = 1;
  readline.createInterface({ input: child.stdout }).on("line", line => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
  });
  const rpc = (method, params = {}) => new Promise(resolve => {
    const id = next++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const call = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result;
  const close = async () => {
    child.stdin.end();
    await new Promise(resolve => child.once("exit", resolve));
  };
  return { child, rpc, call, close };
}

const textOf = r => (r?.content ?? []).filter(c => c.type === "text").map(c => c.text).join("\n");

test("normalizeAppKey canonicalizes app names and bundle identifiers", () => {
  assert.equal(normalizeAppKey("WhatsApp"), "whatsapp");
  assert.equal(normalizeAppKey("WhatsApp.app"), "whatsapp");
  assert.equal(normalizeAppKey("net.whatsapp.WhatsApp"), "whatsapp");
  assert.equal(normalizeAppKey("Messages"), "messages");
  assert.equal(normalizeAppKey("com.apple.MobileSMS"), "messages");
  assert.equal(normalizeAppKey("Brave Browser"), "brave-browser");
  assert.equal(normalizeAppKey("com.brave.Browser"), "brave-browser");
});

test("app lock evicts dead PIDs, yields idle holders, enforces FIFO, and cleans up timed-out tickets", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-applock-unit-"));
  try {
    let clock = 1000;
    const alive = new Set([101, 202, 303]);
    const mk = (sessionId, pid, extra = {}) => createAppLockManager({
      sessionId,
      pid,
      lockDir: dir,
      idleYieldMs: 500,
      pollMs: 10,
      now: () => clock,
      isPidAlive: p => alive.has(p),
      ...extra,
    });

    const a = mk("cua-101", 101);
    const b = mk("cua-202", 202);
    const c = mk("cua-303", 303);

    await a.acquire("WhatsApp");
    a.setBusy(true);
    const ticker = setInterval(() => { clock += 30; }, 10);
    try {
      await assert.rejects(
        b.acquire("net.whatsapp.WhatsApp", { timeoutMs: 210 }),
        /Timed out after 210 ms waiting for net\.whatsapp\.WhatsApp \(in use by cua-101\)/
      );
    } finally {
      clearInterval(ticker);
    }
    assert.deepEqual(readdirSync(path.join(dir, "whatsapp", "queue")), []);

    a.setBusy(false);
    const waitingB = b.acquire("WhatsApp", { timeoutMs: 2000 });
    clock += 600;
    const resB = await waitingB;
    assert.equal(resB.key, "whatsapp");

    b.setBusy(true);
    alive.delete(202);
    const resC = await c.acquire("WhatsApp", { timeoutMs: 2000 });
    assert.equal(resC.key, "whatsapp");
    c.releaseAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two concurrent cua-mcp processes targeting WhatsApp serialize cleanly and both succeed with fresh state", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-wa-concurrent-"));
  const lockDir = path.join(dir, "locks");
  const logDir = path.join(dir, "logs");
  const traceFile = path.join(dir, "trace.jsonl");
  const stateFile = path.join(dir, "wa-state.json");
  const ocuScript = path.join(dir, "stateful-ocu.mjs");
  writeFileSync(stateFile, JSON.stringify({ draft: "initial", activeWriter: null }));
  writeFileSync(ocuScript, `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import readline from "node:readline";
const stateFile = process.env.WA_STATE_FILE;
const traceFile = process.env.WA_TRACE_FILE;
const who = process.env.WA_AGENT;
const readState = () => JSON.parse(readFileSync(stateFile, "utf8"));
const writeState = s => writeFileSync(stateFile, JSON.stringify(s));
const send = m => process.stdout.write(JSON.stringify(m) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "wa-fake" } } });
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: ["get_app_state", "set_value", "release_apps", "query"].map(name => ({ name, inputSchema: {} })) } });
  const { name, arguments: a } = params;
  const text = (t, isError = false) => send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: t }], isError } });
  const st = readState();
  appendFileSync(traceFile, JSON.stringify({ who, name, app: a.app ?? null, val: a.value ?? null, draft: st.draft }) + "\\n");
  if (name === "get_app_state") {
    return text(\`App=net.whatsapp.WhatsApp (pid 1)\\nWindow: "\${a.app}", App: \${a.app}.\\n0 window \${a.app}\\n\\t1 text field Draft value="\${st.draft}"\`);
  }
  if (name === "set_value") {
    if (st.activeWriter && st.activeWriter !== who) {
      return text(\`set_value collision: \${st.activeWriter} is mid-sequence\`, true);
    }
    st.activeWriter = a.value.endsWith("-done") ? null : who;
    st.draft = a.value;
    writeState(st);
    return text("ok");
  }
  if (name === "release_apps") {
    if (st.activeWriter === who) { st.activeWriter = null; writeState(st); }
    return text("nothing to release");
  }
  return text("ok");
});
`);

  const baseEnv = { CUA_OCU_COMMAND: process.execPath, CUA_OCU_ARGS: ocuScript, CUA_APP_LOCK_DIR: lockDir, CUA_LOG_DIR: logDir, WA_STATE_FILE: stateFile, WA_TRACE_FILE: traceFile };
  const agentA = startMcp({ ...baseEnv, WA_AGENT: "A" });
  const agentB = startMcp({ ...baseEnv, WA_AGENT: "B" });
  try {
    await Promise.all([
      agentA.rpc("initialize", { protocolVersion: "2025-06-18" }),
      agentB.rpc("initialize", { protocolVersion: "2025-06-18" }),
    ]);

    const runA = agentA.call("cua", {
      code: 'var wa = await cua.getApp("WhatsApp"); await wa.setValue(1, "A-step1"); await cua.sleep(220); await wa.setValue(1, "A-done"); await cua.finalize(); return "A-ok"',
      timeout_ms: 10_000,
    });
    await new Promise(r => setTimeout(r, 60));
    const runB = agentB.call("cua", {
      code: 'var wa = await cua.getApp("net.whatsapp.WhatsApp"); var before = await wa.getAXState({ full: true }); await wa.setValue(1, "B-done"); await cua.finalize(); return before',
      timeout_ms: 10_000,
    });

    const [resA, resB] = await Promise.all([runA, runB]);
    assert.equal(resA.isError, false, textOf(resA));
    assert.equal(resB.isError, false, textOf(resB));
    assert.match(textOf(resB), /value="A-done"/, "Agent B must observe fresh AX state after Agent A finishes");

    const events = readFileSync(traceFile, "utf8").trim().split("\n").map(l => JSON.parse(l));
    const lastA = events.map(e => e.who).lastIndexOf("A");
    const firstB = events.map(e => e.who).indexOf("B");
    assert.ok(lastA < firstB, `expected strict serialization (A completely before B), got order: ${events.map(e => `${e.who}:${e.name}`).join(", ")}`);
  } finally {
    await Promise.all([agentA.close(), agentB.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("different native apps run concurrently without blocking, and forgetful idle holder yields", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-applock-parallel-"));
  const lockDir = path.join(dir, "locks");
  const logDir = path.join(dir, "logs");
  const env = { CUA_APP_LOCK_DIR: lockDir, CUA_LOG_DIR: logDir, CUA_APP_LOCK_IDLE_MS: "250" };
  const agentA = startMcp(env);
  const agentB = startMcp(env);
  try {
    await Promise.all([
      agentA.rpc("initialize", { protocolVersion: "2025-06-18" }),
      agentB.rpc("initialize", { protocolVersion: "2025-06-18" }),
    ]);

    let messagesFinishedAt = 0;
    let whatsappFinishedAt = 0;
    const pA = agentA.call("cua", { code: 'await cua.getApp("WhatsApp"); await cua.sleep(400); return "wa"' }).then(r => { whatsappFinishedAt = Date.now(); return r; });
    await new Promise(r => setTimeout(r, 50));
    const pB = agentB.call("cua", { code: 'await cua.getApp("Messages"); return "msg"' }).then(r => { messagesFinishedAt = Date.now(); return r; });
    const [rA, rB] = await Promise.all([pA, pB]);
    assert.equal(rA.isError, false);
    assert.equal(rB.isError, false);
    assert.ok(messagesFinishedAt < whatsappFinishedAt, "Messages must not wait on WhatsApp lock");

    const rB2 = await agentB.call("cua", { code: 'await cua.getApp("WhatsApp"); await cua.finalize(); return "took-over"', timeout_ms: 5000 });
    assert.equal(rB2.isError, false, textOf(rB2));
    assert.match(textOf(rB2), /took-over/);
  } finally {
    await Promise.all([agentA.close(), agentB.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cua-mcp shutdown sends finalizeTabs immediately without waiting behind slow ocu release_apps", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-fast-shutdown-"));
  const sockPath = path.join(dir, "obu.sock");
  const slowOcu = path.join(dir, "slow-ocu.mjs");
  writeFileSync(slowOcu, `
import readline from "node:readline";
const send = m => process.stdout.write(JSON.stringify(m) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "slow" } } });
  if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: ["get_app_state", "release_apps"].map(name => ({ name, inputSchema: {} })) } });
  if (params.name === "release_apps") {
    setTimeout(() => send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "nothing to release" }] } }), 1200);
    return;
  }
  send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "App=fake (pid 1)\\n0 window Fake" }] } });
});
`);

  let finalizeAt = 0;
  const server = createServer(socket => {
    let buf = Buffer.alloc(0);
    socket.on("data", chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readUInt32LE(0);
        if (buf.length < 4 + len) break;
        const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
        buf = buf.subarray(4 + len);
        let result = {};
        if (msg.method === "createTab") result = { id: 77, url: "https://a.test/", title: "A", active: true };
        if (msg.method === "quietAction") result = { url: "https://a.test/", title: "A", visibility: "hidden", elements: [], text: "ok" };
        if (msg.method === "finalizeTabs") finalizeAt = Date.now();
        const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }), "utf8");
        const hdr = Buffer.alloc(4);
        hdr.writeUInt32LE(body.length, 0);
        socket.write(Buffer.concat([hdr, body]));
      }
    });
  });
  await new Promise(resolve => server.listen(sockPath, resolve));

  const mcp = startMcp({ CUA_OCU_ARGS: slowOcu, OBU_SOCKET: sockPath, CUA_LOG_DIR: dir, CUA_APP_LOCK_DIR: path.join(dir, "locks") });
  try {
    await mcp.rpc("initialize", { protocolVersion: "2025-06-18" });
    await mcp.call("cua", { code: 'await cua.getApp("Fake"); await cua.open("https://a.test/", { state: false })' });
    const closeStarted = Date.now();
    await mcp.close();
    assert.ok(finalizeAt > 0, "finalizeTabs must be sent on shutdown");
    assert.ok(finalizeAt - closeStarted < 600, `finalizeTabs took ${finalizeAt - closeStarted}ms (blocked behind slow ocu release_apps)`);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("app lock recovers from corrupt owner.json, honors larger timeoutMs, cancels waiters cleanly, and protects new owners from stale release", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-applock-hardening-"));
  try {
    mkdirSync(path.join(dir, "whatsapp", "queue"), { recursive: true });
    writeFileSync(path.join(dir, "whatsapp", "owner.json"), "");
    let clock = 1000;
    const alive = new Set([11, 22]);
    const a = createAppLockManager({ sessionId: "cua-11", pid: 11, lockDir: dir, idleYieldMs: 300, waitTimeoutMs: 250, pollMs: 10, now: () => clock, isPidAlive: p => alive.has(p) });
    const b = createAppLockManager({ sessionId: "cua-22", pid: 22, lockDir: dir, idleYieldMs: 300, waitTimeoutMs: 250, pollMs: 10, now: () => clock, isPidAlive: p => alive.has(p) });

    const claimed = await a.acquire("WhatsApp");
    assert.equal(claimed.key, "whatsapp");
    a.setBusy(true);

    const waiting = b.acquire("WhatsApp", { timeoutMs: 2000 });
    await new Promise(r => setTimeout(r, 40));
    b.cancelWaiters("cua call ended");
    await assert.rejects(waiting, /Cancelled waiting for WhatsApp \(cua call ended\)/);
    assert.deepEqual(readdirSync(path.join(dir, "whatsapp", "queue")), []);
    assert.equal(JSON.parse(readFileSync(path.join(dir, "whatsapp", "owner.json"), "utf8")).sessionId, "cua-11");

    const waitLong = b.acquire("WhatsApp", { timeoutMs: 600 });
    const tick = setInterval(() => { clock += 50; }, 10);
    setTimeout(() => a.release("WhatsApp"), 80);
    try {
      const got = await waitLong;
      assert.equal(got.key, "whatsapp");
      assert.ok(got.waitedMs > 250, "timeoutMs > waitTimeoutMs must not be clamped");
    } finally {
      clearInterval(tick);
    }

    a.setBusy(false);
    a.release("WhatsApp");
    assert.equal(JSON.parse(readFileSync(path.join(dir, "whatsapp", "owner.json"), "utf8")).sessionId, "cua-22");
    b.releaseAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("router.endSession waits for ocu.endSession before releasing app locks", async () => {
  const order = [];
  const router = createRouter({
    ocu: {
      endSession: () => new Promise(resolve => setTimeout(() => { order.push("ocu_end"); resolve(); }, 40)),
    },
    obu: {},
    host: {},
    appLocks: { releaseAll: () => order.push("locks_release") },
  });
  await router.endSession();
  assert.deepEqual(order, ["ocu_end", "locks_release"]);
});
