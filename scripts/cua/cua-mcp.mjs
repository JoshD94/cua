#!/usr/bin/env node
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { createAdeRegistry } from "./ade-registry.mjs";
import { createAppLockManager } from "./app-lock.mjs";
import { ObuBackend, OcuBackend, SecretsEngine, createRouter } from "./backends.mjs";
import { callEntry, createCallLog, createCallTrace, tracedRouter } from "./calllog.mjs";
import { CUA_DESCRIPTION, SERVER_INSTRUCTIONS } from "./cua-docs.mjs";
import { createHostOps } from "./host-ops.mjs";
import { createTabJanitor } from "./janitor.mjs";
import { ReplHost, errorResult } from "./repl.mjs";
import { createShield } from "./sensitive.mjs";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 300_000;
const VERSION = "0.3.0";

export function idleSecondsFromIoreg(text) {
  const match = /"HIDIdleTime" = (\d+)/.exec(text);
  return match ? Math.floor(Number(match[1]) / 1e9) : null;
}

function presence() {
  return new Promise(resolve => {
    execFile("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-d", "4"], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
      const idle = error ? null : idleSecondsFromIoreg(stdout);
      resolve(idle === null ? "unavailable" : `idle=${idle}s${idle < 600 ? " (user active: no visible launches)" : ""}`);
    });
  });
}

function braveSilentDebuggerNote() {
  if (process.platform !== "darwin") return Promise.resolve("");
  return new Promise(resolve => {
    execFile("/bin/ps", ["-axo", "command"], { timeout: 2000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
      if (error) return resolve("");
      const main = stdout.split("\n").find(l => l.includes("/Brave Browser.app/Contents/MacOS/Brave Browser") && !l.includes("--type="));
      if (!main || main.includes("--silent-debugger-extension-api")) return resolve("");
      resolve(" (warning: Brave started without --silent-debugger-extension-api; debugger attach shows banner — ask the user before running brave-agent relaunch)");
    });
  });
}

const empty = { type: "object", additionalProperties: false, properties: {} };

export const TOOLS = [
  { name: "cua", description: CUA_DESCRIPTION, annotations: { openWorldHint: false },
    inputSchema: { type: "object", additionalProperties: false, required: ["code"], properties: {
      code: { type: "string", minLength: 1 },
      timeout_ms: { type: "integer", minimum: 1, maximum: MAX_TIMEOUT_MS, description: "Default 30000" } } } },
  { name: "cua_status", description: "Backend health and the user's idle seconds.", annotations: { readOnlyHint: true }, inputSchema: empty },
  { name: "cua_reset", description: "Discard REPL bindings and diff baselines; apps and tabs are untouched.", annotations: { readOnlyHint: true }, inputSchema: empty },
];

const text = value => ({ content: [{ type: "text", text: value }], isError: false });

