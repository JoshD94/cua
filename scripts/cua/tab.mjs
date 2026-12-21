import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { downloadTarget } from "./downloads.mjs";
import { keyEvents, readKey, typingCommands } from "./keys.mjs";
import { compactText, findSubmit, imageSize, loginFields, pickElement, tabRole, textChanges } from "./elements.mjs";
import { runPilot } from "./pilot.mjs";
import { isVaultUrl, judgeAction, readPageFacts, typeWatched } from "./pilot-guard.mjs";
import { FILLED_MASK, sanitizeSnapshot } from "./sensitive.mjs";
import { clip, isLabel, isObject, sleep, waitBudget } from "./util.mjs";

const BRAVE = "com.brave.Browser";

function shortHref(href, pageUrl) {
  try {
    const u = new URL(href), base = new URL(pageUrl);
    return u.origin === base.origin ? (u.pathname + u.search + u.hash) || "/" : u.href;
  } catch { return href; }
}

const BOT_TITLE = /^(just a moment|attention required|verify you are human|are you a robot|security check|checking your browser|pardon our interruption|one more step|access denied)\b/i;
const BOT_TEXT = /\b(verify you are human|checking if the site connection is secure|checking your browser before|enable javascript and cookies to continue|press (and|&) hold)\b/i;
export const isBotWall = snap => BOT_TITLE.test(String(snap?.title ?? "").trim()) || (String(snap?.text ?? "").length < 3000 && BOT_TEXT.test(String(snap?.text ?? "")));
const botNote = tabId => `(bot check page: do not retry or work around it; hand it to the user with cua.finalize({ keep: [{ tabId: ${tabId}, status: "deliverable" }] }) and say so)`;

const FENCE = "untrusted-page-text";
const unfence = text => String(text).replace(/<\/?untrusted-page-text>/gi, "");
export const fenced = text => `<${FENCE}>\n${unfence(text)}\n</${FENCE}>`;

export function renderTabParts(tabId, raw, options = {}) {
  const snap = sanitizeSnapshot(raw);
  const head = `Tab ${tabId} "${clip(snap.title, 120)}" ${snap.url} [${snap.visibility ?? "?"}${snap.hasFocus ? ", user focused" : ""}]${isBotWall(snap) ? `\n${botNote(tabId)}` : ""}`;
  const text = clip(snap.text ?? "", options.textLimit ?? 1000);
  const all = snap.elements ?? [];
  const shownElements = all.filter(e => options.all || (e.visible !== false && (!options.viewport || e.inViewport !== false)));
  const omitted = all.length - shownElements.length;
  const lines = shownElements.map(e => {
    const role = tabRole(e);
    const secret = e.tag === "input" && String(e.type ?? "").toLowerCase() === "password";
    let line = `${e.index} ${role}`;
    if (e.label) line += ` "${clip(e.label, 80)}"`;
    if (secret) line += e.filled || (e.value !== undefined && e.value !== "") ? " (password, filled)" : " (password)";
    else if (e.sensitive) line += ` ${FILLED_MASK}`;
    else if (e.value !== undefined && e.value !== "" && role !== "button") line += ` value="${clip(e.value, 80)}"`;
    if (e.checked !== undefined) line += e.checked ? " checked" : " unchecked";
    if (e.href) line += ` → ${clip(shortHref(e.href, snap.url), 80)}`;
    if (e.visible === false) line += " (hidden)";
    return line;
  });
  if (omitted) lines.push(`(${omitted} ${options.viewport ? "off-screen or hidden" : "hidden"} elements omitted; getAXState({ all: true }) shows them)`);
  return { state: [head, ...lines].join("\n"), display: [head, ...(text ? [`Text (untrusted): ${unfence(text)}`] : []), ...lines].join("\n") };
}

export function compactTabParts(tabId, snap, { limit = 25, textLimit = 300 } = {}) {
  const visible = (snap.elements ?? []).filter(e => e.visible !== false);
  const picked = visible.filter(e => e.inViewport !== false).slice(0, limit);
  const { display } = renderTabParts(tabId, { ...snap, elements: picked }, { all: true, textLimit });
  const more = visible.length - picked.length;
  return more > 0 ? `${display}\n(${more} more elements: tab.getAXState() lists them)` : display;
}

const RUN_STEPS = new Set(["click", "fill", "select", "check", "press", "type", "clickAt", "goto", "waitFor", "sleep"]);
const SPREAD_STEPS = new Set(["fill", "select", "check"]);
const RUN_USAGE = 'tab.run takes a list of steps: [["click", "Compose"], ["fill", "To", "a@b.c"], { press: "Enter" }, { waitFor: "Sent" }]';

export function runSteps(steps) {
  if (!Array.isArray(steps) || !steps.length) throw new Error(RUN_USAGE);
  return steps.map((step, i) => {
    let name, args;
    if (Array.isArray(step)) [name, ...args] = step;
    else if (isObject(step) && Object.keys(step).length === 1) {
      [[name, args]] = Object.entries(step);
      args = SPREAD_STEPS.has(name) && Array.isArray(args) ? args : [args];
    }
    if (!RUN_STEPS.has(name)) throw new Error(`tab.run step ${i + 1} (${inspect(name)}): use one of ${[...RUN_STEPS].join(", ")}. ${RUN_USAGE}`);
    return { name, args };
  });
}

const stepLabel = ({ name, args }) => `${name}(${args.map((a, j) => (name === "fill" || name === "type") && j === (name === "fill" ? 1 : 0) ? '"…"' : inspect(a, { depth: 1, breakLength: Infinity })).join(", ")})`.slice(0, 120);

export const renderTabSnapshot = (tabId, snap, options) => renderTabParts(tabId, snap, options).display;

function resizeJpeg(bytes, maxEdge) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-shot-"));
  const file = path.join(dir, "shot.jpg");
  writeFileSync(file, bytes);
  return new Promise(resolve => execFile("/usr/bin/sips", ["-Z", String(maxEdge), file], { timeout: 10_000 }, error => {
    let out = bytes;
    if (!error) { try { out = readFileSync(file); } catch {} }
    rmSync(dir, { recursive: true, force: true });
    resolve(out);
  }));
}

const CLOSED = /is not part of browser session|No tab with id/;
const numericId = value => typeof value === "string" && /^\s*\d{1,15}\s*$/.test(value) ? Number(value) : value;
const closedTab = (error, tabId) => CLOSED.test(String(error?.message)) ? new Error(`Tab ${tabId} is closed or no longer in this cua session (agent tabs close when their session ends); cua.listTabs() shows open tabs, cua.open(url) starts a new one`) : error;
const UNATTACHED = /Debugger unattached|not attached|Detached while handling/i;
const FRAME_TRANSIENT = /Frame with ID \d+ is not ready|Cannot access contents of url "about:blank"/i;
const ERROR_PAGE = /error page|Cannot access contents of (url|the page)|Cannot access a chrome-extension:\/\//i;
const QUIET_TIMEOUT = /Browser bridge quietAction timed out/i;
const ILLEGAL_INVOCATION = /Illegal invocation/i;
const TRANSIENT_DELAYS = [150, 300, 500, 700];

function pageError(details) {
  const text = String(details.exception?.description ?? details.text ?? "page script failed").split("\n")[0];
  const hint = /Cannot (read|set) properties of (null|undefined)/.test(text) ? " (a selector or lookup found nothing on this page: check it with tab.query or tab.read(selector))"
    : /is not defined/.test(text) ? " (page scripts cannot see cua variables: pass them as extra arguments to tab.evaluate(fn, ...args))" : "";
  return Object.assign(new Error(`In the page (tab.evaluate): ${text}${hint}`), { cuaSource: "page" });
}

