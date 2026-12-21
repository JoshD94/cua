import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { SYSTEM_PROMPT, extractJsonDecision, normalizeOverlayAction, parseNdjsonActionLine } from "./schema.mjs";

const GEMINI_KEY_PATH = path.join(process.env.CUA_SECRETS_DIR || path.join(os.homedir(), ".config/cua/secrets"), "gemini-api-key");
const GEMINI_LIVE_WS_BASE = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const GEMINI_LIVE_MODELS = {
  "gemini-live": { model: "models/gemini-4-live", mediaResolution: "MEDIA_RESOLUTION_MEDIUM", label: "Gemini 4 Live (WebSocket)" },
  "gemini-live-fast": { model: "models/gemini-4-live", mediaResolution: "MEDIA_RESOLUTION_LOW", label: "Gemini 4 Live Low-Res" },
  "gemini-live-hd": { model: "models/gemini-4-live", mediaResolution: "MEDIA_RESOLUTION_HIGH", label: "Gemini 4 Live High-Res" },
};

const CLAUDE_MODELS = {
  "claude-haiku": { model: "haiku", effort: "low", label: "Claude Haiku 5.5" },
  "claude-sonnet": { model: "sonnet", effort: "low", label: "Claude Sonnet 5.5" },
  "claude-opus": { model: "opus", effort: "low", label: "Claude Opus 5.5" },
};

const AGY_MODELS = {
  "agy-hydrogen": { model: "gemini-4-hydrogen-low", label: "Antigravity Gemini 4 Hydrogen" },
  "agy-carbon": { model: "gemini-4-carbon-low", label: "Antigravity Gemini 4 Carbon" },
  "agy-neon": { model: "gemini-4-neon-low", label: "Antigravity Gemini 4 Neon" },
};

export function resolveGeminiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY.trim();
  if (existsSync(GEMINI_KEY_PATH)) return readFileSync(GEMINI_KEY_PATH, "utf8").trim();
  return null;
}

export function hasGeminiApiKey() {
  return Boolean(resolveGeminiKey());
}

export function defaultPrimaryEngine() {
  return "claude-haiku";
}

