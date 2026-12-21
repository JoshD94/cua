import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const BG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "background.js");

function createChromeEnv({ stallFirstRemove = false, failExecuteScript = false } = {}) {
  const state = {
    nextTabId: 2000,
    nextGroupId: 200,
    tabs: new Map(),
    groups: new Map(),
    localStorage: {},
    sessionStorage: {},
    attached: new Set(),
    scriptCalls: [],
    cdpCalls: [],
    updateCalls: [],
    removeCalls: [],
    discardCalls: [],
    order: [],
    onActivated: [],
    onCreated: [],
    onRemoved: [],
    onUpdated: [],
    onDebuggerEvent: [],
    onDebuggerDetach: [],
    stalledRemoveCount: 0,
    releaseStalledRemove: null
  };

  const prune = () => {
    for (const [id] of state.groups) {
      if (![...state.tabs.values()].some((t) => t.groupId === id)) state.groups.delete(id);
    }
  };

  const chrome = {
    storage: {
      local: {
        async get(key) {
          if (typeof key === "string") return key in state.localStorage ? { [key]: state.localStorage[key] } : {};
          return { ...state.localStorage };
        },
        async set(obj) {
          Object.assign(state.localStorage, obj);
        }
      },
      session: {
        async get(key) {
          if (typeof key === "string") return key in state.sessionStorage ? { [key]: state.sessionStorage[key] } : {};
          return { ...state.sessionStorage };
        },
        async set(obj) {
          Object.assign(state.sessionStorage, obj);
        }
      }
    },
    windows: {
      async getAll() {
        return [{ id: 1, focused: true, type: "normal", alwaysOnTop: false, state: "normal" }];
      },
      onRemoved: { addListener() {} }
    },
    tabs: {
      async create({ windowId, url, active }) {
        const id = state.nextTabId++;
        const tab = { id, windowId, groupId: -1, url: url ?? "about:blank", status: "complete", active: Boolean(active) };
        state.tabs.set(id, tab);
        return { ...tab };
      },
      async get(id) {
        const tab = state.tabs.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}.`);
        return { ...tab };
      },
      async query(filter = {}) {
        return [...state.tabs.values()]
          .filter((t) => typeof filter.groupId !== "number" || t.groupId === filter.groupId)
          .filter((t) => typeof filter.windowId !== "number" || t.windowId === filter.windowId)
          .filter((t) => typeof filter.active !== "boolean" || t.active === filter.active)
          .map((t) => ({ ...t }));
      },
      async update(id, patch = {}) {
        const tab = state.tabs.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}.`);
        state.updateCalls.push({ id, patch: { ...patch } });
        state.order.push({ op: "tabs.update", id, patch: { ...patch } });
        if (patch.active === true) {
          for (const other of state.tabs.values()) {
            if (other.windowId === tab.windowId) other.active = other.id === id;
          }
        }
        Object.assign(tab, patch);
        if (patch.url) {
          tab.status = "loading";
          setTimeout(() => {
            for (const fn of [...state.onUpdated]) fn(id, { status: "loading", url: patch.url }, { ...tab });
            tab.status = "complete";
            for (const fn of [...state.onUpdated]) fn(id, { status: "complete" }, { ...tab });
          }, 15);
        }
        return { ...tab };
      },
      async remove(ids) {
        for (const id of [].concat(ids)) {
          state.removeCalls.push(id);
          state.order.push({ op: "tabs.remove", id });
          if (stallFirstRemove && state.stalledRemoveCount === 0) {
            state.stalledRemoveCount += 1;
            await new Promise((resolve) => {
              state.releaseStalledRemove = resolve;
            });
          }
          const tab = state.tabs.get(id);
          state.tabs.delete(id);
          state.attached.delete(id);
          prune();
          if (tab) {
            for (const fn of state.onRemoved) fn(id, { windowId: tab.windowId, isWindowClosing: false });
          }
        }
      },
      async discard(id) {
        state.discardCalls.push(id);
        state.order.push({ op: "tabs.discard", id });
        const existing = state.tabs.get(id);
        state.releaseStalledRemove?.();
        if (!existing) return null;
        const replacementId = state.nextTabId++;
        const replacement = { ...existing, id: replacementId, discarded: true };
        state.tabs.delete(id);
        state.tabs.set(replacementId, replacement);
        return { ...replacement };
      },
      async group({ groupId, tabIds, createProperties }) {
        const ids = [].concat(tabIds);
        let gid = groupId;
        if (typeof gid !== "number") {
          gid = state.nextGroupId++;
          const windowId = createProperties?.windowId ?? state.tabs.get(ids[0])?.windowId ?? 1;
          state.groups.set(gid, { id: gid, windowId, title: "", color: "grey", collapsed: false });
        }
        for (const id of ids) {
          const t = state.tabs.get(id);
          if (t) t.groupId = gid;
        }
        prune();
        return gid;
      },
      async ungroup(ids) {
        for (const id of [].concat(ids)) {
          const t = state.tabs.get(id);
          if (t) t.groupId = -1;
        }
        prune();
      },
      onActivated: { addListener(fn) { state.onActivated.push(fn); } },
      onCreated: { addListener(fn) { state.onCreated.push(fn); } },
      onRemoved: { addListener(fn) { state.onRemoved.push(fn); } },
      onUpdated: {
        addListener(fn) { state.onUpdated.push(fn); },
        removeListener(fn) { state.onUpdated = state.onUpdated.filter((x) => x !== fn); }
      }
    },
    tabGroups: {
      async get(id) {
        const g = state.groups.get(id);
        if (!g) throw new Error(`No group ${id}`);
        return { ...g };
      },
      async query(filter = {}) {
        return [...state.groups.values()]
          .filter((g) => (typeof filter.windowId !== "number" || g.windowId === filter.windowId) && (typeof filter.title !== "string" || g.title === filter.title))
          .map((g) => ({ ...g }));
      },
      async update(id, patch) {
        const g = state.groups.get(id);
        if (!g) throw new Error(`No group ${id}`);
        Object.assign(g, patch);
        return { ...g };
      }
    },
    scripting: {
      async executeScript(details) {
        state.scriptCalls.push({
          tabId: details.target.tabId,
          allFrames: details.target.allFrames,
          world: details.world,
          injectImmediately: details.injectImmediately,
          funcName: details.func?.name,
          args: details.args
        });
        state.order.push({ op: "executeScript", tabId: details.target.tabId, args: details.args });
        if (failExecuteScript) throw new Error("Cannot access frame");
        return [{ result: null }];
      }
    },
    debugger: {
      async attach({ tabId }) {
        state.attached.add(tabId);
        state.order.push({ op: "debugger.attach", tabId });
      },
      async detach({ tabId }) {
        state.attached.delete(tabId);
        state.order.push({ op: "debugger.detach", tabId });
      },
      async sendCommand(target, method, params) {
        state.cdpCalls.push({ tabId: target.tabId, method, params });
        state.order.push({ op: "cdp", tabId: target.tabId, method, params });
        if (method === "Page.handleJavaScriptDialog" && params?.accept) {
          state.releaseStalledRemove?.();
        }
        return {};
      },
      onEvent: { addListener(fn) { state.onDebuggerEvent.push(fn); } },
      onDetach: { addListener(fn) { state.onDebuggerDetach.push(fn); } }
    },
    downloads: { onDeterminingFilename: { addListener() {} } },
    runtime: {
      id: "ext",
      onInstalled: { addListener() {} },
      onMessage: { addListener() {} },
      connectNative: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {} })
    },
    alarms: { create: () => Promise.resolve(), onAlarm: { addListener() {} } }
  };

  return { chrome, state };
}

