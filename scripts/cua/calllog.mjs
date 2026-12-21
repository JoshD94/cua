import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { imageSize } from "./elements.mjs";

export const defaultLogDir = (env = process.env) => env.CUA_LOG_DIR || path.join(os.homedir(), "Library/Logs/cua");
const LOG_FILE = /^cua-(\d{4}-\d{2}-\d{2})\.jsonl$/;

export function localDay(date = new Date()) {
  const pad = n => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function redact(message, max = 160) {
  const line = String(message ?? "").split("\n").find(l => l.trim()) ?? "";
  return line
    .replace(/\b(https?:\/\/[^\s/"'?#;,)]+)[^\s"';,)]*/g, "$1")
    .replace(/"[^"\n]*"/g, "\"…\"")
    .replace(/'[^'\n]*'/g, "'…'")
    .replace(/\s+/g, " ").trim().slice(0, max);
}

export function originOf(url) {
  try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.origin : u.protocol; } catch { return null; }
}

export function tokenEstimate(result) {
  let tokens = 0;
  for (const item of result?.content ?? []) {
    if (item?.type === "text") tokens += Math.ceil(String(item.text ?? "").length / 4);
    else if (item?.type === "image" && typeof item.data === "string") {
      const size = imageSize(Buffer.from(item.data.slice(0, 400_000), "base64"));
      tokens += size ? Math.ceil(size.width * size.height / 750) : 1000;
    }
  }
  return tokens;
}

export function methodName(method, params = {}) {
  if (method === "obu:quietAction" && params.action) return `obu:quietAction.${params.action}`;
  return method;
}

export function createCallLog({ dir = defaultLogDir(), keepDays = 30, flushMs = 1000, pruneMs = 5000 } = {}) {
  if (dir === "off") return { write() {}, flush() {}, prune() {} };
  let buffer = [];
  let timer = null;
  let ready = false;
  const file = () => path.join(dir, `cua-${localDay()}.jsonl`);
  function flush() {
    clearTimeout(timer);
    timer = null;
    if (!buffer.length) return;
    const data = buffer.join("");
    buffer = [];
    try {
      if (!ready) { mkdirSync(dir, { recursive: true }); ready = true; }
      appendFileSync(file(), data);
    } catch {}
  }
  function prune() {
    const cutoff = localDay(new Date(Date.now() - keepDays * 86_400_000));
    try {
      for (const name of readdirSync(dir)) {
        const day = LOG_FILE.exec(name)?.[1];
        if (day && day < cutoff) unlinkSync(path.join(dir, name));
      }
    } catch {}
  }
  setTimeout(prune, pruneMs).unref();
  return {
    write(entry) {
      buffer.push(`${JSON.stringify(entry)}\n`);
      if (!timer) { timer = setTimeout(flush, flushMs); timer.unref(); }
    },
    flush,
    prune,
  };
}

export function createCallTrace() {
  return { methods: {}, methodMs: {}, targets: new Set(), events: [], lastError: null };
}

export function tracedRouter(router, current) {
  const traced = {
    ...router,
    detachAll: () => router.detachAll?.((method, params, timeoutMs) => traced.request(method, params, timeoutMs)),
    async request(method, params = {}, timeoutMs) {
      const trace = current();
      if (!trace) return router.request(method, params, timeoutMs);
      const name = methodName(method, params);
      trace.methods[name] = (trace.methods[name] ?? 0) + 1;
      if (typeof params.app === "string") trace.targets.add(`app:${params.app}`);
      const placement = method === "ocu:get_app_state" ? params.window_placement : undefined;
      const started = performance.now();
      const spent = () => { trace.methodMs[name] = Math.round((trace.methodMs[name] ?? 0) + performance.now() - started); };
      try {
        const result = await router.request(method, params, timeoutMs);
        spent();
        const origin = originOf(result?.url ?? params.url);
        if (origin && method.startsWith("obu:")) trace.targets.add(origin);
        if (placement === "agent_display" || placement === "restore") {
          trace.events.push({ ev: placement === "restore" ? "unpark" : "park", ms: Math.round(performance.now() - started), ok: !result?.isError });
        }
        if (/^host:fill\w*Credential$/.test(method) && /^refused:/.test(String(result))) {
          trace.events.push({ ev: "fill_refused", reason: redact(String(result).slice(8), 120) });
        }
        return result;
      } catch (error) {
        spent();
        trace.lastError = { name, message: String(error?.message ?? error) };
        if (method.startsWith("obu:") && /Browser bridge (is not running|socket closed)/.test(error?.message)) trace.events.push({ ev: "bridge_down" });
        if (placement) trace.events.push({ ev: placement === "restore" ? "unpark" : "park", ms: Math.round(performance.now() - started), ok: false });
        throw error;
      }
    },
  };
  return traced;
}

const errorItem = result => (result?.content ?? []).filter(c => c?.type === "text" && /^Error: /.test(c.text)).at(-1) ?? null;

export function callEntry({ tool, session, client, started, ms, result, trace }) {
  const item = result?.isError ? errorItem(result) : null;
  const error = result?.isError ? String(item?.text ?? "").replace(/^Error: /, "") || "error" : "";
  const firstLine = error.split("\n")[0];
  const refused = trace?.events.some(e => e.ev === "fill_refused") || /refus/i.test(firstLine);
  const outcome = !error ? (refused ? "refused" : "ok") : /timed out/.test(firstLine) ? "timeout" : refused ? "refused" : "error";
  const entry = { ts: new Date(started).toISOString(), session, client, tool, ms: Math.round(ms), outcome, tokens: tokenEstimate(result) };
  if (error) {
    entry.error = redact(error);
    const meta = item?._meta ?? {};
    const failed = trace?.lastError && error.includes(trace.lastError.message.split("\n")[0]) ? trace.lastError.name : null;
    entry.src = failed ?? meta.src ?? (tool === "cua" ? "code" : "server");
    if (meta.at) entry.at = meta.at;
  }
  if (trace && Object.keys(trace.methods).length) { entry.methods = trace.methods; entry.methodMs = trace.methodMs; }
  if (trace?.targets.size) entry.targets = [...trace.targets].slice(0, 8);
  if (trace?.events.length) entry.events = trace.events.slice(0, 20);
  return entry;
}
