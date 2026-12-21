import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "scripts"], { cwd: root, encoding: "utf8" })
  .split("\n").filter(f => /\.(mjs|sh)$/.test(f));
const problems = [];
const report = (file, line, message) => problems.push(`${file}:${line}: ${message}`);

for (const file of files) {
  const full = path.join(root, file);
  let source;
  try { source = readFileSync(full, "utf8"); } catch { continue; }
  const lines = source.split("\n");
  if (!source.endsWith("\n")) report(file, lines.length, "missing final newline");
  lines.forEach((line, i) => { if (/\s+$/.test(line)) report(file, i + 1, "trailing whitespace"); });
  if (file.endsWith(".sh")) {
    try { execFileSync("bash", ["-n", full], { stdio: "pipe" }); } catch (error) { report(file, 1, String(error.stderr).trim()); }
    continue;
  }
  try { execFileSync(process.execPath, ["--check", full], { stdio: "pipe" }); } catch (error) { report(file, 1, String(error.stderr).trim().split("\n").slice(-1)[0]); }
  for (const match of source.matchAll(/^import\s+(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s+["'][^"']+["'];?$/gm)) {
    const names = [match[1], ...(match[2] ?? "").split(",").map(n => n.trim().split(/\s+as\s+/).pop())].filter(Boolean);
    const rest = source.slice(0, match.index) + source.slice(match.index + match[0].length);
    for (const name of names) if (!new RegExp(`\\b${name}\\b`).test(rest)) report(file, source.slice(0, match.index).split("\n").length, `unused import ${name}`);
  }
}

if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
console.log(`lint ok (${files.length} files)`);