const INPUT_BATCH = 400;
const FOCUS_FRAME = { method: "Runtime.evaluate", params: { expression: "(() => { const a = document.activeElement; if (a && a.tagName === 'IFRAME') { try { a.contentWindow.focus(); } catch {} } return true; })()" } };
const MOUSE_BUTTONS = { left: ["left", 1], right: ["right", 2], middle: ["middle", 4] };
const INTERACTIVE = "a[href],button,input,select,textarea,[contenteditable=''],[contenteditable='true'],[role=button],[role=link],[role=checkbox],[role=textbox]";
const NATIVE_CLICK = new Set(["a", "button", "input", "select", "textarea", "label", "summary", "option"]);
const AIM_MS = 400;

function pageLocate(spec) {
  const key = Symbol.for("cua.clickTarget");
  const nativeDisabled = e => {
    for (const C of [HTMLButtonElement, HTMLInputElement, HTMLSelectElement, HTMLTextAreaElement, HTMLFieldSetElement, HTMLOptionElement, HTMLOptGroupElement]) {
      if (e instanceof C) return Object.getOwnPropertyDescriptor(C.prototype, "disabled").get.call(e);
    }
    return false;
  };
  let el = typeof spec.selector === "string" ? document.querySelector(spec.selector) : [...document.querySelectorAll(spec.interactive)].filter(e => !nativeDisabled(e))[spec.index] ?? null;
  if (el && spec.tag !== undefined) {
    const value = el instanceof HTMLInputElement && el.type === "password" ? "" : el.value;
    const label = String(el.getAttribute("aria-label") || (el.labels && el.labels[0] && el.labels[0].innerText) || el.getAttribute("placeholder") || el.innerText || value || "").trim().slice(0, 120);
    if (el.tagName.toLowerCase() !== spec.tag || label !== spec.label || el.isContentEditable) el = null;
  }
  globalThis[key] = el;
  if (!el) return null;
  let r = el.getBoundingClientRect();
  if (!(r.width > 0 && r.height > 0)) return { box: false };
  const shown = () => {
    let left = 0, top = 0, right = innerWidth, bottom = innerHeight;
    for (let n = el; n; n = n.parentElement) {
      const style = getComputedStyle(n);
      if (n !== el && /auto|scroll/.test(style.overflowX + style.overflowY)) {
        const b = n.getBoundingClientRect();
        left = Math.max(left, b.left); top = Math.max(top, b.top); right = Math.min(right, b.right); bottom = Math.min(bottom, b.bottom);
      }
      if (style.position === "fixed") break;
    }
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    return cx >= left && cx <= right && cy >= top && cy <= bottom;
  };
  if (!shown()) {
    if (!spec.scroll) return { offscreen: true };
    el.scrollIntoView({ block: "center", inline: "nearest" });
    r = el.getBoundingClientRect();
  }
  return { point: [r.left + r.width / 2, r.top + r.height / 2] };
}

