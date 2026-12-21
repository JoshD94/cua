import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

test("relay answers a call cut off by a dropped link, then reconnects on the next call", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-relay-"));
  const pidFile = path.join(dir, "pid"), downFile = path.join(dir, "down");
  const server = `[ -e '${downFile}' ] && { echo 'ssh: connect to host mac port 22: Connection refused' >&2; exit 255; }; echo $$ > '${pidFile}'; exec '${process.execPath}' '${path.join(here, "../cua-mcp.mjs")}'`;
  const relay = spawn(process.execPath, [path.join(here, "../remote-relay.mjs"), "sh", "-c", server], {
    env: { ...process.env, CUA_OCU_COMMAND: process.execPath, CUA_OCU_ARGS: path.join(here, "fake-ocu.mjs"), OPEN_BROWSER_USE_SOCKET_DIR: "/nonexistent", CUA_LOG_DIR: dir },
    stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map(); let next = 1;
  readline.createInterface({ input: relay.stdout }).on("line", l => { const m = JSON.parse(l); pending.get(m.id)?.(m); });
  const rpc = (method, params = {}) => new Promise(r => { const id = next++; pending.set(id, r); relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  const call = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result;
  const text = r => r.content.map(c => c.text).join("\n");
  const kill = () => process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
  try {
    assert.equal((await rpc("initialize", { protocolVersion: "2025-06-18" })).result.serverInfo.name, "cua");
    relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    let r = await call("cua", { code: "var kept = 41; return kept + 1" });
    assert.equal(text(r), "42");

    const cut = call("cua", { code: "await cua.sleep(5000); return 1" });
    await new Promise(res => setTimeout(res, 300));
    kill();
    r = await cut;
    assert.equal(r.isError, true);
    assert.match(text(r), /link to the Mac dropped during this call/);

    r = await call("cua", { code: "return typeof kept" });
    assert.equal(r.isError, false);
    assert.equal(text(r), "undefined");

    kill();
    await new Promise(res => setTimeout(res, 200));
    writeFileSync(downFile, "");
    r = await call("cua_status", {});
    assert.equal(r.isError, true);
    assert.match(text(r), /could not reach the Mac \(ssh: connect to host mac port 22: Connection refused\)/);

    rmSync(downFile);
    r = await call("cua", { code: "return 7" });
    assert.equal(r.isError, false);
    assert.equal(text(r), "7");
  } finally {
    relay.stdin.end();
    await new Promise(r => relay.once("exit", r));
    assert.ok(existsSync(pidFile));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relay retries transient connect failure and aborts hung handshakes", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-relay-retry-"));
  const failOnce = path.join(dir, "fail-once");
  const hangOnce = path.join(dir, "hang-once");
  const pidFile = path.join(dir, "pid");
  writeFileSync(failOnce, "");
  const server = `if [ -e '${failOnce}' ]; then rm -f '${failOnce}'; echo 'ssh: connect to host mac port 22: Connection timed out' >&2; exit 255; fi; if [ -e '${hangOnce}' ]; then rm -f '${hangOnce}'; exec sleep 30; fi; echo $$ > '${pidFile}'; exec '${process.execPath}' '${path.join(here, "../cua-mcp.mjs")}'`;
  const relay = spawn(process.execPath, [path.join(here, "../remote-relay.mjs"), "sh", "-c", server], {
    env: {
      ...process.env,
      CUA_OCU_COMMAND: process.execPath,
      CUA_OCU_ARGS: path.join(here, "fake-ocu.mjs"),
      OPEN_BROWSER_USE_SOCKET_DIR: "/nonexistent",
      CUA_LOG_DIR: dir,
      CUA_RELAY_CONNECT_TIMEOUT_MS: "400",
      CUA_RELAY_RETRIES: "1",
      CUA_RELAY_RETRY_DELAY_MS: "50",
    },
    stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map(); let next = 1;
  readline.createInterface({ input: relay.stdout }).on("line", l => { const m = JSON.parse(l); pending.get(m.id)?.(m); });
  const rpc = (method, params = {}) => new Promise(r => { const id = next++; pending.set(id, r); relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  const call = async (name, args) => (await rpc("tools/call", { name, arguments: args })).result;
  const text = r => r.content.map(c => c.text).join("\n");
  try {
    const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
    assert.equal(init.result.serverInfo.name, "cua");
    relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
    await new Promise(res => setTimeout(res, 150));
    writeFileSync(hangOnce, "");
    const t0 = Date.now();
    const r = await call("cua", { code: "return 99" });
    assert.equal(r.isError, false);
    assert.equal(text(r), "99");
    assert.ok(Date.now() - t0 < 5000);
  } finally {
    relay.stdin.end();
    await new Promise(r => relay.once("exit", r));
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeSsh(dir, host, port, downFile) {
  writeFileSync(path.join(dir, "host"), host);
  const ssh = path.join(dir, "ssh");
  writeFileSync(ssh, `#!/bin/sh
if [ "$1" = "-G" ]; then printf 'hostname %s\\nport %s\\nproxycommand none\\n' "$(cat '${dir}/host')" "$(cat '${port}')"; exit 0; fi
[ -e '${downFile}' ] && exit 255
case "$(cat '${dir}/host')" in 192.0.2.*) exec sleep 30;; esac
echo $$ > '${dir}/pid'
exec '${process.execPath}' '${path.join(here, "../cua-mcp.mjs")}'
`, { mode: 0o755 });
  return ssh;
}

function startRelay(ssh, dir, env = {}) {
  const relay = spawn(process.execPath, [path.join(here, "../remote-relay.mjs"), ssh, "mac", "CUA_CLIENT=remote", ".local/bin/cua-mcp"], {
    env: { ...process.env, CUA_OCU_COMMAND: process.execPath, CUA_OCU_ARGS: path.join(here, "fake-ocu.mjs"), OPEN_BROWSER_USE_SOCKET_DIR: "/nonexistent", CUA_LOG_DIR: dir, CUA_RECIPES_FILE: "off", CUA_ASLEEP_HINT: "For web pages use the fallback browser meanwhile (CDP at 127.0.0.1:9222).", ...env },
    stdio: ["pipe", "pipe", "ignore"] });
  const pending = new Map(); let next = 1;
  readline.createInterface({ input: relay.stdout }).on("line", l => { const m = JSON.parse(l); pending.get(m.id)?.(m); });
  const rpc = (method, params = {}) => new Promise(r => { const id = next++; pending.set(id, r); relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  return { relay, rpc, call: async (name, args) => (await rpc("tools/call", { name, arguments: args })).result };
}

test("relay probes the Mac's ssh port alongside ssh and fails fast with the fallback hint when it does not answer", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-relay-probe-"));
  const portFile = path.join(dir, "port");
  writeFileSync(portFile, "22");
  const { relay, rpc, call } = startRelay(fakeSsh(dir, "192.0.2.1", portFile, path.join(dir, "never")), dir, { CUA_RELAY_PROBE_MS: "300", CUA_RELAY_RETRIES: "3", CUA_RELAY_RETRY_DELAY_MS: "1000" });
  try {
    const t0 = Date.now();
    const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
    const first = Date.now() - t0;
    assert.match(init.error.message, /could not reach the Mac: 192\.0\.2\.1:22 gave no answer within 300 ms/);
    assert.match(init.error.message, /fallback browser .*127\.0\.0\.1:9222/);
    assert.ok(first < 1500, `took ${first} ms`);
    const t1 = Date.now();
    const r = await call("cua", { code: "return 1" });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /fallback browser/);
    assert.ok(Date.now() - t1 < 1500);
  } finally {
    relay.stdin.end();
    await new Promise(r => relay.once("exit", r));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relay connects when the probe answers, and a dropped link to a silent Mac carries the hint", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-relay-probe-up-"));
  const portFile = path.join(dir, "port"), downFile = path.join(dir, "down");
  const listener = net.createServer(socket => socket.destroy());
  await new Promise(r => listener.listen(0, "127.0.0.1", r));
  writeFileSync(portFile, String(listener.address().port));
  const { relay, rpc, call } = startRelay(fakeSsh(dir, "127.0.0.1", portFile, downFile), dir, { CUA_RELAY_PROBE_MS: "300" });
  try {
    assert.equal((await rpc("initialize", { protocolVersion: "2025-06-18" })).result.serverInfo.name, "cua");
    relay.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    assert.equal((await call("cua", { code: "return 5" })).content[0].text, "5");
    const cut = call("cua", { code: "await cua.sleep(5000); return 1" });
    await new Promise(res => setTimeout(res, 300));
    await new Promise(r => listener.close(r));
    writeFileSync(portFile, "22");
    writeFileSync(path.join(dir, "host"), "192.0.2.1");
    process.kill(Number(readFileSync(path.join(dir, "pid"), "utf8")), "SIGKILL");
    const r = await cut;
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /link to the Mac dropped during this call\. .*The Mac is not answering now .*fallback browser/s);
    const down = await call("cua", { code: "return 2" });
    assert.equal(down.isError, true);
    assert.match(down.content[0].text, /could not reach the Mac/);
  } finally {
    relay.stdin.end();
    await new Promise(r => relay.once("exit", r));
    rmSync(dir, { recursive: true, force: true });
  }
});
