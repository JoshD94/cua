import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import path from "node:path";
import readline from "node:readline";
import { createShield } from "./sensitive.mjs";

const OCU_APP = "/Applications/Open Computer Use.app/Contents/MacOS/OpenComputerUse";

export function ocuCommand(env = process.env) {
  if (env.CUA_OCU_COMMAND) return { command: env.CUA_OCU_COMMAND, args: (env.CUA_OCU_ARGS ?? "mcp").split(/\s+/).filter(Boolean) };
  return { command: OCU_APP, args: ["mcp"] };
}

function lineReader(stream, onMessage) {
  readline.createInterface({ input: stream }).on("line", line => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    onMessage(message);
  });
}

class McpChild {
  constructor({ command, args }) {
    this.child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";
    this.closed = false;
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", chunk => { this.stderr = (this.stderr + chunk).slice(-4096); });
    this.child.on("error", error => this.#fail(error));
    this.child.on("exit", (code, signal) => this.#fail(new Error(`Open Computer Use exited (${signal ?? code})${this.stderr ? `: ${this.stderr.trim()}` : ""}`)));
    lineReader(this.child.stdout, message => {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message ?? JSON.stringify(message.error)));
      else pending.resolve(message.result);
    });
  }

  #fail(error) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
  }

  #write(message) { this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }

  request(method, params, timeoutMs) {
    if (this.closed) return Promise.reject(new Error("Open Computer Use session ended"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Open Computer Use ${params?.name ?? method} timed out after ${timeoutMs} ms`));
        this.kill();
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.#write({ id, method, params });
    });
  }

  async initialize() {
    await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cua", version: "1" } }, 30_000);
    this.#write({ method: "notifications/initialized", params: {} });
  }

  kill() {
    this.#fail(new Error("Open Computer Use session ended"));
    this.child.stdin.end();
    this.child.kill("SIGTERM");
    setTimeout(() => this.child.kill("SIGKILL"), 1000).unref();
  }
}

export class OcuBackend {
  constructor(command = ocuCommand()) {
    this.command = command;
    this.peer = null;
    this.starting = null;
    this.tools = [];
  }

  #ready() {
    if (this.peer && !this.peer.closed) return Promise.resolve(this.peer);
    this.starting ??= (async () => {
      const peer = new McpChild(this.command);
      await peer.initialize();
      this.tools = ((await peer.request("tools/list", {}, 30_000))?.tools ?? []).map(tool => tool.name);
      return this.peer = peer;
    })().finally(() => { this.starting = null; });
    return this.starting;
  }

  async call(name, args = {}, timeoutMs = 30_000) {
    return (await this.#ready()).request("tools/call", { name, arguments: args }, timeoutMs);
  }

  async status() {
    await this.#ready();
    return `${this.tools.length} tools`;
  }

  endSession() {
    const peer = this.peer;
    this.peer = null;
    if (!peer || peer.closed) return Promise.resolve();
    return peer.request("tools/call", { name: "release_apps", arguments: {} }, 10_000).catch(() => {}).finally(() => peer.kill());
  }
  close() { return this.endSession(); }
}

const socketDir = env => env.OPEN_BROWSER_USE_SOCKET_DIR || "/tmp/open-browser-use";

export function socketCandidates(env = process.env) {
  if (env.OBU_SOCKET) return [env.OBU_SOCKET];
  const dir = socketDir(env);
  let socks = [];
  try {
    socks = readdirSync(dir).filter(f => f.endsWith(".sock")).map(f => path.join(dir, f))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  } catch {}
  const active = path.join(dir, "active.json");
  let record = null;
  if (existsSync(active)) { try { record = JSON.parse(readFileSync(active, "utf8")).socketPath; } catch {} }
  if (record) socks = [record, ...socks.filter(s => s !== record)];
  return socks;
}

const IDEMPOTENT_OBU_METHODS = new Set(["getInfo", "getTabs", "getUserTabs", "tabStatus", "attach", "detach"]);
const IDEMPOTENT_QUIET_ACTIONS = new Set(["snapshot", "find", "read"]);

export function isIdempotentObu(method, params) {
  if (IDEMPOTENT_OBU_METHODS.has(method)) return true;
  return method === "quietAction" && IDEMPOTENT_QUIET_ACTIONS.has(params?.action);
}

export class ObuBackend {
  constructor({ sessionId = `cua-${process.pid}`, env = process.env, retryDelayMs = 150, connectRetryMs = 2000 } = {}) {
    this.env = env;
    this.sessionId = sessionId;
    this.turnId = `turn-${Date.now()}`;
    this.retryDelayMs = retryDelayMs;
    this.connectRetryMs = connectRetryMs;
    this.socket = null;
    this.socketPath = null;
    this.chunks = [];
    this.buffered = 0;
    this.nextId = 1;
    this.pending = new Map();
    this.connecting = null;
    this.listeners = new Set();
  }

  onNotification(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  #connect() {
    if (this.socket && !this.socket.destroyed) return Promise.resolve(this.socket);
    this.connecting ??= (async () => {
      const deadline = Date.now() + Math.max(0, this.connectRetryMs);
      for (;;) {
        for (const candidate of socketCandidates(this.env)) {
          try { return await this.#open(candidate); } catch {}
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error("Browser bridge is not running: no live Open Browser Use host socket (Brave with the extension).");
        }
        await new Promise(resolve => setTimeout(resolve, Math.min(150, remaining)));
      }
    })().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  #open(socketPath) {
    return new Promise((resolve, reject) => {
      const socket = createConnection(socketPath);
      let connected = false;
      const timer = setTimeout(() => { socket.destroy(); reject(new Error("connect timeout")); }, 800);
      socket.once("connect", () => {
        connected = true;
        clearTimeout(timer);
        this.socket = socket;
        this.socketPath = socketPath;
        resolve(socket);
      });
      socket.on("error", error => {
        clearTimeout(timer);
        if (!connected) reject(error);
      });
      socket.on("data", chunk => this.#onData(chunk));
      socket.on("close", () => {
        if (this.socket === socket) { this.socket = null; this.chunks = []; this.buffered = 0; }
        for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error("Browser bridge socket closed")); }
        this.pending.clear();
      });
    });
  }

  #onData(chunk) {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    while (this.buffered >= 4) {
      if (this.chunks[0].length < 4) this.chunks = [Buffer.concat(this.chunks, this.buffered)];
      const length = this.chunks[0].readUInt32LE(0);
      if (this.buffered < 4 + length) return;
      const frame = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.buffered);
      const payload = frame.subarray(4, 4 + length);
      const rest = frame.subarray(4 + length);
      this.chunks = rest.length ? [rest] : [];
      this.buffered = rest.length;
      let message;
      try { message = JSON.parse(payload.toString("utf8")); } catch { continue; }
      const pending = message?.id !== undefined ? this.pending.get(String(message.id)) : undefined;
      if (!pending) {
        if (message?.method) for (const listener of this.listeners) { try { listener(message); } catch {} }
        continue;
      }
      this.pending.delete(String(message.id));
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message ?? JSON.stringify(message.error)));
      else pending.resolve(message.result);
    }
  }

  async #send(method, params, timeoutMs) {
    const socket = await this.#connect();
    const id = String(this.nextId++);
    const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params: { session_id: this.sessionId, turn_id: this.turnId, ...params } }), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Browser bridge ${method} timed out after ${timeoutMs} ms`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      socket.write(Buffer.concat([header, payload]));
    });
  }

  async request(method, params = {}, timeoutMs = 15_000) {
    try { return await this.#send(method, params, timeoutMs); }
    catch (error) {
      if (error?.message !== "Browser bridge socket closed" || !isIdempotentObu(method, params)) throw error;
      if (this.retryDelayMs > 0) await new Promise(resolve => setTimeout(resolve, this.retryDelayMs));
      return this.#send(method, params, timeoutMs);
    }
  }

  close() { this.socket?.end(); this.socket = null; }
}