async function pageAim(timeoutMs, interactive) {
  const el = globalThis[Symbol.for("cua.clickTarget")];
  if (!el || !el.isConnected) return { gone: true };
  const deepHit = (x, y) => {
    let hit = document.elementFromPoint(x, y);
    while (hit && hit.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const lands = hit => {
    for (let n = hit; n; n = n.parentNode || n.host) {
      if (n === el) return true;
      if (interactive && n.nodeType === 1 && n.matches(interactive)) return false;
    }
    return false;
  };
  const name = n => n ? `<${n.tagName.toLowerCase()}${n.id ? `#${n.id}` : ""}${typeof n.className === "string" && n.className.trim() ? `.${n.className.trim().split(/\s+/).slice(0, 2).join(".")}` : ""}>` : "nothing";
  const frame = () => new Promise(done => { requestAnimationFrame(() => done()); setTimeout(done, 50); });
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    await frame();
    const r = el.getBoundingClientRect();
    const left = Math.max(r.left, 0), right = Math.min(r.right, innerWidth), top = Math.max(r.top, 0), bottom = Math.min(r.bottom, innerHeight);
    const center = [right > left ? (left + right) / 2 : r.left + r.width / 2, bottom > top ? (top + bottom) / 2 : r.top + r.height / 2];
    const points = [center];
    for (const fy of [0.5, 0.2, 0.8]) for (const fx of [0.5, 0.2, 0.8]) if (fx !== 0.5 || fy !== 0.5) points.push([left + (right - left) * fx, top + (bottom - top) * fy]);
    const point = points.find(([x, y]) => lands(deepHit(x, y)));
    if (point) return { point, hit: true };
    if (performance.now() > deadline) return { point: center, hit: false, cover: name(deepHit(...center)) };
  }
}
const MODIFIER_BITS = { alt: 1, option: 1, opt: 1, ctrl: 2, control: 2, cmd: 4, command: 4, meta: 4, shift: 8 };

function mouseModifiers(value) {
  if (value == null) return 0;
  if (Number.isInteger(value)) return value;
  return String(value).split("+").reduce((sum, name) => {
    const bit = MODIFIER_BITS[name.trim().toLowerCase()];
    if (bit === undefined) throw new Error(`Unknown modifier "${name}" (use cmd, ctrl, alt, shift)`);
    return sum | bit;
  }, 0);
}

const signature = snap => JSON.stringify([snap.url, snap.title, (snap.elements ?? []).map(e => [e.index, e.label, e.value, e.checked, e.filled, e.visible]), snap.text]);

export function createTabs(ctx) {
  const userTabs = async () => (await ctx.obu("getUserTabs", {})) ?? [];
  const onTab = (method, params, timeoutMs) => ctx.obu(method, params, timeoutMs).catch(error => { throw closedTab(error, params.tabId ?? params.target?.tabId); });
  const cdp = (tabId, method, commandParams = {}) => onTab("executeCdp", { target: { tabId }, method, commandParams }, 17_000);

  async function attach(tabId) {
    if (ctx.attached.has(tabId)) return;
    await onTab("attach", { tabId });
    ctx.attached.add(tabId);
    await Promise.all([
      cdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {}),
      cdp(tabId, "Page.setWebLifecycleState", { state: "active" }).catch(() => {}),
    ]);
  }

  async function withDebugger(tabId, fn) {
    await attach(tabId);
    try { return await fn(); }
    catch (error) {
      if (!UNATTACHED.test(String(error?.message))) throw error;
      ctx.attached.delete(tabId);
      await attach(tabId);
      return fn();
    }
  }

  function bind(info) {
    const tabId = info.id;
    const key = `tab:${tabId}`;
    let binding;
    let lastText = null;
    let lastUrl = null;
    let settleNext = false;
    const status = () => ctx.obu("tabStatus", { tabId }, 5000).catch(() => null);
    const quiet = (action, selector, value, extra = {}) => onTab("quietAction", { tabId, action, selector, value, ...extra }, 12_000);
    const known = { url: info.url ?? "", title: info.title ?? "" };
    async function retryTransient(fn) {
      for (let attempt = 0; ; attempt++) {
        try { return await fn(); }
        catch (error) {
          if (!FRAME_TRANSIENT.test(String(error?.message)) || attempt >= TRANSIENT_DELAYS.length) throw error;
          if ((ctx.budget?.() ?? Infinity) <= TRANSIENT_DELAYS[attempt] + 1000) throw error;
          await sleep(TRANSIENT_DELAYS[attempt]);
        }
      }
    }
    async function snapshot(limit = 300, textLimit) {
      const run = () => quiet("snapshot", null, null, { limit, ...(textLimit !== undefined ? { textLimit } : {}) });
      try {
        let snap;
        try { snap = await retryTransient(run); }
        catch (error) {
          if (!QUIET_TIMEOUT.test(String(error?.message)) || (ctx.budget?.() ?? Infinity) <= 14_000) throw error;
          await attach(tabId).catch(() => {});
          snap = await retryTransient(run);
        }
        if (snap?.url) Object.assign(known, { url: snap.url, title: snap.title ?? "" });
        return snap;
      }
      catch (error) {
        if (!ERROR_PAGE.test(String(error?.message))) throw error;
        const st = await status();
        const pageUrl = st?.url ?? info.url ?? "";
        const msg = /error page/i.test(String(error?.message))
          ? "(browser error page: the site did not load)"
          : `(restricted or blank page: ${pageUrl || "no URL"}; navigate with tab.goto(url))`;
        return { url: pageUrl, title: st?.title ?? "", visibility: "hidden", readyState: "complete", elements: [], text: msg };
      }
    }
    async function resolve(target, purpose) {
      if (Number.isSafeInteger(target) && target >= 0) return { index: target };
      const line = typeof target === "string" ? /^(\d+) [a-z]+( "|$| →| value=| \()/.exec(target) : null;
      if (line) return { index: Number(line[1]) };
      if (!isLabel(target)) throw new Error(`Pass an element number from the latest tab state or its label text, got ${target === undefined ? "undefined (a variable or property you passed has no value)" : inspect(target, { depth: 1 })}`);
      const first = (await snapshot(600, 0)).elements ?? [];
      try {
        if (first.length < 600) return pickElement(first, target, purpose);
        try { return pickElement(first, target, purpose, { loose: false }); }
        catch (error) {
          if (/matches \d+ elements/.test(error.message)) throw error;
          return pickElement((await snapshot(5000, 0)).elements ?? [], target, purpose);
        }
      } catch (error) {
        const learned = /^No (element|field) labeled/.test(error.message) ? ctx.recipes?.hint(known.url) : "";
        if (learned) error.message = `${error.message} ${learned}`;
        throw error;
      }
    }
    async function act(action, target, value, purpose = "click") {
      const element = await resolve(target, purpose);
      if (action === "fill" && element.tag === "select") action = "select";
      ctx.dirty.add(binding);
      if (action !== "fill") settleNext = true;
      let result;
      const learn = () => { if (isLabel(target) && element.label) ctx.recipes?.record(known.url, action, element); };
      if (action === "click" && await trustedClick(element)) { learn(); return "ok"; }
      try { result = await quiet(action, element.index, value); }
      catch (error) {
        if (action !== "fill" || !ILLEGAL_INVOCATION.test(String(error?.message))) throw error;
        settleNext = true;
        await withDebugger(tabId, async () => {
          await quiet("click", element.index, null);
          await press("cmd+a");
          await (value ? type(value, { insert: true }) : press("Backspace"));
        });
        learn();
        return "ok";
      }
      if (!result?.error) learn();
      return result?.clicked || result?.filled || result?.selected || result?.checked ? "ok" : result;
    }
    async function settled(options = {}) {
      const started = Date.now();
      const deadline = started + (options.settleMs ?? 8000);
      await sleep(40);
      let previous = null;
      for (;;) {
        if ((await status())?.status === "loading" && Date.now() < deadline) { await sleep(100); continue; }
        let snap;
        try { snap = await snapshot(options.maxNodes ?? 300); }
        catch (error) { if (Date.now() > deadline || /is closed or no longer/.test(error.message)) throw error; await sleep(150); continue; }
        if (snap.readyState && snap.readyState !== "complete" && Date.now() < Math.min(deadline, started + 2500)) { await sleep(100); continue; }
        const sig = signature(snap);
        if (sig === previous || Date.now() > deadline) return snap;
        previous = sig;
        await sleep(80);
      }
    }
    async function waitUntil(predicate, ms) {
      const deadline = Date.now() + ms;
      await sleep(60);
      for (;;) {
        if ((await status())?.status !== "loading") {
          const next = await snapshot(600, 0).catch(() => null);
          if (next && next.readyState !== "loading" && predicate(next)) return next;
        }
        if (Date.now() > deadline) return null;
        await sleep(150);
      }
    }
    let findMissing = false;
    async function present(spec) {
      if (!findMissing) {
        try { return (await quiet("find", spec.selector ?? null, spec.text ?? null))?.found === true; }
        catch (error) { if (!/Unknown quietAction|No element for/.test(error.message)) throw error; findMissing = true; }
      }
      if (spec.selector != null) {
        try { await quiet("read", spec.selector, null); } catch (error) { if (/No element for/.test(error.message)) return false; throw error; }
        if (spec.text == null) return true;
      }
      return String((await quiet("read", spec.selector ?? null, null))?.text ?? "").toLowerCase().includes(String(spec.text).toLowerCase());
    }
    async function pageClue(spec) {
      const snap = await snapshot(0, 6000).catch(() => null);
      if (!snap) return "";
      if (isBotWall(snap)) return `\n${botNote(tabId)}`;
      const words = String(spec.text ?? "").toLowerCase().split(/\W+/).filter(w => w.length >= 3);
      const near = words.length ? String(snap.text ?? "").split("\n").map(l => l.trim()).filter(l => l && l.length < 300 && words.some(w => l.toLowerCase().includes(w))).slice(0, 3) : [];
      return `\nPage now: "${clip(snap.title, 80)}"${near.length ? `; similar text (untrusted): ${near.map(l => JSON.stringify(clip(l, 80))).join(", ")}` : ""}`;
    }
    async function waitFor(target, options = {}) {
      if (isObject(target) && target.text === undefined && target.selector === undefined) { options = target; target = undefined; }
      if (target !== undefined && typeof target !== "string" && !isObject(target)) throw new Error(`tab.waitFor takes "text", { selector } or { text, gone: true }, got ${inspect(target, { depth: 1 })}`);
      const spec = typeof target === "string" ? { text: target } : isObject(target) ? target : {};
      const wait = waitBudget(options.timeout ?? spec.timeout ?? 15_000, ctx.budget?.() ?? Infinity);
      const timeout = wait.ms;
      const gone = Boolean(options.gone ?? spec.gone);
      await attach(tabId).catch(() => {});
      if (spec.text == null && spec.selector == null) {
        await settled({ settleMs: timeout });
        return true;
      }
      const started = Date.now(), deadline = started + timeout;
      let last = null, wallCheck = started + 5000;
      for (let delay = 50; ; delay = Math.min(delay * 1.5, 250)) {
        try {
          if (await present(spec) !== gone) return true;
          last = null;
        } catch (error) {
          if (/is closed or no longer|not a valid selector/.test(error.message)) throw error;
          last = error;
        }
        if (Date.now() >= wallCheck) {
          wallCheck = Date.now() + 3000;
          const st = await status();
          if (BOT_TITLE.test(String(st?.title ?? "").trim())) throw new Error(`tab.waitFor stopped: tab ${tabId} shows a bot check on ${st.url}\n${botNote(tabId)}`);
        }
        if (Date.now() + delay > deadline) break;
        await sleep(delay);
      }
      const what = spec.selector != null ? `selector ${JSON.stringify(spec.selector)}` : JSON.stringify(spec.text);
      const page = (await status())?.url;
      throw new Error(`tab.waitFor(${what}${gone ? ", gone" : ""}) timed out after ${timeout} ms${wait.note}${page ? ` on ${page}` : ""}${last ? ` (last error: ${last.message})` : ""}${await pageClue(spec)}`);
    }
    async function pageState(options = {}) {
      let snap = options.settle ? await settled(options) : await snapshot(options.maxNodes ?? 300);
      if (ctx.attached.has(tabId)) snap = { ...snap, visibility: (await status())?.active ? "visible" : "hidden", hasFocus: false };
      ctx.dirty.delete(binding);
      const parts = renderTabParts(tabId, snap, options);
      const previousText = lastText;
      const full = options.full || (lastUrl !== null && lastUrl !== snap.url);
      lastText = snap.text ?? "";
      lastUrl = snap.url;
      const extra = previousText != null && !full ? textChanges(previousText, lastText) : [];
      const compact = options.compact ? compactTabParts(tabId, snap) : undefined;
      return ctx.present(key, parts.state, { ...options, full, display: parts.display, extra, compact });
    }
    async function sendInput(commands) {
      if (!commands.length) return "ok";
      ctx.dirty.add(binding);
      settleNext = true;
      return withDebugger(tabId, async () => {
        for (let i = 0; i < commands.length; i += INPUT_BATCH) {
          const chunk = [...(i === 0 ? [FOCUS_FRAME] : []), ...commands.slice(i, i + INPUT_BATCH)];
          const waits = chunk.reduce((sum, command) => sum + (command.delayMs ?? 0), 0);
          try { await onTab("cdpBatch", { tabId, commands: chunk }, 10_000 + chunk.length * 100 + waits); }
          catch (error) {
            if (!/No handler registered for method: cdpBatch/.test(String(error?.message))) throw error;
            for (const command of chunk) {
              if (command.delayMs) await sleep(command.delayMs);
              await cdp(tabId, command.method, command.params);
            }
          }
        }
        return "ok";
      });
    }
    function paced(commands, delayMs) {
      return delayMs > 0 ? commands.map((command, i) => (i > 0 && command.params?.type !== "keyUp" ? { ...command, delayMs } : command)) : commands;
    }
    async function press(keys, options = {}) {
      const list = Array.isArray(keys) ? keys : [keys];
      const repeat = options.repeat ?? 1;
      if (!Number.isInteger(repeat) || repeat < 1 || repeat > 500) throw new Error(`tab.press repeat must be 1–500, got ${repeat}`);
      const commands = [];
      for (let r = 0; r < repeat; r++) for (const spec of list) for (const params of keyEvents(spec)) commands.push({ method: "Input.dispatchKeyEvent", params });
      return sendInput(paced(commands, options.delayMs ?? 0));
    }
    async function type(text, options = {}) {
      if (typeof text !== "string" && typeof text !== "number") throw new Error(`tab.type takes a string, got ${inspect(text, { depth: 1 })}`);
      const commands = options.insert ? [{ method: "Input.insertText", params: { text: String(text) } }] : typingCommands(String(text));
      return sendInput(paced(commands, options.delayMs ?? 0));
    }
    async function watchedBatch(commands) {
      try {
        const out = await onTab("cdpBatch", { tabId, commands, results: true }, 10_000 + commands.length * 100);
        if (Array.isArray(out?.results)) return out.results;
        const last = commands.at(-1);
        return [await cdp(tabId, last.method, last.params)];
      } catch (error) {
        if (!/No handler registered for method: cdpBatch/.test(String(error?.message))) throw error;
        const results = [];
        for (const command of commands) results.push(await cdp(tabId, command.method, command.params));
        return results;
      }
    }
    async function typeChecked(text, context) {
      ctx.dirty.add(binding);
      settleNext = true;
      await attach(tabId);
      return typeWatched(text, context, watchedBatch, [FOCUS_FRAME]);
    }
    async function inPage(fn, ...args) {
      const result = await retryTransient(() => withDebugger(tabId, () => cdp(tabId, "Runtime.evaluate", { expression: `(${fn})(...${JSON.stringify(args)})`, returnByValue: true, awaitPromise: true })));
      if (result?.exceptionDetails) throw pageError(result.exceptionDetails);
      return result?.result?.value;
    }
    async function guardFacts(point) {
      if (await ctx.host("isSealed", { tabId })) return { error: "the tab was just filled from the vault" };
      return withDebugger(tabId, () => readPageFacts((method, params) => cdp(tabId, method, params), point));
    }
    function actionRisk(action, args, point) {
      return judgeAction(action, args, () => guardFacts(point));
    }
    function mouseClick([x, y], options = {}) {
      const [button, pressed] = MOUSE_BUTTONS[options.button ?? "left"] ?? [];
      if (!button) throw new Error(`tab.clickAt button is left, right or middle, got ${options.button}`);
      const count = options.count ?? 1;
      const modifiers = mouseModifiers(options.modifiers);
      const commands = options.hovered ? [] : [{ method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x, y, modifiers } }];
      for (let clickCount = 1; clickCount <= count; clickCount++) {
        commands.push({ method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x, y, button, buttons: pressed, clickCount, modifiers } });
        commands.push({ method: "Input.dispatchMouseEvent", params: { type: "mouseReleased", x, y, button, buttons: 0, clickCount, modifiers } });
      }
      return commands;
    }
    async function hoverAndAim(point, nested) {
      await sendInput([{ method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: point[0], y: point[1] } }]);
      const aim = await inPage(pageAim, AIM_MS, nested);
      if (aim?.gone) return null;
      return { ...aim, hovered: Math.abs(aim.point[0] - point[0]) < 1 && Math.abs(aim.point[1] - point[1]) < 1 };
    }
    async function clickAt(target, options = {}) {
      if (Array.isArray(target)) return sendInput(mouseClick(target, options));
      if (isObject(target) && Number.isFinite(target.x)) return sendInput(mouseClick([target.x, target.y], options));
      if (typeof target !== "string") throw new Error(`tab.clickAt takes a CSS selector, [x, y] or { x, y } in page pixels, got ${inspect(target, { depth: 1 })}`);
      if (!MOUSE_BUTTONS[options.button ?? "left"]) throw new Error(`tab.clickAt button is left, right or middle, got ${options.button}`);
      const located = await inPage(pageLocate, { selector: target, scroll: true });
      if (!located) throw new Error(`tab.clickAt: no element matches ${JSON.stringify(target)}`);
      if (!located.point) throw new Error(`tab.clickAt: ${JSON.stringify(target)} has no size on the page (hidden, collapsed or display: none)`);
      const aim = await hoverAndAim(located.point, "");
      if (!aim) throw new Error(`tab.clickAt: ${JSON.stringify(target)} left the page when hovered`);
      await sendInput(mouseClick(aim.point, { ...options, hovered: aim.hovered }));
      if (aim.hit) return "ok";
      const [x, y] = aim.point.map(Math.round);
      return `clicked (${x}, ${y}), but ${aim.cover} is on top of ${JSON.stringify(target)} there: check that the click landed`;
    }
    async function trustedClick(element) {
      let spec = element;
      if (spec.tag === undefined) spec = (await snapshot(600, 0).catch(() => null))?.elements?.find(e => e.index === element.index);
      if (!spec?.tag || NATIVE_CLICK.has(spec.tag)) return false;
      const located = await inPage(pageLocate, { index: spec.index, tag: spec.tag, label: spec.label ?? "", interactive: INTERACTIVE, scroll: false }).catch(() => null);
      if (!located?.point) return false;
      const aim = await hoverAndAim(located.point, INTERACTIVE).catch(() => null);
      if (!aim?.hit) return false;
      await sendInput(mouseClick(aim.point, { hovered: aim.hovered }));
      return true;
    }
    async function cdpShot(options) {
      return withDebugger(tabId, async () => {
        const maxEdge = options.maxEdge ?? 1280;
        const params = { format: options.format === "png" ? "png" : "jpeg", quality: options.quality ?? 70, captureBeyondViewport: false };
        const metrics = await cdp(tabId, "Page.getLayoutMetrics").catch(() => null);
        const view = metrics?.cssVisualViewport ?? metrics?.visualViewport;
        const dpr = metrics?.contentSize?.width && metrics?.cssContentSize?.width ? metrics.contentSize.width / metrics.cssContentSize.width : 1;
        if (view?.clientWidth && view?.clientHeight) {
          const longest = Math.max(view.clientWidth, view.clientHeight) * dpr;
          if (longest > maxEdge) params.clip = { x: view.pageX ?? 0, y: view.pageY ?? 0, width: view.clientWidth, height: view.clientHeight, scale: maxEdge / longest };
        }
        let bytes = Buffer.from((await cdp(tabId, "Page.captureScreenshot", params)).data, "base64");
        const size = imageSize(bytes);
        if (size && Math.max(size.width, size.height) > maxEdge * 1.05 && params.format === "jpeg") bytes = await resizeJpeg(bytes, maxEdge);
        const mimeType = params.format === "png" ? "image/png" : "image/jpeg";
        if (options.emit === false) return { bytes, mimeType };
        await ctx.emitImage({ bytes, mimeType });
        return ctx.echo({ bytes, mimeType });
      });
    }
    async function visibleWindow() {
      const tab = (await userTabs()).find(t => t.id === tabId) ?? info;
      return tab.active && tab.windowId !== undefined ? { app: BRAVE, title: tab.title ?? "" } : null;
    }
    async function login(options = {}) {
      if (typeof options === "string") options = { item: options };
      const submit = options.submit !== false;
      const timeoutMs = options.timeoutMs ?? 15_000;
      const item = await ctx.resolveItem(options.item);
      const steps = [];
      const stop = new Error("stop");
      let snap = await snapshot(600, 0);
      const done = () => {
        const message = `${steps.join(" · ")}${snap?.url ? ` → ${snap.url}` : ""}`;
        ctx.write(message, "cua.login");
        return ctx.echo(message);
      };
      const fill = async (element, field) => {
        const reply = await ctx.host("fillTabCredential", { tabId, element: element.index, field, item });
        steps.push(`${field} ${reply}`);
        if (!/^filled/.test(reply)) throw stop;
      };
      const press = async afterIndex => {
        const button = findSubmit(snap.elements ?? [], afterIndex);
        if (!button) { steps.push("no submit button found; submit it yourself"); throw stop; }
        await quiet("click", button.index, null);
        steps.push(`clicked "${clip(button.label, 40)}"`);
      };
      const fieldsOf = s => loginFields(s.elements ?? []);
      const advance = async (field, gone) => {
        const url = snap.url;
        await press(field.index);
        return waitUntil(s => s.url !== url || !fieldsOf(s)[gone], Math.min(timeoutMs, 8000));
      };
      ctx.dirty.add(binding);
      settleNext = true;
      try {
        let fields = fieldsOf(snap);
        if (!fields.password && !fields.user && !fields.otp) throw new Error("No login form here (no username, password or code field); read the state");
        if (fields.user) await fill(fields.user, "username");
        if (fields.user && !fields.password && !fields.otp) {
          if (!submit) return done();
          await press(fields.user.index);
          const next = await waitUntil(s => { const f = fieldsOf(s); return f.password || f.otp; }, timeoutMs);
          if (!next) { steps.push("no password field appeared"); throw stop; }
          fields = fieldsOf(snap = next);
        }
        if (fields.password) {
          await fill(fields.password, "password");
          if (!submit) return done();
          const next = await advance(fields.password, "password");
          if (!next) { snap = await snapshot(600, 0).catch(() => snap); steps.push("password field still shown: check the page for an error"); throw stop; }
          fields = fieldsOf(snap = next);
        }
        if (options.totp === true && !fields.otp) {
          const next = await waitUntil(s => fieldsOf(s).otp, timeoutMs);
          if (next) fields = fieldsOf(snap = next);
        }
        if (options.totp !== false && fields.otp && !fields.password) {
          await fill(fields.otp, "totp");
          if (submit) snap = (await advance(fields.otp, "otp")) ?? snap;
        }
        settleNext = false;
        return done();
      } catch (error) {
        if (error === stop) return done();
        throw error;
      }
    }
    binding = Object.freeze({
      kind: "tab",
      id: tabId,
      get url() { return known.url; },
      get title() { return known.title; },
      [inspect.custom]: () => `[tab ${tabId}]`,
      async getAXState(options = {}) {
        const settle = options.settle ?? (options.auto && settleNext);
        settleNext = false;
        return pageState({ ...options, settle });
      },
      async query(options = {}) {
        if (typeof options === "string") options = { text: options };
        const snap = await snapshot(options.maxNodes ?? 2000);
        const needle = String(options.text ?? "").toLowerCase();
        const lines = renderTabParts(tabId, { ...snap, text: "" }, { all: true }).state.split("\n").slice(1);
        const matches = lines.filter(line => /^\d+ /.test(line) && (!needle || line.toLowerCase().includes(needle)) && (!options.role || line.split(" ")[1] === options.role)).slice(0, options.limit ?? 20);
        if (options.emit === false) return matches;
        ctx.write(matches.join("\n") || "(no matches)", "cua.query");
        return ctx.echo(matches);
      },
      async read(selector = null, options = {}) {
        if (isObject(selector)) { options = selector; selector = null; }
        const limit = options.limit ?? 6000, from = options.from ?? 0;
        async function readRaw(sel) {
          try { return await retryTransient(() => quiet("read", sel, null)); }
          catch (error) {
            if (!ERROR_PAGE.test(String(error?.message))) throw error;
            return { text: "(browser error page: the site did not load)" };
          }
        }
        let result = null, main = false;
        if (selector == null) {
          result = await readRaw("main, [role=main], article").catch(() => null);
          main = String(result?.text ?? "").trim().length >= 200;
          if (!main) result = await readRaw(null);
        } else result = await readRaw(selector);
        const text = compactText(result?.text ?? "");
        const slice = text.slice(from, from + limit);
        const rest = text.length - from - slice.length;
        const lines = [];
        if (main && from === 0) lines.push('(main content; tab.read("body") for the whole page)');
        lines.push(fenced(slice));
        if (rest > 0) lines.push(`… ${rest} more chars: tab.read(${selector == null ? "" : `${JSON.stringify(selector)}, `}{ from: ${from + slice.length} })`);
        if (options.emit === false) return slice;
        ctx.write(lines.join("\n"), "cua.text");
        return ctx.echo(slice);
      },
      click: target => act("click", target),
      fill: (target, value) => act("fill", target, String(value), "fill"),
      select: (target, value) => act("select", target, String(value), "fill"),
      check: (target, checked = true) => act("check", target, checked),
      async fillCredential(target, options = {}) {
        const element = await resolve(target, "fill");
        ctx.dirty.add(binding);
        return ctx.host("fillTabCredential", { tabId, element: element.index, field: options.field ?? "password", item: await ctx.resolveItem(options.item) });
      },
      login,
      waitFor,
      async run(steps, options = {}) {
        const plan = runSteps(steps);
        for (const [i, step] of plan.entries()) {
          try { await (step.name === "sleep" ? sleep(Number(step.args[0]) || 0) : binding[step.name](...step.args)); }
          catch (error) {
            ctx.dirty.add(binding);
            const done = i ? `steps 1–${i} ran; ` : "";
            if (error instanceof Error) error.message = `tab.run step ${i + 1}/${plan.length} ${stepLabel(step)} failed (${done}state follows): ${error.message}`;
            throw error;
          }
        }
        if (options.state === false) return "ok";
        return binding.getAXState({ auto: true, compact: options.state !== "full" });
      },
      press,
      type,
      clickAt,
      download: (url, options = {}) => options.stream ? streamDownload(tabId, url ?? known.url, options) : download(url ?? known.url, options),
      captureDownload: options => captureDownload(tabId, options),
      async evaluate(expression, ...args) {
        if (typeof expression === "function") expression = `(${expression})(...${JSON.stringify(args)})`;
        else if (typeof expression !== "string") throw new Error("tab.evaluate takes a JavaScript string or a function; it runs in the page, so pass cua values as extra arguments: tab.evaluate((sel) => document.querySelector(sel)?.textContent, \"h1\")");
        if (await ctx.host("isSealed", { tabId })) throw new Error("evaluate is off for this tab after a credential fill; navigate with tab.goto() first");
        return retryTransient(() => withDebugger(tabId, async () => {
          let result;
          try { result = await cdp(tabId, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }); }
          catch (error) {
            if (!/Timed out after \d+ms waiting for CDP/.test(error.message)) throw error;
            throw Object.assign(new Error("tab.evaluate: the page script did not finish within 10 s (a promise that never settles?); keep page scripts short and use tab.waitFor for slow content"), { cuaSource: "page" });
          }
          if (result?.exceptionDetails) throw pageError(result.exceptionDetails);
          return result?.result?.value;
        }));
      },
      async goto(url, options = {}) {
        if (typeof url !== "string" || !url) throw new Error(`tab.goto(url) needs a URL string, got ${inspect(url, { depth: 1 })}`);
        ctx.dirty.add(binding);
        await ctx.host("unseal", { tabId });
        const timeoutMs = options.timeoutMs ?? 15_000;
        const result = await ctx.obu("navigate", { tabId, url, timeoutMs }, timeoutMs + 3000);
        if (result?.download) return savedDownload(result.download, options);
        if (result?.url) Object.assign(known, { url: result.url, title: result.title ?? "" });
        if (result?.loaded !== false) return "ok";
        ctx.write(`(tab ${tabId} still loading after ${timeoutMs} ms)`, "cua.state");
        return "loading";
      },
      async screenshot(options = {}) {
        const window = options.cdp ? null : await visibleWindow();
        return window ? ctx.capture(window, options) : cdpShot(options);
      },
      async pilot(goal, options = {}) {
        if (await ctx.host("isSealed", { tabId })) throw new Error("pilot is off for this tab after a credential fill; navigate with tab.goto() first");
        if (isVaultUrl(known.url)) throw new Error("pilot is off for password manager pages");
        const maxEdge = options.maxEdge ?? 768;
        const capture = async () => withDebugger(tabId, async () => {
          const metrics = await cdp(tabId, "Page.getLayoutMetrics", {}).catch(() => null);
          const vp = metrics?.cssVisualViewport ?? metrics?.visualViewport ?? { clientWidth: 1280, clientHeight: 800 };
          const dpr = metrics?.contentSize?.width && metrics?.cssContentSize?.width ? metrics.contentSize.width / metrics.cssContentSize.width : 1;
          const params = { format: "jpeg", quality: Math.round((options.quality ?? 0.6) * 100), captureBeyondViewport: false };
          if (vp?.clientWidth && vp?.clientHeight) {
            const longest = Math.max(vp.clientWidth, vp.clientHeight) * dpr;
            if (longest > maxEdge) params.clip = { x: vp.pageX ?? 0, y: vp.pageY ?? 0, width: vp.clientWidth, height: vp.clientHeight, scale: maxEdge / longest };
          }
          const shot = await cdp(tabId, "Page.captureScreenshot", params);
          const bytes = Buffer.from(shot.data, "base64");
          return { base64: shot.data, bytes, mimeType: "image/jpeg", width: vp.clientWidth || 1280, height: vp.clientHeight || 800 };
        });
        const mapPt = (x, y, shot) => [Math.round(Number(x) / 1000 * (shot?.width || 1280)), Math.round(Number(y) / 1000 * (shot?.height || 800))];
        let typingContext = null;
        const execute = async (action, args, shot) => {
          switch (action) {
            case "click": {
              const [x, y] = mapPt(args.x, args.y, shot);
              return clickAt([x, y], { button: args.button ?? "left", count: Number(args.count ?? 1) });
            }
            case "hover": {
              const [x, y] = mapPt(args.x, args.y, shot);
              return sendInput([{ method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x, y } }]);
            }
            case "drag": {
              const [x1, y1] = mapPt(args.from_x, args.from_y, shot);
              const [x2, y2] = mapPt(args.to_x, args.to_y, shot);
              const [button, buttons] = MOUSE_BUTTONS[args.button ?? "left"] ?? MOUSE_BUTTONS.left;
              const cmds = [
                { method: "Input.dispatchMouseEvent", params: { type: "mouseMoved", x: x1, y: y1 } },
                { method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: x1, y: y1, button, buttons, clickCount: 1 } },
              ];
              for (let s = 1; s <= 6; s++) {
                cmds.push({
                  method: "Input.dispatchMouseEvent",
                  params: { type: "mouseMoved", x: Math.round(x1 + (x2 - x1) * s / 6), y: Math.round(y1 + (y2 - y1) * s / 6), button, buttons },
                  delayMs: 12,
                });
              }
              cmds.push({ method: "Input.dispatchMouseEvent", params: { type: "mouseReleased", x: x2, y: y2, button, buttons: 0, clickCount: 1 } });
              return sendInput(cmds);
            }
            case "scroll": {
              const [x, y] = mapPt(args.x, args.y, shot);
              const pages = Number(args.pages ?? 1);
              const delta = Math.round(480 * pages);
              const dir = String(args.direction ?? "down").toLowerCase();
              const deltaX = dir === "left" ? -delta : dir === "right" ? delta : 0;
              const deltaY = dir === "up" ? -delta : dir === "down" ? delta : 0;
              return sendInput([{ method: "Input.dispatchMouseEvent", params: { type: "mouseWheel", x, y, deltaX, deltaY } }]);
            }
            case "type_text":
              return typeChecked(String(args.text ?? ""), typingContext);
            case "press_key": {
              const read = readKey(String(args.key ?? ""));
              if (read.error) throw new Error(read.error);
              return press(read.canonical);
            }
            default:
              throw new Error(`Unsupported tab pilot action "${action}"`);
          }
        };
        const guard = async (action, args, shot) => {
          if (action === "drag") {
            return await actionRisk("click", args, mapPt(args.from_x, args.from_y, shot)) ?? actionRisk("click", args, mapPt(args.to_x, args.to_y, shot));
          }
          typingContext = null;
          return judgeAction(action, args, async () => {
            const facts = await guardFacts(action === "click" ? mapPt(args.x, args.y, shot) : null);
            if (action === "type_text") typingContext = facts?.context ?? null;
            return facts;
          });
        };
        const result = await runPilot({ goal, capture, execute, guard, scope: `tab:${tabId}`, options });
        if (options.flushState !== true) ctx.dirty.delete(binding);
        const summaryLine = `pilot [${result.status}] ${result.steps} steps in ${result.ms} ms — ${result.summary}`;
        if (options.emit !== false) {
          ctx.write(summaryLine, "cua.pilot");
          if (result.lastShot?.bytes) await ctx.emitImage({ bytes: result.lastShot.bytes, mimeType: result.lastShot.mimeType });
        }
        const out = { ok: result.ok, status: result.status, summary: result.summary, ...(result.confirm ? { confirm: result.confirm, label: result.label } : {}), steps: result.steps, ms: result.ms, trace: result.trace };
        return options.emit !== false ? ctx.echo(out) : out;
      },
      actionRisk,
      async record(options = {}) {
        const window = options.cdp ? null : await visibleWindow();
        if (window) return ctx.recordWindow(window, options);
        const started = await ctx.host("startTabRecording", { tabId, fps: options.fps ?? 8, maxSeconds: options.maxSeconds ?? 120, maxEdge: options.maxEdge ?? 1280, maxMB: options.maxMB ?? 100 });
        return Object.freeze({ id: started.id, path: started.path, stop: () => ctx.host("stopTabRecording", { id: started.id }, 120_000) });
      },
      close: options => closeTabs([tabId], options),
    });
    return { binding, baseline: () => pageState({ full: true, emit: false, baseline: true }) };
  }

  async function findTab(reference) {
    const tabs = await userTabs();
    reference = numericId(reference);
    if (Number.isSafeInteger(reference)) {
      const tab = tabs.find(t => t.id === reference);
      if (!tab) throw closedTab(new Error("No tab with id"), reference);
      return tab;
    }
    if (isObject(reference) && reference.url) {
      const matches = tabs.filter(t => t.url === reference.url);
      if (matches.length !== 1) throw new Error(`${matches.length} tabs have URL ${reference.url}`);
      return matches[0];
    }
    const needle = String(isObject(reference) ? reference.title : reference).toLowerCase();
    const matches = tabs.filter(t => (t.title ?? "").toLowerCase().includes(needle) || (t.url ?? "").toLowerCase().includes(needle));
    if (matches.length === 0) throw new Error(`No tab matches "${needle}"`);
    if (matches.length > 1) throw new Error(`${matches.length} tabs match "${needle}": ${matches.slice(0, 5).map(t => `${t.id} ${clip(t.title, 40)}`).join("; ")}. Pass a tab id.`);
    return matches[0];
  }

  async function claim(info) {
    try { return await onTab("claimUserTab", { tabId: info.id, takeOverIdle: true }); }
    catch (error) {
      const owner = /already part of browser session (cua-\d+)/.exec(error.message)?.[1];
      if (!owner) throw error;
      if (await ctx.host("sessionAlive", { session: owner })) throw new Error(`Tab ${info.id} belongs to another agent's running cua session (${owner}); leave it alone and open your own: cua.open(${JSON.stringify(info.url ?? "")})`);
      return onTab("claimUserTab", { tabId: info.id, takeOver: owner });
    }
  }

  function normUrl(raw) {
    try {
      const u = new URL(raw);
      const p = u.pathname.replace(/\/+$/, "") || "/";
      return { exact: `${u.origin}${p}${u.search}`, path: `${u.origin}${p}` };
    } catch { return null; }
  }

  async function findReusableTabs(url) {
    const want = normUrl(url);
    if (!want) return [];
    const tabs = await userTabs();
    const exact = [], samePath = [];
    for (const t of tabs) {
      const got = normUrl(t.url ?? "");
      if (!got) continue;
      if (got.exact === want.exact) exact.push(t);
      else if (got.path === want.path) samePath.push(t);
    }
    return [...exact, ...samePath];
  }

  const formatTab = (t, owned) => `${t.id}${t.active ? "*" : ""} ${clip(t.title, 70)} — ${clip(t.url, 90)}${t.tabGroup ? ` [group ${t.tabGroup}${t.tabGroup === "ADE" && owned?.has(t.id) ? ", this thread" : ""}]` : ""}`;

  function dataUrl(url) {
    const m = /^data:([^,]*?)(;base64)?,(.*)$/is.exec(url);
    if (!m) throw new Error(`download(url): malformed data: URL ${clip(url, 60)}`);
    const contentType = m[1] || "text/plain;charset=US-ASCII";
    const bytes = m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m[3]), "utf8");
    return { ok: true, status: 200, contentType, base64: bytes.toString("base64"), finalUrl: null };
  }

  async function download(url, options = {}) {
    if (options.stream) {
      const tab = opened(await ctx.obu("createTab", {}));
      let result;
      try { result = await streamDownload(tab.id, url, options); }
      catch (error) { await closeTabs([tab.id], {}).catch(() => {}); throw error; }
      if (result.status === "done") await closeTabs([tab.id], {}).catch(() => {});
      return result;
    }
    if (typeof url !== "string" || !/^(https?|data):/i.test(url)) throw new Error(`download(url) needs an http(s) or data: URL, got ${inspect(url, { depth: 1 })}`);
    const timeoutMs = options.timeoutMs ?? 60_000;
    const remote = /^data:/i.test(url) ? dataUrl(url) : await ctx.obu("fetchResource", { url, timeoutMs, ...(options.maxBytes ? { maxBytes: options.maxBytes } : {}) }, timeoutMs + 10_000);
    if (!remote?.ok && !options.allowError) throw new Error(`download: ${url} answered HTTP ${remote?.status}${remote?.finalUrl && remote.finalUrl !== url ? ` from ${clip(remote.finalUrl.split("?")[0], 100)}` : ""}${remote?.status === 429 ? " (rate limited: wait before retrying)" : ""}; nothing saved`);
    const bytes = Buffer.from(remote.base64 ?? "", "base64");
    const file = downloadTarget(options, remote);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, bytes);
    const saved = { path: file, size: bytes.length, contentType: remote.contentType ?? null, status: remote.status, finalUrl: remote.finalUrl ?? (/^data:/i.test(url) ? null : url) };
    if (options.text) saved.text = bytes.toString("utf8");
    if (options.emit === false) return saved;
    ctx.write(`saved ${file} (${bytes.length} bytes${remote.contentType ? `, ${remote.contentType.split(";")[0]}` : ""})`, "cua.download");
    return ctx.echo(saved);
  }

  const DOWNLOAD_ENDED = new Set(["done", "failed", "cancelled"]);

  async function captureDownload(tabId, options = {}) {
    if (!isObject(options)) throw new Error("tab.captureDownload(options) takes { to, name, overwrite, resumeFrom, timeoutMs, resumes, readTimeoutMs }");
    const tuning = Object.fromEntries(["resumes", "readTimeoutMs", "chunkBytes"].filter(key => Number.isSafeInteger(options[key]) && options[key] >= 0).map(key => [key, options[key]]));
    const started = await ctx.host("startTabDownload", { tabId, to: options.to ?? null, name: options.name ?? null, overwrite: options.overwrite === true, resumeFrom: options.resumeFrom ?? null, timeoutMs: options.timeoutMs ?? 10 * 60_000, ...tuning }, 20_000);
    const id = started.id;
    const status = (waitMs = 0) => ctx.host("tabDownloadStatus", { id, waitMs }, waitMs + 10_000);
    async function wait(waitOptions = {}) {
      const budget = waitBudget(waitOptions.timeoutMs ?? 6 * 3600_000, ctx.budget?.() ?? Infinity, 5000);
      const deadline = Date.now() + budget.ms;
      let view = await status();
      while (!DOWNLOAD_ENDED.has(view.status) && Date.now() < deadline) view = await status(Math.min(30_000, Math.max(0, deadline - Date.now())));
      if (view.status === "failed" || view.status === "cancelled") throw Object.assign(new Error(`download capture ${id} ${view.status}${view.error ? `: ${view.error}` : ""}; nothing saved`), { cuaSource: "page" });
      if (view.status !== "done") {
        if (waitOptions.emit !== false) ctx.write(`(download ${id} ${view.status}: ${view.bytes}${view.expected ? ` of ${view.expected}` : ""} bytes so far${budget.note}; call wait() again in the next cua call)`, "cua.download");
        return view;
      }
      if (waitOptions.emit !== false) ctx.write(`saved ${view.path} (${view.bytes} bytes${view.contentType ? `, ${view.contentType.split(";")[0]}` : ""}, ${view.seconds} s)`, "cua.download");
      return view;
    }
    return Object.freeze({ id, status: () => status(), wait, cancel: () => ctx.host("cancelTabDownload", { id }, 60_000) });
  }

  async function streamDownload(tabId, url, options = {}) {
    if (typeof url !== "string" || !/^https?:/i.test(url)) throw new Error(`download(url, { stream: true }) needs an http(s) URL, got ${inspect(url, { depth: 1 })}`);
    const capture = await captureDownload(tabId, options);
    try { await ctx.obu("navigate", { tabId, url, timeoutMs: 5000 }, 10_000); }
    catch (error) { await capture.cancel().catch(() => {}); throw error; }
    const view = await capture.wait({ timeoutMs: options.timeoutMs, emit: options.emit });
    return view.status === "done" ? view : { ...view, capture };
  }

  async function savedDownload(blocked, options = {}) {
    ctx.write(`(${blocked.url} is a file download: the browser download was stopped before any save dialog; fetching it with cua.download instead)`, "cua.state");
    return download(blocked.url, options.download ?? {});
  }

  const opened = tab => {
    if (!Number.isSafeInteger(tab?.id)) throw new Error("The browser bridge created no tab; check cua_status and try again");
    return tab;
  };

  async function created(url, options) {
    ctx.showDocs();
    if (url != null && typeof url !== "string") throw new Error(`cua.open(url) needs a URL string, got ${inspect(url, { depth: 1 })}`);
    if (!url) return bind(opened(await ctx.obu("createTab", {})));
    const timeoutMs = options.timeoutMs ?? 15_000;
    const tab = opened(await ctx.obu("createTab", { url, wait: true, timeoutMs }, timeoutMs + 3000));
    if (tab.download) {
      await savedDownload(tab.download, options);
      return { ...bind(tab), download: true };
    }
    if (tab.loaded === false) ctx.write(`(tab ${tab.id} still loading after ${timeoutMs} ms)`, "cua.state");
    return bind(tab);
  }

  function tabIdOf(entry) {
    entry = numericId(entry);
    if (Number.isSafeInteger(entry)) return entry;
    if (isObject(entry) && Number.isSafeInteger(entry.id)) return entry.id;
    if (isObject(entry) && Number.isSafeInteger(entry.tabId)) return entry.tabId;
    throw new Error(`closeTabs expects a tab, tab id, or array of them, got ${inspect(entry, { depth: 1 })}`);
  }

  async function closeTabs(targets, options = {}) {
    const list = Array.isArray(targets) ? targets : [targets];
    if (!list.length) return { closed: [], skipped: [] };
    const tabIds = [...new Set(list.map(tabIdOf))];
    const extra = options?.userApproved === true ? { allowUserTabs: true } : {};
    let result;
    try { result = await ctx.obu("closeTabs", { tabIds, ...extra }); }
    catch (error) {
      const owner = /already part of browser session (cua-\d+)/.exec(String(error?.message))?.[1];
      if (!owner) throw error;
      if (await ctx.host("sessionAlive", { session: owner })) throw new Error(`Tab belongs to another agent's running cua session (${owner}); leave it alone`);
      result = await ctx.obu("closeTabs", { tabIds, takeOver: owner, ...extra });
    }
    const gone = new Set([...(result?.closed ?? tabIds), ...(result?.skipped ?? [])]);
    for (const id of gone) {
      ctx.forget(`tab:${id}`);
      ctx.attached.delete(id);
      for (const binding of [...ctx.dirty]) if (binding.kind === "tab" && binding.id === id) ctx.dirty.delete(binding);
    }
    return result ?? { closed: tabIds, skipped: [] };
  }

  async function finishOpen(binding, baseline, options = {}) {
    if (options.state !== false) await binding.getAXState({ full: true, viewport: options.viewport });
    else {
      const learned = ctx.recipes?.hint(binding.url);
      ctx.write([...(await baseline()).split("\n").filter((line, i) => i === 0 || line.startsWith("(bot check page")), ...(learned ? [learned] : [])].join("\n"), "cua.state");
    }
    if (options.text) await binding.read(typeof options.text === "string" ? options.text : null);
    if (options.shot) await binding.screenshot(isObject(options.shot) ? options.shot : { maxEdge: 800 });
    return binding;
  }

  async function openNew(url, options = {}) {
    const { binding, baseline, download: wasDownload } = await created(url, options);
    if (wasDownload) return binding;
    return finishOpen(binding, baseline, options);
  }

  async function useTab(reference, options = {}) {
    ctx.showDocs();
    if (typeof reference === "string" && /^https?:/i.test(reference.trim())) {
      const candidates = await findReusableTabs(reference.trim());
      if (candidates.length) {
        const own = new Set(((await ctx.obu("getTabs", {})) ?? []).map(t => t.id));
        for (const info of candidates) {
          if (!own.has(info.id)) {
            try { await claim(info); }
            catch (error) {
              if (/belongs to another agent's running cua session/.test(String(error?.message))) continue;
              throw error;
            }
          }
          const { binding, baseline } = bind(info);
          return finishOpen(binding, baseline, options);
        }
      }
      return openNew(reference.trim(), options);
    }
    const info = await findTab(reference);
    const own = new Set(((await ctx.obu("getTabs", {})) ?? []).map(t => t.id));
    if (!own.has(info.id)) await claim(info);
    const { binding, baseline } = bind(info);
    return finishOpen(binding, baseline, options);
  }

  return {
    async getTab(reference, options = {}) {
      ctx.showDocs();
      const info = await findTab(reference);
      const own = new Set(((await ctx.obu("getTabs", {})) ?? []).map(t => t.id));
      if (!own.has(info.id)) await claim(info);
      const { binding } = bind(info);
      if (options.initialState !== false) await binding.getAXState({ full: true, ...options });
      return binding;
    },
    async createTab(url, options = {}) {
      const { binding } = await created(url, options);
      if (options.initialState !== false) await binding.getAXState({ full: true });
      return binding;
    },
    async open(url, options = {}) {
      if (options.reuse === true) return useTab(url, options);
      return openNew(url, options);
    },
    useTab,
    download,
    closeTabs,
    async listTabs(options = {}) {
      const tabs = await userTabs();
      if (options.emit === false) return tabs;
      const owned = new Set((await ctx.host("ownedAdeTabs", {}).catch(() => [])) ?? []);
      ctx.write(tabs.map(t => formatTab(t, owned)).join("\n") || "(no tabs)", "cua.state");
      return ctx.echo(tabs);
    },
    tabs(options = {}) {
      return this.listTabs(options);
    },
    async finalize(options = {}) {
      const keep = (options.keep ?? []).map(entry => isObject(entry) ? { tabId: numericId(entry.tabId ?? entry.id), status: entry.status ?? "handoff" } : { tabId: numericId(entry), status: "handoff" });
      await ctx.obu("finalizeTabs", { keep });
      ctx.forget("tab:");
      for (const binding of [...ctx.dirty]) if (binding.kind === "tab") ctx.dirty.delete(binding);
      ctx.attached.clear();
      return "ok";
    },
  };
}
