#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { defaultLogDir, localDay } from "./calllog.mjs";

const USAGE = "usage: cua-report [--days N | FROM [TO]] [--dir DIR]   (dates YYYY-MM-DD, default: last 3 days)";

export function parseArgs(argv, today = new Date()) {
  const args = [...argv];
  let dir = defaultLogDir(), days = 3, from = null, to = null;
  while (args.length) {
    const a = args.shift();
    if (a === "--dir") dir = args.shift();
    else if (a === "--days") days = Number(args.shift());
    else if (/^\d{4}-\d{2}-\d{2}$/.test(a)) { if (from) to = a; else from = a; }
    else throw new Error(USAGE);
  }
  if (!from) from = localDay(new Date(today.getTime() - (days - 1) * 86_400_000));
  return { dir, from, to: to ?? localDay(today) };
}

export function readEntries(dir, from, to) {
  const out = [];
  let names = [];
  try { names = readdirSync(dir); } catch {}
  for (const name of names.sort()) {
    const day = /^cua-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)?.[1];
    if (!day || day < from || day > to) continue;
    for (const line of readFileSync(path.join(dir, name), "utf8").split("\n")) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch {}
    }
  }
  return out;
}

const pct = (n, d) => d ? `${Math.round(100 * n / d)}%` : "-";
function quantile(values, q) {
  if (!values.length) return "-";
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}
const table = (head, rows) => rows.length ? [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map(r => `| ${r.join(" | ")} |`)].join("\n") : "(none)";

function groupBy(calls, keysOf) {
  const groups = new Map();
  for (const call of calls) for (const key of keysOf(call)) {
    const g = groups.get(key) ?? { n: 0, error: 0, refused: 0, timeout: 0, ms: [] };
    g.n++;
    if (call.outcome !== "ok") g[call.outcome === "timeout" ? "timeout" : call.outcome === "refused" ? "refused" : "error"]++;
    g.ms.push(call.ms);
    groups.set(key, g);
  }
  return [...groups].sort((a, b) => b[1].n - a[1].n);
}

function methodRows(calls, limit) {
  const groups = new Map();
  for (const call of calls) for (const [name, count] of Object.entries(call.methods ?? {})) {
    const g = groups.get(name) ?? { calls: 0, invocations: 0, failed: 0, ms: [] };
    g.calls++;
    g.invocations += count;
    if (call.src === name) g.failed++;
    if (call.methodMs?.[name] !== undefined) g.ms.push(Math.round(call.methodMs[name] / count));
    groups.set(name, g);
  }
  return [...groups].sort((a, b) => b[1].invocations - a[1].invocations).slice(0, limit)
    .map(([name, g]) => [name, g.calls, g.invocations, g.failed, pct(g.failed, g.invocations), quantile(g.ms, 0.5), quantile(g.ms, 0.95)]);
}
const METHOD_HEAD = ["", "calls using it", "invocations", "failed here", "fail rate", "p50 ms each", "p95 ms each"];

const rateRows = (groups, limit) => groups.slice(0, limit).map(([key, g]) => [key, g.n, pct(g.error, g.n), pct(g.timeout, g.n), pct(g.refused, g.n), quantile(g.ms, 0.5), quantile(g.ms, 0.95)]);
const RATE_HEAD = ["", "calls", "error", "timeout", "refused", "p50 ms", "p95 ms"];

export function report(entries, { from, to }) {
  const calls = entries.filter(e => e.tool);
  const native = entries.filter(e => !e.tool && e.ev);
  const events = [...calls.flatMap(c => c.events ?? []), ...native];
  const count = name => events.filter(e => e.ev === name);
  const sessions = new Set(calls.map(c => c.session));
  const lines = [`# cua report ${from} → ${to}`, ""];
  if (!calls.length && !native.length) return `${lines.join("\n")}No calls logged.\n`;
  const outcomes = ["ok", "error", "timeout", "refused"].map(o => `${o} ${calls.filter(c => c.outcome === o).length}`).join(" · ");
  const clients = [...new Set(calls.map(c => c.client))].map(h => `${h} ${calls.filter(c => c.client === h).length}`).join(", ");
  const tokens = calls.map(c => c.tokens ?? 0);
  lines.push(`${calls.length} calls in ${sessions.size} sessions (${clients}) · ${outcomes}`);
  lines.push(`duration p50 ${quantile(calls.map(c => c.ms), 0.5)} ms, p95 ${quantile(calls.map(c => c.ms), 0.95)} ms · output tokens p50 ${quantile(tokens, 0.5)}, p95 ${quantile(tokens, 0.95)}, total ${tokens.reduce((a, b) => a + b, 0)}`, "");
  const traced = calls.filter(c => c.methodMs);
  lines.push("## By method", `Failures count against the method that threw (${traced.length} of ${calls.length} calls carry per-method data).`, table(METHOD_HEAD, methodRows(traced, 20)), "");
  const legacy = calls.filter(c => !c.methodMs);
  if (legacy.length) lines.push(`Older entries (${legacy.length}) charge a failed call to every method in it:`, table(RATE_HEAD, rateRows(groupBy(legacy, c => Object.keys(c.methods ?? { [`(${c.tool})`]: 1 })), 12)), "");
  lines.push("## By error source", "page = the agent's tab.evaluate script, code = the agent's own JavaScript, api = a cua refusal or bad argument, cua-bug = a crash inside cua, obu:/ocu:/host: = that backend call.",
    table(["source", "errors", "share of calls"], [...new Map(groupBy(calls.filter(c => c.outcome !== "ok" && c.outcome !== "refused"), c => [c.src ?? "(unrecorded)"]))].map(([src, g]) => [src, g.n, pct(g.n, calls.length)])), "");
  lines.push("## By app or site", table(RATE_HEAD, rateRows(groupBy(calls, c => c.targets?.length ? c.targets : ["(none)"]), 15)), "");
  const errors = new Map();
  for (const c of calls) if (c.error) errors.set(c.error, (errors.get(c.error) ?? 0) + 1);
  lines.push("## Top errors", table(["count", "error"], [...errors].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([e, n]) => [n, e.replace(/\|/g, "\\|")])), "");
  const parks = count("park"), pointer = count("pointer_on_agent_display"), refusals = count("fill_refused");
  const attach = count("agent_display_attach");
  lines.push("## Events");
  lines.push(`- park ${parks.length} (failed ${parks.filter(e => e.ok === false).length}), p50 ${quantile(parks.map(e => e.ms), 0.5)} ms, p95 ${quantile(parks.map(e => e.ms), 0.95)} ms; unpark ${count("unpark").length}`);
  lines.push(`- agent display attach ${attach.length}, p50 ${quantile(attach.map(e => e.ms), 0.5)} ms; pointer on agent display ${pointer.length}${pointer.length ? ` (last ${pointer.at(-1).ts})` : ""}`);
  lines.push(`- browser bridge down ${count("bridge_down").length}; idle agent tabs closed ${count("idle_close").reduce((n, e) => n + (e.tabs ?? 0), 0)}`);
  const reasons = new Map();
  for (const r of refusals) reasons.set(r.reason, (reasons.get(r.reason) ?? 0) + 1);
  lines.push(`- fillCredential refusals ${refusals.length}${reasons.size ? `: ${[...reasons].map(([r, n]) => `${n}× ${r}`).join("; ")}` : ""}`);
  return `${lines.join("\n")}\n`;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("cua-report.mjs")) {
  try {
    const options = parseArgs(process.argv.slice(2));
    process.stdout.write(report(readEntries(options.dir, options.from, options.to), options));
  } catch (error) { console.error(error.message); process.exit(2); }
}
