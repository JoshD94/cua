import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { createRouter } from "../backends.mjs";
import { createHostOps, dispositionName, pausedFile, rangeHeaders } from "../host-ops.mjs";

function bridge({ chunks = [Buffer.from("PK\u0003\u0004hello"), Buffer.from(" world")], length = null, hangAfter = Infinity, big = null } = {}) {
  const listeners = new Set();
  const calls = [];
  let reads = 0;
  let release = null;
  const total = big ? big.count * big.size : chunks.reduce((n, c) => n + c.length, 0);
  const obu = {
    async request(method, params) {
      calls.push({ method, cdp: params?.method, params });
      if (method !== "executeCdp") return {};
      if (params.method === "Fetch.takeResponseBodyAsStream") return { stream: "s1" };
      if (params.method === "IO.read") {
        if (reads >= hangAfter) await new Promise(resolve => { release = resolve; });
        if (big) return { base64Encoded: true, data: Buffer.alloc(big.size, reads).toString("base64"), eof: ++reads >= big.count };
        const chunk = chunks[reads++];
        return chunk ? { base64Encoded: true, data: chunk.toString("base64"), eof: reads >= chunks.length } : { data: "", eof: true };
      }
      return {};
    },
    onNotification(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const pause = (tabId, paused) => { for (const fn of listeners) fn({ method: "onCDPEvent", params: { source: { tabId }, method: "Fetch.requestPaused", params: paused } }); };
  const html = (requestId, status = 200) => ({ requestId, resourceType: "Document", responseStatusCode: status, responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }], request: { url: "https://accounts.example.com/signin" } });
  const file = requestId => ({ requestId, resourceType: "Document", responseStatusCode: 200, request: { url: "https://dl.example.com/download/takeout-001.zip?x=1" }, responseHeaders: [{ name: "Content-Type", value: "application/zip" }, { name: "Content-Disposition", value: "attachment; filename=\"takeout-001.zip\"" }, { name: "Content-Length", value: String(length ?? total) }] });
  return { obu, calls, pause, html, file, listeners, total, release: () => release?.() };
}

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "cua-dl-test-"));

test("content-disposition names decode quoted, bare and RFC 5987 forms", () => {
  assert.equal(dispositionName("attachment; filename=\"a b.zip\""), "a b.zip");
  assert.equal(dispositionName("attachment; filename=plain.zip; size=3"), "plain.zip");
  assert.equal(dispositionName("attachment; filename*=UTF-8''caf%C3%A9.zip; filename=\"x.zip\""), "café.zip");
  assert.equal(dispositionName(""), null);
});

test("only a 200 document that is an attachment or not a web page counts as a file", () => {
  const doc = (status, headers, extra = {}) => ({ resourceType: "Document", responseStatusCode: status, responseHeaders: Object.entries(headers).map(([name, value]) => ({ name, value })), ...extra });
  assert.equal(pausedFile(doc(200, { "content-type": "text/html" })), null);
  assert.equal(pausedFile(doc(302, { "content-type": "application/zip" })), null);
  assert.equal(pausedFile(doc(200, { "content-type": "application/zip" }, { responseErrorReason: "Failed" })), null);
  assert.equal(pausedFile({ ...doc(200, { "content-type": "application/zip" }), resourceType: "Script" }), null);
  assert.deepEqual(pausedFile(doc(200, { "content-type": "text/html", "content-disposition": "attachment; filename=r.html", "content-length": "9" })), { filename: "r.html", contentType: "text/html", expected: 9, url: null });
  assert.equal(pausedFile(doc(200, { "content-type": "application/pdf" })).contentType, "application/pdf");
  assert.equal(pausedFile(doc(200, { "content-type": "text/csv", "content-encoding": "gzip", "content-length": "9" })).expected, null);
  assert.equal(pausedFile(doc(200, { "content-type": "text/csv", "content-encoding": "identity", "content-length": "9" })).expected, 9);
  assert.deepEqual(pausedFile(doc(206, { "content-type": "application/zip", "content-length": "6", "content-range": "bytes 9-14/15" })), { filename: null, contentType: "application/zip", expected: 15, url: null, rangeStart: 9 });
  assert.equal(pausedFile(doc(206, { "content-type": "application/zip", "content-range": "bytes 9-14/*" })), null);
  assert.equal(pausedFile(doc(206, { "content-type": "application/zip" })), null);
});

