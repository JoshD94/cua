import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createAdeRegistry } from "../cua/ade-registry.mjs";
import { createCua } from "../cua/api.mjs";
import { createAppLockManager } from "../cua/app-lock.mjs";
import { ObuBackend, OcuBackend, SecretsEngine, createRouter } from "../cua/backends.mjs";
import { createHostOps } from "../cua/host-ops.mjs";
import { createTabJanitor } from "../cua/janitor.mjs";

export function createLocalMacCua({ threadId = process.env.CUA_THREAD_ID || process.env.T3CODE_THREAD_ID || null } = {}) {
  const ocu = new OcuBackend();
  const obu = new ObuBackend();
  const adeRegistry = createAdeRegistry();
  const host = createHostOps({ obu, ocu, secrets: new SecretsEngine(), adeRegistry, threadId });
  const appLocks = createAppLockManager({ sessionId: obu.sessionId });
  const router = createRouter({ ocu, obu, host, appLocks });
  const janitor = createTabJanitor({
    request: (method, params, timeoutMs) => router.request(method, params, timeoutMs),
    adeRegistry,
    threadId,
    host: "mac",
    sessionId: obu.sessionId,
  });
  const watched = {
    ...router,
    async request(method, params, timeoutMs) {
      const result = await router.request(method, params, timeoutMs);
      janitor.observe(method, params, result);
      return result;
    },
  };
  const noopOutput = () => ({ write() {}, emitImage: async () => {}, echoed: new Set() });
  const { api, endCall } = createCua({ rpc: (m, p, t) => watched.request(m, p, t), output: noopOutput });

  async function close() {
    await endCall().catch(() => {});
    if (obu.socket) await obu.request("finalizeTabs", { keep: [] }, 3000).catch(() => {});
    adeRegistry.recordFinalize({ sessionId: obu.sessionId, threadId, host: "mac", keep: [] });
    await host.close().catch(() => {});
    await ocu.close().catch(() => {});
    appLocks.releaseAll();
    obu.close();
  }

  return { cua: api, close };
}

