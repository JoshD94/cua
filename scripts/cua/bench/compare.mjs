import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [, , outFile, ...dirs] = process.argv;
if (!outFile || !dirs.length) { console.error("usage: node compare.mjs out.md <bench out dir>..."); process.exit(2); }
const median = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
const runs = {}, meta = {};
for (const dir of dirs) {
  const summary = JSON.parse(readFileSync(path.join(dir, "summary.json"), "utf8"));
  meta[summary.variant] ??= summary;
  for (const r of JSON.parse(readFileSync(path.join(dir, "runs.json"), "utf8"))) ((runs[r.task] ??= {})[summary.variant] ??= []).push(r);
}
const cell = (list, f) => list ? f(list) : "–";
const row = list => ({
  ms: cell(list, l => `${median(l.map(r => r.ms))} (min ${Math.min(...l.map(r => r.ms))})`),
  calls: cell(list, l => median(l.map(r => r.calls))),
  out: cell(list, l => median(l.map(r => r.outTokens))),
  code: cell(list, l => median(l.map(r => r.codeTokens))),
  ok: cell(list, l => `${l.filter(r => r.ok).length}/${l.length}`),
  load: cell(list, l => median(l.map(r => r.load)).toFixed(0)),
});
const lines = ["| task | before ms median (min) | after ms median (min) | calls b→a | out tok b→a | code tok b→a | ok b / a | load b / a |", "|---|---|---|---|---|---|---|---|"];
for (const [task, v] of Object.entries(runs)) {
  const b = row(v.before), a = row(v.after);
  lines.push(`| ${task} | ${b.ms} | ${a.ms} | ${b.calls}→${a.calls} | ${b.out}→${a.out} | ${b.code}→${a.code} | ${b.ok} / ${a.ok} | ${b.load} / ${a.load} |`);
}
const fixed = ["contextTax", "docsTokens"].map(k => `${k}: before ${JSON.stringify(meta.before?.[k])}, after ${JSON.stringify(meta.after?.[k])}`);
const text = [...lines, "", ...fixed].join("\n");
writeFileSync(outFile, text + "\n");
console.log(text);