test("a resume request keeps the page's headers and asks for the rest of the file", () => {
  assert.deepEqual(rangeHeaders({ "User-Agent": "Brave", range: "bytes=0-", "If-Range": "x" }, 9), [{ name: "User-Agent", value: "Brave" }, { name: "Range", value: "bytes=9-" }]);
});

test("a capture continues web pages, streams the file to disk and checks its size", async () => {
  const b = bridge();
  const dir = tmp();
  try {
    const host = createHostOps({ obu: b.obu, ocu: {}, secrets: { close() {} } });
    const armed = await host.startTabDownload({ tabId: 7, to: `${dir}/` });
    assert.equal(armed.status, "armed");
    assert.equal(host.holdsTab({ tabId: 7 }), true);
    const enable = b.calls.find(c => c.cdp === "Fetch.enable");
    assert.deepEqual(enable.params.commandParams.patterns, [{ urlPattern: "*", resourceType: "Document", requestStage: "Response" }]);
    b.pause(7, b.html("r1"));
    b.pause(8, b.file("other-tab"));
    b.pause(7, b.file("r2"));
    const done = await host.tabDownloadStatus({ id: armed.id, waitMs: 2000 });
    assert.equal(done.status, "done");
    assert.equal(done.path, path.join(dir, "takeout-001.zip"));
    assert.equal(done.bytes, b.total);
    assert.equal(readFileSync(done.path).toString(), "PK\u0003\u0004hello world");
    assert.equal(done.sha256, createHash("sha256").update("PK\u0003\u0004hello world").digest("hex"));
    assert.deepEqual(readdirSync(dir), ["takeout-001.zip"]);
    assert.ok(b.calls.some(c => c.cdp === "Fetch.continueRequest" && c.params.commandParams.requestId === "r1"));
    assert.ok(!b.calls.some(c => c.params?.commandParams?.requestId === "other-tab"));
    assert.ok(b.calls.some(c => c.cdp === "IO.close"));
    assert.ok(b.calls.some(c => c.cdp === "Fetch.disable"));
    assert.equal(b.listeners.size, 0);
    assert.equal(host.holdsTab({ tabId: 7 }), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("streaming does not keep the chunks it already wrote in memory", async () => {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc");
  const b = bridge({ big: { count: 48, size: 4 * 1024 * 1024 } });
  const dir = tmp();
  try {
    const host = createHostOps({ obu: b.obu, ocu: {}, secrets: { close() {} } });
    gc();
    const before = process.memoryUsage().heapUsed;
    const armed = await host.startTabDownload({ tabId: 5, to: dir });
    b.pause(5, b.file("r1"));
    const done = await host.tabDownloadStatus({ id: armed.id, waitMs: 20_000 });
    assert.equal(done.status, "done");
    assert.equal(done.bytes, b.total);
    gc();
    const grown = process.memoryUsage().heapUsed - before;
    assert.ok(grown < 48 * 1024 * 1024, `heap grew ${Math.round(grown / 1048576)} MiB while streaming ${b.total / 1048576} MiB`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("two captures of the same file name in one folder keep both files", async () => {
  const one = bridge(), two = bridge();
  const dir = tmp();
  try {
    const hostA = createHostOps({ obu: one.obu, ocu: {}, secrets: { close() {} } });
    const hostB = createHostOps({ obu: two.obu, ocu: {}, secrets: { close() {} } });
    const a = await hostA.startTabDownload({ tabId: 1, to: dir });
    const b = await hostB.startTabDownload({ tabId: 2, to: dir });
    one.pause(1, one.file("r1"));
    two.pause(2, two.file("r2"));
    const [va, vb] = await Promise.all([hostA.tabDownloadStatus({ id: a.id, waitMs: 2000 }), hostB.tabDownloadStatus({ id: b.id, waitMs: 2000 })]);
    assert.equal(va.status, "done");
    assert.equal(vb.status, "done");
    assert.deepEqual(readdirSync(dir).sort(), ["takeout-001 (1).zip", "takeout-001.zip"]);
    assert.ok(one.calls.some(c => c.cdp === "Fetch.failRequest"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a short body fails the capture and leaves no partial file", async () => {
  const b = bridge({ length: 999 });
  const dir = tmp();
  try {
    const host = createHostOps({ obu: b.obu, ocu: {}, secrets: { close() {} } });
    const armed = await host.startTabDownload({ tabId: 3, to: dir, resumes: 0 });
    b.pause(3, b.file("r1"));
    const view = await host.tabDownloadStatus({ id: armed.id, waitMs: 2000 });
    assert.equal(view.status, "failed");
    assert.match(view.error, /of 999 bytes/);
    assert.deepEqual(readdirSync(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cancelling a running stream stops it and removes the partial file", async () => {
  const b = bridge({ chunks: [Buffer.from("aaaa"), Buffer.from("bbbb"), Buffer.from("cccc")], hangAfter: 1 });
  const dir = tmp();
  try {
    const host = createHostOps({ obu: b.obu, ocu: {}, secrets: { close() {} } });
    const armed = await host.startTabDownload({ tabId: 4, to: dir, name: "big.bin" });
    b.pause(4, b.file("r1"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await host.tabDownloadStatus({ id: armed.id })).status, "streaming");
    const cancelling = host.cancelTabDownload({ id: armed.id });
    b.release();
    const view = await cancelling;
    assert.equal(view.status, "cancelled");
    assert.equal(existsSync(path.join(dir, "big.bin.partial")), false);
    assert.equal(existsSync(path.join(dir, "big.bin")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an armed capture with no file times out, and one capture per tab at a time", async () => {
  const b = bridge();
  const host = createHostOps({ obu: b.obu, ocu: {}, secrets: { close() {} } });
  const armed = await host.startTabDownload({ tabId: 9, timeoutMs: 20 });
  await assert.rejects(host.startTabDownload({ tabId: 9 }), /already has download capture/);
  const view = await host.tabDownloadStatus({ id: armed.id, waitMs: 1000 });
  assert.equal(view.status, "failed");
  assert.match(view.error, /no file download reached tab 9/);
});

test("the router keeps a capturing tab attached across detach and detachAll", async () => {
  const sent = [];
  const obu = { async request(method, params) { sent.push({ method, params }); return {}; } };
  const held = new Set([5]);
  const router = createRouter({ ocu: {}, obu, host: { holdsTab: ({ tabId }) => held.has(tabId) } });
  await router.request("obu:attach", { tabId: 5 });
  await router.request("obu:attach", { tabId: 6 });
  await router.detachAll();
  assert.deepEqual(sent.filter(c => c.method === "detach").map(c => c.params.tabId), [6]);
  held.clear();
  await router.request("obu:detach", { tabId: 5 });
  assert.deepEqual(sent.filter(c => c.method === "detach").map(c => c.params.tabId), [6, 5]);
});

test("a capture whose attach fails is released so the tab can be armed again", async () => {
  const b = bridge();
  let fail = true;
  const request = b.obu.request;
  b.obu.request = async (method, params) => {
    if (method === "attach" && fail) { fail = false; throw new Error("Browser bridge attach timed out after 15000 ms"); }
    return request(method, params);
  };
  const host = createHostOps({ obu: b.obu, ocu: {}, secrets: { close() {} } });
  await assert.rejects(host.startTabDownload({ tabId: 2 }), /attach timed out/);
  assert.equal(host.holdsTab({ tabId: 2 }), false);
  assert.equal(b.listeners.size, 0);
  const armed = await host.startTabDownload({ tabId: 2 });
  assert.equal(armed.status, "armed");
  await host.cancelTabDownload({ id: armed.id });
});

function resumableBridge({ resumeStatus = 206, cuts = [9] } = {}) {
  const body = Buffer.from("PK\u0003\u0004hello world");
  const url = "https://dl.example.com/download/takeout-001.zip?x=1";
  const ends = [...cuts, body.length];
  const listeners = new Set();
  const calls = [];
  const served = new Map();
  let streams = 0;
  let from = 0;
  const pause = paused => { for (const fn of listeners) fn({ method: "onCDPEvent", params: { source: { tabId: 6 }, method: "Fetch.requestPaused", params: paused } }); };
  const zip = (requestId, status, extra = []) => ({ requestId, resourceType: "Document", responseStatusCode: status, request: { url }, responseHeaders: [{ name: "Content-Type", value: "application/zip" }, { name: "Content-Disposition", value: "attachment; filename=\"takeout-001.zip\"" }, ...extra] });
  const obu = {
    async request(method, params) {
      calls.push({ method, cdp: params?.method, params });
      if (method !== "executeCdp") return {};
      const cp = params.commandParams;
      if (params.method === "Fetch.takeResponseBodyAsStream") { streams += 1; served.set(`s${streams}`, false); return { stream: `s${streams}` }; }
      if (params.method === "IO.read") {
        if (served.get(cp.handle)) return { data: "", eof: true };
        served.set(cp.handle, true);
        const end = ends[streams - 1];
        const piece = body.subarray(from, end);
        from = end;
        return { base64Encoded: true, data: piece.toString("base64"), eof: end === body.length };
      }
      if (params.method === "Page.navigate") return new Promise(() => setImmediate(() => {
        pause({ requestId: "sso", resourceType: "Document", request: { url: "https://accounts.example.com/check", headers: {} } });
        pause({ requestId: `again${streams}`, resourceType: "Document", request: { url: cp.url, headers: { "User-Agent": "Brave" } } });
      }));
      if (params.method === "Fetch.continueRequest" && String(cp.requestId).startsWith("again")) setImmediate(() => {
        if (resumeStatus === 206) pause(zip(`rest${streams}`, 206, [{ name: "Content-Length", value: String(body.length - from) }, { name: "Content-Range", value: `bytes ${from}-${body.length - 1}/${body.length}` }]));
        else pause(zip(`rest${streams}`, 200, [{ name: "Content-Length", value: String(body.length) }]));
      });
      return {};
    },
    onNotification(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  return { obu, calls, listeners, body, url, start: () => pause(zip("first", 200, [{ name: "Content-Length", value: String(body.length) }])) };
}

test("a body that ends early resumes from the next byte with a Range request in the same tab", async () => {
  const b = resumableBridge();
  const dir = tmp();
  try {
    const host = createHostOps({ obu: b.obu, ocu: {}, secrets: { close() {} } });
    const armed = await host.startTabDownload({ tabId: 6, to: dir, resumeDelayMs: 1 });
    b.start();
    const done = await host.tabDownloadStatus({ id: armed.id, waitMs: 2000 });
    assert.equal(done.status, "done");
    assert.equal(done.resumes, 1);
    assert.equal(done.bytes, 15);
    assert.deepEqual(readFileSync(done.path), b.body);
    assert.equal(done.sha256, createHash("sha256").update(b.body).digest("hex"));
    assert.deepEqual(readdirSync(dir), ["takeout-001.zip"]);
    const enables = b.calls.filter(c => c.cdp === "Fetch.enable").map(c => c.params.commandParams.patterns.map(p => p.requestStage));
    assert.deepEqual(enables, [["Response"], ["Request", "Response"]]);
    assert.equal(b.calls.find(c => c.cdp === "Page.navigate").params.commandParams.url, b.url);
    const continued = b.calls.filter(c => c.cdp === "Fetch.continueRequest");
    assert.equal(continued.find(c => c.params.commandParams.requestId === "sso").params.commandParams.headers, undefined);
    assert.deepEqual(continued.find(c => c.params.commandParams.requestId === "again1").params.commandParams.headers, [{ name: "User-Agent", value: "Brave" }, { name: "Range", value: "bytes=9-" }]);
    assert.ok(b.calls.some(c => c.cdp === "Fetch.failRequest" && c.params.commandParams.requestId === "first"));
    assert.equal(b.listeners.size, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a resume that gets the whole file again fails and leaves no partial file", async () => {
  const b = resumableBridge({ resumeStatus: 200 });
  const dir = tmp();
  try {
    const host = createHostOps({ obu: b.obu, ocu: {}, secrets: { close() {} } });
    const armed = await host.startTabDownload({ tabId: 6, to: dir, resumeDelayMs: 1 });
    b.start();
    await new Promise(resolve => setImmediate(resolve));
    const partial = readdirSync(dir).find(name => name.endsWith(".partial"));
    writeFileSync(path.join(dir, `._${partial}`), "sidecar");
    const view = await host.tabDownloadStatus({ id: armed.id, waitMs: 2000 });
    assert.equal(view.status, "failed");
    assert.match(view.error, /resume at 9 of 15 bytes got the whole file again \(HTTP 200\)/);
    assert.deepEqual(readdirSync(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("each break that made progress gets a fresh resume budget", async () => {
  const b = resumableBridge({ cuts: [3, 7, 12] });
  const dir = tmp();
  try {
    const host = createHostOps({ obu: b.obu, ocu: {}, secrets: { close() {} } });
    const armed = await host.startTabDownload({ tabId: 6, to: dir, resumes: 1, resumeDelayMs: 1 });
    b.start();
    const done = await host.tabDownloadStatus({ id: armed.id, waitMs: 2000 });
    assert.equal(done.status, "done");
    assert.equal(done.resumes, 3);
    assert.deepEqual(readFileSync(done.path), b.body);
    const ranges = b.calls.filter(c => c.cdp === "Fetch.continueRequest" && c.params.commandParams.headers).map(c => c.params.commandParams.headers.at(-1).value);
    assert.deepEqual(ranges, ["bytes=3-", "bytes=7-", "bytes=12-"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a reload that fails to connect is tried again", async () => {
  const b = resumableBridge();
  let failed = 0;
  const request = b.obu.request;
  b.obu.request = async (method, params) => {
    if (params?.method === "Page.navigate" && failed++ === 0) { b.calls.push({ method, cdp: params.method, params }); return { errorText: "net::ERR_INTERNET_DISCONNECTED" }; }
    return request(method, params);
  };
  const dir = tmp();
  try {
    const host = createHostOps({ obu: b.obu, ocu: {}, secrets: { close() {} } });
    const armed = await host.startTabDownload({ tabId: 6, to: dir, resumeDelayMs: 1 });
    b.start();
    const done = await host.tabDownloadStatus({ id: armed.id, waitMs: 2000 });
    assert.equal(done.status, "done");
    assert.equal(done.resumes, 2);
    assert.deepEqual(readFileSync(done.path), b.body);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("resumeFrom continues an existing partial file on disk and verifies full sha256", async () => {
  const b = resumableBridge({ cuts: [9] });
  const dir = tmp();
  const partial = path.join(dir, "takeout-001.zip.old.partial");
  writeFileSync(partial, b.body.subarray(0, 9));
  let servedRange = false;
  const origRequest = b.obu.request;
  b.obu.request = async (method, params) => {
    if (method === "executeCdp" && params?.method === "IO.read") {
      if (servedRange) return { data: "", eof: true };
      servedRange = true;
      return { base64Encoded: true, data: b.body.subarray(9).toString("base64"), eof: true };
    }
    if (method === "executeCdp" && params?.method === "Fetch.continueRequest" && String(params.commandParams.requestId).startsWith("again")) {
      b.calls.push({ method, cdp: params.method, params });
      setImmediate(() => {
        for (const fn of b.listeners) fn({ method: "onCDPEvent", params: { source: { tabId: 6 }, method: "Fetch.requestPaused", params: { requestId: "rest", resourceType: "Document", responseStatusCode: 206, request: { url: b.url }, responseHeaders: [{ name: "Content-Type", value: "application/zip" }, { name: "Content-Disposition", value: 'attachment; filename="takeout-001.zip"' }, { name: "Content-Length", value: String(b.body.length - 9) }, { name: "Content-Range", value: `bytes 9-${b.body.length - 1}/${b.body.length}` }] } } });
      });
      return {};
    }
    return origRequest(method, params);
  };
  try {
    const host = createHostOps({ obu: b.obu, ocu: {}, secrets: { close() {} } });
    const armed = await host.startTabDownload({ tabId: 6, to: dir, resumeFrom: partial, resumeDelayMs: 1 });
    b.start();
    const done = await host.tabDownloadStatus({ id: armed.id, waitMs: 2000 });
    assert.equal(done.status, "done");
    assert.equal(done.bytes, 15);
    assert.deepEqual(readFileSync(done.path), b.body);
    assert.equal(done.sha256, createHash("sha256").update(b.body).digest("hex"));
    assert.deepEqual(readdirSync(dir), ["takeout-001.zip"]);
    const continued = b.calls.find(c => c.cdp === "Fetch.continueRequest" && String(c.params.commandParams.requestId).startsWith("again"));
    assert.deepEqual(continued.params.commandParams.headers, [{ name: "User-Agent", value: "Brave" }, { name: "Range", value: "bytes=9-" }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("resumeFrom preserves the existing partial file when the server refuses Range", async () => {
  const b = resumableBridge({ resumeStatus: 200 });
  const dir = tmp();
  const partial = path.join(dir, "takeout-001.zip.old.partial");
  writeFileSync(partial, b.body.subarray(0, 9));
  try {
    const host = createHostOps({ obu: b.obu, ocu: {}, secrets: { close() {} } });
    const armed = await host.startTabDownload({ tabId: 6, to: dir, resumeFrom: partial, resumeDelayMs: 1 });
    b.start();
    const view = await host.tabDownloadStatus({ id: armed.id, waitMs: 2000 });
    assert.equal(view.status, "failed");
    assert.match(view.error, /resume at 9 of 15 bytes got the whole file again/);
    assert.deepEqual(readFileSync(partial), b.body.subarray(0, 9));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
