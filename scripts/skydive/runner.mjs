import { sleep } from "../cua/util.mjs";
import { createTieredEngine } from "./engines.mjs";
import {
  allowCovers,
  extractEarlyTarget,
  formatObservationPrompt,
  getImageDimensions,
  goalNeedsVision,
  isDestructiveAction,
  isOverlayOp,
  normalizeOverlayAction,
  parseElementsFromState,
  parseKeySpec,
  readAllow,
} from "./schema.mjs";
import { createSteerController, speakStatus, transcribeAudio } from "./voice.mjs";

const ANNOTATE_SCRIPT = (spec) => {
  const prev = document.getElementById("__skydive_overlay");
  if (prev) prev.remove();
  let rect = null;
  if (Number.isInteger(spec.el)) {
    const sel = "a[href],button,input,select,textarea,[contenteditable=''],[contenteditable='true'],[role=button],[role=link],[role=checkbox],[role=textbox]";
    const el = [...document.querySelectorAll(sel)][spec.el];
    if (el) rect = el.getBoundingClientRect();
  }
  if (!rect && Number.isFinite(spec.x) && Number.isFinite(spec.y)) {
    const px = (spec.x / 1000) * window.innerWidth;
    const py = (spec.y / 1000) * window.innerHeight;
    rect = { left: px - 28, top: py - 18, width: 56, height: 36 };
  }
  if (!rect) return { ok: false, error: "target not found" };
  const box = document.createElement("div");
  box.id = "__skydive_overlay";
  Object.assign(box.style, {
    position: "fixed",
    left: `${Math.max(2, rect.left - 4)}px`,
    top: `${Math.max(2, rect.top - 4)}px`,
    width: `${Math.max(16, rect.width + 8)}px`,
    height: `${Math.max(16, rect.height + 8)}px`,
    border: "3px solid #2563eb",
    borderRadius: "8px",
    background: "rgba(37,99,235,0.12)",
    pointerEvents: "none",
    zIndex: "2147483647",
    boxSizing: "border-box",
  });
  if (spec.label) {
    const tag = document.createElement("div");
    tag.textContent = String(spec.label).slice(0, 60);
    Object.assign(tag.style, {
      position: "absolute",
      left: "0",
      top: "-26px",
      padding: "2px 8px",
      background: "#2563eb",
      color: "#fff",
      font: "600 12px/18px -apple-system,system-ui,sans-serif",
      borderRadius: "6px",
      whiteSpace: "nowrap",
    });
    box.appendChild(tag);
  }
  document.documentElement.appendChild(box);
  setTimeout(() => { try { box.remove(); } catch {} }, 6000);
  return { ok: true, rect: { x: Math.round(rect.left), y: Math.round(rect.top), w: Math.round(rect.width), h: Math.round(rect.height) } };
};

