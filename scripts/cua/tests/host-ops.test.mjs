import test from "node:test";
import assert from "node:assert/strict";
import { elementKind } from "../elements.mjs";
import { createHostOps } from "../host-ops.mjs";

const SECRET = "s3cr3t-value-never-shown";

function fakes({ url = "https://accounts.example.com/login", afterUrl = url, refuse = null } = {}) {
  const calls = [];
  const obu = {
    async request(method, params) {
      calls.push({ method, params });
      if (method !== "quietAction") return {};
      if (params.action === "snapshot") return { url, elements: [
        { index: 0, tag: "input", type: "email", label: "Email" },
        { index: 1, tag: "input", type: "password", label: "Password" },
      ] };
      if (params.action === "fill") return { url: afterUrl, filled: { index: -1, tag: "input", type: "password", filled: true } };
      return {};
    },
    onNotification() { return () => {}; },
  };
  const asked = [];
  const secrets = {
    async ask(request) {
      asked.push(request);
      if (request.op === "resolve") return refuse ? { ok: false, refused: refuse } : { ok: true, value: SECRET };
      if (request.op === "list") return { ok: true, items: [{ id: "i1", name: "Example", uris: ["https://example.com"] }] };
      return { ok: true };
    },
    close() {},
  };
  return { obu, secrets, calls, asked };
}

test("element kinds follow the broker's masked-field rule", () => {
  assert.equal(elementKind({ tag: "input", type: "password" }), "secure");
  assert.equal(elementKind({ tag: "input", type: "email" }), "text");
  assert.equal(elementKind({ tag: "textarea" }), "text");
  assert.equal(elementKind({ tag: "button" }), "other");
});

test("a tab fill reads facts itself, fills with a guard and returns only 'filled'", async () => {
  const f = fakes();
  const host = createHostOps({ obu: f.obu, ocu: {}, secrets: f.secrets });
  const result = await host.fillTabCredential({ tabId: 5, element: 1, field: "password" });
  assert.equal(result, "filled");
  assert.ok(!JSON.stringify(result).includes(SECRET));
  const resolve = f.asked.find(a => a.op === "resolve");
  assert.deepEqual(resolve.target, { url: "https://accounts.example.com/login", app_id: null, url_lossy: false, url_truncated: false, element_kind: "secure" });
  const fill = f.calls.find(c => c.params?.action === "fill");
  assert.deepEqual(fill.params.guard, { origin: "https://accounts.example.com", masked: true, tag: "input" });
  assert.equal(await host.isSealed({ tabId: 5 }), true);
  host.unseal({ tabId: 5 });
  assert.equal(await host.isSealed({ tabId: 5 }), false);
});

test("a refusal passes through and nothing is filled", async () => {
  const f = fakes({ refuse: "item 'x' is not registered for evil.example (phishing guard)" });
  const host = createHostOps({ obu: f.obu, ocu: {}, secrets: f.secrets });
  assert.match(await host.fillTabCredential({ tabId: 5, element: 1 }), /^refused: .*phishing guard/);
  assert.equal(f.calls.filter(c => c.params?.action === "fill").length, 0);
});

test("an origin change during the fill is reported", async () => {
  const f = fakes({ afterUrl: "https://other.example/" });
  const host = createHostOps({ obu: f.obu, ocu: {}, secrets: f.secrets });
  assert.match(await host.fillTabCredential({ tabId: 5, element: 1 }), /page changed/);
  assert.ok(f.asked.some(a => a.op === "report" && a.result === "page_changed"));
});

test("credentials lists items without secrets", async () => {
  const f = fakes();
  const host = createHostOps({ obu: f.obu, ocu: {}, secrets: f.secrets });
  assert.deepEqual(await host.credentials({ query: "ex" }), [{ id: "i1", name: "Example", uris: ["https://example.com"] }]);
});

test("bad arguments are rejected before the vault is asked", async () => {
  const f = fakes();
  const host = createHostOps({ obu: f.obu, ocu: {}, secrets: f.secrets });
  await assert.rejects(host.fillTabCredential({ tabId: 5, element: 1, field: "secret" }), /field must be/);
  await assert.rejects(host.fillTabCredential({ tabId: 5, element: 9 }), /not in tab/);
  assert.equal(f.asked.length, 0);
});
