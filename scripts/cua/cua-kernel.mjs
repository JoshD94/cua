import { AsyncLocalStorage } from "node:async_hooks";
import repl from "node:repl";
import { PassThrough } from "node:stream";
import { formatWithOptions, inspect } from "node:util";
import vm from "node:vm";
import { parentPort } from "node:worker_threads";
import { createCua } from "./api.mjs";
import { API_DOCS } from "./cua-docs.mjs";
import { errorMeta, notFunctionHint, undefinedHint } from "./errors.mjs";
import { EACH, RETURN_SLOT, awaitHint, rewriteTopLevel } from "./rewrite.mjs";

const owner = new AsyncLocalStorage();
const pending = new Map();
let nextId = 1;
let active = null;

const INSPECT = { depth: 6, breakLength: 100 };
const NO_RETURN = Symbol("no return");
const format = value => typeof value === "string" ? value : inspect(value, INSPECT);

function message(error) {
  const text = typeof error?.message === "string" ? error.message : String(error);
  if (!/\n\s*\^/.test(text)) return text;
  const lines = text.split("\n").map(l => l.trimEnd()).filter(l => l.trim());
  const source = lines.find(l => !/^\s*\^+$/.test(l) && l !== lines.at(-1));
  return source ? `${lines.at(-1)} (at: ${source.trim().slice(0, 120)})` : lines.at(-1);
}

function rpc(method, params, timeoutMs = active?.timeoutMs) {
  if (owner.getStore()?.cancelled) return Promise.reject(Object.assign(new Error("this cua call already timed out"), { cuaSource: "timeout" }));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
    parentPort.postMessage({ type: "native", id, method, params, timeoutMs });
  });
}

function sniff(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  throw new Error("emitImage needs PNG, JPEG or WebP bytes");
}

function toImage(value) {
  if (typeof value === "string") {
    const match = /^data:(image\/[^;,]+);base64,(.*)$/s.exec(value);
    if (!match) throw new Error("emitImage accepts an image data URL or bytes");
    return { mimeType: match[1], data: match[2] };
  }
  const raw = value?.bytes ?? value;
  const bytes = Buffer.from(raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw);
  return { mimeType: value?.mimeType ?? sniff(bytes), data: bytes.toString("base64") };
}

function output() {
  const run = owner.getStore();
  if (!run || run !== active) throw new Error("output is only available while cua code runs");
  return run;
}

const fail = (run, error) => { if (run && run === active) run.reject(error); };

function owned(callback) {
  if (typeof callback !== "function") return callback;
  const run = owner.getStore();
  return function (...args) {
    try {
      const value = owner.run(run, () => Reflect.apply(callback, this, args));
      if (typeof value?.then === "function") value.then(undefined, error => fail(run, error));
      return value;
    } catch (error) { fail(run, error); }
  };
}

const budget = () => { const run = owner.getStore(); return run && run === active ? run.deadline - Date.now() : Infinity; };
const { api, flushDirty, beginCall, endCall } = createCua({ rpc, output, documentation: API_DOCS, budget });
const sink = new PassThrough();
sink.resume();
const server = repl.start({
  prompt: "", input: new PassThrough(), output: sink, terminal: false, useGlobal: false, ignoreUndefined: true,
  handleError: error => { fail(owner.getStore(), error); return "ignore"; },
});
server.on("error", () => {});
server._domain?.on("error", error => fail(owner.getStore(), error));
Object.assign(server.context, {
  setTimeout: (callback, ...rest) => setTimeout(owned(callback), ...rest),
  setInterval: (callback, ...rest) => setInterval(owned(callback), ...rest),
  setImmediate: (callback, ...rest) => setImmediate(owned(callback), ...rest),
  queueMicrotask: callback => queueMicrotask(owned(callback)),
});
const nodeRepl = Object.freeze({ write: (value, id) => output().write(value, id), emitImage: async value => output().emitImage(value) });
const print = (...args) => {
  const run = owner.getStore();
  if (run && run === active) run.write(formatWithOptions(INSPECT, ...args), "console");
};
const consoleShim = Object.freeze(Object.fromEntries(["log", "info", "warn", "error", "debug", "trace", "dir"].map(name => [name, print])));
Object.defineProperty(server.context, "nodeRepl", { value: nodeRepl });
Object.defineProperty(server.context, "cua", { value: api });
Object.defineProperty(server.context, "print", { value: print });
Object.defineProperty(server.context, "console", { value: consoleShim, writable: true, configurable: true });
Object.defineProperty(server.context, RETURN_SLOT, { value: NO_RETURN, writable: true });
async function eachIndexed(callback, thisArg) {
  for (let i = 0; i < this.length; i++) if (i in this) await Reflect.apply(callback, thisArg, [this[i], i, this]);
}
async function eachEntry(callback, thisArg) {
  for (const [key, value] of [...this.entries()]) await Reflect.apply(callback, thisArg, [value, key, this]);
}
const [contextArray, contextMap, contextSet] = vm.runInContext("[Object.getPrototypeOf([]), Map.prototype, Set.prototype]", server.context);
for (const [proto, fn] of [[Array.prototype, eachIndexed], [contextArray, eachIndexed], [Map.prototype, eachEntry], [contextMap, eachEntry], [Set.prototype, eachEntry], [contextSet, eachEntry]]) {
  if (!Object.hasOwn(proto, EACH)) Object.defineProperty(proto, EACH, { value: fn, configurable: true });
}