export async function runSkydive({
  cua,
  goal,
  audioPath = null,
  partialText = null,
  target = null,
  preloadedState = null,
  url = null,
  app = null,
  engine = null,
  primary = "claude-haiku",
  escalate = "claude-sonnet",
  confidenceFloor = 0.72,
  vision = "auto",
  maxSteps = 12,
  maxMs = 45_000,
  dryRun = false,
  allowDestructive = false,
  allow = null,
  keepDeliverable = false,
  finalizeOnExit = true,
  speak = false,
  sttProvider = "elevenlabs",
  frontmostApp = null,
  screenImage = null,
  axSummary = "",
  braveTabs = null,
  memoryNotes = [],
  liveContext = [],
  liveMode = false,
  requestFreshFrame = null,
  sessionInitialTabIds = null,
  steerController = createSteerController(),
  onStep = () => {},
  onOverlay = () => {},
} = {}) {
  if (!cua) throw new Error("runSkydive requires a cua API instance");
  if (allowDestructive) throw new Error('Skydive no longer takes allowDestructive. Pass allow with the actions the user\'s own request asked for: { allow: ["send"] } (send, post, pay or delete; CLI --allow send)');
  const allowed = readAllow(allow);
  const startedAt = performance.now();
  const ownEngine = !engine;
  const brain = engine ?? createTieredEngine({ primary, escalate, confidenceFloor });
  let binding = target;
  let targetLabel = binding ? (binding.kind === "tab" ? `tab ${binding.id}` : `app ${binding.name}`) : "none";
  let sttResult = null;
  let prewarmMs = 0;
  let escalatedCount = 0;
  let visionFrames = 0;
  let actionsExecuted = 0;
  let firstActionMs = null;
  let knownTabs = [];
  let currentFrontmostApp = frontmostApp;
  let currentScreenImage = screenImage;
  let currentAxSummary = axSummary;
  let currentBraveTabs = Array.isArray(braveTabs) ? braveTabs : null;
  let prevFrameHash = screenImage?.frameHash ?? null;
  let screenUnchanged = false;
  let changedRect = null;
  const trace = [];
  const history = [];
  const allSteerNotes = [];
  const plannedActions = [];

  try {
    const earlySource = partialText || (!audioPath ? goal : null);
    const earlyTarget = !liveMode && !binding && !url && !app ? extractEarlyTarget(earlySource) : null;
    const prewarmTask = brain.prewarm ? brain.prewarm().then(ms => { prewarmMs = ms; }).catch(() => {}) : Promise.resolve();

    let resolvedGoal = String(goal ?? "").trim();
    let specTask = null;
    const maybeSpeculate = txt => {
      if (binding || url || app || specTask) return;
      const hit = extractEarlyTarget(txt);
      if (!hit) return;
      specTask = (async () => {
        if (hit.kind === "url") {
          binding = await cua.useTab(hit.value, { state: false });
          targetLabel = `tab ${binding.id} (${hit.value})`;
        } else if (hit.kind === "app") {
          binding = await cua.getApp(hit.value, { initialState: false });
          targetLabel = `app ${hit.value}`;
        }
      })().catch(() => {});
    };
    if (earlyTarget) maybeSpeculate(earlySource);

    if (audioPath) {
      const [stt] = await Promise.all([
        transcribeAudio(audioPath, { provider: sttProvider, onPartial: maybeSpeculate }),
        prewarmTask,
      ]);
      if (specTask) await specTask;
      sttResult = stt;
      resolvedGoal = resolvedGoal ? `${resolvedGoal}\nVoice: ${stt.text}` : stt.text;
    } else {
      await Promise.all([prewarmTask, specTask ?? Promise.resolve()]);
    }

    if (!resolvedGoal) throw new Error("Skydive needs a non-empty goal or audio command");

    if (!binding) {
      const inferred = url ? { kind: "url", value: url } : (app ? { kind: "app", value: app } : (!liveMode ? extractEarlyTarget(resolvedGoal) : null));
      if (inferred?.kind === "url") {
        binding = await cua.useTab(inferred.value, { state: false });
        targetLabel = `tab ${binding.id} (${inferred.value})`;
      } else if (inferred?.kind === "app") {
        binding = await cua.getApp(inferred.value, { initialState: false });
        targetLabel = `app ${inferred.value}`;
      }
    }

    let previousStateSig = null;
    let stalledCount = 0;

    for (let step = 1; step <= maxSteps; step++) {
      if (steerController.aborted) {
        return finish("aborted", steerController.abortReason || "aborted");
      }
      if (performance.now() - startedAt >= maxMs) {
        return finish("timeout", `timed out after ${Math.round(performance.now() - startedAt)} ms`);
      }

      const freshSteer = steerController.drainSteer();
      if (freshSteer.length) {
        allSteerNotes.push(...freshSteer);
        if (steerController.aborted) return finish("aborted", steerController.abortReason || "aborted");
      }

      const pStart = performance.now();
      let stateText = "";
      screenUnchanged = false;
      changedRect = null;
      if (step > 1 && liveMode && typeof requestFreshFrame === "function") {
        const fresh = await new Promise(resolve => {
          if (steerController.aborted) return resolve(null);
          const onAbort = () => resolve(null);
          steerController.signal?.addEventListener("abort", onAbort, { once: true });
          Promise.resolve(requestFreshFrame(180))
            .then(val => {
              steerController.signal?.removeEventListener("abort", onAbort);
              resolve(val);
            })
            .catch(() => {
              steerController.signal?.removeEventListener("abort", onAbort);
              resolve(null);
            });
        });
        if (steerController.aborted) {
          return finish("aborted", steerController.abortReason || "aborted");
        }
        if (fresh?.screenImage?.base64) {
          const nextHash = fresh.screenImage.frameHash ?? null;
          if (fresh.screenImage.changed === false || (prevFrameHash && nextHash && prevFrameHash === nextHash)) {
            screenUnchanged = true;
          } else if (Array.isArray(fresh.screenImage.changedRect) && fresh.screenImage.changedRect.length === 4) {
            changedRect = fresh.screenImage.changedRect;
          }
          prevFrameHash = nextHash;
          currentScreenImage = fresh.screenImage;
        }
        if (typeof fresh?.axSummary === "string") currentAxSummary = fresh.axSummary;
        if (Array.isArray(fresh?.braveTabs)) currentBraveTabs = fresh.braveTabs;
        if (fresh?.frontmostApp) currentFrontmostApp = fresh.frontmostApp;
        binding = null;
      }
      if (step === 1 && preloadedState && binding) {
        stateText = preloadedState;
        targetLabel = binding.kind === "tab"
          ? `tab ${binding.id} "${binding.title ?? ""}" ${binding.url ?? ""}`
          : `app "${binding.name}"`;
      } else if (binding) {
        stateText = await binding.getAXState({ full: true, emit: false });
        targetLabel = binding.kind === "tab"
          ? `tab ${binding.id} "${binding.title ?? ""}" ${binding.url ?? ""}`
          : `app "${binding.name}"`;
      } else if (liveMode && (currentFrontmostApp || currentScreenImage)) {
        targetLabel = currentFrontmostApp ? `Active screen (${currentFrontmostApp})` : "Active macOS screen";
        const isBraveFront = /\bbrave\b/i.test(String(currentFrontmostApp ?? ""));
        if (isBraveFront && (currentBraveTabs?.length || typeof cua.listTabs === "function")) {
          const tabs = currentBraveTabs?.length
            ? currentBraveTabs
            : await cua.listTabs({ emit: false }).catch(() => []);
          knownTabs = tabs;
          const activeTab = tabs.find(t => t.active) ?? tabs[0];
          const tabSummary = tabs.slice(0, 40)
            .map((t, i) => `#${i + 1}${t.active ? "*" : ""} id=${t.id} "${String(t.title ?? "").slice(0, 45)}" ${String(t.url ?? "").slice(0, 70)}`)
            .join("\n");
          const newlyOpened = sessionInitialTabIds instanceof Set && sessionInitialTabIds.size > 0
            ? tabs.map((t, i) => ({ idx: i + 1, id: t.id })).filter(t => !sessionInitialTabIds.has(t.id)).map(t => `#${t.idx}`)
            : [];
          const newTabsNote = newlyOpened.length ? `\nNewly opened tabs this session: [${newlyOpened.join(", ")}]` : "";
          if (currentScreenImage?.base64) {
            targetLabel = activeTab
              ? `Active Brave tab #${tabs.indexOf(activeTab) + 1} "${activeTab.title ?? ""}" ${activeTab.url ?? ""}`
              : "Active screen (Brave Browser)";
            stateText = `Open tabs (${tabs.length} total):${newTabsNote}\n${tabSummary}`;
          } else if (activeTab && typeof cua.useTab === "function") {
            const tabBinding = await cua.useTab(activeTab.id, { state: false }).catch(() => null);
            if (tabBinding) {
              binding = tabBinding;
              const dom = await binding.getAXState({ full: true, emit: false }).catch(() => "");
              targetLabel = `Active Brave tab #${tabs.indexOf(activeTab) + 1} (id=${binding.id}) "${activeTab.title ?? ""}" ${activeTab.url ?? ""}`;
              stateText = `${dom.slice(0, 3200)}\n\nOpen tabs (${tabs.length} total):${newTabsNote}\n${tabSummary}`;
            } else {
              stateText = `Open tabs (${tabs.length} total):${newTabsNote}\n${tabSummary}`;
            }
          } else {
            stateText = `Open tabs (${tabs.length} total):${newTabsNote}\n${tabSummary}`;
          }
        } else if (currentFrontmostApp && !currentScreenImage) {
          const wantsInteract = /\b(click|press|tap|type|fill|select|check|scroll|open|close|search|button|field|input|menu)\b/i.test(resolvedGoal);
          if (wantsInteract && typeof cua.getApp === "function") {
            const appBinding = await cua.getApp(currentFrontmostApp, { initialState: false }).catch(() => null);
            if (appBinding) {
              binding = appBinding;
              targetLabel = `Active app "${currentFrontmostApp}"`;
              stateText = await binding.getAXState({ full: true, emit: false }).catch(() => "");
            }
          } else if (typeof cua.listTabs === "function") {
            const tabs = await cua.listTabs({ emit: false }).catch(() => []);
            knownTabs = tabs;
            stateText = tabs.slice(0, 40)
              .map((t, i) => `#${i + 1}${t.active ? "*" : ""} id=${t.id} "${String(t.title ?? "").slice(0, 45)}" ${String(t.url ?? "").slice(0, 70)}`)
              .join("\n");
          }
        }
      } else {
        const tabs = await cua.listTabs({ emit: false });
        stateText = tabs.slice(0, 20).map(t => `${t.id} tab "${t.title ?? ""}" ${t.url ?? ""}`).join("\n");
        targetLabel = "desktop/browser overview";
      }
      const elements = parseElementsFromState(stateText);
      const stateSig = stateText.slice(0, 1500);
      if (previousStateSig !== null && stateSig === previousStateSig) stalledCount++;
      else stalledCount = 0;
      previousStateSig = stateSig;

      const wantVision = vision === "always"
        || (vision !== "never" && binding && (elements.length < 4 || stalledCount >= 1 || goalNeedsVision(resolvedGoal)));

      let image = null;
      if (currentScreenImage?.base64) {
        image = currentScreenImage;
        visionFrames++;
      } else if (wantVision && binding?.screenshot) {
        const shot = await binding.screenshot({ maxEdge: 768, quality: 65, emit: false }).catch(() => null);
        if (shot?.bytes) {
          image = { base64: shot.bytes.toString("base64"), mimeType: shot.mimeType || "image/jpeg", width: shot.width, height: shot.height };
          visionFrames++;
        }
      }
      const perceptionMs = Math.round(performance.now() - pStart);

      const prompt = formatObservationPrompt({
        goal: resolvedGoal,
        targetLabel,
        stateText,
        history,
        steerNotes: allSteerNotes,
        liveContext,
        memoryNotes,
        axSummary: currentAxSummary,
        step,
        hasImage: Boolean(image),
        screenUnchanged,
        changedRect,
        allow: allowed,
      });

      const imageDims = getImageDimensions(image);
      const enrichOverlayAction = rawAct => {
        const act = normalizeOverlayAction(rawAct, imageDims);
        if (act?.op === "activate_tab") {
          let idx = Number.isInteger(act.index) ? act.index : null;
          if (!idx && Number.isInteger(act.tabId) && knownTabs.length) {
            const found = knownTabs.findIndex(t => t.id === act.tabId);
            if (found >= 0) idx = found + 1;
          }
          if (!idx && act.query && knownTabs.length) {
            const q = String(act.query).trim().toLowerCase();
            const hostAliases = {
              x: ["x.com", "twitter.com"],
              twitter: ["x.com", "twitter.com"],
              gmail: ["mail.google.com"],
              outlook: ["outlook.cloud.microsoft", "outlook.live.com", "outlook.office.com"],
              calendar: ["calendar.google.com"],
              youtube: ["youtube.com"],
              github: ["github.com"],
              claude: ["claude.ai"],
              chatgpt: ["chatgpt.com"],
            };
            const hosts = hostAliases[q];
            let found = hosts
              ? knownTabs.findIndex(t => hosts.some(h => String(t.url ?? "").toLowerCase().includes(h)))
              : -1;
            if (found < 0 && q.length >= 3) {
              found = knownTabs.findIndex(t => String(t.url ?? "").toLowerCase().includes(q));
            }
            if (found < 0 && q) {
              const esc = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
              const wordRe = new RegExp(`\\b${esc}\\b`, "i");
              found = knownTabs.findIndex(t => wordRe.test(String(t.title ?? "")));
            }
            if (found < 0 && q.length >= 3) {
              found = knownTabs.findIndex(t => `${t.title ?? ""} ${t.url ?? ""}`.toLowerCase().includes(q));
            }
            if (found >= 0) idx = found + 1;
          }
          return idx ? { ...act, index: idx } : act;
        }
        return act;
      };

      const streamedCounts = new Map();
      let heldStream = null;
      let decisionRes;
      try {
        decisionRes = await brain.decide(prompt, {
          image,
          forceEscalate: stalledCount >= 2,
          signal: steerController.signal,
          onAction(rawAct, ms) {
            if (steerController.aborted || heldStream) return;
            if (firstActionMs === null && ms) firstActionMs = ms;
            if (!dryRun && isOverlayOp(rawAct.op)) {
              const danger = isDestructiveAction(rawAct, elements, allowed);
              if (danger) {
                heldStream = { action: rawAct, reason: danger };
                return;
              }
              const act = enrichOverlayAction(rawAct);
              const key = JSON.stringify(act);
              streamedCounts.set(key, (streamedCounts.get(key) ?? 0) + 1);
              try { onOverlay(act); } catch {}
            }
          },
        });
      } catch (err) {
        if (err?.name === "AbortError" || steerController.aborted) {
          return finish("aborted", steerController.abortReason || "aborted");
        }
        throw err;
      }
      if (steerController.aborted) {
        return finish("aborted", steerController.abortReason || "aborted");
      }
      if (firstActionMs === null && decisionRes.firstActionMs) firstActionMs = decisionRes.firstActionMs;
      if (heldStream) {
        trace.push({ step, perceptionMs, modelMs: decisionRes.ms, execMs: 0, engine: decisionRes.engine, escalated: decisionRes.escalated, actions: [heldStream.action], blocked: heldStream.reason });
        onStep(trace[trace.length - 1]);
        if (speak) await speakStatus(`Paused for approval: ${heldStream.reason}`).catch(() => {});
        return finish("confirm_required", heldStream.reason);
      }
      if (decisionRes.escalated) escalatedCount++;
      const parsed = decisionRes.decision;
      if (!parsed || !parsed.actions.length) {
        trace.push({ step, perceptionMs, modelMs: decisionRes.ms, execMs: 0, engine: decisionRes.engine, ok: false, error: "invalid JSON decision" });
        stalledCount++;
        if (stalledCount >= 3) return finish("error", "decision engine returned unparseable output");
        continue;
      }

      const execStart = performance.now();
      const stepActions = [];
      const toTabRunStep = action => {
        if (action.op === "click_el") return ["click", action.el];
        if (action.op === "fill_el") return ["fill", action.el, String(action.text ?? action.value ?? "")];
        if (action.op === "select_el") return ["select", action.el, String(action.value ?? action.text ?? "")];
        if (action.op === "check_el") return ["check", action.el, action.checked !== false];
        if (action.op === "type_text") return ["type", String(action.text ?? "")];
        if (action.op === "press_key") return ["press", String(action.key ?? "Enter")];
        if (action.op === "wait") return ["sleep", Math.max(50, Math.min(Number(action.ms) || 300, 2000))];
        return null;
      };

      const rawActions = parsed.actions;
      for (const action of rawActions) {
        if (action.op === "done") break;
        const danger = isDestructiveAction(action, elements, allowed);
        if (danger) {
          trace.push({ step, perceptionMs, modelMs: decisionRes.ms, execMs: Math.round(performance.now() - execStart), engine: decisionRes.engine, escalated: decisionRes.escalated, actions: [action], c: parsed.c, blocked: danger });
          onStep(trace[trace.length - 1]);
          if (speak) await speakStatus(`Paused for approval: ${danger}`).catch(() => {});
          return finish("confirm_required", danger);
        }
        const risk = dryRun ? null : await screenActionRisk(action);
        if (risk && (risk.confirmable === false || !allowCovers(allowed, risk.label, { money: risk.money === true, cut: risk.cut === true }))) {
          const reason = `Refused ${action.op} without approval: ${risk.reason}`;
          trace.push({ step, perceptionMs, modelMs: decisionRes.ms, execMs: Math.round(performance.now() - execStart), engine: decisionRes.engine, escalated: decisionRes.escalated, actions: [action], c: parsed.c, blocked: reason });
          onStep(trace[trace.length - 1]);
          if (speak) await speakStatus(`Paused for approval: ${reason}`).catch(() => {});
          return finish("confirm_required", reason);
        }
      }

      let idx = 0;
      while (idx < rawActions.length) {
        const action = rawActions[idx];
        if (steerController.aborted) {
          return finish("aborted", steerController.abortReason || "aborted");
        }
        if (action.op === "done") {
          const summary = dryRun && plannedActions.length
            ? `planned ${plannedActions.length} action(s) without executing`
            : String(action.summary || action.reason || "done");
          const finalStatus = dryRun && plannedActions.length ? "dry_run" : "done";
          trace.push({ step, perceptionMs, modelMs: decisionRes.ms, execMs: Math.round(performance.now() - execStart), engine: decisionRes.engine, escalated: decisionRes.escalated, actions: [...stepActions, action], c: parsed.c, ok: true });
          onStep(trace[trace.length - 1]);
          if (speak && !dryRun) await speakStatus(summary).catch(() => {});
          return finish(finalStatus, summary);
        }

        if (dryRun) {
          plannedActions.push({ step, target: targetLabel, action, c: parsed.c });
          stepActions.push({ ...action, dryRun: true });
          idx++;
          continue;
        }

        if (binding?.kind === "tab" && typeof binding.run === "function" && toTabRunStep(action)) {
          const batchActions = [];
          const batchSteps = [];
          while (idx < rawActions.length && rawActions[idx].op !== "done") {
            const s = toTabRunStep(rawActions[idx]);
            if (!s) break;
            batchActions.push(rawActions[idx]);
            batchSteps.push(s);
            idx++;
          }
          if (batchActions.length >= 2) {
            let outcome = { ok: true };
            try { await binding.run(batchSteps, { state: false }); }
            catch (error) { outcome = { ok: false, error: String(error?.message ?? error) }; }
            for (const ba of batchActions) {
              actionsExecuted++;
              stepActions.push({ ...ba, batched: true, ok: outcome.ok, ...(outcome.error ? { error: outcome.error } : {}) });
              history.push({ step, op: ba.op, el: ba.el, ok: outcome.ok, error: outcome.error });
            }
            if (!outcome.ok) break;
            continue;
          }
          idx -= batchActions.length;
        }

        if (isOverlayOp(action.op)) {
          const enriched = enrichOverlayAction(action);
          const key = JSON.stringify(enriched);
          const already = streamedCounts.get(key) ?? 0;
          if (already > 0) {
            streamedCounts.set(key, already - 1);
          } else {
            try { onOverlay(enriched); } catch {}
          }
          actionsExecuted++;
          stepActions.push({ ...enriched, ok: true, streamed: true });
          history.push({ step, op: enriched.op, ok: true });
          idx++;
          continue;
        }

        const outcome = await executeAction(action);
        actionsExecuted++;
        stepActions.push({ ...action, ok: outcome.ok, ...(outcome.error ? { error: outcome.error } : {}) });
        history.push({ step, op: action.op, el: action.el, ok: outcome.ok, error: outcome.error });
        idx++;
        if (!outcome.ok) break;
      }

      const execMs = Math.round(performance.now() - execStart);
      trace.push({
        step,
        perceptionMs,
        modelMs: decisionRes.ms,
        execMs,
        engine: decisionRes.engine,
        escalated: decisionRes.escalated,
        vision: Boolean(image),
        actions: stepActions,
        c: parsed.c,
        ok: stepActions.every(a => a.ok !== false),
      });
      onStep(trace[trace.length - 1]);

      if (dryRun) {
        return finish("dry_run", `planned ${plannedActions.length} action(s) without executing`);
      }
      if (liveMode && !requestFreshFrame && stepActions.length > 0 && stepActions.every(a => isOverlayOp(a.op) && a.ok !== false)) {
        const lastBubble = [...stepActions].reverse().find(a => a.op === "bubble")?.text;
        const summary = lastBubble || stepActions.map(a => a.op).join(", ");
        return finish("done", summary);
      }
    }

    return finish("max_steps", `reached maxSteps (${maxSteps}) without completion`);
  } finally {
    brain.endTurn?.();
    if (ownEngine) brain.close?.();
    if (finalizeOnExit) {
      const keep = keepDeliverable && binding?.kind === "tab"
        ? [{ tabId: binding.id, status: "deliverable" }]
        : [];
      await cua.finalize({ keep }).catch(() => {});
    }
  }

  async function screenActionRisk(action) {
    if (typeof binding?.actionRisk !== "function") return null;
    const text = { text: String(action.text ?? "") };
    const rest = binding.kind === "app" ? {} : null;
    if (action.op === "type_text") return binding.actionRisk("type_text", text, rest);
    if (action.op === "press_key") return binding.actionRisk("press_key", { key: String(action.key ?? "Enter") }, rest);
    if (action.op !== "click_xy") return null;
    if (binding.kind === "app") return binding.actionRisk("click", { x: Number(action.x), y: Number(action.y) });
    const vp = await binding.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight })).catch(() => null);
    if (!vp?.w || !vp?.h) return { reason: "the page size could not be read", confirmable: false };
    return binding.actionRisk("click", action, [Math.round(Number(action.x) / 1000 * vp.w), Math.round(Number(action.y) / 1000 * vp.h)]);
  }

  async function executeAction(action) {
    try {
      switch (action.op) {
        case "open_url": {
          if (liveMode) {
            try { onOverlay({ op: "open_url_front", url: String(action.url) }); } catch {}
            return { ok: true };
          }
          binding = await cua.open(String(action.url), { state: false });
          return { ok: true };
        }
        case "use_tab": {
          if (liveMode) {
            const enriched = enrichOverlayAction({ op: "activate_tab", tabId: action.tabId ?? action.id, index: action.index, query: action.query || action.url });
            try { onOverlay(enriched); } catch {}
            return { ok: true };
          }
          binding = await cua.useTab(action.tabId ?? action.id ?? String(action.query || action.url), { state: false });
          return { ok: true };
        }
        case "switch_app": {
          if (liveMode) {
            try { onOverlay({ op: "focus_app", app: String(action.app) }); } catch {}
            return { ok: true };
          }
          binding = await cua.getApp(String(action.app), { initialState: false });
          return { ok: true };
        }
        case "click_el": {
          if (!binding) return { ok: false, error: "no active target" };
          await binding.click(action.el);
          return { ok: true };
        }
        case "fill_el": {
          if (!binding) return { ok: false, error: "no active target" };
          if (binding.kind === "app") await binding.setValue(action.el, String(action.text ?? action.value ?? ""));
          else await binding.fill(action.el, String(action.text ?? action.value ?? ""));
          return { ok: true };
        }
        case "select_el": {
          if (!binding || binding.kind !== "tab") return { ok: false, error: "select_el requires a tab" };
          await binding.select(action.el, String(action.value ?? action.text ?? ""));
          return { ok: true };
        }
        case "check_el": {
          if (!binding || binding.kind !== "tab") return { ok: false, error: "check_el requires a tab" };
          await binding.check(action.el, action.checked !== false);
          return { ok: true };
        }
        case "click_xy": {
          if (!binding) return { ok: false, error: "no active target" };
          if (binding.kind === "app") {
            await binding.click([Number(action.x), Number(action.y)], { normalized: true, button: action.button, count: action.count });
          } else {
            const vp = await binding.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight })).catch(() => ({ w: 1280, h: 800 }));
            const px = Math.round((Number(action.x) / 1000) * (vp?.w || 1280));
            const py = Math.round((Number(action.y) / 1000) * (vp?.h || 800));
            await binding.clickAt([px, py], { button: action.button, count: action.count });
          }
          return { ok: true };
        }
        case "type_text": {
          if (!binding) return { ok: false, error: "no active target" };
          if (binding.kind === "app") await binding.typeText(String(action.text ?? ""));
          else await binding.type(String(action.text ?? ""));
          return { ok: true };
        }
        case "press_key": {
          if (!binding) return { ok: false, error: "no active target" };
          const read = parseKeySpec(String(action.key ?? "Return"));
          if (read.error) return { ok: false, error: read.error };
          if (binding.kind === "app") await binding.pressKey(read.canonical);
          else await binding.press(read.canonical);
          return { ok: true };
        }
        case "scroll": {
          if (!binding) return { ok: false, error: "no active target" };
          const dir = String(action.direction ?? "down").toLowerCase();
          const pages = Number(action.pages ?? 1);
          if (binding.kind === "app") {
            await binding.scroll([500, 500], dir, { normalized: true, amount: Math.round(pages * 4) });
          } else {
            await binding.evaluate((d, p) => {
              const dy = (d === "down" ? 1 : d === "up" ? -1 : 0) * window.innerHeight * 0.75 * p;
              const dx = (d === "right" ? 1 : d === "left" ? -1 : 0) * window.innerWidth * 0.75 * p;
              window.scrollBy(dx, dy);
            }, dir, pages);
          }
          return { ok: true };
        }
        case "login": {
          if (!binding || binding.kind !== "tab") return { ok: false, error: "login requires a tab" };
          await binding.login(action.item ? { item: action.item } : {});
          return { ok: true };
        }
        case "annotate": {
          if (!binding || binding.kind !== "tab") return { ok: false, error: "annotate requires a tab" };
          const res = await binding.evaluate(ANNOTATE_SCRIPT, { el: action.el, x: action.x, y: action.y, label: action.label ?? "" });
          return res?.ok ? { ok: true } : { ok: false, error: res?.error ?? "annotate failed" };
        }
        case "wait": {
          await sleep(Math.max(50, Math.min(Number(action.ms) || 300, 2000)));
          return { ok: true };
        }
        case "confirm":
          return { ok: true, allowed: String(action.reason ?? action.message ?? "") };
        default:
          return { ok: false, error: `unknown op "${action.op}"` };
      }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  }

  function finish(status, summary) {
    const totalMs = Math.round(performance.now() - startedAt);
    const modelMsTotal = trace.reduce((s, t) => s + (t.modelMs || 0), 0);
    const perceptionMsTotal = trace.reduce((s, t) => s + (t.perceptionMs || 0), 0);
    const execMsTotal = trace.reduce((s, t) => s + (t.execMs || 0), 0);
    return {
      ok: status === "done" || status === "dry_run",
      status,
      summary,
      engine: brain.name,
      costUsd: 0,
      totalMs,
      sttMs: sttResult?.ms ?? 0,
      sttText: sttResult?.text ?? null,
      sttProvider: sttResult?.provider ?? null,
      prewarmMs,
      steps: trace.length,
      actionsExecuted,
      modelMsTotal,
      avgModelMs: trace.length ? Math.round(modelMsTotal / trace.length) : 0,
      firstActionMs: firstActionMs ?? (trace[0]?.modelMs ?? 0),
      perceptionMsTotal,
      execMsTotal,
      escalations: escalatedCount,
      visionFrames,
      plannedActions: dryRun ? plannedActions : undefined,
      trace,
    };
  }
}
