# cua MCP server

`cua-mcp.mjs` is a dependency-free stdio MCP server with three tools: `cua` (JavaScript with the `cua` API,
top-level await, bindings persist), `cua_status` and `cua_reset`.

```
Claude ── stdio (or ssh from another host) ── cua-mcp.mjs
            └─ worker REPL (started on the first call) ── cua API
                 ├─ apps → OpenComputerUse mcp → signed app agent (accessibility, capture)
                 ├─ tabs → Open Browser Use host socket → Brave extension
                 └─ vault → agent-secrets engine (fills happen host-side; secrets never reach the REPL)
```

- Every state read is numbered elements; re-reads are diffs; targets acted on are re-read at the end of a call.
- Label targets (`tab.click("Save")`, `app.click("Send")`) match exactly first, then ignoring case, punctuation, accents,
  role words ("Save button") and word order; one match acts, several throw with the candidates, none throws with the
  five nearest labels. A typo never acts.
- `tab.run([...steps])` runs click/fill/select/check/press/type/clickAt/goto/waitFor/sleep in order and returns one
  compact digest: the diff when the page stayed, else url, title, 300 chars of text and the first 25 visible elements
  (the next `getAXState()` lists the rest). A failing step is named; the state follows at the end of the call.
- `recipes.mjs`: labels that worked per site (`~/.local/share/cua/recipes.json`, `CUA_RECIPES_FILE=off` disables), learned
  from successful label-targeted actions on buttons and form fields only (no links or rich-text editors, no values,
  nothing with `@`, long digit runs, password fields or a label equal to the field's value). Shown by `cua.recipe(url?)`, on a label miss and on `cua.open(url, { state: false })`.
- `sensitive.mjs`: secret-looking field values (passwords, card data, codes, tokens, anything the vault filled) are masked on
  the host side, before they reach the REPL, and scrubbed again from every text result. Screenshots and recordings are not
  masked. Fields show `(sensitive, filled)`; keyword, autocomplete and Luhn rules live there.
- `cua.open`, `tab.login`, `tab.read`, `tab.run`, `cua.use(module)` are the high-level helpers.
- On a remote host, the relay probes the Mac's ssh port while ssh connects; no answer in 2.5 s (`CUA_RELAY_PROBE_MS`)
  fails the call at once, with your own hint from `CUA_ASLEEP_HINT` if set, instead of waiting out two 10 s ssh timeouts.

Tests: `node --test tests/*.test.mjs`. Lint: `node lint.mjs`. Bench: `bench/compare.sh`, `bench/footprint.mjs`.

## Call log and report

- Every tool call appends one JSONL line to `~/Library/Logs/cua/cua-YYYY-MM-DD.jsonl` on the Mac (`calllog.mjs`,
  lines are buffered and appended once a second off the call path, ~0.1 ms per call; `CUA_LOG_DIR=off` disables, files older than 30 days are deleted).
  Fields: `ts`, `session`, `client` (`mac`, or the remote host name when the `install.sh remote` ssh wrapper started it), `tool`, `ms`, `outcome` (`ok`/`error`/`timeout`/`refused`),
  `tokens` (output estimate), `error` (first line, quoted text and URL paths removed), `methods` (backend calls and
  counts, e.g. `obu:quietAction.click`), `targets` (`app:<name>` or tab origin), `events` (`park`/`unpark` with
  ms, `fill_refused` with reason, `bridge_down`).
- The app agent appends its own lines (`"src":"ocu"`): `agent_display_attach` (ms, bounds, whether it touches a
  user display), `agent_display_detach` (reason, lifetime), `park`/`unpark` (ms) and `pointer_on_agent_display`.
- Never logged: code, typed or filled values, secrets, page text, tab titles, full URLs, screenshots.
- `cua-report [--days N | FROM [TO]]` prints a short markdown summary (counts, error/timeout/refusal rates and
  p50/p95 by method and by app or site, top errors, events). On a remote host, `cua-report` first copies the Mac logs to
  `~/.local/state/cua/logs` (kept 30 days) and reports from that copy.
