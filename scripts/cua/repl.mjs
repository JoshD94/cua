import { Worker } from "node:worker_threads";

export const errorResult = message => ({ content: [{ type: "text", text: `Error: ${message}` }], isError: true });

export class ReplHost {
  constructor({ native, kernelUrl = new URL("./cua-kernel.mjs", import.meta.url), cancelGraceMs = 1500 }) {
    this.native = native;
    this.kernelUrl = kernelUrl;
    this.worker = null;
    this.pending = new Map();
    this.nextId = 1;
    this.queue = Promise.resolve();
    this.cancelGraceMs = cancelGraceMs;
  }

  #start() {
    const worker = new Worker(this.kernelUrl);
    worker.on("message", message => void this.#onMessage(worker, message));
    worker.on("error", error => this.#drop(worker, error?.message ?? String(error)));
    worker.on("exit", code => this.#drop(worker, `JavaScript kernel exited with code ${code}`));
    return this.worker = worker;
  }

  async #onMessage(worker, message) {
    if (worker !== this.worker) return;
    if (message.type === "result") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      pending.resolve(message.result);
      return;
    }
    let reply;
    try { reply = { result: await this.native.request(message.method, message.params, message.timeoutMs) }; }
    catch (error) { reply = { error: error?.message ?? String(error) }; }
    if (worker === this.worker) worker.postMessage({ type: "native", id: message.id, ...reply });
  }

  #drop(worker, message) {
    if (worker !== this.worker) return;
    this.worker = null;
    const ended = this.native.endSession();
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.resolve(errorResult(message)); }
    this.pending.clear();
    return Promise.all([worker.terminate(), ended]);
  }

  run(code, timeoutMs) {
    const run = this.queue.then(() => new Promise(resolve => {
      const worker = this.worker ?? this.#start();
      const id = this.nextId++;
      const pending = { resolve };
      const hardStop = () => this.#drop(worker, `cua code timed out after ${timeoutMs} ms and kept the CPU busy; session reset (bindings lost)`);
      pending.timer = setTimeout(() => {
        worker.postMessage({ type: "cancel", id });
        pending.timer = setTimeout(hardStop, this.cancelGraceMs);
      }, timeoutMs);
      this.pending.set(id, pending);
      worker.postMessage({ type: "exec", id, code, timeoutMs });
    })).then(async result => {
      await this.native.detachAll?.().catch(() => {});
      return result;
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async reset() { if (this.worker) await this.#drop(this.worker, "cua session reset"); }
  close() { return this.reset(); }
}
