import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const BG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "background.js");

function fakeChrome() {
  const state = { nextTabId: 1000, nextGroupId: 100, tabs: new Map(), groups: new Map(), storage: {}, busy: 0, failRemove: new Set(), reloaded: 0 };
  const prune = () => { for (const [id] of state.groups) if (![...state.tabs.values()].some((t) => t.groupId === id)) state.groups.delete(id); };
  const listener = { addListener() {}, removeListener() {} };
  const chrome = {
    storage: { local: { async get(key) { return key in state.storage ? { [key]: state.storage[key] } : {}; }, async set(obj) { Object.assign(state.storage, obj); } } },
    tabs: {
      async get(id) { const t = state.tabs.get(id); if (!t) throw new Error(`No tab with id: ${id}.`); return { ...t }; },
      async query(filter = {}) { return [...state.tabs.values()].filter((t) => typeof filter.groupId !== "number" || t.groupId === filter.groupId).map((t) => ({ ...t })); },
      async create({ windowId, url }) { const id = state.nextTabId++; state.tabs.set(id, { id, windowId, groupId: -1, url, status: "complete" }); return { ...state.tabs.get(id) }; },
      async remove(id) { if (state.failRemove.has(id)) throw new Error(`No tab with id: ${id}.`); state.tabs.delete(id); prune(); },
      async group({ groupId, tabIds, createProperties }) {
        if (state.busy > 0) { state.busy--; throw new Error("Tabs cannot be edited right now (user may be dragging a tab)."); }
        const ids = [].concat(tabIds);
        let gid = groupId;
        if (typeof gid !== "number") { gid = state.nextGroupId++; state.groups.set(gid, { id: gid, windowId: createProperties?.windowId ?? 1 }); }
        for (const id of ids) state.tabs.get(id).groupId = gid;
        prune();
        return gid;
      },
      async ungroup(id) { state.tabs.get(id).groupId = -1; prune(); },
      onUpdated: listener
    },
    tabGroups: {
      async get(id) { const g = state.groups.get(id); if (!g) throw new Error(`No group ${id}`); return { ...g }; },
      async update(id, patch) { Object.assign(state.groups.get(id) ?? {}, patch); return {}; },
      async query() { return []; }
    },
    windows: { async getAll() { return [{ id: 1, focused: true, type: "normal" }]; }, onRemoved: listener },
    debugger: { async attach() {}, async detach() {}, onEvent: listener, onDetach: listener },
    runtime: {
      onInstalled: listener,
      onMessage: listener,
      reload() { state.reloaded += 1; },
      connectNative: () => ({ onMessage: listener, onDisconnect: listener, postMessage() {} })
    },
    alarms: { create: () => Promise.resolve(), onAlarm: listener }
  };
  return { chrome, state };
}

async function backend() {
  const { chrome, state } = fakeChrome();
  const context = vm.createContext({ chrome, console, setTimeout, clearTimeout, URL, crypto: globalThis.crypto, Date });
  vm.runInContext(`${await readFile(BG_PATH, "utf8")}\nglobalThis.BrowserBackend = BrowserBackend;`, context);
  const b = new context.BrowserBackend();
  await b.store.ready;
  return { b, state };
}

const call = (sessionId, extra = {}) => ({ session_id: sessionId, turn_id: "t", ...extra });

test("a tab held by a dead session is taken over only when the caller names that session", async () => {
  const { b, state } = await backend();
  const tab = await b.createTab(call("cua-1"));
  await assert.rejects(b.claimUserTab(call("cua-2", { tabId: tab.id })), /already part of browser session cua-1/);
  await assert.rejects(b.claimUserTab(call("cua-2", { tabId: tab.id, takeOver: "cua-9" })), /already part of browser session cua-1/);
  await b.claimUserTab(call("cua-2", { tabId: tab.id, takeOver: "cua-1" }));
  assert.deepEqual([...(await b.getTabs(call("cua-2"))).map((t) => t.id)], [tab.id]);
  assert.deepEqual([...(await b.getTabs(call("cua-1")))], []);
  await b.finalizeTabs(call("cua-2", { keep: [] }));
  assert.equal(state.tabs.has(tab.id), false, "an agent tab taken over is still an agent tab and closes at finalize");
});

test("finalize closes every other tab when one is already gone, and createTab waits out a tab drag", async () => {
  const { b, state } = await backend();
  state.busy = 2;
  const first = await b.createTab(call("cua-1"));
  const second = await b.createTab(call("cua-1"));
  assert.equal(state.busy, 0);
  state.failRemove.add(first.id);
  await b.finalizeTabs(call("cua-1", { keep: [] }));
  assert.equal(state.tabs.has(second.id), false);
});

