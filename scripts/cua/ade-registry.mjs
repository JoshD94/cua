import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const ADE_GROUP = "ADE";
const DEFAULT_VIEW_GRACE_MS = 180_000;
const DEFAULT_DEAD_SESSION_MS = 120_000;
const DEFAULT_ORPHAN_MS = 600_000;
const DEFAULT_UNVIEWED_MAX_MS = 21_600_000;
const VIEW_CLOCK_SKEW_MS = 2_000;

export const defaultAdeStatePath = () => process.env.CUA_ADE_STATE || path.join(os.homedir(), ".local/state/cua/ade-tabs.json");

function parseMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function createAdeRegistry({ filePath = defaultAdeStatePath(), now = Date.now } = {}) {
  function load() {
    if (!existsSync(filePath)) return { version: 1, tabs: {} };
    try {
      const data = JSON.parse(readFileSync(filePath, "utf8"));
      if (data && typeof data === "object" && data.tabs && typeof data.tabs === "object") {
        return { version: 1, tabs: { ...data.tabs } };
      }
    } catch {}
    return { version: 1, tabs: {} };
  }

  function save(state) {
    try {
      mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, filePath);
    } catch {}
  }

  function update(mutator) {
    const state = load();
    const changed = mutator(state);
    if (changed !== false) save(state);
    return state;
  }

  function recordCreate(tabId, { threadId = null, host = null, sessionId = null, url = "", title = "" } = {}) {
    if (!Number.isInteger(tabId)) return;
    const ts = now();
    update(state => {
      state.tabs[String(tabId)] = {
        tabId,
        threadId: threadId || null,
        host: host || null,
        sessionId: sessionId || null,
        status: "active",
        url: String(url ?? ""),
        title: String(title ?? ""),
        createdAt: ts,
        updatedAt: ts,
        deliverableAt: null,
        baselineLastOpenedMs: ts,
        viewedAt: null,
        lastActiveAt: null,
        firstSeenAt: ts,
      };
    });
  }

  function recordNavigate(tabId, { url, title } = {}) {
    if (!Number.isInteger(tabId)) return;
    const ts = now();
    update(state => {
      const rec = state.tabs[String(tabId)];
      if (!rec) return false;
      if (url) rec.url = String(url);
      if (title) rec.title = String(title);
      rec.updatedAt = ts;
    });
  }

  function recordFinalize({ sessionId = null, threadId = null, host = null, keep = [] } = {}) {
    const ts = now();
    const keepMap = new Map();
    for (const entry of keep) {
      if (Number.isInteger(entry?.tabId)) keepMap.set(entry.tabId, entry.status ?? "handoff");
    }
    update(state => {
      for (const [key, rec] of Object.entries(state.tabs)) {
        const tabId = Number(key);
        if (keepMap.has(tabId)) continue;
        if (sessionId && rec.sessionId === sessionId && rec.status !== "deliverable") {
          delete state.tabs[key];
        }
      }
      for (const [tabId, status] of keepMap) {
        const key = String(tabId);
        const prev = state.tabs[key];
        const next = prev ? { ...prev } : {
          tabId,
          threadId: threadId || null,
          host: host || null,
          sessionId: sessionId || null,
          url: "",
          title: "",
          createdAt: ts,
          firstSeenAt: ts,
        };
        if (threadId && !next.threadId) next.threadId = threadId;
        if (host && !next.host) next.host = host;
        next.status = status;
        next.updatedAt = ts;
        if (status === "deliverable") {
          next.sessionId = null;
          next.deliverableAt = ts;
          next.baselineLastOpenedMs = ts;
          next.viewedAt = null;
          next.lastActiveAt = null;
        } else if (sessionId) {
          next.sessionId = sessionId;
        }
        state.tabs[key] = next;
      }
    });
  }

  function recordClose(tabIds) {
    const ids = (Array.isArray(tabIds) ? tabIds : [tabIds]).filter(Number.isInteger);
    if (!ids.length) return;
    update(state => {
      let changed = false;
      for (const id of ids) {
        const key = String(id);
        if (key in state.tabs) {
          delete state.tabs[key];
          changed = true;
        }
      }
      return changed;
    });
  }

  function threadDeliverables(threadId, excludeIds = []) {
    if (!threadId) return [];
    const excluded = new Set(excludeIds);
    const state = load();
    return Object.values(state.tabs).filter(
      rec => rec.threadId === threadId && rec.status === "deliverable" && !excluded.has(rec.tabId),
    );
  }

  function ownedTabIds(threadId) {
    if (!threadId) return new Set();
    const state = load();
    return new Set(Object.values(state.tabs).filter(rec => rec.threadId === threadId).map(rec => rec.tabId));
  }

  function markViewed(tabIds) {
    const ids = (Array.isArray(tabIds) ? tabIds : [tabIds]).filter(Number.isInteger);
    if (!ids.length) return;
    const ts = now();
    update(state => {
      let changed = false;
      for (const id of ids) {
        const rec = state.tabs[String(id)];
        if (!rec) continue;
        if (rec.viewedAt == null) rec.viewedAt = ts;
        rec.lastActiveAt = ts;
        changed = true;
      }
      return changed;
    });
  }

  async function decideSweep({
    adeTabs,
    sessionAlive = () => false,
    isThreadEnded = async () => false,
    viewGraceMs = DEFAULT_VIEW_GRACE_MS,
    deadSessionMs = DEFAULT_DEAD_SESSION_MS,
    orphanMs = DEFAULT_ORPHAN_MS,
    unviewedMaxMs = DEFAULT_UNVIEWED_MAX_MS,
  }) {
    const ts = now();
    const onlyAde = (adeTabs ?? []).filter(t => t && Number.isInteger(t.id) && t.tabGroup === ADE_GROUP);
    const liveIds = new Set(onlyAde.map(t => t.id));
    const state = load();
    let changed = false;

    for (const key of Object.keys(state.tabs)) {
      if (!liveIds.has(Number(key))) {
        delete state.tabs[key];
        changed = true;
      }
    }

    const close = [];
    const kept = [];

    for (const tab of onlyAde) {
      const key = String(tab.id);
      let rec = state.tabs[key];
      const lastOpenedMs = parseMs(tab.lastOpened);

      if (tab.active) {
        if (rec) {
          if (rec.viewedAt == null) rec.viewedAt = ts;
          rec.lastActiveAt = ts;
          if (tab.url) rec.url = tab.url;
          if (tab.title) rec.title = tab.title;
          changed = true;
        } else {
          state.tabs[key] = {
            tabId: tab.id,
            threadId: null,
            host: null,
            sessionId: tab.sessionId || null,
            status: "untracked",
            url: tab.url ?? "",
            title: tab.title ?? "",
            createdAt: lastOpenedMs ?? ts,
            updatedAt: ts,
            deliverableAt: null,
            baselineLastOpenedMs: lastOpenedMs ?? ts,
            viewedAt: ts,
            lastActiveAt: ts,
            firstSeenAt: ts,
          };
          changed = true;
        }
        kept.push({ tabId: tab.id, reason: "active" });
        continue;
      }

      if (tab.sessionId && await sessionAlive(tab.sessionId)) {
        kept.push({ tabId: tab.id, reason: "live_session" });
        continue;
      }

      if (!rec) {
        rec = {
          tabId: tab.id,
          threadId: null,
          host: null,
          sessionId: null,
          status: "untracked",
          url: tab.url ?? "",
          title: tab.title ?? "",
          createdAt: lastOpenedMs ?? ts,
          updatedAt: ts,
          deliverableAt: null,
          baselineLastOpenedMs: lastOpenedMs ?? ts,
          viewedAt: null,
          lastActiveAt: lastOpenedMs,
          firstSeenAt: ts,
        };
        state.tabs[key] = rec;
        changed = true;
      } else {
        if (tab.url && rec.url !== tab.url) { rec.url = tab.url; changed = true; }
        if (tab.title && rec.title !== tab.title) { rec.title = tab.title; changed = true; }
      }

      if (rec.status === "deliverable") {
        const baseline = rec.baselineLastOpenedMs ?? rec.deliverableAt ?? rec.createdAt ?? ts;
        if (lastOpenedMs != null && lastOpenedMs > baseline + VIEW_CLOCK_SKEW_MS) {
          if (rec.viewedAt == null) { rec.viewedAt = lastOpenedMs; changed = true; }
          if ((rec.lastActiveAt ?? 0) < lastOpenedMs) { rec.lastActiveAt = lastOpenedMs; changed = true; }
        }
      }

      if (rec.threadId && await isThreadEnded(rec.threadId, rec.host)) {
        close.push({ tabId: tab.id, reason: "thread_ended", threadId: rec.threadId, host: rec.host, title: rec.title, url: rec.url });
        continue;
      }

      if (rec.status === "deliverable") {
        if (rec.viewedAt != null) {
          const lastSeen = Math.max(rec.lastActiveAt ?? 0, rec.viewedAt);
          if (ts - lastSeen >= viewGraceMs) {
            close.push({ tabId: tab.id, reason: "viewed_done", threadId: rec.threadId, host: rec.host, title: rec.title, url: rec.url });
            continue;
          }
          kept.push({ tabId: tab.id, reason: "viewed_grace" });
          continue;
        }
        const age = ts - (rec.deliverableAt ?? rec.createdAt ?? ts);
        if (age >= unviewedMaxMs) {
          close.push({ tabId: tab.id, reason: "deliverable_expired", threadId: rec.threadId, host: rec.host, title: rec.title, url: rec.url });
          continue;
        }
        kept.push({ tabId: tab.id, reason: "unviewed_deliverable" });
        continue;
      }

      if (rec.status === "untracked") {
        const refTs = lastOpenedMs != null ? lastOpenedMs : (rec.firstSeenAt ?? ts);
        if (ts - refTs >= orphanMs) {
          close.push({ tabId: tab.id, reason: "orphan_ade", threadId: null, host: null, title: rec.title, url: rec.url });
          continue;
        }
        kept.push({ tabId: tab.id, reason: "untracked_grace" });
        continue;
      }

      const deadRef = rec.updatedAt ?? rec.createdAt ?? ts;
      if (ts - deadRef >= deadSessionMs) {
        close.push({ tabId: tab.id, reason: "dead_session", threadId: rec.threadId, host: rec.host, title: rec.title, url: rec.url });
        continue;
      }
      kept.push({ tabId: tab.id, reason: "dead_grace" });
    }

    if (changed) save(state);
    return { close, kept };
  }

  return {
    filePath,
    load,
    recordCreate,
    recordNavigate,
    recordFinalize,
    recordClose,
    threadDeliverables,
    ownedTabIds,
    markViewed,
    decideSweep,
  };
}