async function boot(options = {}) {
  const { chrome, state } = createChromeEnv(options);
  const bgSource = await readFile(BG_PATH, "utf8");
  const context = vm.createContext({
    chrome,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    URL,
    crypto: globalThis.crypto,
    Date
  });
  vm.runInContext(
    `${bgSource}\nglobalThis.BrowserBackend = BrowserBackend;\nglobalThis.backendInstance = backend;\nglobalThis.setPageDialogSuppression = setPageDialogSuppression;`,
    context
  );
  const backend = context.backendInstance;
  await backend.store.ready;
  await new Promise((r) => setTimeout(r, 15));
  return { backend, state, chrome, context };
}

const call = (sessionId, extra = {}) => ({ session_id: sessionId, turn_id: "t1", ...extra });

test("setPageDialogSuppression neutralizes pre-existing and future beforeunload listeners, body handlers, and child frames, then restores on disable", async () => {
  const { context } = await boot();
  const called = [];
  let nativeOnBeforeUnload = () => "stay";
  let nativeBodyOnBeforeUnload = () => "body-stay";
  let childOnBeforeUnload = () => "child-stay";

  function makeFakeWindow(getHandler, setHandler) {
    function FakeEventTarget() {}
    FakeEventTarget.prototype.addEventListener = function (type, fn) {
      called.push(["addEventListener", type, fn]);
    };
    function FakeEvent(type) {
      this.type = type;
      this.defaultPrevented = false;
    }
    FakeEvent.prototype.preventDefault = function () {
      this.defaultPrevented = true;
    };
    function FakeBeforeUnloadEvent() {
      FakeEvent.call(this, "beforeunload");
      this._ret = "";
    }
    FakeBeforeUnloadEvent.prototype = Object.create(FakeEvent.prototype);
    FakeBeforeUnloadEvent.prototype.constructor = FakeBeforeUnloadEvent;
    FakeBeforeUnloadEvent.prototype.preventDefault = function () {
      this.defaultPrevented = true;
    };
    Object.defineProperty(FakeBeforeUnloadEvent.prototype, "returnValue", {
      configurable: true,
      get() { return this._ret; },
      set(v) { this._ret = String(v); }
    });
    function FakeHTMLBodyElement() {}
    Object.defineProperty(FakeHTMLBodyElement.prototype, "onbeforeunload", {
      configurable: true,
      get() { return nativeBodyOnBeforeUnload; },
      set(v) { nativeBodyOnBeforeUnload = v; }
    });
    function FakeWindow() {}
    Object.defineProperty(FakeWindow.prototype, "onbeforeunload", {
      configurable: true,
      get: getHandler,
      set: setHandler
    });
    const win = Object.create(FakeWindow.prototype);
    win.Window = FakeWindow;
    win.EventTarget = FakeEventTarget;
    win.Event = FakeEvent;
    win.BeforeUnloadEvent = FakeBeforeUnloadEvent;
    win.HTMLBodyElement = FakeHTMLBodyElement;
    win.document = { body: Object.create(FakeHTMLBodyElement.prototype) };
    win.frames = [];
    win.alert = () => called.push(["alert"]);
    win.confirm = () => { called.push(["confirm"]); return false; };
    win.prompt = () => { called.push(["prompt"]); return "x"; };
    win.print = () => called.push(["print"]);
    win.focus = () => called.push(["focus"]);
    return win;
  }

  const fakeWin = makeFakeWindow(() => nativeOnBeforeUnload, (v) => { nativeOnBeforeUnload = v; });
  fakeWin.top = fakeWin;
  const childWin = makeFakeWindow(() => childOnBeforeUnload, (v) => { childOnBeforeUnload = v; });
  childWin.top = fakeWin;
  fakeWin.frames = [childWin];

  const runSuppression = (win, enabled) => {
    const fn = vm.runInNewContext(`(${context.setPageDialogSuppression.toString()})`, { window: win });
    fn(enabled);
  };

  const untouchedWin = makeFakeWindow(() => nativeOnBeforeUnload, (v) => { nativeOnBeforeUnload = v; });
  untouchedWin.top = untouchedWin;
  runSuppression(untouchedWin, false);
  assert.equal(typeof nativeOnBeforeUnload, "function", "disabling on an unpatched window must not clear onbeforeunload");
  assert.equal(untouchedWin.__obuDialogGuard, undefined);

  runSuppression(fakeWin, true);
  assert.equal(nativeOnBeforeUnload, null, "pre-existing onbeforeunload must be cleared");
  assert.equal(nativeBodyOnBeforeUnload, null, "pre-existing body.onbeforeunload must be cleared");
  assert.equal(childOnBeforeUnload, null, "same-origin child frame onbeforeunload must be cleared");
  fakeWin.onbeforeunload = () => "block";
  fakeWin.document.body.onbeforeunload = () => "block";
  assert.equal(nativeOnBeforeUnload, null, "new onbeforeunload assignment must be blocked");
  assert.equal(nativeBodyOnBeforeUnload, null, "new body.onbeforeunload assignment must be blocked");
  assert.equal(fakeWin.onbeforeunload, null);

  fakeWin.EventTarget.prototype.addEventListener.call(fakeWin, "beforeunload", () => {});
  fakeWin.EventTarget.prototype.addEventListener.call(fakeWin, "click", () => {});
  assert.equal(called.filter((c) => c[0] === "addEventListener" && c[1] === "beforeunload").length, 0);
  assert.equal(called.filter((c) => c[0] === "addEventListener" && c[1] === "click").length, 1);

  const evt = new fakeWin.BeforeUnloadEvent();
  evt.preventDefault();
  fakeWin.Event.prototype.preventDefault.call(evt);
  evt.returnValue = "Changes you made may not be saved.";
  assert.equal(evt.defaultPrevented, false, "BeforeUnloadEvent.preventDefault must be neutralized");
  assert.equal(evt.returnValue, "", "BeforeUnloadEvent.returnValue must stay empty");

  fakeWin.alert("hi");
  assert.equal(fakeWin.confirm("sure?"), true);
  assert.equal(fakeWin.prompt("name?"), null);
  fakeWin.print();
  fakeWin.focus();
  assert.equal(called.filter((c) => ["alert", "confirm", "prompt", "print", "focus"].includes(c[0])).length, 0);

  runSuppression(fakeWin, false);
  fakeWin.onbeforeunload = () => "restored";
  fakeWin.document.body.onbeforeunload = () => "body-restored";
  assert.equal(typeof nativeOnBeforeUnload, "function");
  assert.equal(typeof nativeBodyOnBeforeUnload, "function");
  const evt2 = new fakeWin.BeforeUnloadEvent();
  evt2.preventDefault();
  evt2.returnValue = "Leave?";
  assert.equal(evt2.defaultPrevented, true);
  assert.equal(evt2.returnValue, "Leave?");
  assert.equal(fakeWin.confirm("sure?"), false);
  assert.equal(fakeWin.prompt("name?"), "x");
  fakeWin.alert("hi");
  fakeWin.print();
  fakeWin.focus();
  assert.equal(called.filter((c) => c[0] === "alert").length, 1);
  assert.equal(called.filter((c) => c[0] === "focus").length, 1);
});