test("closeTabs closes handed-off deliverable and ADE tabs while refusing user tabs outside ADE", async () => {
  const { b, state } = await backend();
  const userTab = { id: 500, windowId: 1, groupId: -1, url: "https://example.com/user", status: "complete" };
  state.tabs.set(userTab.id, userTab);

  const d1 = await b.createTab(call("cua-1", { url: "https://youtube.com/1" }));
  const d2 = await b.createTab(call("cua-1", { url: "https://youtube.com/2" }));
  await b.finalizeTabs(
    call("cua-1", {
      keep: [
        { tabId: d1.id, status: "deliverable" },
        { tabId: d2.id, status: "deliverable" }
      ]
    })
  );
  assert.equal(b.store.isDeliverable(d1.id), true);
  assert.equal(b.store.isDeliverable(d2.id), true);

  await assert.rejects(
    b.closeTabs(call("cua-2", { tabIds: [d1.id, userTab.id] })),
    /Refused: tab 500 is a user tab outside ADE/
  );
  assert.equal(state.tabs.has(d1.id), true, "atomic refusal must not close any tab in a rejected batch");
  assert.equal(state.tabs.has(userTab.id), true);

  const res = await b.closeTabs(call("cua-2", { tabIds: [d1.id, d2.id, 999999] }));
  assert.deepEqual([...res.closed], [d1.id, d2.id]);
  assert.deepEqual([...res.skipped], [999999]);
  assert.equal(state.tabs.has(d1.id), false);
  assert.equal(state.tabs.has(d2.id), false);
  assert.equal(b.store.isDeliverable(d1.id), false);
  assert.equal(b.store.isDeliverable(d2.id), false);
  assert.equal(state.tabs.has(userTab.id), true, "user tab outside ADE must stay untouched");

  const adeGroupId = 777;
  state.groups.set(adeGroupId, { id: adeGroupId, windowId: 1, title: "ADE", color: "blue", collapsed: false });
  const adeOrphan = { id: 778, windowId: 1, groupId: adeGroupId, url: "https://youtube.com/orphan", status: "complete" };
  state.tabs.set(adeOrphan.id, adeOrphan);
  const res2 = await b.closeTabs(call("cua-2", { tabId: adeOrphan.id }));
  assert.deepEqual([...res2.closed], [adeOrphan.id]);
  assert.equal(state.tabs.has(adeOrphan.id), false);
});

test("reloadExtension refuses while another session holds live tabs unless forced", async () => {
  const { b, state } = await backend();
  await b.createTab(call("cua-live", { url: "https://docs.google.com/document/d/1" }));
  await assert.rejects(
    b.reloadExtension(call("cua-admin")),
    /Refused: active browser sessions \(cua-live\) hold open tabs/
  );
  assert.equal(state.reloaded, 0);

  const forced = await b.reloadExtension(call("cua-admin", { force: true }));
  assert.equal(forced.reloading, true);
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(state.reloaded, 1);

  await b.finalizeTabs(call("cua-live", { keep: [] }));
  const idle = await b.reloadExtension(call("cua-admin"));
  assert.equal(idle.reloading, true);
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(state.reloaded, 2);
});

test("idle user tabs outside ADE yield automatically on takeOverIdle without moving or closing, and allowUserTabs closes when approved", async () => {
  const { b, state } = await backend();
  const mainGroupId = 300;
  state.groups.set(mainGroupId, { id: mainGroupId, windowId: 1, title: "Main", color: "grey", collapsed: false });
  state.tabs.set(601, { id: 601, windowId: 1, groupId: mainGroupId, url: "https://docs.google.com/document/d/abc", status: "complete" });

  await b.claimUserTab(call("cua-a", { tabId: 601 }));
  await assert.rejects(
    b.claimUserTab(call("cua-b", { tabId: 601, takeOverIdle: true })),
    /already part of browser session cua-a/
  );

  b.store.state.sessions["cua-a"].lastActivityAt = Date.now() - 20_000;
  await b.claimUserTab(call("cua-b", { tabId: 601, takeOverIdle: true }));
  assert.equal(state.tabs.get(601).groupId, mainGroupId, "claimed user tab stays in its user group");

  await b.finalizeTabs(call("cua-b", { keep: [] }));
  assert.equal(state.tabs.has(601), true, "finalize never closes a claimed user tab");

  const closed = await b.closeTabs(call("cua-b", { tabIds: [601], allowUserTabs: true }));
  assert.deepEqual([...closed.closed], [601]);
  assert.equal(state.tabs.has(601), false);
});