function skydiveLiveTools() {
  return [{
    functionDeclarations: [
      {
        name: "focus_app",
        description: "Switch visibly to a macOS app or Finder/Desktop (zero confirmation needed).",
        parameters: { type: "OBJECT", properties: { app: { type: "STRING" } }, required: ["app"] },
      },
      {
        name: "activate_tab",
        description: "Switch to a Brave browser tab by 1-based index from Open tabs list (ONLY when Open tabs list is shown; never call when Target is already a tab).",
        parameters: { type: "OBJECT", properties: { index: { type: "INTEGER" }, query: { type: "STRING" } } },
      },
      {
        name: "close_tabs",
        description: "Close one or more Brave browser tabs atomically by 1-based indices.",
        parameters: { type: "OBJECT", properties: { indices: { type: "ARRAY", items: { type: "INTEGER" } } }, required: ["indices"] },
      },
      {
        name: "open_url_front",
        description: "Open a URL visibly in Brave Browser.",
        parameters: { type: "OBJECT", properties: { url: { type: "STRING" } }, required: ["url"] },
      },
      {
        name: "click_screen",
        description: "Click a point on screen in 0..1000 normalized coordinates (0,0 top-left, 1000,1000 bottom-right).",
        parameters: {
          type: "OBJECT",
          properties: {
            x: { type: "INTEGER" },
            y: { type: "INTEGER" },
            count: { type: "INTEGER" },
            button: { type: "STRING" },
          },
          required: ["x", "y"],
        },
      },
      {
        name: "drag_screen",
        description: "Drag from (x,y) to (x2,y2) in 0..1000 normalized screen coordinates.",
        parameters: {
          type: "OBJECT",
          properties: {
            x: { type: "INTEGER" },
            y: { type: "INTEGER" },
            x2: { type: "INTEGER" },
            y2: { type: "INTEGER" },
          },
          required: ["x", "y", "x2", "y2"],
        },
      },
      {
        name: "scroll_screen",
        description: "Scroll visibly on screen. Default direction is down to read further down a feed/page.",
        parameters: {
          type: "OBJECT",
          properties: {
            direction: { type: "STRING", description: "down, up, left, or right" },
            amount: { type: "INTEGER", description: "Lines to scroll (default 16)" },
            x: { type: "INTEGER" },
            y: { type: "INTEGER" },
          },
          required: ["direction"],
        },
      },
      {
        name: "press_key_screen",
        description: "Press one or more keys/shortcuts in order (e.g. keys:['cmd+n'] or burst keys:['up','left','up','right']).",
        parameters: {
          type: "OBJECT",
          properties: {
            keys: { type: "ARRAY", items: { type: "STRING" }, description: "Ordered list of keys/shortcuts to press" },
            key: { type: "STRING" },
          },
          required: ["keys"],
        },
      },
      {
        name: "write_screen",
        description: "Type text directly into the focused editor, email draft, or note without sending.",
        parameters: { type: "OBJECT", properties: { text: { type: "STRING" }, done: { type: "BOOLEAN" } }, required: ["text"] },
      },
      {
        name: "draw",
        description: "Draw an annotation overlay in 0..1000 normalized coords: circle, box, arrow, point, or freehand path. Include bubble text if explaining.",
        parameters: {
          type: "OBJECT",
          properties: {
            shape: { type: "STRING", description: "circle, box, arrow, point, or path" },
            x: { type: "INTEGER" },
            y: { type: "INTEGER" },
            r: { type: "INTEGER" },
            w: { type: "INTEGER" },
            h: { type: "INTEGER" },
            x2: { type: "INTEGER" },
            y2: { type: "INTEGER" },
            points: {
              type: "ARRAY",
              items: { type: "ARRAY", items: { type: "INTEGER" } },
              description: "Array of [x,y] pairs in 0..1000 for shape path",
            },
            label: { type: "STRING" },
            bubble: { type: "STRING", description: "Optional short 1-2 sentence explanation bubble to show alongside the drawing" },
            done: { type: "BOOLEAN", description: "Set true if this drawing completes the user goal" },
            color: { type: "STRING", description: "coral, amber, cyan, or green" },
          },
          required: ["shape"],
        },
      },
      {
        name: "bubble",
        description: "Show ONE concise top-center answer bubble (1-2 short sentences). Omit when action is visually obvious.",
        parameters: { type: "OBJECT", properties: { text: { type: "STRING" } }, required: ["text"] },
      },
      {
        name: "clear_overlay",
        description: "Clear existing screen drawings and highlights.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "dom_batch",
        description: "Execute multiple numbered DOM form actions (fill_el, click_el, select_el, check_el) together in ONE call.",
        parameters: {
          type: "OBJECT",
          properties: {
            steps: {
              type: "ARRAY",
              items: {
                type: "OBJECT",
                properties: {
                  op: { type: "STRING", description: "fill_el, click_el, select_el, or check_el" },
                  el: { type: "INTEGER" },
                  text: { type: "STRING" },
                  value: { type: "STRING" },
                  checked: { type: "BOOLEAN" },
                },
                required: ["op", "el"],
              },
            },
            done: { type: "BOOLEAN" },
            summary: { type: "STRING" },
          },
          required: ["steps"],
        },
      },
      {
        name: "click_el",
        description: "Click a single numbered DOM element index in background/tab mode.",
        parameters: { type: "OBJECT", properties: { el: { type: "INTEGER" } }, required: ["el"] },
      },
      {
        name: "confirm",
        description: "Pause for user approval ONLY before truly irreversible actions: paying/purchasing/checkout/submitting an order, deleting account data, or sending an email/message.",
        parameters: { type: "OBJECT", properties: { reason: { type: "STRING" } }, required: ["reason"] },
      },
      {
        name: "done",
        description: "Mark the current goal complete. Emit alongside single-step actions when done; OMIT on intermediate steps of multi-step goals so you receive a fresh post-action screenshot.",
        parameters: { type: "OBJECT", properties: { summary: { type: "STRING" } }, required: ["summary"] },
      },
    ],
  }];
}

