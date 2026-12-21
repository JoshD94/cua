#!/usr/bin/env node
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import net from "node:net";
import readline from "node:readline";
import { createCuaClient } from "./cua-client.mjs";
import { createTieredEngine, defaultPrimaryEngine } from "./engines.mjs";
import { addMemory, clearMemory, loadMemory, parseMemoryCommand } from "./memory.mjs";
import { runSkydive } from "./runner.mjs";
import { extractEarlyTarget } from "./schema.mjs";
import { createSteerController } from "./voice.mjs";

export const DEFAULT_SOCKET_PATH = process.env.SKYDIVE_DAEMON_SOCKET || "/tmp/skydive-daemon.sock";

export async function startSkydiveDaemon({
  socketPath = DEFAULT_SOCKET_PATH,
  primary = defaultPrimaryEngine(),
  escalate = primary === "gemini-live" ? "claude-haiku" : "claude-sonnet",
  idleResetMs = 20 * 60_000,
} = {}) {
  const { cua, close: closeCua } = createCuaClient();
  let currentPrimary = primary;
  let currentEscalate = escalate;
  let brain = createTieredEngine({ primary: currentPrimary, escalate: currentEscalate });
  let prewarmMs = await brain.prewarm().catch(() => 0);
  let lastUsedAt = Date.now();
  let runs = 0;
  let runsOnCurrentBrain = 0;
  let activeSteer = null;
  let activeRunDone = null;
  let speculative = null;
  let liveContext = [];
  let sessionInitialTabIds = null;

  function rotateBrainInBackground() {
    const old = brain;
    const fresh = createTieredEngine({ primary: currentPrimary, escalate: currentEscalate });
    brain = fresh;
    runsOnCurrentBrain = 0;
    old.close?.();
    void fresh.prewarm().then(ms => { prewarmMs = ms; }).catch(() => {});
  }

  const idleTimer = setInterval(() => {
    if (!activeSteer && Date.now() - lastUsedAt > idleResetMs && runsOnCurrentBrain > 0) {
      rotateBrainInBackground();
      lastUsedAt = Date.now();
    }
  }, 60_000);
  idleTimer.unref();

  async function handlePrewarmTarget(text) {
    const target = extractEarlyTarget(text);
    if (!target) return { ok: true, matched: false };
    if (speculative && speculative.kind === target.kind && speculative.value === target.value && Date.now() - speculative.at < 20_000) {
      return { ok: true, matched: true, cached: true, target };
    }
    const t0 = performance.now();
    try {
      const binding = target.kind === "url"
        ? await cua.useTab(target.value, { state: false })
        : await cua.getApp(target.value, { initialState: false });
      const state = await binding.getAXState({ full: true, emit: false });
      speculative = { ...target, binding, state, at: Date.now() };
      return { ok: true, matched: true, ms: Math.round(performance.now() - t0), target };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  async function handleRun(req, writeLine, { liveMode = false, requestFreshFrame = null, onSteer = null } = {}) {
    lastUsedAt = Date.now();
    if (activeSteer) {
      activeSteer.abort("superseded by new turn");
      if (activeRunDone) {
        await Promise.race([activeRunDone, new Promise(r => setTimeout(r, 250))]);
      }
    }
    runs++;
    runsOnCurrentBrain++;
    const steer = createSteerController();
    let releaseDone = null;
    const myDone = new Promise(r => { releaseDone = r; });
    activeSteer = steer;
    activeRunDone = myDone;
    onSteer?.(steer);
    let preTarget = null;
    let preState = null;
    if (speculative && Date.now() - speculative.at < 25_000) {
      const want = req.url ? { kind: "url", value: req.url } : (req.app ? { kind: "app", value: req.app } : extractEarlyTarget(req.goal));
      if (!want || (want.kind === speculative.kind && want.value === speculative.value)) {
        preTarget = speculative.binding;
        preState = speculative.state;
      }
      speculative = null;
    }
    const memCmd = parseMemoryCommand(req.goal);
    if (memCmd) {
      if (activeSteer === steer) { activeSteer = null; activeRunDone = null; }
      releaseDone?.();
      if (memCmd.op === "clear") {
        clearMemory();
        return { event: "result", result: { ok: true, status: "done", summary: "Cleared saved preferences", steps: 0, actionsExecuted: 0, totalMs: 1, firstActionMs: 1, costUsd: 0 } };
      }
      addMemory(memCmd.note);
      return { event: "result", result: { ok: true, status: "done", summary: `Remembered: ${memCmd.note}`, steps: 0, actionsExecuted: 0, totalMs: 1, firstActionMs: 1, costUsd: 0 } };
    }
    const screenImage = req.screenImage?.base64 ? req.screenImage : null;
    if (liveMode && !sessionInitialTabIds) {
      if (Array.isArray(req.braveTabs) && req.braveTabs.length) {
        sessionInitialTabIds = new Set(req.braveTabs.map(t => t.id));
      } else if (typeof cua.listTabs === "function") {
        const initTabs = await cua.listTabs({ emit: false }).catch(() => []);
        if (initTabs.length) sessionInitialTabIds = new Set(initTabs.map(t => t.id));
      }
    }
    try {
      const result = await runSkydive({
        cua,
        goal: req.goal,
        audioPath: req.audioPath ?? null,
        url: req.url ?? null,
        app: req.app ?? null,
        target: preTarget,
        preloadedState: preState,
        engine: brain,
        dryRun: Boolean(req.dryRun),
        allowDestructive: req.allowDestructive,
        allow: req.allow,
        keepDeliverable: Boolean(req.keepDeliverable),
        speak: Boolean(req.speak),
        sttProvider: req.sttProvider ?? "elevenlabs",
        frontmostApp: req.frontmostApp ?? null,
        screenImage,
        axSummary: typeof req.axSummary === "string" ? req.axSummary : "",
        braveTabs: Array.isArray(req.braveTabs) ? req.braveTabs : null,
        memoryNotes: loadMemory(),
        liveContext: liveMode ? liveContext : [],
        liveMode,
        requestFreshFrame: liveMode ? requestFreshFrame : null,
        sessionInitialTabIds: liveMode ? sessionInitialTabIds : null,
        maxSteps: req.maxSteps ?? (liveMode ? 12 : 10),
        maxMs: req.maxMs ?? (liveMode ? 35_000 : 35_000),
        finalizeOnExit: liveMode ? Boolean(req.url || req.app || preTarget) : true,
        steerController: steer,
        onStep: step => writeLine({ event: "step", step }),
        onOverlay: action => writeLine({ event: "overlay", action }),
      });
      if (liveMode && req.goal && result.status !== "aborted") {
        liveContext.push({ user: String(req.goal).slice(0, 120), summary: String(result.summary || result.status).slice(0, 120) });
        if (liveContext.length > 6) liveContext = liveContext.slice(-6);
      }
      return { event: "result", result };
    } finally {
      if (activeSteer === steer) {
        activeSteer = null;
        activeRunDone = null;
      }
      releaseDone?.();
      lastUsedAt = Date.now();
      if (currentPrimary !== "gemini-live" && runsOnCurrentBrain >= 4) {
        setImmediate(() => { if (!activeSteer) rotateBrainInBackground(); });
      }
    }
  }

  if (existsSync(socketPath)) {
    try { unlinkSync(socketPath); } catch {}
  }

  const server = net.createServer(conn => {
    const writeLine = obj => { try { conn.write(`${JSON.stringify(obj)}\n`); } catch {} };
    let pendingFrame = null;
    let connSteer = null;
    conn.on("close", () => {
      if (pendingFrame) { const fn = pendingFrame; pendingFrame = null; fn(null); }
      if (connSteer && !connSteer.aborted) connSteer.abort("client disconnected");
    });
    const requestFreshFrame = (delayMs = 260) => new Promise(resolve => {
      const timer = setTimeout(() => {
        if (pendingFrame) { pendingFrame = null; resolve(null); }
      }, 4500);
      pendingFrame = data => { clearTimeout(timer); pendingFrame = null; resolve(data); };
      writeLine({ event: "need_frame", delayMs });
    });
    const rl = readline.createInterface({ input: conn });
    rl.on("line", async line => {
      if (!line.trim()) return;
      let req;
      try { req = JSON.parse(line); } catch { return writeLine({ ok: false, error: "invalid JSON" }); }
      if (req.op === "frame") {
        pendingFrame?.({
          frontmostApp: req.frontmostApp ?? null,
          screenImage: req.screenImage ?? null,
          axSummary: typeof req.axSummary === "string" ? req.axSummary : "",
          braveTabs: Array.isArray(req.braveTabs) ? req.braveTabs : null,
        });
        return;
      }
      if (req.op === "status") {
        return writeLine({ ok: true, primary: currentPrimary, engine: brain.name, prewarmMs, runs, busy: Boolean(activeSteer), hasSpeculative: Boolean(speculative) });
      }
      if (req.op === "set_engine") {
        const nextPrimary = String(req.primary ?? "").trim();
        if (!nextPrimary) return writeLine({ ok: false, error: "missing primary engine" });
        const nextEscalate = req.escalate ?? (nextPrimary === "gemini-live" ? "claude-haiku" : "claude-sonnet");
        const old = brain;
        try {
          const fresh = createTieredEngine({ primary: nextPrimary, escalate: nextEscalate });
          currentPrimary = nextPrimary;
          currentEscalate = nextEscalate;
          brain = fresh;
          runsOnCurrentBrain = 0;
          old.close?.();
          prewarmMs = await fresh.prewarm().catch(() => 0);
          return writeLine({ ok: true, primary: currentPrimary, engine: brain.name, prewarmMs });
        } catch (error) {
          return writeLine({ ok: false, error: String(error?.message ?? error) });
        }
      }
      if (req.op === "abort") {
        if (activeSteer) activeSteer.abort(req.reason || "aborted by client");
        await cua.finalize().catch(() => {});
        return writeLine({ ok: true, aborted: true });
      }
      if (req.op === "steer") {
        if (activeSteer) activeSteer.steer(req.text);
        return writeLine({ ok: true, steered: Boolean(activeSteer) });
      }
      if (req.op === "prewarm_target") {
        return writeLine(await handlePrewarmTarget(req.text));
      }
      if (req.op === "live_end") {
        liveContext = [];
        speculative = null;
        sessionInitialTabIds = null;
        if (activeSteer) activeSteer.abort("live session ended");
        await cua.finalize().catch(() => {});
        if (currentPrimary !== "gemini-live" && runsOnCurrentBrain > 0) setImmediate(() => { if (!activeSteer) rotateBrainInBackground(); });
        return writeLine({ ok: true, ended: true });
      }
      if (req.op === "live_turn") {
        try {
          writeLine(await handleRun(req, writeLine, {
            liveMode: true,
            requestFreshFrame: req.supportsFrames ? requestFreshFrame : null,
            onSteer: s => { connSteer = s; },
          }));
        } catch (error) {
          process.stderr.write(`skydive live_turn error: ${String(error?.message ?? error)}\n`);
          writeLine({ event: "result", result: { ok: false, status: "error", summary: String(error?.message ?? error) } });
        } finally {
          connSteer = null;
        }
        return;
      }
      if (req.op === "run") {
        try {
          writeLine(await handleRun(req, writeLine, { liveMode: false, onSteer: s => { connSteer = s; } }));
        } catch (error) {
          process.stderr.write(`skydive run error: ${String(error?.message ?? error)}\n`);
          writeLine({ event: "result", result: { ok: false, status: "error", summary: String(error?.message ?? error) } });
        } finally {
          connSteer = null;
        }
        return;
      }
      writeLine({ ok: false, error: `unknown op ${req.op}` });
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      try { chmodSync(socketPath, 0o600); } catch {}
      resolve();
    });
  });

  async function stop() {
    clearInterval(idleTimer);
    server.close();
    try { unlinkSync(socketPath); } catch {}
    brain.close?.();
    await closeCua();
  }

  return { server, socketPath, prewarmMs, stop };
}

export function sendDaemonRequest(req, { socketPath = DEFAULT_SOCKET_PATH, timeoutMs = 45_000, onEvent = null } = {}) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socketPath);
    const timer = setTimeout(() => { conn.destroy(); reject(new Error("skydive daemon timed out")); }, timeoutMs);
    conn.once("error", err => { clearTimeout(timer); reject(err); });
    conn.once("connect", () => { conn.write(`${JSON.stringify(req)}\n`); });
    readline.createInterface({ input: conn }).on("line", line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.event === "step" || msg.event === "overlay") { onEvent?.(msg); return; }
      clearTimeout(timer);
      conn.end();
      resolve(msg.event === "result" ? msg.result : msg);
    });
  });
}
