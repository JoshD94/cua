#!/usr/bin/env node
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAdeRegistry } from "./ade-registry.mjs";
import { ObuBackend } from "./backends.mjs";
import { sessionAlive } from "./host-ops.mjs";

const SAFE_THREAD_ID = /^[A-Za-z0-9:._/%-]+$/;
const SAFE_HOST = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const THREAD_SQL = `SELECT CASE
  WHEN archived_at IS NOT NULL OR deleted_at IS NOT NULL THEN 'ended'
  WHEN json_extract(payload_json, '$.settledAt') IS NOT NULL THEN 'ended'
  WHEN json_extract(payload_json, '$.settledOverride') = 'settled' THEN 'ended'
  ELSE 'open'
END FROM orchestration_v2_projection_threads WHERE thread_id = ? LIMIT 1;`;

function runExec(cmd, args, timeout = 4000) {
  return new Promise(resolve => {
    execFile(cmd, args, { timeout, maxBuffer: 256 * 1024 }, (error, stdout) => {
      resolve({ ok: !error, stdout: String(stdout ?? "").trim() });
    });
  });
}

async function querySqliteStatus(dbPath, threadId) {
  if (!existsSync(dbPath)) return null;
  const escaped = threadId.replace(/'/g, "''");
  const sql = THREAD_SQL.replace("?", `'${escaped}'`);
  const res = await runExec("sqlite3", ["-readonly", dbPath, sql], 3000);
  if (!res.ok) return null;
  if (!res.stdout) return "missing";
  return res.stdout.split("\n")[0].trim();
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

async function queryRemoteSqliteStatus(host, threadId) {
  if (!SAFE_HOST.test(host) || !SAFE_THREAD_ID.test(threadId)) return null;
  const escaped = threadId.replace(/'/g, "''");
  const sql = THREAD_SQL.replace("?", `'${escaped}'`);
  const remoteCmd = `sqlite3 -readonly "$HOME/.t3/userdata/statev2.sqlite" ${shQuote(sql)}`;
  const res = await runExec(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "-o", "StrictHostKeyChecking=accept-new", host, remoteCmd],
    5000,
  );
  if (!res.ok) return null;
  if (!res.stdout) return "missing";
  return res.stdout.split("\n")[0].trim();
}

function remoteHosts() {
  return new Set(String(process.env.CUA_REMOTE_HOSTS || "").split(",").map(s => s.trim()).filter(Boolean));
}

export function createThreadStatusChecker({ localDb = path.join(os.homedir(), ".t3/userdata/statev2.sqlite"), localHost = "mac" } = {}) {
  const cache = new Map();
  return async function isThreadEnded(threadId, host) {
    if (!threadId || !SAFE_THREAD_ID.test(threadId)) return false;
    const h = host || localHost;
    const key = `${h}:${threadId}`;
    if (cache.has(key)) return cache.get(key);
    let status = null;
    if (h === localHost) {
      status = await querySqliteStatus(localDb, threadId);
    } else if (remoteHosts().has(h)) {
      status = await queryRemoteSqliteStatus(h, threadId);
    } else {
      status = await querySqliteStatus(localDb, threadId);
    }
    const ended = status === "ended" || status === "missing";
    cache.set(key, ended);
    return ended;
  };
}

function sanitizeUrlForLog(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return rawUrl.split("?")[0].split("#")[0];
  }
}

function logSweep(entry, logPath) {
  try {
    mkdirSync(path.dirname(logPath), { recursive: true });
    const safe = {
      ...entry,
      closed: Array.isArray(entry?.closed)
        ? entry.closed.map(item => (item && typeof item === "object" ? { ...item, url: sanitizeUrlForLog(item.url) } : item))
        : entry?.closed,
    };
    appendFileSync(logPath, `${JSON.stringify(safe)}\n`);
  } catch {}
}

export async function sweepAdeTabs({
  obu = new ObuBackend({ sessionId: `cua-sweep-${process.pid}`, connectRetryMs: 600 }),
  registry = createAdeRegistry(),
  isThreadEnded = createThreadStatusChecker(),
  isSessionAlive = sessionAlive,
  dryRun = false,
  logPath = path.join(os.homedir(), "Library/Logs/cua/ade-sweep.log"),
  options = {},
} = {}) {
  try {
    const allTabs = (await obu.request("getUserTabs", {}, 4000)) ?? [];
    const adeTabs = allTabs.filter(t => t && t.tabGroup === "ADE");
    const decision = await registry.decideSweep({
      adeTabs,
      sessionAlive: isSessionAlive,
      isThreadEnded,
      ...options,
    });
    const closed = [];
    if (!dryRun && decision.close.length > 0) {
      const ids = decision.close.map(c => c.tabId);
      try {
        const res = await obu.request("closeTabs", { tabIds: ids }, 5000);
        const closedIds = res?.closed ?? ids;
        registry.recordClose(closedIds);
        for (const item of decision.close) {
          if (closedIds.includes(item.tabId)) closed.push(item);
        }
      } catch (error) {
        const owner = /already part of browser session (cua-\d+)/.exec(String(error?.message))?.[1];
        if (owner && !isSessionAlive(owner)) {
          const res = await obu.request("closeTabs", { tabIds: ids, takeOver: owner }, 5000);
          const closedIds = res?.closed ?? ids;
          registry.recordClose(closedIds);
          for (const item of decision.close) {
            if (closedIds.includes(item.tabId)) closed.push(item);
          }
        }
      }
    }
    if (closed.length > 0) {
      logSweep({ ts: new Date().toISOString(), closed, kept: decision.kept.length }, logPath);
    }
    return { adeCount: adeTabs.length, closed, kept: decision.kept, wouldClose: dryRun ? decision.close : undefined };
  } catch (error) {
    if (/Browser bridge is not running/.test(String(error?.message))) {
      return { adeCount: 0, closed: [], kept: [], skipped: "bridge_not_running" };
    }
    throw error;
  } finally {
    obu.close();
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const result = await sweepAdeTabs({ dryRun: args.has("--dry-run") });
  if (args.has("--json") || args.has("--dry-run")) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    process.stderr.write(`${error?.message ?? error}\n`);
    process.exit(1);
  });
}