export function runServer() {
  const ocu = new OcuBackend();
  const obu = new ObuBackend();
  const log = createCallLog();
  const session = obu.sessionId;
  const client = process.env.CUA_CLIENT || "mac";
  const threadId = process.env.CUA_THREAD_ID || process.env.T3CODE_THREAD_ID || null;
  const adeRegistry = createAdeRegistry();
  const shield = createShield();
  const host = createHostOps({ obu, ocu, secrets: new SecretsEngine(), adeRegistry, threadId, shield });
  let trace = null;
  const appLocks = createAppLockManager({
    sessionId: session,
    onWait: ({ app, key, waitedMs, holder }) => log.write({ ts: new Date().toISOString(), session, client, ev: "app_lock_wait", app, key, ms: waitedMs, holder }),
  });
  const router = createRouter({ ocu, obu, host, appLocks, shield });
  const janitor = createTabJanitor({
    request: (method, params, timeoutMs) => router.request(method, params, timeoutMs),
    busy: () => trace !== null,
    holds: tabId => host.holdsTab({ tabId }),
    onClose: tabs => log.write({ ts: new Date().toISOString(), session, client, ev: "idle_close", tabs }),
    adeRegistry,
    threadId,
    host: client,
    sessionId: session,
  });
  const watched = {
    ...router,
    async request(method, params, timeoutMs) {
      try {
        const result = await router.request(method, params, timeoutMs);
        janitor.observe(method, params, result);
        return result;
      } catch (error) { throw janitor.explain(method, params, error); }
    },
  };
  const sweeper = setInterval(() => void janitor.sweep().catch(() => {}), 30_000);
  sweeper.unref();
  const repl = new ReplHost({ native: tracedRouter(watched, () => trace) });

  async function status() {
    const line = async (label, probe) => { try { return `${label}: ${await probe()}`; } catch (error) { return `${label}: unavailable (${error.message})`; } };
    return text([
      `cua ${VERSION} (pid ${process.pid})`,
      await line("apps", async () => `Open Computer Use, ${await ocu.status()}`),
      await line("tabs", async () => { const info = await obu.request("getInfo", {}, 3000); return `${info?.name ?? "browser"} ${info?.version ?? ""} via ${obu.socketPath}${await braveSilentDebuggerNote()}`; }),
      `presence: ${await presence()}`,
    ].join("\n"));
  }

  async function call(params) {
    const started = Date.now(), t0 = performance.now();
    trace = createCallTrace();
    appLocks.setBusy(true);
    let result;
    try { result = await dispatch(params); }
    catch (error) { result = errorResult(error?.message ?? error); }
    finally { appLocks.setBusy(false); appLocks.cancelWaiters("cua call ended"); }
    result = shield.cleanOutput(result);
    log.write(callEntry({ tool: params?.name, session, client, started, ms: performance.now() - t0, result, trace }));
    trace = null;
    return result;
  }

  async function dispatch({ name, arguments: args = {} }) {
    if (name === "cua") {
      const timeout = Number.isInteger(args.timeout_ms) && args.timeout_ms > 0 ? Math.min(args.timeout_ms, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
      return repl.run(args.code, timeout);
    }
    if (name === "cua_status") return status();
    if (name === "cua_reset") { await repl.reset(); return text("cua session reset"); }
    throw new Error(`Unknown tool ${name}`);
  }

  async function handle(request) {
    const { id, method, params = {} } = request;
    if (method === "initialize") return { protocolVersion: params.protocolVersion ?? "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "cua", version: VERSION }, instructions: SERVER_INSTRUCTIONS };
    if (method === "ping") return {};
    if (method === "tools/list") return { tools: TOOLS };
    if (method === "tools/call") return call(params);
    throw Object.assign(new Error(`Unsupported method: ${method}`), { code: -32601, id });
  }

  const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let queue = Promise.resolve();
  readline.createInterface({ input: process.stdin }).on("line", line => {
    if (!line.trim()) return;
    let request;
    try { request = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: "Invalid JSON" } }); }
    if (request.id === undefined) return;
    queue = queue.then(() => handle(request)).then(result => send({ id: request.id, result }), error => send({ id: request.id, error: { code: error.code ?? -32603, message: error.message } }));
  });

  let closing;
  const shutdown = () => closing ??= Promise.resolve(clearInterval(sweeper))
    .then(() => Promise.allSettled([
      obu.socket ? obu.request("finalizeTabs", { keep: [] }, 3000).catch(() => {}) : Promise.resolve(),
      Promise.resolve().then(() => adeRegistry.recordFinalize({ sessionId: session, threadId, host: client, keep: [] })),
      repl.close().catch(() => {}),
      host.close().catch(() => {}),
    ]))
    .then(() => ocu.close().catch(() => {}))
    .finally(() => { appLocks.releaseAll(); log.flush(); obu.close(); });
  const exit = () => void shutdown().finally(() => process.exit(0));
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, exit);
  process.stdin.on("end", () => void queue.finally(exit));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) runServer();
