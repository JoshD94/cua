import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { callEntry, createCallLog, createCallTrace, localDay, redact, tokenEstimate, tracedRouter } from "../calllog.mjs";
import { parseArgs, readEntries, report } from "../cua-report.mjs";

test("redact keeps the shape of an error and drops quoted text and URL paths", () => {
  assert.equal(redact('"Save draft" matches 3 elements: 4 button "Save"; 9 link "Save as"'), '"…" matches 3 elements: 4 button "…"; 9 link "…"');
  assert.equal(redact("navigate https://mail.example.com/u/0/inbox?x=1 failed\nsecond line"), "navigate https://mail.example.com failed");
});

test("token estimate counts text and image area", () => {
  const png = Buffer.alloc(32); png[0] = 0x89; png.writeUInt32BE(750, 16); png.writeUInt32BE(100, 20);
  assert.equal(tokenEstimate({ content: [{ type: "text", text: "x".repeat(40) }, { type: "image", data: png.toString("base64") }] }), 110);
});

test("traced router records methods, origins, park and refusal events without values", async () => {
  let trace = createCallTrace();
  const router = tracedRouter({
    async request(method, params) {
      if (method === "obu:createTab") return { id: 1, url: "https://site.example/login?token=abc" };
      if (method === "host:fillTabCredential") return "refused: item 'x' is not registered for https://site.example/a; refused (phishing guard)";
      if (method === "obu:quietAction") throw new Error("Browser bridge socket closed");
      return { content: [], params };
    },
    endSession() {},
  }, () => trace);
  await router.request("obu:createTab", { url: "https://site.example/login" });
  await router.request("ocu:get_app_state", { app: "Notes", window_placement: "agent_display" });
  await router.request("host:fillTabCredential", { tabId: 1, element: 3 });
  await assert.rejects(router.request("obu:quietAction", { tabId: 1, action: "click" }));
  assert.deepEqual(trace.methods, { "obu:createTab": 1, "ocu:get_app_state": 1, "host:fillTabCredential": 1, "obu:quietAction.click": 1 });
  assert.deepEqual([...trace.targets], ["https://site.example", "app:Notes"]);
  assert.deepEqual(trace.events.map(e => e.ev), ["park", "fill_refused", "bridge_down"]);
  assert.equal(trace.events[1].reason, "item '…' is not registered for https://site.example; refused (phishing guard)");
  const entry = callEntry({ tool: "cua", session: "cua-1", client: "mac", started: 0, ms: 12.4, result: { content: [{ type: "text", text: "login steps" }], isError: false }, trace });
  assert.equal(entry.outcome, "refused");
  assert.equal(entry.ms, 12);
  trace = null;
  assert.deepEqual(await router.request("ocu:list_apps", {}), { content: [], params: {} });
});

test("call outcomes: ok, error, timeout", () => {
  const base = { tool: "cua", session: "s", client: "mac", started: 0, ms: 1, trace: createCallTrace() };
  assert.equal(callEntry({ ...base, result: { content: [{ type: "text", text: "2" }], isError: false } }).outcome, "ok");
  const failed = callEntry({ ...base, result: { content: [{ type: "text", text: 'Error: No element labeled "Send"' }], isError: true } });
  assert.deepEqual([failed.outcome, failed.error], ["error", 'No element labeled "…"']);
  assert.equal(callEntry({ ...base, result: { content: [{ type: "text", text: "Error: cua code timed out after 300 ms; session reset" }], isError: true } }).outcome, "timeout");
});

test("call log buffers, appends one line per entry, prunes old days, and the report summarizes", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cua-log-"));
  try {
    writeFileSync(path.join(dir, "cua-2000-01-01.jsonl"), "{}\n");
    const log = createCallLog({ dir, pruneMs: 60_000 });
    log.write({ ts: "t", session: "a", client: "mac", tool: "cua", ms: 100, outcome: "ok", tokens: 50, methods: { "ocu:get_app_state": 1 }, targets: ["app:Notes"] });
    log.write({ ts: "t", session: "a", client: "remote", tool: "cua", ms: 900, outcome: "error", tokens: 5, error: 'No element labeled "…"', methods: { "obu:quietAction.snapshot": 1 }, targets: ["https://site.example"], events: [{ ev: "park", ms: 400, ok: true }] });
    log.flush();
    log.write({ src: "ocu", ts: "t", ev: "pointer_on_agent_display" });
    log.flush();
    const file = path.join(dir, `cua-${localDay()}.jsonl`);
    assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 3);
    const options = parseArgs(["--dir", dir, "--days", "1"]);
    const md = report(readEntries(dir, options.from, options.to), options);
    assert.match(md, /2 calls in 1 sessions \(mac 1, remote 1\) · ok 1 · error 1/);
    assert.match(md, /\| obu:quietAction.snapshot \| 1 \| 100% \|/);
    assert.match(md, /\| app:Notes \| 1 \| 0% \|/);
    assert.match(md, /\| 1 \| No element labeled "…" \|/);
    assert.match(md, /park 1 \(failed 0\), p50 400 ms/);
    assert.match(md, /pointer on agent display 1/);
    log.prune();
    assert.deepEqual(readdirSync(dir).sort(), [`cua-${localDay()}.jsonl`]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("disabled log writes nothing", () => {
  const log = createCallLog({ dir: "off" });
  log.write({ a: 1 });
  log.flush();
  log.prune();
});

test("a failed call is charged to the method that threw, with time per method and the error source", async () => {
  const trace = createCallTrace();
  const router = tracedRouter({
    async request(method) {
      if (method === "obu:quietAction") throw new Error("Browser bridge quietAction timed out after 12000 ms");
      return {};
    },
  }, () => trace);
  await router.request("obu:createTab", { url: "https://a.example/x" });
  await assert.rejects(router.request("obu:quietAction", { tabId: 1, action: "snapshot" }));
  const failed = callEntry({ tool: "cua", session: "s", client: "mac", started: 0, ms: 5, trace,
    result: { content: [{ type: "text", text: "Error: Browser bridge quietAction timed out after 12000 ms", _meta: { src: "obu:quietAction" } }], isError: true } });
  assert.equal(failed.src, "obu:quietAction.snapshot");
  assert.deepEqual(Object.keys(failed.methodMs), ["obu:createTab", "obu:quietAction.snapshot"]);
  const page = callEntry({ tool: "cua", session: "s", client: "mac", started: 0, ms: 5, trace: createCallTrace(),
    result: { content: [{ type: "text", text: "Error: In the page (tab.evaluate): TypeError: x", _meta: { src: "page" } }], isError: true } });
  assert.equal(page.src, "page");
  const thrown = callEntry({ tool: "cua", session: "s", client: "mac", started: 0, ms: 5, trace: createCallTrace(),
    result: { content: [{ type: "text", text: "Error: OUT\nThe request was refused by the page" }], isError: true } });
  assert.deepEqual([thrown.outcome, thrown.error, thrown.src], ["error", "OUT", "code"]);
  const md = report([failed, page, { ...page, outcome: "ok", error: undefined, src: undefined }], { from: "a", to: "b" });
  assert.match(md, /\| obu:quietAction.snapshot \| 1 \| 1 \| 1 \| 100% \|/);
  assert.match(md, /\| obu:createTab \| 1 \| 1 \| 0 \| 0% \|/);
  assert.match(md, /\| page \| 1 \| 33% \|/);
});