test("navigate and finalizeTabs disarm beforeunload in MAIN world across all frames before mutating agent tabs", async () => {
  const { backend, state } = await boot();
  state.tabs.set(900, { id: 900, windowId: 1, groupId: -1, url: "https://x.com/home", active: true });
  await backend.seedActiveTabs();

  const tab = await backend.createTab(call("cua-1", { url: "https://drive.google.com/drive/u/1/recent", wait: true }));
  state.order.length = 0;

  await backend.navigate(call("cua-1", { tabId: tab.id, url: "https://docs.google.com/document/d/1" }));
  const disarmIdx = state.order.findIndex((e) => e.op === "executeScript" && e.tabId === tab.id && e.args?.[0] === true);
  const navIdx = state.order.findIndex((e) => e.op === "tabs.update" && e.id === tab.id && e.patch?.url);
  assert.ok(disarmIdx !== -1 && navIdx !== -1 && disarmIdx < navIdx, "disarm must run before chrome.tabs.update");
  const scriptCall = state.scriptCalls.find((c) => c.tabId === tab.id && c.funcName === "setPageDialogSuppression");
  assert.equal(scriptCall.world, "MAIN");
  assert.equal(scriptCall.allFrames, true);

  state.order.length = 0;
  await backend.finalizeTabs(call("cua-1", { keep: [] }));
  const closeDisarmIdx = state.order.findIndex((e) => e.op === "executeScript" && e.tabId === tab.id && e.args?.[0] === true);
  const removeIdx = state.order.findIndex((e) => e.op === "tabs.remove" && e.id === tab.id);
  assert.ok(closeDisarmIdx !== -1 && removeIdx !== -1 && closeDisarmIdx < removeIdx, "disarm must run before chrome.tabs.remove");
  assert.equal(state.tabs.has(tab.id), false);
  assert.equal(state.tabs.get(900).active, true);
});

