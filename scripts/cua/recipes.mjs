import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { tabRole } from "./elements.mjs";
import { clip } from "./util.mjs";

const PER_SITE = 30;
const MAX_AGE_MS = 60 * 24 * 3600 * 1000;
const CONTROL_TAGS = new Set(["button", "input", "select", "textarea"]);
const PRIVATE = /@|\d{4,}|https?:|password|passcode|\bpin\b|\bssn\b/i;

export const recipesFile = () => process.env.CUA_RECIPES_FILE || path.join(os.homedir(), ".local/share/cua/recipes.json");

export function originOf(url) {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin : null;
  } catch { return null; }
}

export function learnable(element) {
  const label = String(element?.label ?? "").replace(/\s+/g, " ").trim();
  if (!label || label.length > 40 || label.split(" ").length > 5 || PRIVATE.test(label)) return null;
  if (element.value != null && String(element.value).replace(/\s+/g, " ").trim().slice(0, 120) === label.slice(0, 120)) return null;
  if (!CONTROL_TAGS.has(element.tag)) return null;
  if (element.tag === "input" && String(element.type ?? "").toLowerCase() === "password") return null;
  return { label, role: tabRole(element) };
}

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function locked(file, fn) {
  const lock = `${file}.lock`;
  for (let i = 0; ; i++) {
    try { mkdirSync(lock); break; }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      try { if (Date.now() - statSync(lock).mtimeMs > 5000) rmdirSync(lock); } catch {}
      if (i >= 100) return false;
      pause(5);
    }
  }
  try { fn(); return true; } finally { try { rmdirSync(lock); } catch {} }
}

function readStore(file) {
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch { return {}; }
}

export function createRecipes({ file = recipesFile(), now = () => Date.now() } = {}) {
  const off = file === "off";
  let pending = new Map();
  const keyOf = (action, role, label) => `${action}|${role}|${label}`;

  function record(url, action, element) {
    if (off) return;
    const origin = originOf(url);
    const found = origin && learnable(element);
    if (!found) return;
    const key = `${origin}\n${keyOf(action, found.role, found.label)}`;
    pending.set(key, (pending.get(key) ?? 0) + 1);
  }

  function save() {
    if (off || !pending.size) return;
    const deltas = pending;
    const write = () => {
      const store = readStore(file);
      const t = now();
      for (const [key, n] of deltas) {
        const [origin, entry] = key.split("\n");
        const site = (store[origin] ??= {});
        site[entry] = { n: (site[entry]?.n ?? 0) + n, last: t };
      }
      for (const [origin, site] of Object.entries(store)) {
        const kept = Object.entries(site).filter(([, v]) => t - (v?.last ?? 0) < MAX_AGE_MS).sort((a, b) => b[1].n - a[1].n || b[1].last - a[1].last).slice(0, PER_SITE);
        if (kept.length) store[origin] = Object.fromEntries(kept); else delete store[origin];
      }
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(store));
      renameSync(tmp, file);
    };
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      if (locked(file, write)) pending = new Map();
    } catch {}
  }

  function list(site) {
    const store = off ? {} : readStore(file);
    const origin = originOf(site);
    const needle = String(site ?? "").toLowerCase();
    const origins = Object.keys(store).filter(o => site == null || o === origin || o.toLowerCase().includes(needle));
    return origins.map(o => ({
      origin: o,
      targets: Object.entries(store[o]).map(([entry, v]) => {
        const [action, role, ...rest] = entry.split("|");
        return { action, role, label: rest.join("|"), uses: v.n };
      }).sort((a, b) => b.uses - a.uses),
    })).sort((a, b) => b.targets.reduce((s, t) => s + t.uses, 0) - a.targets.reduce((s, t) => s + t.uses, 0));
  }

  const line = (site, limit = 12) => site.targets.slice(0, limit).map(t => `${t.action} ${t.role} ${JSON.stringify(clip(t.label, 40))} ×${t.uses}`).join(" · ");

  function hint(url, limit = 8) {
    const origin = originOf(url);
    const site = origin && list(origin).find(s => s.origin === origin);
    return site?.targets.length ? `(worked here before: ${line(site, limit)})` : "";
  }

  return { record, save, list, line, hint };
}
