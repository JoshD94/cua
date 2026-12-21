import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const args = Object.fromEntries(process.argv.slice(2).map(a => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? "1"]));
const VARIANT = args.variant ?? "after";
const CUA = process.env.CUA_MCP ?? `${os.homedir()}/.local/bin/cua-mcp`;
const SLEEP_MS = Number(args.sleep ?? 3000);
const READY_MS = Number(args.ready ?? 1200);

const pages = {
  "/static": '<!doctype html><title>cua calls bench</title><h1>Calls bench</h1><button onclick="document.getElementById(\'x\').hidden=false">Go</button><p id=x hidden>Clicked</p>',
  "/slow": `<!doctype html><title>cua slow page</title><h1>Loading</h1><div id=app></div><script>setTimeout(()=>{app.textContent="READY "+Date.now()},${READY_MS})</script>`,
};
const server = createServer((req, res) => { res.setHeader("content-type", "text/html"); res.end(pages[req.url.split("?")[0]] ?? pages["/static"]); });
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const logDir = mkdtempSync(path.join(os.tmpdir(), "cua-calls-"));
const mcp = spawn(CUA, [], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, CUA_LOG_DIR: logDir } });
const waiting = new Map();
readline.createInterface({ input: mcp.stdout }).on("line", line => { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); });
let nextId = 1;
const rpc = (method, params) => new Promise(resolve => {
  const id = nextId++;
  waiting.set(id, resolve);
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
});
const tokens = content => content.reduce((n, c) => n + (c.type === "text" ? Math.ceil(c.text.length / 4) : 0), 0);
async function call(code) {
  const t = performance.now();
  const reply = await rpc("tools/call", { name: "cua", arguments: { code, timeout_ms: 60_000 } });
  const content = reply.result?.content ?? [];
  return { ms: Math.round(performance.now() - t), tokens: tokens(content), isError: reply.result?.isError === true, text: content.filter(c => c.type === "text").map(c => c.text).join("\n") };
}

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "calls-bench", version: "1" } });
const results = {};
results.open = await call(`var t = await cua.open("${origin}/static", { state: false }); "opened"`);
results.evaluate50 = await call('var n = 0; for (let i = 0; i < 50; i++) n += await t.evaluate("1 + " + i); n');
results.pageLoad = VARIANT === "before"
  ? await call(`await t.goto("${origin}/slow"); await cua.sleep(${SLEEP_MS}); await t.evaluate("document.body.innerText.includes('READY')")`)
  : await call(`await t.goto("${origin}/slow"); await t.waitFor("READY"); await t.evaluate("document.body.innerText.includes('READY')")`);
results.back = await call(`await t.goto("${origin}/static"); "back"`);
results.output = VARIANT === "before"
  ? await call(`var r = await t.evaluate("document.title"); await t.click("Go"); throw new Error("OUT\\n" + r)`)
  : await call(`var r = await t.evaluate("document.title"); await t.click("Go"); return r`);
results.finalize = await call("await cua.finalize()");
mcp.stdin.end();
await new Promise(resolve => mcp.once("exit", resolve));
server.close();

const lines = readdirSync(logDir).flatMap(f => readFileSync(path.join(logDir, f), "utf8").trim().split("\n")).filter(Boolean).map(l => JSON.parse(l));
rmSync(logDir, { recursive: true, force: true });
const names = Object.keys(results);
lines.forEach((line, i) => { if (names[i] && results[names[i]]) results[names[i]].methods = line.methods ?? {}; });
const summary = Object.fromEntries(Object.entries(results).map(([name, r]) => [name, {
  ms: r.ms, tokens: r.tokens, isError: r.isError,
  attach: r.methods?.["obu:attach"] ?? 0, detach: r.methods?.["obu:detach"] ?? 0, cdp: r.methods?.["obu:executeCdp"] ?? 0,
  backend: Object.values(r.methods ?? {}).reduce((a, b) => a + b, 0),
  text: r.text.slice(0, 160),
}]));
console.log(JSON.stringify({ variant: VARIANT, ts: new Date().toISOString(), load: os.loadavg()[0], summary }));