const LIVE_SYSTEM_INSTRUCTION = [
  "You are Live Skydive, an ultra-fast macOS voice+vision computer-use assistant acting visibly right in front of the user.",
  "Never speak audio responses; immediately emit structured tool calls.",
  "ALL coordinates (x, y, x2, y2, w, h, r, points) are normalized 0..1000 where (0,0)=top-left and (1000,1000)=bottom-right.",
  "Rules:",
  "1. Act immediately with visible control. NEVER refuse or ask confirm to switch apps/desktop, open/switch/close requested tabs, scroll, click normal controls, drag sliders, type drafts, draw, or answer questions.",
  "2. ONLY call confirm(reason) before truly irreversible high-stakes actions: paying/purchasing/checkout/submitting orders, permanently deleting account data, or sending an email/message to someone.",
  "3. Single-step goals: When asked to BOTH draw/circle AND explain in a bubble, pass the explanation in draw(..., bubble: \"...\", done: true) in ONE call! For multi-key bursts (e.g. 2048 moves), pass ALL keys in press_key_screen(keys: [\"up\",\"left\",\"up\",\"right\"]).",
  "4. Multi-step goals (scrolling to find a post/comment, opening Notes then writing a haiku): emit ONLY the step action (scroll_screen or focus_app) so you receive a fresh post-action screenshot; on the verified step emit draw(..., done: true) or write_screen(..., done: true).",
  "5. Default scroll direction is down (amount 16) to read feeds like X (x.com) or Gmail. When finding a post/comment, scroll down until it is visibly near vertical center (y 280..680), verify on the fresh screenshot, then call draw(..., done: true).",
  "6. Use close_tabs(indices) to close tabs atomically (use Newly opened tabs list when asked to close recently opened tabs). In Notes/editors with no blank note open, call focus_app(Notes) -> press_key_screen(keys:[\"cmd+n\"]) -> write_screen(text:..., done:true).",
  "7. DOM forms: When Target already lists numbered DOM elements (0 textbox ..., 5 radio ..., 6 checkbox ...), NEVER call activate_tab — immediately call dom_batch(steps: [...], done: true) with ALL required fill_el/click_el/select_el/check_el steps in ONE call!",
].join(" ");

export class GeminiLiveEngine {
  constructor({ engineName = "gemini-live", model, mediaResolution, timeoutMs = 12_000, WebSocketImpl = globalThis.WebSocket } = {}) {
    const preset = GEMINI_LIVE_MODELS[engineName] ?? GEMINI_LIVE_MODELS["gemini-live"];
    this.name = engineName;
    this.label = preset.label;
    this.model = model ?? preset.model;
    this.mediaResolution = mediaResolution ?? preset.mediaResolution;
    this.timeoutMs = timeoutMs;
    this.WebSocketImpl = WebSocketImpl;
    this.standby = null;
    this.standbyPromise = null;
    this.active = null;
    this.calls = 0;
  }

  #openSession() {
    const apiKey = resolveGeminiKey();
    if (!apiKey) return Promise.reject(new Error(`missing Gemini API key at ${GEMINI_KEY_PATH}`));
    const url = `${GEMINI_LIVE_WS_BASE}?key=${encodeURIComponent(apiKey)}`;
    return new Promise((resolve, reject) => {
      const ws = new this.WebSocketImpl(url);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch {}
        reject(new Error(`${this.name} setup timed out`));
      }, this.timeoutMs);

