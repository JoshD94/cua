import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "./schema.mjs";

export const DEFAULT_MEMORY_PATH = path.join(os.homedir(), ".local/state/cua/skydive-memory.json");

export function loadMemory(filePath = DEFAULT_MEMORY_PATH) {
  try {
    if (!existsSync(filePath)) return [];
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return Array.isArray(parsed) ? parsed.filter(x => typeof x === "string" && x.trim()).slice(-12) : [];
  } catch {
    return [];
  }
}

export function saveMemory(entries, filePath = DEFAULT_MEMORY_PATH) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const clean = entries
    .map(e => redactSecrets(String(e ?? "").trim()).slice(0, 140))
    .filter(Boolean)
    .slice(-12);
  writeFileSync(filePath, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(filePath, 0o600); } catch {}
  return clean;
}

export function addMemory(note, filePath = DEFAULT_MEMORY_PATH) {
  const clean = redactSecrets(String(note ?? "").trim()).slice(0, 140);
  if (!clean) return loadMemory(filePath);
  const existing = loadMemory(filePath).filter(x => x.toLowerCase() !== clean.toLowerCase());
  existing.push(clean);
  return saveMemory(existing, filePath);
}

export function clearMemory(filePath = DEFAULT_MEMORY_PATH) {
  return saveMemory([], filePath);
}

export function parseMemoryCommand(text) {
  const trimmed = String(text ?? "").trim().replace(/[.!?]+$/, "").trim();
  if (/^(?:clear|forget|reset)\s+(?:my\s+|all\s+)?(?:skydive\s+)?memory$/i.test(trimmed)) {
    return { op: "clear" };
  }
  const m = /^(?:please\s+)?remember(?:\s+that)?\s+(.{4,140})$/i.exec(trimmed);
  if (m) {
    return { op: "add", note: m[1].trim() };
  }
  return null;
}
