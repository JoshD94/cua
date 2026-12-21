import { execFileSync, spawn } from "node:child_process";
import os from "node:os";
import readline from "node:readline";

const CUA = process.env.CUA_MCP ?? `${os.homedir()}/.local/bin/cua-mcp`;
const RUNS = Number(process.argv[2] ?? 5);
const tokens = text => Math.round(String(text).length / 4);
const ps = pids => {
  const out = execFileSync("/bin/ps", ["-o", "pid=,rss=,time=", "-p", pids.join(",")], { encoding: "utf8" });
  return out.trim().split("\n").map(line => line.trim().split(/\s+/)).map(([pid, rss, time]) => ({ pid: Number(pid), rssMB: Number(rss) / 1024, time }));
};
const physMB = pid => {
  const m = /Footprint: ([\d.]+) (KB|MB|GB)/.exec(execFileSync("/usr/bin/footprint", ["-p", String(pid)], { encoding: "utf8" }));
  return m ? Number(m[1]) * { KB: 1 / 1024, MB: 1, GB: 1024 }[m[2]] : NaN;
};
const cpuSeconds = time => time.split(":").reduce((total, part) => total * 60 + Number(part), 0);
const children = pid => {
  try { return execFileSync("/usr/bin/pgrep", ["-P", String(pid)], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number); } catch { return []; }
};
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function once() {
  const t0 = performance.now();
  const server = spawn(CUA, [], { stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map();
  readline.createInterface({ input: server.stdout }).on("line", line => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  let id = 1;
  const request = (method, params) => new Promise(resolve => {
    const n = id++;
    waiting.set(n, resolve);
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`);
  });
  const init = await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "footprint", version: "1" } });
  const startupMs = performance.now() - t0;
  const tools = await request("tools/list", {});
  const call = code => request("tools/call", { name: "cua", arguments: { code } });
  const t1 = performance.now();
  await call("1");
  const firstCallMs = performance.now() - t1;
  await new Promise(resolve => setTimeout(resolve, 3000));
  const idle = { rssMB: ps([server.pid])[0].rssMB, physMB: physMB(server.pid) };
  const docs = await call('await cua.getApp("Finder", { initialState: false }); await cua.listApps({ emit: false }); await cua.listTabs({ emit: false }); nodeRepl.write("x")');
  const docsText = (docs.result?.content ?? []).filter(c => c.type === "text").map(c => c.text).join("\n");
  await new Promise(resolve => setTimeout(resolve, 1500));
  const kids = children(server.pid);
  const warm = ps([server.pid, ...kids]).map(p => ({ ...p, physMB: physMB(p.pid) }));
  const before = cpuSeconds(warm[0].time);
  await new Promise(resolve => setTimeout(resolve, 10_000));
  const after = cpuSeconds(ps([server.pid])[0].time);
  server.stdin.end();
  await new Promise(resolve => server.on("exit", resolve));
  return {
    startupMs, firstCallMs, idleRssMB: idle.rssMB, idlePhysMB: idle.physMB, warmRssMB: warm[0].rssMB, warmPhysMB: warm[0].physMB,
    childRssMB: warm.slice(1).reduce((total, p) => total + p.rssMB, 0), childPhysMB: warm.slice(1).reduce((total, p) => total + p.physMB, 0),
    idleCpuSecPer10s: after - before,
    tokens: { instructions: tokens(init.result.serverInfo && init.result.instructions || ""), tools: tokens(JSON.stringify(tools.result.tools)), docs: tokens(docsText.replace(/\nx$/, "")) },
  };
}

const runs = [];
for (let i = 0; i < RUNS; i++) runs.push(await once());
const pick = key => median(runs.map(r => r[key]));
const fixed = runs[0].tokens;
console.log(JSON.stringify({
  cua: CUA, runs: RUNS, load: os.loadavg()[0],
  startupMs: Math.round(pick("startupMs")), firstCallMs: Math.round(pick("firstCallMs")),
  ...Object.fromEntries(["idleRssMB", "idlePhysMB", "warmRssMB", "warmPhysMB", "childRssMB", "childPhysMB"].map(k => [k, +pick(k).toFixed(1)])),
  idleCpuSecPer10s: pick("idleCpuSecPer10s"),
  fixedTokens: { ...fixed, total: fixed.instructions + fixed.tools + fixed.docs },
}, null, 1));