      const session = { ws, pendingCalls: null, listener: null, closed: false };
      ws.onopen = () => {
        ws.send(JSON.stringify({
          setup: {
            model: this.model,
            systemInstruction: { parts: [{ text: LIVE_SYSTEM_INSTRUCTION }] },
            generationConfig: {
              responseModalities: ["AUDIO"],
              mediaResolution: this.mediaResolution,
              thinkingConfig: { thinkingLevel: "MINIMAL" },
            },
            tools: skydiveLiveTools(),
          },
        }));
      };
      ws.onmessage = async ev => {
        let msg;
        try {
          const raw = typeof ev.data === "string" ? ev.data : await ev.data.text();
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (msg.setupComplete && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(session);
          return;
        }
        session.listener?.(msg);
      };
      ws.onerror = err => {
        session.closed = true;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`${this.name} WebSocket error: ${err?.message ?? "connection failed"}`));
        } else {
          session.listener?.({ __error: new Error(`${this.name} WebSocket error`) });
        }
      };
      ws.onclose = ev => {
        session.closed = true;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`${this.name} WebSocket closed (${ev?.code ?? "?"})`));
        } else {
          session.listener?.({ __error: new Error(`${this.name} WebSocket closed (${ev?.code ?? "?"})`) });
        }
      };
    });
  }

  #ensureStandby() {
    if (this.standby && !this.standby.closed) return Promise.resolve(this.standby);
    if (!this.standbyPromise) {
      this.standbyPromise = this.#openSession()
        .then(s => {
          this.standby = s;
          this.standbyPromise = null;
          return s;
        })
        .catch(err => {
          this.standbyPromise = null;
          throw err;
        });
    }
    return this.standbyPromise;
  }

  async prewarm() {
    if (this.standby && !this.standby.closed) return 0;
    const t0 = performance.now();
    await this.#ensureStandby();
    return Math.round(performance.now() - t0);
  }

  async #acquireSession() {
    if (this.active && !this.active.closed) return this.active;
    const session = await this.#ensureStandby();
    if (this.standby === session) this.standby = null;
    this.active = session;
    void this.#ensureStandby().catch(() => {});
    return session;
  }

  endTurn() {
    if (this.active) {
      const old = this.active;
      this.active = null;
      old.listener = null;
      try { old.ws.close(); } catch {}
    }
    void this.#ensureStandby().catch(() => {});
  }

  async decide(prompt, { image = null, onAction = null, signal = null } = {}) {
    if (signal?.aborted) {
      const err = new Error(String(signal.reason || "aborted"));
      err.name = "AbortError";
      throw err;
    }
    const t0 = performance.now();
    if (this.active?.listener) this.endTurn();
    const session = await this.#acquireSession();
    if (signal?.aborted) {
      this.endTurn();
      const err = new Error(String(signal.reason || "aborted"));
      err.name = "AbortError";
      throw err;
    }
    this.calls++;
    const imgPart = image?.base64
      ? { inlineData: { mimeType: image.mimeType || "image/jpeg", data: image.base64 } }
      : null;

    const rawCalls = await new Promise((resolve, reject) => {
      let finished = false;
      const cleanup = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (session.listener === onMsg) session.listener = null;
      };
      const onAbort = () => {
        if (finished) return;
        finished = true;
        cleanup();
        this.endTurn();
        const err = new Error(String(signal?.reason || "aborted"));
        err.name = "AbortError";
        reject(err);
      };
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        cleanup();
        this.endTurn();
        reject(new Error(`${this.name} timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);

      const onMsg = msg => {
        if (finished) return;
        if (msg.__error) {
          finished = true;
          cleanup();
          reject(msg.__error);
          return;
        }
        if (msg.toolCall?.functionCalls?.length) {
          finished = true;
          cleanup();
          resolve(msg.toolCall.functionCalls);
          return;
        }
        if (msg.serverContent?.turnComplete) {
          finished = true;
          cleanup();
          resolve([]);
        }
      };
      session.listener = onMsg;
      if (signal) signal.addEventListener("abort", onAbort, { once: true });

      if (session.pendingCalls?.length) {
        const responses = session.pendingCalls.map((c, idx) => {
          const entry = {
            id: c.id,
            name: c.name,
            response: idx === session.pendingCalls.length - 1
              ? { ok: true, nextObservation: prompt }
              : { ok: true },
          };
          if (idx === session.pendingCalls.length - 1 && imgPart) {
            entry.parts = [imgPart];
          }
          return entry;
        });
        session.pendingCalls = null;
        session.ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }));
      } else {
        const parts = imgPart ? [imgPart, { text: prompt }] : [{ text: prompt }];
        session.ws.send(JSON.stringify({
          clientContent: { turns: [{ role: "user", parts }], turnComplete: true },
        }));
      }
    });

    const ms = Math.round(performance.now() - t0);
    session.pendingCalls = rawCalls.length ? rawCalls : null;

    if (!rawCalls.length) {
      this.endTurn();
      return { engine: this.name, ms, firstActionMs: ms, raw: "", decision: null, costUsd: 0, usage: null };
    }

    const actions = [];
    const pushAct = raw => {
      const act = normalizeOverlayAction(raw);
      actions.push(act);
      try { onAction?.(act, ms); } catch {}
    };
    for (const fc of rawCalls) {
      const args = fc.args ?? {};
      if (fc.name === "dom_batch" && Array.isArray(args.steps)) {
        for (const s of args.steps) {
          if (s && typeof s === "object" && typeof s.op === "string") pushAct(s);
        }
        if (args.done !== false) {
          pushAct({ op: "done", summary: String(args.summary || "Completed form batch") });
        }
        continue;
      }
      if (fc.name === "draw") {
        const { bubble: bubbleText, done: isDone, ...drawArgs } = args;
        pushAct({ op: "draw", ...drawArgs });
        if (typeof bubbleText === "string" && bubbleText.trim()) {
          pushAct({ op: "bubble", text: bubbleText.trim() });
        }
        if (isDone) pushAct({ op: "done", summary: bubbleText || drawArgs.label || "Drawn" });
        continue;
      }
      if (fc.name === "write_screen") {
        const { done: isDone, ...writeArgs } = args;
        pushAct({ op: "write_screen", ...writeArgs });
        if (isDone) pushAct({ op: "done", summary: "Typed text" });
        continue;
      }
      pushAct({ op: fc.name, ...args });
    }
    return {
      engine: this.name,
      ms,
      firstActionMs: ms,
      raw: JSON.stringify(actions),
      decision: { actions, c: 0.94 },
      costUsd: 0,
      usage: null,
    };
  }

  close() {
    if (this.active) {
      try { this.active.ws.close(); } catch {}
      this.active = null;
    }
    if (this.standby) {
      try { this.standby.ws.close(); } catch {}
      this.standby = null;
    }
    this.standbyPromise = null;
  }
}

export function resolveClaudeCommand() {
  const home = os.homedir();
  if (process.env.CUA_CLAUDE_BIN) return { command: process.env.CUA_CLAUDE_BIN, prefixArgs: [] };
  const localClaude = path.join(home, ".local/bin/claude");
  if (existsSync(localClaude)) return { command: localClaude, prefixArgs: [] };
  return { command: "claude", prefixArgs: [] };
}

export function resolveAntigravityBin() {
  const home = os.homedir();
  const archDir = process.platform === "darwin" ? "darwin-arm64" : "linux-x64";
  const versionsDir = path.join(home, ".t3/tools/antigravity-acp", archDir, "versions");
  if (existsSync(versionsDir)) {
    const entries = readdirSync(versionsDir)
      .map(v => ({ full: path.join(versionsDir, v, "antigravity"), m: statSync(path.join(versionsDir, v)).mtimeMs }))
      .filter(e => existsSync(e.full))
      .sort((a, b) => b.m - a.m);
    if (entries.length) return entries[0].full;
  }
  return "antigravity";
}

export class ClaudeStreamEngine {
  constructor({ engineName = "claude-haiku", model, effort, systemPrompt = SYSTEM_PROMPT, timeoutMs = 25_000, cwd = os.tmpdir() } = {}) {
    const preset = CLAUDE_MODELS[engineName] ?? CLAUDE_MODELS["claude-haiku"];
    this.name = engineName;
    this.label = preset.label;
    this.model = model ?? preset.model;
    this.effort = effort ?? preset.effort;
    this.systemPrompt = systemPrompt;
    this.timeoutMs = timeoutMs;
    this.cwd = cwd;
    this.proc = null;
    this.pending = null;
    this.stderr = "";
    this.calls = 0;
    this.warmed = false;
  }

  #ensureStarted() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return;
    const { command, prefixArgs } = resolveClaudeCommand();
    const args = [
      ...prefixArgs,
      "-p",
      "--model", this.model,
      "--effort", this.effort,
      "--tools", "",
      "--strict-mcp-config",
      "--mcp-config", '{"mcpServers":{}}',
      "--disable-slash-commands",
      "--no-session-persistence",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--include-partial-messages",
      "--verbose",
      "--system-prompt", this.systemPrompt,
    ];
    this.stderr = "";
    this.proc = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], cwd: this.cwd });
    this.proc.stderr.on("data", chunk => { this.stderr = (this.stderr + chunk.toString()).slice(-2000); });
    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on("line", line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.type === "stream_event" && this.pending && msg.event?.type === "content_block_delta" && msg.event.delta?.type === "text_delta") {
        const delta = String(msg.event.delta.text ?? "");
        if (delta) {
          this.pending.lineBuf += delta;
          let nl = this.pending.lineBuf.indexOf("\n");
          while (nl !== -1) {
            const candidate = this.pending.lineBuf.slice(0, nl);
            this.pending.lineBuf = this.pending.lineBuf.slice(nl + 1);
            const act = parseNdjsonActionLine(candidate);
            if (act) {
              if (this.pending.firstActionMs === null) {
                this.pending.firstActionMs = Math.round(performance.now() - this.pending.startedAt);
              }
              try { this.pending.onAction?.(act, this.pending.firstActionMs); } catch {}
            }
            nl = this.pending.lineBuf.indexOf("\n");
          }
        }
      }
      if (msg.type === "result" && this.pending) {
        const { resolve, timer, lineBuf, onAction, startedAt } = this.pending;
        let firstActionMs = this.pending.firstActionMs;
        if (lineBuf.trim()) {
          const act = parseNdjsonActionLine(lineBuf);
          if (act) {
            if (firstActionMs === null) firstActionMs = Math.round(performance.now() - startedAt);
            try { onAction?.(act, firstActionMs); } catch {}
          }
        }
        this.pending = null;
        clearTimeout(timer);
        resolve({ msg, firstActionMs });
      }
    });
    this.proc.on("exit", code => {
      if (this.pending) {
        const { reject, timer } = this.pending;
        this.pending = null;
        clearTimeout(timer);
        reject(new Error(`Claude engine exited (${code}): ${this.stderr.trim()}`));
      }
      this.proc = null;
      this.warmed = false;
    });
  }

  async prewarm() {
    if (this.warmed && this.proc && !this.proc.killed && this.proc.exitCode === null) return 0;
    this.#ensureStarted();
    const t0 = performance.now();
    await this.decide('Goal: warmup\nState:\n0 button "OK"').catch(() => null);
    this.warmed = Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null);
    return Math.round(performance.now() - t0);
  }

  async decide(prompt, { image = null, onAction = null, signal = null } = {}) {
    if (signal?.aborted) {
      const err = new Error(String(signal.reason || "aborted"));
      err.name = "AbortError";
      throw err;
    }
    if (this.pending) this.close();
    this.#ensureStarted();
    this.calls++;
    const t0 = performance.now();
    const content = image?.base64
      ? [
          { type: "image", source: { type: "base64", media_type: image.mimeType || "image/jpeg", data: image.base64 } },
          { type: "text", text: prompt },
        ]
      : prompt;
    const { msg, firstActionMs } = await new Promise((resolve, reject) => {
      let finished = false;
      const onAbort = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.pending = null;
        this.close();
        const err = new Error(String(signal?.reason || "aborted"));
        err.name = "AbortError";
        reject(err);
      };
      const doneResolve = val => {
        if (finished) return;
        finished = true;
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve(val);
      };
      const doneReject = err => {
        if (finished) return;
        finished = true;
        if (signal) signal.removeEventListener("abort", onAbort);
        reject(err);
      };
      const timer = setTimeout(() => {
        this.pending = null;
        this.close();
        doneReject(new Error(`${this.name} timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      this.pending = { resolve: doneResolve, reject: doneReject, timer, lineBuf: "", onAction, startedAt: t0, firstActionMs: null };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      this.proc.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`);
    });
    const ms = Math.round(performance.now() - t0);
    const raw = String(msg?.result ?? "");
    const decision = extractJsonDecision(raw);
    return {
      engine: this.name,
      ms,
      firstActionMs: firstActionMs ?? ms,
      raw,
      decision,
      costUsd: 0,
      usage: msg?.usage ?? null,
    };
  }

  close() {
    if (!this.proc) return;
    try { this.proc.stdin.end(); } catch {}
    try { this.proc.kill("SIGTERM"); } catch {}
    this.proc = null;
    this.warmed = false;
  }
}

export class AntigravityStreamEngine {
  constructor({ engineName = "agy-hydrogen", model, systemPrompt = SYSTEM_PROMPT, timeoutMs = 25_000, cwd = os.tmpdir() } = {}) {
    const preset = AGY_MODELS[engineName] ?? AGY_MODELS["agy-hydrogen"];
    this.name = engineName;
    this.label = preset.label;
    this.model = model ?? preset.model;
    this.systemPrompt = systemPrompt;
    this.timeoutMs = timeoutMs;
    this.cwd = cwd;
    this.proc = null;
    this.pending = null;
    this.stderr = "";
    this.calls = 0;
    this.warmed = false;
  }

  #ensureStarted() {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return;
    const bin = resolveAntigravityBin();
    this.stderr = "";
    this.proc = spawn(bin, [
      "--model", this.model,
      "--disable-slash-commands",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "-p", "",
    ], { stdio: ["pipe", "pipe", "pipe"], cwd: this.cwd });
    this.proc.stderr.on("data", chunk => { this.stderr = (this.stderr + chunk.toString()).slice(-2000); });
    const rl = readline.createInterface({ input: this.proc.stdout });
    rl.on("line", line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.event === "result" && this.pending) {
        const { resolve, timer } = this.pending;
        this.pending = null;
        clearTimeout(timer);
        resolve(msg.result);
      }
    });
    this.proc.on("exit", code => {
      if (this.pending) {
        const { reject, timer } = this.pending;
        this.pending = null;
        clearTimeout(timer);
        reject(new Error(`Antigravity engine exited (${code}): ${this.stderr.trim()}`));
      }
      this.proc = null;
      this.warmed = false;
    });
  }

  async prewarm() {
    if (this.warmed && this.proc && !this.proc.killed && this.proc.exitCode === null) return 0;
    this.#ensureStarted();
    const t0 = performance.now();
    await this.decide('Goal: warmup\nState:\n0 button "OK"').catch(() => null);
    this.warmed = Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null);
    return Math.round(performance.now() - t0);
  }

  async decide(prompt) {
    this.#ensureStarted();
    const content = this.calls === 0 ? `${this.systemPrompt}\n\n${prompt}` : prompt;
    this.calls++;
    const t0 = performance.now();
    const res = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new Error(`${this.name} timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
      this.pending = { resolve, reject, timer };
      this.proc.stdin.write(`${JSON.stringify({ event: "user", message: { role: "user", content } })}\n`);
    });
    const ms = Math.round(performance.now() - t0);
    const raw = String(res?.response ?? "");
    const decision = extractJsonDecision(raw);
    return {
      engine: this.name,
      ms,
      raw,
      decision,
      costUsd: 0,
      usage: res?.usage ?? null,
    };
  }

  close() {
    if (!this.proc) return;
    try { this.proc.stdin.end(); } catch {}
    try { this.proc.kill("SIGTERM"); } catch {}
    this.proc = null;
    this.warmed = false;
  }
}