test("claimed user tabs are never disarmed by navigate or attach, and deliverables re-enable dialogs", async () => {
  const { backend, state } = await boot();
  state.tabs.set(910, { id: 910, windowId: 1, groupId: -1, url: "https://docs.google.com/user", active: true });
  await backend.claimUserTab(call("cua-u", { tabId: 910 }));
  state.scriptCalls.length = 0;
  state.cdpCalls.length = 0;

  await backend.attach(call("cua-u", { tabId: 910 }));
  assert.equal(state.scriptCalls.length, 0, "user tab must not have dialogs suppressed on attach");
  assert.equal(state.cdpCalls.some((c) => c.method === "Page.addScriptToEvaluateOnNewDocument"), false);

  const agentTab = await backend.createTab(call("cua-a", { url: "https://drive.google.com/", wait: true }));
  state.scriptCalls.length = 0;
  await backend.finalizeTabs(call("cua-a", { keep: [{ tabId: agentTab.id, status: "deliverable" }] }));
  assert.ok(
    state.scriptCalls.some((c) => c.tabId === agentTab.id && c.funcName === "setPageDialogSuppression" && c.args?.[0] === false),
    "deliverable tab must re-enable normal dialogs for the user"
  );
});

test("attach enables Page dialog interception once, auto-accepts beforeunload, and cancels prompt without yanking user-viewed tabs", async () => {
  const { backend, state } = await boot();
  state.tabs.set(920, { id: 920, windowId: 1, groupId: -1, url: "https://x.com/home", active: true });
  await backend.seedActiveTabs();

  const agentTab = await backend.createTab(call("cua-d", { url: "https://drive.google.com/", wait: true }));
  await backend.attach(call("cua-d", { tabId: agentTab.id }));
  await backend.attach(call("cua-d", { tabId: agentTab.id }));

  assert.equal(
    state.cdpCalls.filter((c) => c.tabId === agentTab.id && c.method === "Page.addScriptToEvaluateOnNewDocument").length,
    1,
    "repeated attach must not register duplicate init scripts"
  );
  assert.ok(state.cdpCalls.some((c) => c.tabId === agentTab.id && c.method === "Page.enable"));

  backend.acquireTabMark("guardedAgentTabs", agentTab.id);
  state.tabs.get(920).active = false;
  state.tabs.get(agentTab.id).active = true;
  for (const fn of state.onDebuggerEvent) {
    fn({ tabId: agentTab.id }, "Page.javascriptDialogOpening", { type: "beforeunload", message: "" });
  }
  await new Promise((r) => setTimeout(r, 25));
  backend.releaseTabMark("guardedAgentTabs", agentTab.id);

  assert.ok(
    state.cdpCalls.some((c) => c.tabId === agentTab.id && c.method === "Page.handleJavaScriptDialog" && c.params?.accept === true),
    "beforeunload dialog on agent tab must be auto-accepted via CDP"
  );
  assert.equal(state.tabs.get(920).active, true, "user active tab must be restored when guarded op dialog nudged focus");

  state.cdpCalls.length = 0;
  state.tabs.get(920).active = false;
  state.tabs.get(agentTab.id).active = true;
  for (const fn of state.onDebuggerEvent) {
    fn({ tabId: agentTab.id }, "Page.javascriptDialogOpening", { type: "prompt", message: "Name?" });
  }
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(
    state.cdpCalls.some((c) => c.tabId === agentTab.id && c.method === "Page.handleJavaScriptDialog" && c.params?.accept === false),
    "prompt dialog on agent tab must be dismissed with accept: false"
  );
  assert.equal(state.tabs.get(agentTab.id).active, true, "unguarded user-viewed agent tab must not be yanked away");
});

