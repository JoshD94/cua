import { execFile, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const args = Object.fromEntries(process.argv.slice(2).map(a => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? "1"]));
const VARIANT = args.variant ?? "after";
const RUNS = Number(args.runs ?? 5);
const OUT = args.out ?? path.join(os.homedir(), "Library/Caches/cua/bench", `${VARIANT}-${Date.now()}`);
const ONLY = args.only ? new Set(args.only.split(",")) : null;
const WIKI = args.wiki ?? "https://en.wikipedia.org/wiki/Computer_mouse";
const THINK_MS = Number(args.think ?? 1500);
const LOCAL = process.platform === "darwin";
const CUA = process.env.CUA_MCP ?? `${os.homedir()}/.local/bin/cua-mcp`;
const NODE = "/opt/homebrew/bin/node";
const MAC_HOST = process.env.MAC_HOST || "mac";
const SECRETS = ".local/bin/agent-secrets";
mkdirSync(OUT, { recursive: true });

const onMac = (cmd, argv, input) => new Promise((resolve, reject) => {
  const [c, a] = LOCAL ? [cmd.startsWith("/") ? cmd : path.join(os.homedir(), cmd), argv] : ["ssh", ["-o", "BatchMode=yes", MAC_HOST, [cmd, ...argv.map(x => `'${x}'`)].join(" ")]];
  const child = execFile(c, a, { timeout: 60_000 }, (error, stdout, stderr) => error ? reject(new Error(String(stderr).slice(-300) || error.message)) : resolve(String(stdout)));
  if (input !== undefined) { child.stdin.end(input); }
});
const macLoad = async () => Number((await onMac("/usr/sbin/sysctl", ["-n", "vm.loadavg"])).replace(/[{}]/g, "").trim().split(/\s+/)[0]);

const FIXTURE = String.raw`
import { createServer } from "node:http";
const links = Array.from({ length: 24 }, (_, i) => '<a href="/article?p=' + i + '">Section ' + (i + 1) + '</a>').join(" ");
const para = i => "<p>Paragraph " + i + ": a computer mouse is a hand-held pointing device that detects two-dimensional motion relative to a surface. This motion is translated into the motion of a pointer on a display.</p>";
const pages = {
  "/article": '<!doctype html><title>cua bench article</title><nav>' + links + '</nav><h1>cua bench article</h1><input placeholder="Search the article"> <button id=go>Search</button>' + Array.from({ length: 30 }, (_, i) => para(i)).join("") + '<button id=d onclick="document.getElementById(\'x\').hidden=false">Show details</button><button>Share</button><button>Show comments</button><p id=x hidden>Details shown: 42</p>',
  "/login": '<!doctype html><title>cua bench login</title><h1>Sign in</h1><form id=f><label>Email <input id=u type=text autocomplete=username></label><label>Password <input id=p type=password autocomplete=current-password></label><button type=submit>Sign in</button></form><a href="/help">Forgot password?</a><script>f.onsubmit=e=>{e.preventDefault();if(u.value&&p.value)location="/welcome"}</script>',
  "/login2": '<!doctype html><title>cua bench login 2</title><h1>Sign in</h1><div id=s1><label>Email <input id=u type=email autocomplete=username></label><button id=n>Next</button></div><form id=s2 hidden><label>Password <input id=p type=password autocomplete=current-password></label><button type=submit>Sign in</button></form><script>n.onclick=()=>{if(u.value){s1.hidden=true;s2.hidden=false}};s2.onsubmit=e=>{e.preventDefault();if(p.value)setTimeout(()=>location="/welcome",150)}</script>',
  "/welcome": '<!doctype html><title>cua bench welcome</title><h1>Welcome back</h1><p>You are signed in.</p><a href="/login">Sign out</a>',
};
const server = createServer((req, res) => { res.setHeader("content-type", "text/html"); res.end(pages[req.url.split("?")[0]] ?? pages["/article"]); });
server.listen(0, "127.0.0.1", () => console.log("PORT " + server.address().port));
setTimeout(() => process.exit(0), 3600_000).unref();
process.stdin.resume();
`;

