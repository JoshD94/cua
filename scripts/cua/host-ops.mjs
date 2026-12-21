import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { downloadTarget } from "./downloads.mjs";
import { elementKind } from "./elements.mjs";
import { createShield } from "./sensitive.mjs";

const FIELDS = /^(username|password|totp|field:.+)$/;

function originOf(url) {
  try { return new URL(url).origin; } catch { return null; }
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function ffmpegPath() {
  return ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].find(existsSync) ?? null;
}

function run(command, args, timeout = 120_000) {
  return new Promise(resolve => execFile(command, args, { timeout }, (error, stdout, stderr) => resolve({ ok: !error, stderr: String(stderr ?? "").slice(-400) })));
}

const FILE_DOCUMENT_TYPES = /^(text\/html|application\/xhtml\+xml)\b/i;

export function dispositionName(header) {
  const value = String(header ?? "");
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(value);
  if (star) { try { return decodeURIComponent(star[2].trim().replace(/^"|"$/g, "")); } catch {} }
  const plain = /filename\s*=\s*("([^"]*)"|[^;]+)/i.exec(value);
  return plain ? (plain[2] ?? plain[1]).trim() : null;
}

export function pausedFile(paused) {
  const status = paused?.responseStatusCode;
  if (paused?.resourceType !== "Document" || paused.responseErrorReason || (status !== 200 && status !== 206)) return null;
  const headers = Object.fromEntries((paused.responseHeaders ?? []).map(h => [String(h.name).toLowerCase(), String(h.value)]));
  const disposition = headers["content-disposition"] ?? "";
  const contentType = headers["content-type"] ?? "";
  if (!/^\s*attachment/i.test(disposition) && (!contentType || FILE_DOCUMENT_TYPES.test(contentType))) return null;
  const length = Number(headers["content-length"]);
  const encoded = !/^\s*(identity\s*)?$/i.test(headers["content-encoding"] ?? "");
  const file = { filename: dispositionName(disposition), contentType: contentType || null, expected: !encoded && Number.isSafeInteger(length) && length >= 0 ? length : null, url: paused.request?.url ?? null };
  if (status === 200) return file;
  const range = /^\s*bytes\s+(\d+)-\d+\/(\d+)\s*$/i.exec(headers["content-range"] ?? "");
  return range && !encoded ? { ...file, expected: Number(range[2]), rangeStart: Number(range[1]) } : null;
}

export function rangeHeaders(requestHeaders, start) {
  const kept = Object.entries(requestHeaders ?? {}).filter(([name]) => !/^(range|if-range)$/i.test(name)).map(([name, value]) => ({ name, value: String(value) }));
  return [...kept, { name: "Range", value: `bytes=${start}-` }];
}

export function sessionAlive(session, kill = process.kill) {
  const pid = Number(/^cua-(\d+)$/.exec(String(session))?.[1]);
  if (!pid) return true;
  try { kill(pid, 0); return true; } catch (error) { return error?.code !== "ESRCH"; }
}