test("stalled chrome.tabs.remove triggers CDP dialog dismiss, closes replacement discarded tab id, and leaves zero zombie tabs", async () => {
  const { backend, state } = await boot({ stallFirstRemove: true, failExecuteScript: true });
  state.tabs.set(930, { id: 930, windowId: 1, groupId: -1, url: "https://x.com/home", active: true });
  await backend.seedActiveTabs();

  const agentTab = await backend.createTab(call("cua-stuck", { url: "https://drive.google.com/" }));
  await backend.finalizeTabs(call("cua-stuck", { keep: [] }));

  assert.equal(state.tabs.size, 1, "only the user's tab must remain after stalled close + discard");
  assert.equal(state.tabs.has(930), true);
  assert.ok(
    state.cdpCalls.some((c) => c.tabId === agentTab.id && c.method === "Page.handleJavaScriptDialog" && c.params?.accept === true),
    "CDP fallback must accept any stuck dialog"
  );
  const dialogIdx = state.cdpCalls.findIndex((c) => c.method === "Page.handleJavaScriptDialog");
  const enableIdx = state.cdpCalls.findIndex((c) => c.method === "Page.enable");
  assert.ok(dialogIdx !== -1 && enableIdx !== -1 && dialogIdx < enableIdx, "Page.handleJavaScriptDialog must run before Page.enable");
  assert.equal(state.attached.has(agentTab.id), false, "debugger must be detached after close");
  assert.equal(state.tabs.get(930).active, true);
});