function startFixture() {
  const child = LOCAL ? spawn(NODE, ["--input-type=module", "-e", FIXTURE], { stdio: ["pipe", "pipe", "inherit"] })
    : spawn("ssh", ["-o", "BatchMode=yes", MAC_HOST, `${NODE} --input-type=module -e "$(cat)"`], { stdio: ["pipe", "pipe", "inherit"] });
  if (!LOCAL) { child.stdin.write(FIXTURE); child.stdin.end(); }
  return new Promise(resolve => readline.createInterface({ input: child.stdout }).on("line", line => {
    const m = /^PORT (\d+)/.exec(line);
    if (m) resolve({ child, origin: `http://127.0.0.1:${m[1]}` });
  }));
}

function imageTokens(b64) {
  const b = Buffer.from(b64, "base64");
  if (b[0] === 0x89) return Math.round(b.readUInt32BE(16) * b.readUInt32BE(20) / 750);
  for (let i = 2; i < b.length;) {
    if (b[i] !== 0xff) { i++; continue; }
    const marker = b[i + 1], len = b.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xc3) return Math.round(b.readUInt16BE(i + 5) * b.readUInt16BE(i + 7) / 750);
    i += 2 + len;
  }
  return 0;
}

const mcp = spawn(CUA, [], { stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, CUA_LOG_DIR: "off" } });
const waiting = new Map();
readline.createInterface({ input: mcp.stdout }).on("line", line => { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); });
let nextId = 1;
const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`${method} got no reply in 150 s`)); }, 150_000);
  waiting.set(id, message => { clearTimeout(timer); resolve(message); });
  mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
});
mcp.on("exit", code => { if (!cleaned) { console.error(`cua-mcp exited (${code}) mid-bench`); for (const fn of waiting.values()) fn({ result: { isError: true, content: [{ type: "text", text: "cua-mcp exited" }] } }); waiting.clear(); } });
async function call(code) {
  const t = Date.now();
  const reply = await rpc("tools/call", { name: "cua", arguments: { code, timeout_ms: 90_000 } });
  const content = reply.result?.content ?? [];
  const text = content.filter(c => c.type === "text").map(c => c.text).join("\n");
  const imgTok = content.filter(c => c.type === "image").reduce((s, c) => s + imageTokens(c.data), 0);
  const images = content.filter(c => c.type === "image").length;
  return { ms: Date.now() - t, text: images ? `${text}\n[image x${images}]` : text, isError: Boolean(reply.result?.isError), outTokens: Math.round(text.length / 4) + imgTok, codeTokens: Math.round(code.length / 4) };
}
const indexOf = (text, needle) => {
  const line = text.split("\n").find(l => /^[~+ ]*\d+ /.test(l) && l.includes(needle));
  return line ? Number(line.replace(/^[~+ ]+/, "").split(" ")[0]) : NaN;
};

const fx = await startFixture();
const U = { article: `${fx.origin}/article`, login: `${fx.origin}/login`, login2: `${fx.origin}/login2`, wiki: WIKI };
const item = JSON.parse(await onMac(SECRETS, ["test-item", "create", "--name", "cua-bench", "--uri", fx.origin])).created;
const j = JSON.stringify;
let cleaned = false;
async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  await call(`await cua.finalize(); 0`).catch(() => {});
  await onMac(SECRETS, ["test-item", "delete", "--id", item]).catch(error => console.error("test item delete failed: " + error.message));
  mcp.stdin.end();
  fx.child.kill();
}
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => { cleanup().finally(() => process.exit(1)); setTimeout(() => process.exit(1), 8000).unref(); });

