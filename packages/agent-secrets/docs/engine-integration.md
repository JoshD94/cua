# Integrating a fill engine

Two ways to plug agent-secrets into a computer-use stack.

## 1. The broker drives the engine (`targets.py`)

Implement two methods and register the class in `BACKENDS`:

- `inspect(target) -> {"app_id", "url", "url_lossy", "url_truncated", "element_kind"}`. Read the UI yourself:
  `url` is the URL of the frame (web area) that contains the element, `element_kind` is `secure` for masked
  password fields, `text` for other editable text, else `other`.
- `fill(target, value, kind) -> method name`. Never return or log the value.

This works when element indices are stable across processes (Agent Hands keeps one session per app in
its service, so they are).

## 2. The engine asks the broker (`agent-secrets engine`)

When element indices live inside a long-lived server (a unified MCP that owns its Open Computer Use and
browser sessions), that server spawns `agent-secrets engine` once and, for a `fillCredential` tool call:

1. reads the target facts from its own session, never from model arguments:
   - native/AX: the element's role (`secure` if subrole `AXSecureTextField`) and the `AXURL` of the nearest
     enclosing `AXWebArea` (no web area: use the app's bundle id as `app_id` and `url: null`);
   - browser extension: `location.href` of the frame that owns the element and its `type`
     (`password` is `secure`; text, email, tel, number, search and textarea are `text`);
2. sends `{"op": "resolve", "field", "item", "target", "context": {"engine", "app", "element"}}`;
3. on `ok`, types `value` through its session and returns only `filled` to the model; on failure it
   sends `{"op": "report", "result": "failed", ...}`.

Sketch for a Node server:

```js
import { spawn } from "node:child_process";
import readline from "node:readline";

const pipe = spawn(`${process.env.HOME}/.local/bin/agent-secrets`, ["engine"], { stdio: ["pipe", "pipe", "inherit"] });
const waiting = new Map();
readline.createInterface({ input: pipe.stdout }).on("line", line => {
  const reply = JSON.parse(line);
  waiting.get(reply.id)?.(reply);
  waiting.delete(reply.id);
});
let nextId = 1;
const ask = req => new Promise(resolve => {
  const id = nextId++;
  waiting.set(id, resolve);
  pipe.stdin.write(JSON.stringify({ id, ...req }) + "\n");
});

export async function fillCredential({ app, element, field = "password", item }, readFacts, setValue) {
  const target = await readFacts(app, element);          // from the engine's own UI read
  const r = await ask({ op: "resolve", field, item, target, context: { engine: "cua", app, element } });
  if (!r.ok) return `refused: ${r.refused}`;
  try {
    await setValue(app, element, r.value);
  } catch (e) {
    await ask({ op: "report", result: "failed", reason: String(e).slice(0, 200), context: { engine: "cua", app, element } });
    return "error: could not set the field";
  }
  return "filled";
}
```

## Read-back rule

A masked field must stay masked in every state the model can read. Accessibility APIs do not return the
value of `AXSecureTextField`; DOM snapshots must not include `value` (or use it as a label) for
`input[type=password]`, and a "read element" action must not return it either.