const CANCELLED = Symbol("cancelled");
const runs = new Map();

async function evaluate(run, code, content) {
  const source = rewriteTopLevel(code);
  try {
    let value;
    try {
      value = await new Promise((resolve, reject) => {
        run.reject = reject;
        owner.run(run, () => server.eval(source, server.context, "cua", (error, result) => error ? reject(error) : resolve(result)));
      });
    } catch (error) {
      if (server.context[RETURN_SLOT] === NO_RETURN || error !== server.context[RETURN_SLOT]) throw error;
      value = error;
    }
    if (typeof value?.then === "function") value = await owner.run(run, () => value);
    await owner.run(run, flushDirty);
    if (value !== undefined && !run.echoed.has(value)) content.push({ type: "text", text: format(value) });
    if (!content.length) content.push({ type: "text", text: "(no output)" });
    return { content, isError: false };
  } catch (error) {
    content.push({ type: "text", text: `Error: ${message(error)}`, _meta: errorMeta(error) });
    const hint = awaitHint(code, error) ?? undefinedHint(error) ?? notFunctionHint(error);
    if (hint) content.push({ type: "text", text: hint });
    return { content, isError: true };
  }
}

async function execute(code, timeoutMs, id) {
  const content = [];
  let cancel;
  const cancelled = new Promise(resolve => { cancel = () => resolve(CANCELLED); });
  const run = {
    timeoutMs,
    deadline: Date.now() + timeoutMs,
    echoed: new Set(),
    cancelled: false,
    cancel() { run.cancelled = true; cancel(); },
    write(value, id) {
      if (run.cancelled) return;
      const text = format(value);
      const last = content.at(-1);
      if (id === "console" && last?._meta?.id === "console") { last.text += `\n${text}`; return; }
      content.push({ type: "text", text, ...(id ? { _meta: { id } } : {}) });
    },
    async emitImage(value) { const image = toImage(await value); if (!run.cancelled) content.push({ type: "image", ...image }); },
  };
  active = run;
  runs.set(id, run);
  beginCall();
  server.context[RETURN_SLOT] = NO_RETURN;
  try {
    const outcome = await Promise.race([evaluate(run, code, content), cancelled]);
    if (outcome !== CANCELLED) return outcome;
    return { content: [...content, { type: "text", text: `Error: cua code timed out after ${timeoutMs} ms; its unfinished steps were stopped and your bindings are kept. Pass timeout_ms (max 300000) for longer work.`, _meta: { src: "timeout" } }], isError: true };
  } finally {
    runs.delete(id);
    await endCall().catch(() => {});
    server.context[RETURN_SLOT] = NO_RETURN;
    active = null;
  }
}

parentPort.on("message", async msg => {
  if (msg.type === "native") {
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.error) waiter.reject(Object.assign(new Error(msg.error), { cuaSource: waiter.method }));
    else waiter.resolve(msg.result);
    return;
  }
  if (msg.type === "cancel") return runs.get(msg.id)?.cancel();
  if (msg.type === "exec") {
    if (typeof msg.code !== "string" || !msg.code.trim()) return parentPort.postMessage({ type: "result", id: msg.id, result: { content: [{ type: "text", text: "Error: code is empty" }], isError: true } });
    parentPort.postMessage({ type: "result", id: msg.id, result: await execute(msg.code, msg.timeoutMs, msg.id) });
  }
});