export function createMcpCuaClient({ mcpBin = path.join(os.homedir(), ".local/bin/cua-mcp") } = {}) {
  const proc = spawn(mcpBin, [], { stdio: ["pipe", "pipe", "pipe"] });
  let nextId = 1;
  const pending = new Map();
  let initialized = null;
  let varSeq = 0;

  readline.createInterface({ input: proc.stdout }).on("line", line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    clearTimeout(waiter.timer);
    if (msg.error) waiter.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
    else waiter.resolve(msg.result);
  });

  function rpc(method, params, timeoutMs = 30_000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`cua-mcp ${method} timed out`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async function ensureInit() {
    if (!initialized) {
      initialized = rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "skydive", version: "1.0" } }, 20_000)
        .then(() => { proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`); });
    }
    return initialized;
  }

  async function evalCua(code, timeoutMs = 30_000) {
    await ensureInit();
    const res = await rpc("tools/call", { name: "cua", arguments: { code, timeout_ms: timeoutMs } }, timeoutMs + 5000);
    if (res?.isError) {
      const errText = (res.content ?? []).filter(c => c.type === "text").map(c => c.text).join("\n");
      throw new Error(errText || "cua call failed");
    }
    const texts = (res?.content ?? []).filter(c => c.type === "text").map(c => c.text);
    const images = (res?.content ?? []).filter(c => c.type === "image");
    const last = texts[texts.length - 1] ?? "";
    const marker = "__SKYDIVE_JSON__";
    const idx = last.indexOf(marker);
    if (idx !== -1) {
      return { data: JSON.parse(last.slice(idx + marker.length)), images };
    }
    return { data: last, images };
  }

  function wrapTab(varName, meta) {
    const known = { id: meta.id, url: meta.url ?? "", title: meta.title ?? "" };
    return {
      kind: "tab",
      get id() { return known.id; },
      get url() { return known.url; },
      get title() { return known.title; },
      async getAXState() {
        const { data } = await evalCua(`var __s = await ${varName}.getAXState({ full: true, emit: false }); return "__SKYDIVE_JSON__" + JSON.stringify({ state: __s, url: ${varName}.url, title: ${varName}.title });`);
        known.url = data.url ?? known.url;
        known.title = data.title ?? known.title;
        return data.state;
      },
      async click(el) { await evalCua(`await ${varName}.click(${JSON.stringify(el)}); return "__SKYDIVE_JSON__true";`); },
      async fill(el, text) { await evalCua(`await ${varName}.fill(${JSON.stringify(el)}, ${JSON.stringify(text)}); return "__SKYDIVE_JSON__true";`); },
      async select(el, val) { await evalCua(`await ${varName}.select(${JSON.stringify(el)}, ${JSON.stringify(val)}); return "__SKYDIVE_JSON__true";`); },
      async check(el, checked) { await evalCua(`await ${varName}.check(${JSON.stringify(el)}, ${Boolean(checked)}); return "__SKYDIVE_JSON__true";`); },
      async run(steps, opts = {}) { await evalCua(`await ${varName}.run(${JSON.stringify(steps)}, ${JSON.stringify(opts)}); return "__SKYDIVE_JSON__true";`); },
      async clickAt(pt, opts = {}) { await evalCua(`await ${varName}.clickAt(${JSON.stringify(pt)}, ${JSON.stringify(opts)}); return "__SKYDIVE_JSON__true";`); },
      async type(text) { await evalCua(`await ${varName}.type(${JSON.stringify(text)}); return "__SKYDIVE_JSON__true";`); },
      async press(key) { await evalCua(`await ${varName}.press(${JSON.stringify(key)}); return "__SKYDIVE_JSON__true";`); },
      async login(opts = {}) { await evalCua(`await ${varName}.login(${JSON.stringify(opts)}); return "__SKYDIVE_JSON__true";`); },
      async evaluate(fn, ...args) {
        const src = typeof fn === "function" ? fn.toString() : JSON.stringify(fn);
        const { data } = await evalCua(`var __r = await ${varName}.evaluate(${src}, ...${JSON.stringify(args)}); return "__SKYDIVE_JSON__" + JSON.stringify(__r ?? null);`);
        return data;
      },
      async screenshot(opts = {}) {
        const { images } = await evalCua(`await ${varName}.screenshot(${JSON.stringify({ maxEdge: opts.maxEdge ?? 768, quality: opts.quality ?? 65 })}); return "__SKYDIVE_JSON__true";`);
        const img = images[0];
        if (!img?.data) return null;
        return { bytes: Buffer.from(img.data, "base64"), mimeType: img.mimeType || "image/jpeg" };
      },
    };
  }

  function wrapApp(varName, name) {
    return {
      kind: "app",
      name,
      async getAXState() {
        const { data } = await evalCua(`var __s = await ${varName}.getAXState({ full: true, emit: false }); return "__SKYDIVE_JSON__" + JSON.stringify(__s);`);
        return data;
      },
      async click(target, opts = {}) { await evalCua(`await ${varName}.click(${JSON.stringify(target)}, ${JSON.stringify(opts)}); return "__SKYDIVE_JSON__true";`); },
      async setValue(el, val) { await evalCua(`await ${varName}.setValue(${JSON.stringify(el)}, ${JSON.stringify(val)}); return "__SKYDIVE_JSON__true";`); },
      async typeText(text) { await evalCua(`await ${varName}.typeText(${JSON.stringify(text)}); return "__SKYDIVE_JSON__true";`); },
      async pressKey(key) { await evalCua(`await ${varName}.pressKey(${JSON.stringify(key)}); return "__SKYDIVE_JSON__true";`); },
      async scroll(pt, dir, opts = {}) { await evalCua(`await ${varName}.scroll(${JSON.stringify(pt)}, ${JSON.stringify(dir)}, ${JSON.stringify(opts)}); return "__SKYDIVE_JSON__true";`); },
      async screenshot(opts = {}) {
        const { images } = await evalCua(`await ${varName}.screenshot(${JSON.stringify({ maxEdge: opts.maxEdge ?? 768, quality: opts.quality ?? 65 })}); return "__SKYDIVE_JSON__true";`);
        const img = images[0];
        if (!img?.data) return null;
        return { bytes: Buffer.from(img.data, "base64"), mimeType: img.mimeType || "image/jpeg" };
      },
    };
  }

  const cua = {
    async open(url, opts = {}) {
      const v = `__sd_t_${++varSeq}`;
      const { data } = await evalCua(`var ${v} = await cua.open(${JSON.stringify(url)}, ${JSON.stringify({ ...opts, state: false })}); return "__SKYDIVE_JSON__" + JSON.stringify({ id: ${v}.id, url: ${v}.url, title: ${v}.title });`);
      return wrapTab(v, data);
    },
    async useTab(ref, opts = {}) {
      const v = `__sd_t_${++varSeq}`;
      const { data } = await evalCua(`var ${v} = await cua.useTab(${JSON.stringify(ref)}, ${JSON.stringify({ ...opts, state: false })}); return "__SKYDIVE_JSON__" + JSON.stringify({ id: ${v}.id, url: ${v}.url, title: ${v}.title });`);
      return wrapTab(v, data);
    },
    async getApp(name, opts = {}) {
      const v = `__sd_a_${++varSeq}`;
      await evalCua(`var ${v} = await cua.getApp(${JSON.stringify(name)}, ${JSON.stringify({ ...opts, initialState: false })}); return "__SKYDIVE_JSON__true";`);
      return wrapApp(v, name);
    },
    async listTabs() {
      const { data } = await evalCua('var __l = await cua.listTabs({ emit: false }); return "__SKYDIVE_JSON__" + JSON.stringify(__l);');
      return data;
    },
    async finalize(opts = {}) {
      await evalCua(`await cua.finalize(${JSON.stringify(opts)}); return "__SKYDIVE_JSON__true";`);
      return "ok";
    },
  };

  async function close() {
    await cua.finalize().catch(() => {});
    try { proc.stdin.end(); } catch {}
    try { proc.kill("SIGTERM"); } catch {}
  }

  return { cua, close };
}

export function createCuaClient(options = {}) {
  return process.platform === "darwin" ? createLocalMacCua(options) : createMcpCuaClient(options);
}