test("restoreUserTab falls back to another non-agent tab if the remembered user tab was closed", async () => {
  const { backend, state, chrome } = await boot();
  state.tabs.set(960, { id: 960, windowId: 1, groupId: -1, url: "https://old.test/", active: false, lastAccessed: 100 });
  state.tabs.set(961, { id: 961, windowId: 1, groupId: -1, url: "https://closed.test/", active: true, lastAccessed: 200 });
  await backend.seedActiveTabs();

  const agentTab = await backend.createTab(call("cua-fb", { url: "https://drive.google.com/" }));
  await chrome.tabs.remove(961);
  await new Promise((r) => setTimeout(r, 15));

  state.tabs.get(agentTab.id).active = true;
  await backend.restoreUserTab(1, agentTab.id);

  assert.equal(state.tabs.get(960).active, true, "fallback non-agent tab must be activated when remembered tab is gone");
  assert.equal(state.tabs.get(agentTab.id).active, false);
});

test("guarded background navigate restores user focus if Chromium activates the agent tab mid-flight", async () => {
  const { backend, state } = await boot();
  state.tabs.set(940, { id: 940, windowId: 1, groupId: -1, url: "https://x.com/home", active: true });
  await backend.seedActiveTabs();

  const agentTab = await backend.createTab(call("cua-guard", { url: "https://drive.google.com/", wait: true }));
  const origUpdate = backend.store ? state.tabs.get(agentTab.id) : null;
  assert.ok(origUpdate);

  const navPromise = backend.navigate(call("cua-guard", { tabId: agentTab.id, url: "https://example.com/" }));
  setTimeout(() => {
    state.tabs.get(940).active = false;
    state.tabs.get(agentTab.id).active = true;
    for (const fn of state.onActivated) fn({ tabId: agentTab.id, windowId: 1 });
  }, 1);
  await navPromise;
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(state.tabs.get(940).active, true, "user tab must be restored when guarded agent tab gets activated");
  assert.equal(state.tabs.get(agentTab.id).active, false);
});

test("lastUserActiveTabByWindow survives service worker restart via chrome.storage.session", async () => {
  const { backend, state, chrome } = await boot();
  state.tabs.set(950, { id: 950, windowId: 1, groupId: -1, url: "https://mail.google.com/", active: true });
  await backend.seedActiveTabs();
  const agentTab = await backend.createTab(call("cua-sw", { url: "https://drive.google.com/" }));

  const bgSource = await readFile(BG_PATH, "utf8");
  const restartedCtx = vm.createContext({
    chrome,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    URL,
    crypto: globalThis.crypto,
    Date
  });
  vm.runInContext(`${bgSource}\nglobalThis.restartedBackend = backend;`, restartedCtx);
  const restarted = restartedCtx.restartedBackend;
  await restarted.store.ready;
  await new Promise((r) => setTimeout(r, 15));

  const popup = { id: 951, windowId: 1, groupId: -1, url: "https://docs.google.com/doc", active: true, openerTabId: agentTab.id };
  state.tabs.get(950).active = false;
  state.tabs.set(951, popup);
  await restarted.handleTabCreated({ ...popup });

  assert.equal(state.tabs.get(950).active, true, "user active tab loaded from session storage must be restored after worker restart");
  assert.equal(state.tabs.get(951).active, false);
});

test("Browser.setWindowBounds is refused to prevent window focus stealing", async () => {
  const { backend } = await boot();
  const tab = await backend.createTab(call("cua-b", { url: "https://a.test/" }));
  await backend.attach(call("cua-b", { tabId: tab.id }));
  await assert.rejects(
    backend.executeCdp(call("cua-b", { target: { tabId: tab.id }, method: "Browser.setWindowBounds" })),
    /Refused: Browser\.setWindowBounds steals Brave window focus/
  );
});
