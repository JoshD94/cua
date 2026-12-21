import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const CUA = process.env.CUA_MCP ?? `${os.homedir()}/.local/bin/cua-mcp`;
const OUT = process.argv[2] ?? path.join(os.homedir(), "Library/Caches/cua/e2e");
const AGENTS = Number(process.env.AGENTS ?? 3);
mkdirSync(OUT, { recursive: true });

const PAGE = `<!doctype html><title>cua parallel form</title>
<label>Name <input id=name></label>
<label>Plan <select id=plan><option>Free</option><option>Pro</option></select></label>
<label><input id=agree type=checkbox> I agree</label>
<button id=go onclick="const g=id=>document.getElementById(id); g('out').textContent='Submitted: '+g('name').value+' / '+g('plan').value+' / agree='+g('agree').checked">Submit</button>
<p id=out>Not submitted</p>${Array.from({ length: 120 }, (_, i) => `<p><a href="#item${i}">Related item ${i}</a></p>`).join("")}`;
const server = createServer((req, res) => { res.setHeader("content-type", "text/html"); res.end(PAGE); });
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/form`;

function client(name) {
  const child = spawn(CUA, [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting = new Map();
  readline.createInterface({ input: child.stdout }).on("line", line => { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); });
  let nextId = 1;
  const rpc = (method, params) => new Promise(resolve => { const id = nextId++; waiting.set(id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
  return {
    name,
    init: () => rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name, version: "1" } }),
    async run(code) {
      const reply = await rpc("tools/call", { name: "cua", arguments: { code, timeout_ms: 60_000 } });
      return { text: (reply.result?.content ?? []).filter(c => c.type === "text").map(c => c.text).join("\n"), isError: reply.result?.isError };
    },
    close: () => child.stdin.end(),
  };
}

const results = [];
const check = (n, ok, d = "") => { results.push({ name: n, ok: Boolean(ok), detail: d }); console.log(`${ok ? "PASS" : "FAIL"} ${n}${d ? ` (${d})` : ""}`); };
const agents = Array.from({ length: AGENTS }, (_, i) => client(`agent-${String.fromCharCode(65 + i)}`));
const reader = client("reader");
await Promise.all([...agents, reader].map(c => c.init()));

const activeBefore = (await reader.run(`nodeRepl.write((await cua.listTabs({ emit: false })).filter(t => t.active).map(t => t.id).sort().join(","))`)).text;
const t0 = Date.now();
const work = agents.map(async (agent, i) => {
  const who = `Agent ${String.fromCharCode(65 + i)}`;
  const start = Date.now();
  const r = await agent.run(`var tab = await cua.createTab(${JSON.stringify(url)}, { initialState: false });
var s = await tab.getAXState({ full: true, emit: false });
var at = label => Number(s.split("\\n").find(l => l.includes(label)).split(" ")[0]);
var t1 = Date.now();
await tab.fill(at('"Name"'), ${JSON.stringify(who)}); await tab.select(at("combobox"), "Pro"); await tab.check(at("checkbox"), true); await tab.click(at('"Submit"'));
var acted = Date.now() - t1;
var t2 = Date.now(); var out = await tab.text("#out", { emit: false }); var read = Date.now() - t2;
var v = await tab.getAXState({ viewport: true, emit: false, full: true });
var full = await tab.getAXState({ all: true, emit: false, full: true });
nodeRepl.write(JSON.stringify({ tab: tab.id, out, acted, read, viewportChars: v.length, fullChars: full.length }));`);
  const parsed = JSON.parse(r.text.match(/\{"tab".*\}/)?.[0] ?? "{}");
  parsed.ms = Date.now() - start;
  return { who, r, parsed };
});
const reads = (async () => {
  const samples = [];
  for (let k = 0; k < 5; k++) {
    const s = Date.now();
    await reader.run(`await cua.listTabs({ emit: false })`);
    samples.push(Date.now() - s);
  }
  return samples;
})();
const done = await Promise.all(work);
const readSamples = await reads;
const wall = Date.now() - t0;
for (const { who, r, parsed } of done) check(`${who} filled and submitted its own background tab`, parsed.out === `Submitted: ${who} / Pro / agree=true`, `${parsed.ms} ms; actions ${parsed.acted} ms; read ${parsed.read} ms${r.isError ? `; ${r.text.slice(0, 200)}` : ""}`);
check("a reader listed tabs concurrently", readSamples.length === 5, `listTabs ms ${readSamples.join("/")}`);
const activeAfter = (await reader.run(`nodeRepl.write((await cua.listTabs({ emit: false })).filter(t => t.active).map(t => t.id).sort().join(","))`)).text;
check("the user's visible tabs unchanged", activeBefore === activeAfter, activeBefore);
await Promise.all(agents.map(a => a.run(`await cua.finalize()`)));
const tabIds = done.map(d => d.parsed.tab);
const left = (await reader.run(`nodeRepl.write(String((await cua.listTabs({ emit: false })).filter(t => ${JSON.stringify(tabIds)}.includes(t.id)).length))`)).text;
check("all agent tabs closed", left.trim() === "0");
const sizes = done.map(d => `${d.parsed.viewportChars}/${d.parsed.fullChars}`).join(", ");
writeFileSync(path.join(OUT, "parallel-tabs.json"), JSON.stringify({ results, wall, readSamples, agents: done.map(d => d.parsed) }, null, 1));
console.log(`${results.every(r => r.ok) ? "PASS" : "FAIL"} ${results.filter(r => r.ok).length}/${results.length}; ${AGENTS} agents in ${wall} ms wall; viewport/all tab tree chars ${sizes}`);
[...agents, reader].forEach(c => c.close());
server.close();
process.exitCode = results.every(r => r.ok) ? 0 : 1;
setTimeout(() => process.exit(process.exitCode), 2000);
