import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const HOME = os.homedir();
const SECRETS_BIN = process.env.AGENT_SECRETS ?? `${HOME}/.local/bin/agent-secrets`;
const SECRETS_LIB = process.env.AGENT_SECRETS_LIB ?? `${HOME}/.local/share/agent-secrets`;
const CUA = process.env.CUA_MCP ?? `${HOME}/.local/bin/cua-mcp`;
const OUT = process.argv[2] ?? path.join(HOME, "Library/Caches/cua/e2e");
mkdirSync(OUT, { recursive: true });

const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`); };
const sh = (cmd, args, input) => new Promise((resolve, reject) => {
  const child = execFile(cmd, args, { timeout: 120_000 }, (error, stdout, stderr) => error ? reject(new Error(String(stderr).slice(-300) || error.message)) : resolve(stdout));
  if (input !== undefined) { child.stdin.write(input); child.stdin.end(); }
});

const reports = {};
const PAGE = `<!doctype html><title>cua e2e login</title><form onsubmit="return false">
<label>Email <input id=u type=email name=email autocomplete=username></label>
<label>Password <input id=p type=password name=password autocomplete=current-password></label>
<label>Code <input id=o type=text name=otp autocomplete=one-time-code></label>
<label>Notes <input id=n type=text name=notes></label>
<button id=go type=submit>Sign in</button></form>
<script>for (const id of ["u","p","o","n"]) document.getElementById(id).addEventListener("input", e => fetch("/report", { method: "POST", body: JSON.stringify({ id, value: e.target.value }) }));</script>`;
const server = createServer((req, res) => {
  if (req.method === "POST" && req.url === "/report") {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => { try { const r = JSON.parse(body); reports[r.id] = r.value; } catch {} res.end("ok"); });
    return;
  }
  res.setHeader("content-type", "text/html");
  res.end(PAGE);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const origin = `http://127.0.0.1:${port}`;