export function createHostOps({ obu, ocu, secrets, adeRegistry = null, threadId = null, shield = createShield(), recordingsDir = path.join(os.homedir(), "Library/Caches/cua/recordings") }) {
  const sealed = new Set();
  const tabRecordings = new Map();
  const tabDownloads = new Map();

  const quiet = (tabId, action, selector, value, extra = {}) => obu.request("quietAction", { tabId, action, selector, value, ...extra });

  async function fillTabCredential({ tabId, element, field = "password", item = null }) {
    if (!Number.isSafeInteger(tabId)) throw new Error("fillCredential needs a tab id");
    if (!Number.isSafeInteger(element) || element < 0) throw new Error("fillCredential needs an element index from the latest tab state");
    if (!FIELDS.test(String(field))) throw new Error("field must be username, password, totp or field:<custom field name>");
    const snap = await quiet(tabId, "snapshot", null, null, { limit: element + 1, textLimit: 0 });
    const target = (snap?.elements ?? []).find(e => e.index === element);
    if (!target) throw new Error(`element ${element} is not in tab ${tabId}; read the tab state again`);
    const kind = elementKind(target);
    const facts = { url: snap.url ?? null, app_id: null, url_lossy: false, url_truncated: false, element_kind: kind };
    const context = { engine: "cua/tab", app: `tab ${tabId}`, element };
    const reply = await secrets.ask({ op: "resolve", field, item, target: facts, context });
    if (!reply.ok) return `refused: ${reply.refused}`;
    shield.credential(`tab:${tabId}`, field, reply.value);
    let filled;
    try {
      filled = await quiet(tabId, "fill", element, reply.value, { guard: { origin: originOf(snap.url), masked: kind === "secure", tag: target.tag } });
    } catch (error) {
      reply.value = null;
      await secrets.ask({ op: "report", result: "failed", reason: String(error?.message ?? error).slice(0, 200), context });
      return "error: could not fill the field";
    }
    reply.value = null;
    sealed.add(tabId);
    if (!filled?.filled) {
      await secrets.ask({ op: "report", result: "failed", reason: "no fill confirmation", context });
      return "error: could not fill the field";
    }
    if (originOf(filled.url) !== originOf(snap.url)) {
      await secrets.ask({ op: "report", result: "page_changed", context });
      return "filled, but the page changed during the fill; check the page before continuing";
    }
    return "filled";
  }

  async function fillAppCredential({ app, element, windowId, field = "password", item = null }) {
    if (typeof app !== "string" || !app) throw new Error("fillCredential needs an app");
    if (!Number.isSafeInteger(element) || element < 0) throw new Error("fillCredential needs an element index from the latest app state");
    if (!FIELDS.test(String(field))) throw new Error("field must be username, password, totp or field:<custom field name>");
    const args = { app, element_index: String(element), ...(windowId !== undefined ? { window_id: windowId } : {}) };
    const factsResult = await ocu.call("element_facts", args);
    if (factsResult?.isError) throw new Error((factsResult.content ?? []).map(c => c.text).join("\n") || "element_facts failed");
    const facts = JSON.parse((factsResult.content ?? []).find(c => c.type === "text")?.text ?? "{}");
    const context = { engine: "cua/app", app, element };
    const reply = await secrets.ask({ op: "resolve", field, item, target: { url: facts.url ?? null, app_id: facts.app_id ?? null, url_lossy: false, url_truncated: false, element_kind: facts.element_kind ?? "other" }, context });
    if (!reply.ok) return `refused: ${reply.refused}`;
    shield.credential(`app:${app}`, field, reply.value);
    const result = await ocu.call("set_value", { ...args, value: reply.value });
    reply.value = null;
    if (result?.isError) {
      await secrets.ask({ op: "report", result: "failed", reason: "set_value error", context });
      return "error: could not fill the field";
    }
    return "filled";
  }

  async function credentials({ query = null, url = null } = {}) {
    const reply = await secrets.ask({ op: "list", query, url });
    if (!reply.ok) throw new Error(`agent-secrets: ${reply.refused}`);
    return reply.items;
  }

  async function startTabRecording({ tabId, fps = 8, maxSeconds = 120, maxEdge = 1280, maxMB = 100 }) {
    if (!Number.isSafeInteger(tabId)) throw new Error("record needs a tab id");
    mkdirSync(recordingsDir, { recursive: true });
    const id = `tab-${tabId}-${Date.now().toString(36)}`;
    const framesDir = mkdtempSync(path.join(os.tmpdir(), "cua-tabrec-"));
    const file = path.join(recordingsDir, `${id}.mp4`);
    await obu.request("attach", { tabId });
    for (const [method, commandParams] of [["Emulation.setFocusEmulationEnabled", { enabled: true }], ["Page.setWebLifecycleState", { state: "active" }]]) {
      await obu.request("executeCdp", { target: { tabId }, method, commandParams }).catch(() => {});
    }
    const state = { id, tabId, path: file, framesDir, fps, maxEdge, startedAt: Date.now(), frames: 0, written: 0, bytes: 0, last: null, stopped: false, maxBytes: maxMB * 1024 * 1024 };
    state.unsubscribe = obu.onNotification(message => {
      const p = message.params ?? {};
      if (message.method !== "onCDPEvent" || p.method !== "Page.screencastFrame" || p.source?.tabId !== tabId) return;
      state.last = Buffer.from(p.params.data, "base64");
      state.lastAt = Date.now();
      state.frames++;
      obu.request("executeCdp", { target: { tabId }, method: "Page.screencastFrameAck", commandParams: { sessionId: p.params.sessionId } }).catch(() => {});
    });
    await obu.request("executeCdp", { target: { tabId }, method: "Page.startScreencast", commandParams: { format: "jpeg", quality: 80, maxWidth: maxEdge, maxHeight: maxEdge, everyNthFrame: 1 } });
    state.ticker = setInterval(() => {
      if (!state.last || state.bytes > state.maxBytes) return;
      writeFileSync(path.join(framesDir, `${String(state.written).padStart(6, "0")}.jpg`), state.last);
      state.written++;
      state.bytes += state.last.length;
    }, Math.round(1000 / fps));
    const poll = async () => {
      while (!state.stopped) {
        const started = Date.now();
        if (started - (state.lastAt ?? 0) > 400) {
          const shot = await obu.request("executeCdp", { target: { tabId }, method: "Page.captureScreenshot", commandParams: { format: "jpeg", quality: 75 } }).catch(() => null);
          if (shot?.data && !state.stopped) { state.last = Buffer.from(shot.data, "base64"); state.polled = (state.polled ?? 0) + 1; }
        }
        await new Promise(resolve => setTimeout(resolve, Math.max(10, Math.round(1000 / fps) - (Date.now() - started))));
      }
    };
    poll();
    state.limit = setTimeout(() => { stopTabRecording({ id }).catch(() => {}); }, maxSeconds * 1000);
    tabRecordings.set(id, state);
    return { id, path: file };
  }

  async function stopTabRecording({ id }) {
    const state = tabRecordings.get(id);
    if (!state) throw new Error(`No tab recording ${id}`);
    if (state.stopped) return state.result;
    state.stopped = true;
    clearInterval(state.ticker);
    clearTimeout(state.limit);
    state.unsubscribe();
    await obu.request("executeCdp", { target: { tabId: state.tabId }, method: "Page.stopScreencast", commandParams: {} }).catch(() => {});
    await obu.request("detach", { tabId: state.tabId }).catch(() => {});
    const seconds = (Date.now() - state.startedAt) / 1000;
    const ffmpeg = ffmpegPath();
    let result;
    if (!state.written) result = { id, error: "no frames received", seconds };
    else if (!ffmpeg) result = { id, framesDir: state.framesDir, frames: state.written, seconds, error: "ffmpeg not found" };
    else {
      const encoded = await run(ffmpeg, ["-y", "-loglevel", "error", "-framerate", String(state.fps), "-i", path.join(state.framesDir, "%06d.jpg"), "-vf", `scale='if(gt(iw,ih),min(${state.maxEdge},iw),-2)':'if(gt(iw,ih),-2,min(${state.maxEdge},ih))',pad=ceil(iw/2)*2:ceil(ih/2)*2`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", state.path]);
      if (encoded.ok) {
        rmSync(state.framesDir, { recursive: true, force: true });
        result = { id, path: state.path, seconds: Math.round(seconds * 10) / 10, frames: state.written, screencastFrames: state.frames, polledFrames: state.polled ?? 0, bytes: statSync(state.path).size };
      } else result = { id, framesDir: state.framesDir, frames: state.written, seconds, error: encoded.stderr };
    }
    state.result = result;
    setTimeout(() => tabRecordings.delete(id), 60_000).unref();
    return result;
  }

  function listTabRecordings() {
    return [...tabRecordings.values()].map(s => ({ id: s.id, tabId: s.tabId, path: s.path, running: !s.stopped, frames: s.written }));
  }

  const cdpOn = (tabId, method, commandParams = {}, timeoutMs) => obu.request("executeCdp", { target: { tabId }, method, commandParams, ...(timeoutMs ? { timeoutMs } : {}) }, (timeoutMs ?? 10_000) + 5000);
  const DOWNLOAD_DONE = new Set(["done", "failed", "cancelled"]);
  const downloadView = s => ({ id: s.id, tabId: s.tabId, status: s.status, path: s.path, bytes: s.bytes, expected: s.expected, contentType: s.contentType, seconds: Math.round(((s.endedAt ?? Date.now()) - s.startedAt) / 100) / 10, ...(s.resumes ? { resumes: s.resumes } : {}), ...(s.sha256 ? { sha256: s.sha256 } : {}), ...(s.error ? { error: s.error } : {}) });

  const RESPONSE_PATTERN = { urlPattern: "*", resourceType: "Document", requestStage: "Response" };
  const RESUME_PATTERNS = [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }, RESPONSE_PATTERN];
  const fileError = error => Object.assign(error, { fromFile: true });

  async function closeFile(state) {
    const out = state.out;
    if (!out || out.closed) return;
    await new Promise(resolve => { out.once("close", resolve); out.destroy(); });
  }

  async function finishTabDownload(state, status, error = null) {
    if (DOWNLOAD_DONE.has(state.status)) return;
    state.status = status;
    state.endedAt = Date.now();
    if (error) state.error = error;
    clearTimeout(state.armTimer);
    state.unsubscribe();
    await cdpOn(state.tabId, "Fetch.disable").catch(() => {});
    await obu.request("detach", { tabId: state.tabId }).catch(() => {});
    if (status !== "done") {
      await closeFile(state);
      if (state.partial && !state.preservePartial) for (const file of [state.partial, path.join(path.dirname(state.partial), `._${path.basename(state.partial)}`)]) rmSync(file, { force: true });
    }
    for (const wake of state.waiters.splice(0)) wake();
    setTimeout(() => tabDownloads.delete(state.id), 30 * 60_000).unref();
  }

  function openFile(state, file) {
    Object.assign(state, { contentType: file.contentType, expected: file.expected, url: file.url, filename: file.filename });
    state.path = downloadTarget(state.options, { filename: file.filename, contentType: file.contentType, finalUrl: file.url });
    mkdirSync(path.dirname(state.path), { recursive: true });
    if (state.resumeFrom) {
      if (file.expected == null || state.resumeSize >= file.expected) throw new Error(`cannot resume ${state.resumeFrom} (${state.resumeSize} bytes) for file of ${file.expected ?? "unknown"} bytes`);
      state.partial = state.resumeFrom;
      state.bytes = state.resumeSize;
      state.out = createWriteStream(state.partial, { flags: "a" });
      state.hash = null;
    } else {
      state.partial = `${state.path}.${state.id}.partial`;
      state.out = createWriteStream(state.partial, { flags: "wx" });
      state.hash = createHash("sha256");
    }
    state.outError = new Promise((_, reject) => state.out.once("error", error => reject(fileError(error))));
    state.outError.catch(() => {});
  }

  async function pumpBody(state, paused) {
    const { stream } = await cdpOn(state.tabId, "Fetch.takeResponseBodyAsStream", { requestId: paused.requestId });
    try {
      for (;;) {
        if (state.cancelRequested) throw new Error("cancelled");
        let chunk;
        try { chunk = await Promise.race([cdpOn(state.tabId, "IO.read", { handle: stream, size: state.chunkBytes }, state.readTimeoutMs), state.outError]); }
        catch (error) { if (error?.fromFile) throw error; return String(error?.message ?? error); }
        if (chunk.data) {
          const bytes = Buffer.from(chunk.data, chunk.base64Encoded ? "base64" : "utf8");
          if (state.hash) state.hash.update(bytes);
          state.bytes += bytes.length;
          if (!state.out.write(bytes)) await Promise.race([new Promise(resolve => state.out.once("drain", resolve)), state.outError]);
        }
        if (chunk.eof) return state.expected != null && state.bytes < state.expected ? "the body ended early" : null;
      }
    } finally {
      await cdpOn(state.tabId, "IO.close", { handle: stream }).catch(() => {});
      await cdpOn(state.tabId, "Fetch.failRequest", { requestId: paused.requestId, errorReason: "Aborted" }).catch(() => {});
    }
  }

  async function completeFile(state) {
    await Promise.race([new Promise((resolve, reject) => state.out.end(error => error ? reject(error) : resolve())), state.outError]);
    if (state.cancelRequested) throw new Error("cancelled");
    if (state.expected != null && state.bytes !== state.expected) throw new Error(`got ${state.bytes} of ${state.expected} bytes`);
    if (!state.options.overwrite && existsSync(state.path)) state.path = downloadTarget(state.options, { filename: state.filename, contentType: state.contentType, finalUrl: state.url });
    renameSync(state.partial, state.path);
    state.sha256 = state.hash ? state.hash.digest("hex") : await hashFile(state.path);
    return "done";
  }

  async function resumeTabDownload(state, reason) {
    const short = `got ${state.bytes} of ${state.expected} bytes (${reason})`;
    if (state.bytes > state.lastBreakBytes) state.stalls = 0;
    state.lastBreakBytes = state.bytes;
    if (state.expected == null || !state.url || state.stalls >= state.maxResumes) throw new Error(state.resumes ? `${short} after ${state.resumes} resumes` : short);
    state.stalls += 1;
    state.resumes += 1;
    state.status = "resuming";
    state.lastBreak = reason;
    clearTimeout(state.armTimer);
    state.armTimer = setTimeout(() => finishTabDownload(state, "failed", `${short}; resume ${state.resumes} got no file within ${Math.round(state.timeoutMs / 1000)} s`), state.timeoutMs);
    await new Promise(resolve => setTimeout(resolve, Math.min(state.resumeDelayMs * state.stalls, 30_000)));
    if (state.status !== "resuming") return "resuming";
    await cdpOn(state.tabId, "Fetch.enable", { patterns: RESUME_PATTERNS });
    const attempt = state.resumes;
    cdpOn(state.tabId, "Page.navigate", { url: state.url }, state.timeoutMs).then(
      result => result?.errorText && retryResume(state, attempt, result.errorText),
      error => /timed out/i.test(String(error?.message)) || retryResume(state, attempt, String(error?.message ?? error)));
    return "resuming";
  }

  function retryResume(state, attempt, reason) {
    if (state.status !== "resuming" || state.resumes !== attempt) return;
    runDownloadStep(state, () => resumeTabDownload(state, reason));
  }

  async function pumpOrResume(state, paused) {
    state.status = "streaming";
    clearTimeout(state.armTimer);
    const broke = await pumpBody(state, paused);
    if (state.cancelRequested) throw new Error("cancelled");
    return broke ? resumeTabDownload(state, broke) : completeFile(state);
  }

  function runDownloadStep(state, step) {
    step().then(result => result === "done" && finishTabDownload(state, "done"), error => finishTabDownload(state, state.cancelRequested ? "cancelled" : "failed", state.cancelRequested ? null : error.message));
  }

  function onDownloadPaused(state, paused) {
    const { tabId } = state;
    const proceed = () => cdpOn(tabId, "Fetch.continueRequest", { requestId: paused.requestId }).catch(() => {});
    const file = pausedFile(paused);
    if (state.status === "armed") {
      if (!file || file.rangeStart != null) return proceed();
      if (state.resumeFrom) {
        cdpOn(tabId, "Fetch.failRequest", { requestId: paused.requestId, errorReason: "Aborted" }).catch(() => {});
        return runDownloadStep(state, () => { openFile(state, file); return resumeTabDownload(state, "resuming partial file"); });
      }
      return runDownloadStep(state, () => { openFile(state, file); return pumpOrResume(state, paused); });
    }
    if (state.status !== "resuming") return proceed();
    const sameOrigin = originOf(paused.request?.url) === originOf(state.url);
    if (paused.responseStatusCode == null && !paused.responseErrorReason) {
      if (!sameOrigin) return proceed();
      return cdpOn(tabId, "Fetch.continueRequest", { requestId: paused.requestId, headers: rangeHeaders(paused.request?.headers, state.bytes) }).catch(() => {});
    }
    if (file && file.rangeStart === state.bytes && file.expected === state.expected) return runDownloadStep(state, () => pumpOrResume(state, paused));
    if (file) {
      cdpOn(tabId, "Fetch.failRequest", { requestId: paused.requestId, errorReason: "Aborted" }).catch(() => {});
      const got = file.rangeStart == null ? `the whole file again (HTTP ${paused.responseStatusCode})` : `bytes from ${file.rangeStart} of ${file.expected}`;
      return finishTabDownload(state, "failed", `resume at ${state.bytes} of ${state.expected} bytes got ${got}`);
    }
    if (sameOrigin && (paused.responseErrorReason || paused.responseStatusCode >= 500)) {
      cdpOn(tabId, "Fetch.failRequest", { requestId: paused.requestId, errorReason: "Aborted" }).catch(() => {});
      return retryResume(state, state.resumes, paused.responseErrorReason ?? `HTTP ${paused.responseStatusCode}`);
    }
    return proceed();
  }

  async function startTabDownload({ tabId, to = null, name = null, overwrite = false, resumeFrom = null, timeoutMs = 10 * 60_000, chunkBytes = 8 * 1024 * 1024, readTimeoutMs = 120_000, resumes = 8, resumeDelayMs = 2000 }) {
    if (!Number.isSafeInteger(tabId)) throw new Error("captureDownload needs a tab id");
    for (const other of tabDownloads.values()) if (other.tabId === tabId && !DOWNLOAD_DONE.has(other.status)) throw new Error(`tab ${tabId} already has download capture ${other.id} armed; cancel it first`);
    let resumeSize = 0;
    if (resumeFrom != null) {
      if (typeof resumeFrom !== "string" || !resumeFrom) throw new Error("resumeFrom must be a file path");
      const info = statSync(resumeFrom);
      if (!info.isFile() || info.size <= 0) throw new Error(`resumeFrom must be a non-empty file: ${resumeFrom}`);
      resumeSize = info.size;
    }
    const id = `dl-${tabId}-${Date.now().toString(36)}`;
    const state = { id, tabId, status: "armed", options: { to, name, overwrite }, resumeFrom, resumeSize, preservePartial: resumeFrom != null, chunkBytes, readTimeoutMs, timeoutMs, maxResumes: resumes, resumeDelayMs, resumes: 0, stalls: 0, lastBreakBytes: -1, bytes: resumeSize, expected: null, path: null, contentType: null, startedAt: Date.now(), waiters: [], unsubscribe: () => {} };
    tabDownloads.set(id, state);
    state.unsubscribe = obu.onNotification(message => {
      const p = message.params ?? {};
      if (message.method !== "onCDPEvent" || p.method !== "Fetch.requestPaused" || p.source?.tabId !== tabId) return;
      onDownloadPaused(state, p.params ?? {});
    });
    try {
      await obu.request("attach", { tabId });
      await cdpOn(tabId, "Fetch.enable", { patterns: [RESPONSE_PATTERN] });
    } catch (error) {
      await finishTabDownload(state, "failed", error.message);
      throw error;
    }
    state.armTimer = setTimeout(() => finishTabDownload(state, "failed", `no file download reached tab ${tabId} within ${Math.round(timeoutMs / 1000)} s`), timeoutMs);
    return downloadView(state);
  }

  async function tabDownloadStatus({ id, waitMs = 0 }) {
    const state = tabDownloads.get(id);
    if (!state) throw new Error(`No download capture ${id}`);
    if (waitMs > 0 && !DOWNLOAD_DONE.has(state.status)) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, waitMs);
        state.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    return downloadView(state);
  }

  async function cancelTabDownload({ id }) {
    const state = tabDownloads.get(id);
    if (!state) throw new Error(`No download capture ${id}`);
    if (state.status === "armed") await finishTabDownload(state, "cancelled");
    else if (state.status === "streaming" || state.status === "resuming") {
      state.cancelRequested = true;
      await finishTabDownload(state, "cancelled");
    }
    return downloadView(state);
  }

  const holdsTab = ({ tabId }) => [...tabDownloads.values()].some(s => s.tabId === tabId && !DOWNLOAD_DONE.has(s.status));

  function ownedAdeTabs() {
    if (!adeRegistry || !threadId) return [];
    return [...adeRegistry.ownedTabIds(threadId)];
  }

  async function cleanupThreadDeliverables({ keepIds = [] } = {}) {
    if (!adeRegistry || !threadId) return { closed: [] };
    const candidates = adeRegistry.threadDeliverables(threadId, keepIds);
    if (!candidates.length) return { closed: [] };
    let userTabs;
    try { userTabs = (await obu.request("getUserTabs", {}, 4000)) ?? []; }
    catch { return { closed: [] }; }
    const byId = new Map(userTabs.map(t => [t.id, t]));
    const activeIds = [];
    const toClose = [];
    const gone = [];
    for (const rec of candidates) {
      const live = byId.get(rec.tabId);
      if (!live || live.tabGroup !== "ADE") {
        gone.push(rec.tabId);
        continue;
      }
      if (live.active) {
        activeIds.push(rec.tabId);
        continue;
      }
      toClose.push(rec.tabId);
    }
    if (gone.length) adeRegistry.recordClose(gone);
    if (activeIds.length) adeRegistry.markViewed(activeIds);
    if (!toClose.length) return { closed: [] };
    try {
      const res = await obu.request("closeTabs", { tabIds: toClose }, 5000);
      const closedIds = res?.closed ?? toClose;
      adeRegistry.recordClose(closedIds);
      return { closed: closedIds };
    } catch {
      return { closed: [] };
    }
  }

  return {
    fillTabCredential,
    fillAppCredential,
    credentials,
    isSealed: ({ tabId }) => sealed.has(tabId),
    unseal: ({ tabId }) => { sealed.delete(tabId); return true; },
    sessionAlive: ({ session }) => sessionAlive(session),
    ownedAdeTabs,
    cleanupThreadDeliverables,
    startTabRecording,
    stopTabRecording,
    listTabRecordings,
    startTabDownload,
    tabDownloadStatus,
    cancelTabDownload,
    listTabDownloads: () => [...tabDownloads.values()].map(downloadView),
    holdsTab,
    async close() {
      for (const state of tabDownloads.values()) if (!DOWNLOAD_DONE.has(state.status)) await cancelTabDownload({ id: state.id }).catch(() => {});
      for (const state of tabRecordings.values()) if (!state.stopped) await stopTabRecording({ id: state.id }).catch(() => {});
      secrets.close();
    },
  };
}

