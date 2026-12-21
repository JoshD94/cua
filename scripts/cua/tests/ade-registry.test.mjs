import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAdeRegistry } from "../ade-registry.mjs";
import { createThreadStatusChecker, sweepAdeTabs } from "../ade-sweep.mjs";
import { createHostOps } from "../host-ops.mjs";

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), "cua-ade-test-"));
}

test("deliverable stays open until viewed and grace elapses, and never closes while active", async () => {
  const dir = makeTempDir();
  try {
    let clock = 1_000_000;
    const reg = createAdeRegistry({ filePath: path.join(dir, "ade.json"), now: () => clock });
    reg.recordCreate(10, { threadId: "t-1", host: "mac", sessionId: "cua-1", url: "https://docs.google.com/d/1", title: "Doc v1" });
    reg.recordFinalize({ sessionId: "cua-1", threadId: "t-1", host: "mac", keep: [{ tabId: 10, status: "deliverable" }] });

    const tabBase = { id: 10, tabGroup: "ADE", active: false, url: "https://docs.google.com/d/1", title: "Doc v1", lastOpened: new Date(clock).toISOString() };
    clock += 60_000;
    let res = await reg.decideSweep({ adeTabs: [tabBase] });
    assert.deepEqual(res.close, []);
    assert.equal(res.kept[0].reason, "unviewed_deliverable");

    clock += 60_000;
    res = await reg.decideSweep({ adeTabs: [{ ...tabBase, active: true, lastOpened: new Date(clock).toISOString() }] });
    assert.deepEqual(res.close, []);
    assert.equal(res.kept[0].reason, "active");

    const viewedAt = clock;
    clock += 60_000;
    res = await reg.decideSweep({ adeTabs: [{ ...tabBase, active: false, lastOpened: new Date(viewedAt).toISOString() }] });
    assert.deepEqual(res.close, []);
    assert.equal(res.kept[0].reason, "viewed_grace");

    clock += 130_000;
    res = await reg.decideSweep({ adeTabs: [{ ...tabBase, active: false, lastOpened: new Date(viewedAt).toISOString() }] });
    assert.equal(res.close.length, 1);
    assert.equal(res.close[0].tabId, 10);
    assert.equal(res.close[0].reason, "viewed_done");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lastOpened jump detects user view even if sweeper did not catch tab while active", async () => {
  const dir = makeTempDir();
  try {
    let clock = 2_000_000;
    const reg = createAdeRegistry({ filePath: path.join(dir, "ade.json"), now: () => clock });
    reg.recordCreate(20, { threadId: "t-2", host: "remote", sessionId: "cua-2", url: "https://example.com", title: "Preview" });
    reg.recordFinalize({ sessionId: "cua-2", threadId: "t-2", host: "remote", keep: [{ tabId: 20, status: "deliverable" }] });

    const clickedAt = clock + 30_000;
    clock = clickedAt + 200_000;
    const res = await reg.decideSweep({
      adeTabs: [{ id: 20, tabGroup: "ADE", active: false, url: "https://example.com", title: "Preview", lastOpened: new Date(clickedAt).toISOString() }],
    });
    assert.equal(res.close.length, 1);
    assert.equal(res.close[0].reason, "viewed_done");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("settled or ended owning thread closes its ADE deliverable immediately when inactive, never touches Main", async () => {
  const dir = makeTempDir();
  try {
    let clock = 3_000_000;
    const reg = createAdeRegistry({ filePath: path.join(dir, "ade.json"), now: () => clock });
    reg.recordCreate(30, { threadId: "t-settled", host: "remote", sessionId: "cua-3", url: "https://claude.ai/oauth", title: "Claude" });
    reg.recordFinalize({ sessionId: "cua-3", threadId: "t-settled", host: "remote", keep: [{ tabId: 30, status: "deliverable" }] });

    const tabs = [
      { id: 30, tabGroup: "ADE", active: false, url: "https://claude.ai/oauth", title: "Claude", lastOpened: new Date(clock).toISOString() },
      { id: 99, tabGroup: "Main", active: false, url: "https://mail.google.com", title: "Gmail", lastOpened: new Date(clock - 999_999).toISOString() },
    ];
    const res = await reg.decideSweep({
      adeTabs: tabs,
      isThreadEnded: async (tid, host) => tid === "t-settled" && host === "remote",
    });
    assert.deepEqual(res.close.map(c => [c.tabId, c.reason]), [[30, "thread_ended"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live session tabs stay open; dead sessions and old untracked ADE orphans close", async () => {
  const dir = makeTempDir();
  try {
    let clock = 4_000_000;
    const reg = createAdeRegistry({ filePath: path.join(dir, "ade.json"), now: () => clock });
    reg.recordCreate(40, { threadId: "t-live", host: "mac", sessionId: "cua-40", url: "https://a.test", title: "A" });
    reg.recordCreate(41, { threadId: "t-dead", host: "mac", sessionId: "cua-41", url: "https://b.test", title: "B" });

    clock += 180_000;
    const res = await reg.decideSweep({
      adeTabs: [
        { id: 40, tabGroup: "ADE", active: false, sessionId: "cua-40", lastOpened: new Date(clock).toISOString() },
        { id: 41, tabGroup: "ADE", active: false, sessionId: "cua-41", lastOpened: new Date(clock - 180_000).toISOString() },
        { id: 42, tabGroup: "ADE", active: false, lastOpened: new Date(clock - 700_000).toISOString() },
      ],
      sessionAlive: sid => sid === "cua-40",
    });
    assert.deepEqual(res.close.map(c => [c.tabId, c.reason]), [[41, "dead_session"], [42, "orphan_ade"]]);
    assert.deepEqual(res.kept.map(k => [k.tabId, k.reason]), [[40, "live_session"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cleanupThreadDeliverables closes only this thread's inactive ADE deliverables not in keepIds", async () => {
  const dir = makeTempDir();
  try {
    const reg = createAdeRegistry({ filePath: path.join(dir, "ade.json") });
    reg.recordCreate(50, { threadId: "thread-A", host: "mac", sessionId: "cua-1", url: "https://doc/v2", title: "v2" });
    reg.recordFinalize({ sessionId: "cua-1", threadId: "thread-A", host: "mac", keep: [{ tabId: 50, status: "deliverable" }] });
    reg.recordCreate(51, { threadId: "thread-A", host: "mac", sessionId: "cua-1", url: "https://doc/v3", title: "v3" });
    reg.recordFinalize({ sessionId: "cua-1", threadId: "thread-A", host: "mac", keep: [{ tabId: 51, status: "deliverable" }] });
    reg.recordCreate(52, { threadId: "thread-B", host: "mac", sessionId: "cua-2", url: "https://other", title: "other" });
    reg.recordFinalize({ sessionId: "cua-2", threadId: "thread-B", host: "mac", keep: [{ tabId: 52, status: "deliverable" }] });

    const closedCalls = [];
    const obu = {
      async request(method, params) {
        if (method === "getUserTabs") {
          return [
            { id: 50, tabGroup: "ADE", active: false },
            { id: 51, tabGroup: "ADE", active: false },
            { id: 52, tabGroup: "ADE", active: false },
          ];
        }
        if (method === "closeTabs") {
          closedCalls.push(params);
          return { closed: params.tabIds, skipped: [] };
        }
        throw new Error(method);
      },
    };
    const hostOps = createHostOps({ obu, ocu: {}, secrets: { close() {} }, adeRegistry: reg, threadId: "thread-A" });
    const first = await hostOps.cleanupThreadDeliverables({ keepIds: [51] });
    assert.deepEqual(first.closed, [50]);
    assert.deepEqual(closedCalls, [{ tabIds: [50] }]);
    assert.equal(closedCalls[0].allowUserTabs, undefined);

    const second = await hostOps.cleanupThreadDeliverables({ keepIds: [] });
    assert.deepEqual(second.closed, [51]);
    assert.deepEqual(reg.threadDeliverables("thread-A"), []);
    assert.equal(reg.threadDeliverables("thread-B").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sweepAdeTabs integrates with sqlite thread status checker", async () => {
  const dir = makeTempDir();
  try {
    const db = path.join(dir, "statev2.sqlite");
    execFileSync("sqlite3", [
      db,
      `CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, archived_at TEXT, deleted_at TEXT, payload_json TEXT);
       INSERT INTO orchestration_v2_projection_threads VALUES ('t-open', NULL, NULL, '{"title":"Open"}');
       INSERT INTO orchestration_v2_projection_threads VALUES ('t-done', NULL, NULL, '{"title":"Done","settledAt":"2026-12-16T20:00:00Z"}');`,
    ]);
    const reg = createAdeRegistry({ filePath: path.join(dir, "ade.json") });
    reg.recordCreate(60, { threadId: "t-open", host: "mac", sessionId: "cua-60", url: "https://open", title: "Open" });
    reg.recordFinalize({ sessionId: "cua-60", threadId: "t-open", host: "mac", keep: [{ tabId: 60, status: "deliverable" }] });
    reg.recordCreate(61, { threadId: "t-done", host: "mac", sessionId: "cua-61", url: "https://done", title: "Done" });
    reg.recordFinalize({ sessionId: "cua-61", threadId: "t-done", host: "mac", keep: [{ tabId: 61, status: "deliverable" }] });

    const closedReq = [];
    const obu = {
      async request(method, params) {
        if (method === "getUserTabs") {
          const ts = new Date().toISOString();
          return [
            { id: 60, tabGroup: "ADE", active: false, lastOpened: ts },
            { id: 61, tabGroup: "ADE", active: false, lastOpened: ts },
          ];
        }
        if (method === "closeTabs") {
          closedReq.push(params);
          return { closed: params.tabIds, skipped: [] };
        }
        throw new Error(method);
      },
      close() {},
    };
    const res = await sweepAdeTabs({
      obu,
      registry: reg,
      isThreadEnded: createThreadStatusChecker({ localDb: db, localHost: "mac" }),
      isSessionAlive: () => false,
      logPath: path.join(dir, "sweep.log"),
    });
    assert.deepEqual(res.closed.map(c => [c.tabId, c.reason]), [[61, "thread_ended"]]);
    assert.deepEqual(closedReq, [{ tabIds: [61] }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