export class SecretsEngine {
  constructor({ command = process.env.CUA_SECRETS_COMMAND || `${process.env.HOME}/.local/bin/agent-secrets`, args = ["engine"] } = {}) {
    this.command = command;
    this.args = args;
    this.child = null;
    this.nextId = 1;
    this.waiting = new Map();
  }

  #start() {
    if (this.child) return this.child;
    const child = spawn(this.command, this.args, { stdio: ["pipe", "pipe", "ignore"] });
    lineReader(child.stdout, reply => {
      const waiter = this.waiting.get(reply.id);
      if (!waiter) return;
      this.waiting.delete(reply.id);
      clearTimeout(waiter.timer);
      waiter.resolve(reply);
    });
    const fail = reason => {
      for (const waiter of this.waiting.values()) { clearTimeout(waiter.timer); waiter.resolve({ ok: false, refused: `agent-secrets unavailable: ${reason}` }); }
      this.waiting.clear();
      if (this.child === child) this.child = null;
    };
    child.on("error", error => fail(error.code ?? error.message));
    child.on("exit", code => fail(`exited ${code}`));
    return this.child = child;
  }

  ask(request, timeoutMs = 60_000) {
    const child = this.#start();
    const id = this.nextId++;
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.waiting.delete(id); resolve({ ok: false, refused: "agent-secrets timed out" }); }, timeoutMs);
      this.waiting.set(id, { resolve, timer });
      child.stdin.write(`${JSON.stringify({ id, ...request })}\n`);
    });
  }

  close() { this.child?.stdin.end(); this.child = null; }
}

const UNLOCKED_OCU_TOOLS = new Set(["list_apps", "window_list", "release_apps"]);

export function createRouter({ ocu, obu, host, appLocks = null, shield = createShield() }) {
  const attached = new Set();
  const router = {
    async request(method, params = {}, timeoutMs) {
      const colon = method.indexOf(":");
      const backend = method.slice(0, colon), name = method.slice(colon + 1);
      if (backend === "ocu") {
        if (name === "release_apps") {
          try { return await ocu.call(name, params, timeoutMs ?? 30_000); }
          finally { appLocks?.releaseAll(); }
        }
        if (appLocks && !UNLOCKED_OCU_TOOLS.has(name) && typeof params.app === "string" && params.app.trim()) {
          await appLocks.acquire(params.app, { timeoutMs: timeoutMs ?? 30_000 });
        }
        return shield.clean(method, params, await ocu.call(name, params, timeoutMs ?? 30_000));
      }
      if (backend === "host" && Object.hasOwn(host, name)) {
        if (appLocks && name === "fillAppCredential" && typeof params.app === "string" && params.app.trim()) {
          await appLocks.acquire(params.app, { timeoutMs: timeoutMs ?? 30_000 });
        }
        return host[name](params);
      }
      if (backend !== "obu") throw new Error(`Unknown backend request ${method}`);
      if (name === "detach") {
        attached.delete(params.tabId);
        if (host.holdsTab?.(params)) return { kept: "download capture" };
      }
      const result = await obu.request(name, params, timeoutMs ?? 15_000);
      if (name === "attach") attached.add(params.tabId);
      if (name === "finalizeTabs") attached.clear();
      return shield.clean(method, params, result);
    },
    detachAll: (send = router.request) => Promise.all([...attached].map(tabId => send("obu:detach", { tabId }, 5000).catch(() => {}))),
    endSession: () => Promise.resolve().then(() => ocu.endSession()).finally(() => appLocks?.releaseAll()),
  };
  return router;
}