const mcp = spawn(CUA, [], { stdio: ["pipe", "pipe", "inherit"] });
const waiting = new Map();
readline.createInterface({ input: mcp.stdout }).on("line", line => { const m = JSON.parse(line); waiting.get(m.id)?.(m); waiting.delete(m.id); });
let nextId = 1;
const rpc = (method, params) => new Promise(resolve => { const id = nextId++; waiting.set(id, resolve); mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
const timings = {};
const transcript = {};
async function cua(name, code) {
  const t = Date.now();
  const reply = await rpc("tools/call", { name: "cua", arguments: { code, timeout_ms: 90_000 } });
  timings[name] = Date.now() - t;
  const content = reply.result?.content ?? [];
  transcript[name] = content.filter(c => c.type === "text").map(c => c.text).join("\n").replace(/## cua API[\s\S]*?getApp\("Brave"\)\./, "(docs)").slice(0, 4000);
  return { text: content.filter(c => c.type === "text").map(c => c.text).join("\n"), images: content.filter(c => c.type === "image"), isError: reply.result?.isError };
}

let itemId = null;
let finalText = "";
try {
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cua-e2e", version: "1" } });
  const created = JSON.parse(await sh(SECRETS_BIN, ["test-item", "create", "--name", "cua-e2e", "--uri", origin, "--totp"]));
  itemId = created.created;
  check("dummy vault item created", itemId);

  const before = await cua("before", `var userActive = (await cua.listTabs({ emit: false })).filter(t => t.active).map(t => t.id).sort().join(","); nodeRepl.write("ACTIVE " + userActive)`);
  const activeBefore = before.text.match(/ACTIVE (.*)/)?.[1];

  const open = await cua("open", `var tab = await cua.createTab(${JSON.stringify(origin + "/login")}, { initialState: false }); var st = await tab.getAXState({ full: true, emit: false }); var idx = id => Number(st.split("\\n").find(l => l.includes(id))?.split(" ")[0]); nodeRepl.write("TAB " + tab.id + "\\n" + st)`);
  check("agent tab opened in the background", /TAB \d+/.test(open.text), open.text.split("\n")[0]);

  const listed = await cua("credentials", `var items = await cua.credentials("cua-e2e", { emit: false }); nodeRepl.write(JSON.stringify(items))`);
  check("credentials lists the item without secrets", listed.text.includes(itemId) && !/password|"username"/i.test(listed.text));

  const fill = await cua("fill", `var r = []; r.push(await tab.fillCredential(idx('"Email"'), { field: "username" })); r.push(await tab.fillCredential(idx('"Password"'), { field: "password" })); r.push(await tab.fillCredential(idx('"Code"'), { field: "totp" })); nodeRepl.write("FILL " + r.join("|"))`);
  check("username, password and TOTP fills return only 'filled'", /FILL filled\|filled\|filled/.test(fill.text), fill.text.match(/FILL (.*)/)?.[1]);
  await new Promise(r => setTimeout(r, 800));

  const refusals = await cua("refusals", `var a = await tab.fillCredential(idx('"Notes"'), { field: "password" }); var b; try { await tab.evaluate("1"); b = "evaluate allowed"; } catch (e) { b = "evaluate blocked"; } nodeRepl.write("REF " + a + " || " + b)`);
  check("password into a plain field is refused", /REF refused: .*masked password field/.test(refusals.text));
  check("evaluate is blocked on a tab that holds a filled secret", refusals.text.includes("evaluate blocked"));

  const state = await cua("state", `nodeRepl.write(await tab.getAXState({ full: true, emit: false }))`);
  finalText = [open.text, listed.text, fill.text, refusals.text, state.text].join("\n");
  check("tab state marks the password field filled", /\(password, filled\)/.test(state.text));

  const verify = await sh("/usr/bin/python3", ["-I", "-c", `
import hashlib, json, sys, time
sys.path.insert(0, ${JSON.stringify(SECRETS_LIB)})
from agent_secrets.vault import Vault
from agent_secrets import totp
data = json.load(sys.stdin)
item = next(i for i in Vault().items(refresh=True) if i["id"] == data["id"])
login = item["login"]
codes = {totp.code(login["totp"]), totp.code(login["totp"], at=time.time() - 30)}
print(json.dumps({"username": data["u"] == login["username"], "password": data["p"] == login["password"], "totp": data["o"] in codes, "leak": login["password"] in data["text"]}))
`], JSON.stringify({ id: itemId, u: reports.u ?? null, p: reports.p ?? null, o: reports.o ?? null, text: finalText }));
  const v = JSON.parse(verify);
  check("page received the right username", v.username);
  check("page received the right password", v.password);
  check("page received a current TOTP code", v.totp);
  check("no password value in anything the model saw", !v.leak);
  check("plain field stayed empty", !reports.n);

  const phish = await cua("phishing", `await tab.goto(${JSON.stringify(`http://localhost:${port}/login`)}); var s2 = await tab.getAXState({ full: true, emit: false }); var i2 = Number(s2.split("\\n").find(l => l.includes('"Password"')).split(" ")[0]); nodeRepl.write("PHISH " + await tab.fillCredential(i2, { field: "password" }))`);
  check("fill on another origin is refused (phishing guard)", /PHISH refused: .*(not registered|no vault item)/.test(phish.text), phish.text.match(/PHISH (.*)/)?.[1]?.slice(0, 120));

  const shot = await cua("screenshot", `var s = await tab.screenshot({ maxEdge: 1000, format: "jpg" }); nodeRepl.write("SHOT " + s.bytes.length)`);
  if (shot.images[0]) writeFileSync(path.join(OUT, "background-tab.jpg"), Buffer.from(shot.images[0].data, "base64"));
  check("background-tab screenshot", shot.images.length === 1 && /SHOT \d+/.test(shot.text), shot.text.match(/SHOT (\d+)/)?.[1] + " bytes");

  const rec = await cua("record", `var rec = await tab.record({ fps: 8, maxSeconds: 10 }); for (let k = 0; k < 6; k++) { await tab.fill(idx('"Notes"'), "frame " + k); await cua.sleep(400); } nodeRepl.write("REC " + JSON.stringify(await rec.stop()))`);
  const recResult = JSON.parse(rec.text.match(/REC (.*)/)?.[1] ?? "{}");
  let recBytes = 0;
  try { recBytes = statSync(recResult.path).size; } catch {}
  check("background-tab recording", recBytes > 0 && recResult.frames > 5, `${recResult.frames} frames, ${recResult.seconds}s, ${recBytes} bytes`);

  const after = await cua("after", `nodeRepl.write("ACTIVE " + (await cua.listTabs({ emit: false })).filter(t => t.active).map(t => t.id).sort().join(","))`);
  check("the user's visible tabs unchanged", after.text.match(/ACTIVE (.*)/)?.[1] === activeBefore, activeBefore);

  const fin = await cua("finalize", `await cua.finalize(); nodeRepl.write("OPEN " + (await cua.listTabs({ emit: false })).filter(t => t.id === tab.id).length)`);
  check("agent tab closed", /OPEN 0/.test(fin.text));
} catch (error) {
  check("run", false, error.message);
} finally {
  if (itemId) {
    try { await sh(SECRETS_BIN, ["test-item", "delete", "--id", itemId]); check("dummy vault item deleted", true); } catch (error) { check("dummy vault item deleted", false, error.message); }
  }
  mcp.stdin.end();
  server.close();
  writeFileSync(path.join(OUT, "credential-fill.json"), JSON.stringify({ results, timings, transcript }, null, 1));
  const failed = results.filter(r => !r.ok).length;
  console.log(`${failed ? "FAIL" : "PASS"} ${results.length - failed}/${results.length}; timings ${JSON.stringify(timings)}`);
  process.exitCode = failed ? 1 : 0;
  setTimeout(() => process.exit(failed ? 1 : 0), 2000);
}