export function createSingleEngine(engineName = "claude-haiku", options = {}) {
  if (engineName in GEMINI_LIVE_MODELS) return new GeminiLiveEngine({ engineName, ...options });
  if (engineName in CLAUDE_MODELS) return new ClaudeStreamEngine({ engineName, ...options });
  if (engineName in AGY_MODELS) return new AntigravityStreamEngine({ engineName, ...options });
  throw new Error(`Unknown Skydive engine "${engineName}". Valid: ${[...Object.keys(GEMINI_LIVE_MODELS), ...Object.keys(CLAUDE_MODELS), ...Object.keys(AGY_MODELS)].join(", ")}`);
}

export function createTieredEngine({
  primary = "claude-haiku",
  escalate = "claude-sonnet",
  confidenceFloor = 0.72,
  options = {},
} = {}) {
  const fast = typeof primary === "string" ? createSingleEngine(primary, options) : primary;
  let strong = typeof escalate === "string" && escalate && escalate !== primary ? null : (typeof escalate === "object" ? escalate : null);
  const escalateName = typeof escalate === "string" && escalate !== primary ? escalate : null;

  function getStrong() {
    if (!strong && escalateName) strong = createSingleEngine(escalateName, options);
    return strong;
  }

  return {
    name: escalateName ? `${fast.name}->${escalateName}` : fast.name,
    async prewarm() {
      return fast.prewarm ? fast.prewarm() : 0;
    },
    endTurn() {
      fast.endTurn?.();
      strong?.endTurn?.();
    },
    async decide(prompt, { image = null, forceEscalate = false, onAction = null, signal = null } = {}) {
      if (signal?.aborted) {
        const err = new Error(String(signal.reason || "aborted"));
        err.name = "AbortError";
        throw err;
      }
      if (forceEscalate && getStrong()) {
        const res = await getStrong().decide(prompt, { image, onAction, signal });
        return { ...res, escalated: true };
      }
      let first = null;
      try {
        first = await fast.decide(prompt, { image, onAction, signal });
      } catch (err) {
        if (err?.name === "AbortError" || signal?.aborted) throw err;
        if (!getStrong()) throw err;
        const fallback = await getStrong().decide(prompt, { image, onAction, signal });
        return { ...fallback, escalated: true, fallbackError: String(err?.message ?? err) };
      }
      if (signal?.aborted) {
        const err = new Error(String(signal.reason || "aborted"));
        err.name = "AbortError";
        throw err;
      }
      const lowConf = !first.decision || first.decision.c < confidenceFloor;
      if (lowConf && getStrong()) {
        const second = await getStrong().decide(prompt, { image, onAction, signal });
        return {
          ...second,
          ms: first.ms + second.ms,
          escalated: true,
          firstMs: first.ms,
        };
      }
      return { ...first, escalated: false };
    },
    close() {
      fast.close?.();
      strong?.close?.();
    },
  };
}