const tasks = {
  open_read: [() => `var tab = await cua.open(${j(U.article)})`],
  open_shot: [() => `var tab = await cua.open(${j(U.article)}, { shot: true })`],
  click_text: [() => `var tab = await cua.open(${j(U.article)})`, () => `await tab.click("Show details")`],
  click_text_1call: [() => `var tab = await cua.open(${j(U.article)}, { state: false }); await tab.click("Show details")`],
  click_index: [() => `var tab = await cua.open(${j(U.article)})`, prev => `await tab.click(${indexOf(prev, '"Show details"')})`],
  fill_label: [() => `var tab = await cua.open(${j(U.article)}, { state: false }); await tab.fill("Search the article", "mouse")`],
  login: [() => `var tab = await cua.open(${j(U.login)}, { state: false }); await tab.login({ item: ${j(item)} })`],
  login_2step: [() => `var tab = await cua.open(${j(U.login2)}, { state: false }); await tab.login({ item: ${j(item)} })`],
  read_text: [() => `var tab = await cua.open(${j(U.wiki)}, { state: false }); await tab.read()`],
  native_read: [() => `var app = await cua.getApp("Finder")`],
  native_query: [() => `var app = await cua.getApp("Finder", { initialState: false }); await app.query({ text: "Desktop" })`],
  noop: [() => `1`],
};
const CHECKS = {
  open_read: t => t.includes("cua bench article") && t.includes("Show details"),
  open_shot: t => t.includes("[image x1]"),
  click_text: t => t.includes("Details shown: 42"),
  click_text_1call: t => t.includes("Details shown: 42"),
  click_index: t => t.includes("Details shown: 42"),
  fill_label: t => t.includes('value="mouse"'),
  login: t => t.includes("Welcome back"),
  login_2step: t => t.includes("Welcome back"),
  read_text: t => /mouse/i.test(t) && t.length > 2000,
  native_read: t => /^\s*\d+ /m.test(t),
  native_query: t => !/^Error/m.test(t),
  noop: t => t.includes("1"),
};

const median = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
const t0 = Date.now();
const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cua-bench", version: "1" } });
const startupMs = Date.now() - t0;
const listed = await rpc("tools/list", {});
const contextTax = { instructions: Math.round((init.result?.instructions ?? "").length / 4), tools: Math.round(JSON.stringify(listed.result?.tools ?? []).length / 4) };
const docsCall = await call(`await cua.getApp("Finder", { initialState: false }); 0`);
const docsTokens = docsCall.outTokens;

const rows = [];
const raw = [];
try {
  for (const [name, steps] of Object.entries(tasks)) {
    if (ONLY && !ONLY.has(name)) continue;
    const runs = [];
    for (let r = 0; r < RUNS; r++) {
      const load = await macLoad();
      let prev = "", all = "", calls = 0, ms = 0, outTokens = 0, codeTokens = 0, errors = 0;
      for (const step of steps) {
        const code = step(prev, all);
        if (code == null) continue;
        if (calls) await new Promise(resolve => setTimeout(resolve, THINK_MS));
        const res = await call(code);
        calls++; ms += res.ms; outTokens += res.outTokens; codeTokens += res.codeTokens; errors += res.isError ? 1 : 0;
        prev = res.text; all += "\n" + res.text;
      }
      const ok = CHECKS[name](all) && !errors;
      runs.push({ load, calls, ms, outTokens, codeTokens, ok });
      raw.push({ task: name, run: r, load, calls, ms, outTokens, codeTokens, ok, transcript: all.slice(0, 6000) });
      await call(`await cua.finalize(); 0`);
    }
    const row = { task: name, ms: median(runs.map(x => x.ms)), msMin: Math.min(...runs.map(x => x.ms)), calls: median(runs.map(x => x.calls)), outTokens: median(runs.map(x => x.outTokens)), codeTokens: median(runs.map(x => x.codeTokens)), ok: `${runs.filter(x => x.ok).length}/${runs.length}`, load: median(runs.map(x => x.load)) };
    rows.push(row);
    console.log(JSON.stringify(row));
  }
} finally {
  await cleanup();
}
const summary = { variant: VARIANT, thinkMs: THINK_MS, host: os.hostname(), local: LOCAL, runs: RUNS, startupMs, contextTax, docsTokens, rows, at: new Date().toISOString() };
writeFileSync(path.join(OUT, "summary.json"), JSON.stringify(summary, null, 1));
writeFileSync(path.join(OUT, "runs.json"), JSON.stringify(raw, null, 1));
console.log(JSON.stringify({ out: OUT, startupMs, contextTax, docsTokens }));
setTimeout(() => process.exit(0), 1500).unref();
