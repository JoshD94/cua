# cua

Lets an AI agent use the apps and browser tabs on your Mac in the background while you keep working:
it never steals your mouse, keyboard or screen.

Background computer use on one Mac: the `cua` MCP server, the signed Open Computer Use app,
and the Brave extension + native messaging host (`browser/`). Native apps go through accessibility
and Brave tabs through `browser/`; nothing takes focus, raises a window, moves the pointer or
switches the user's tabs.

This is a personal project shared as is: no releases, packages or support.

Forked from [open-computer-use](https://github.com/iFurySt/open-computer-use) and
[open-browser-use](https://github.com/iFurySt/open-browser-use) (MIT); see `NOTICE`,
`LICENSE` and `THIRD_PARTY_NOTICES.md`.

## Layout

- `scripts/cua/`: the MCP server (Node, no dependencies). See `scripts/cua/README.md`.
  - `cua-mcp.mjs`: stdio MCP protocol, the three tools (`cua`, `cua_status`, `cua_reset`), shutdown.
  - `repl.mjs` + `cua-kernel.mjs`: one worker thread running a persistent REPL, started on the first call;
    a timeout terminates and restarts it.
  - `api.mjs`: the `cua` object (diffs, docs on first use, capture, vault, modules); `app.mjs` (accessibility
    apps), `tab.mjs` (Brave tabs, login, read, settle), `elements.mjs` (labels, login fields, text diffs), `keys.mjs`
    (key specs to CDP key events for `tab.press`/`tab.type`), `tree-diff.mjs`, `util.mjs`, `cua-docs.mjs` (every
    token the model sees at session start).
  - `backends.mjs`: Open Computer Use child (`OpenComputerUse mcp`), Open Browser Use host socket, agent-secrets.
  - `calllog.mjs` + `cua-report.mjs`: one JSONL line per call; `janitor.mjs` closes agent tabs unused for 5 min;
    `app-lock.mjs` serializes concurrent native app sessions with a cross-process per-app FIFO lock.
  - `remote-relay.mjs`: the `cua-mcp` wrapper for another host (stdio over ssh); a dropped link is reopened on the
    next call, and a TCP probe of the Mac's ssh port fails a sleeping Mac in 2.5 s.
  - `sensitive.mjs`: masks secret-looking field values in every state, query, read and tool result. New output
    paths must go through it.
  - `recipes.mjs`: per-site labels that worked (`cua.recipe`), stored in `~/.local/share/cua/recipes.json`.
  - `host-ops.mjs`: credential fills with guards and tab recording, on the host side of the REPL.
  - `modules/`: bundled `cua.use()` recipes. `bench/`: task bench and footprint. `tests/`: node tests.
- `scripts/skydive/`: Skydive, a voice and GUI engine that drives apps through `cua` in the background, with
  Claude, Antigravity or Gemini Live as the model, ElevenLabs, Deepgram or Apple Speech for voice, code-level safety
  gates, a dry-run mode and `skydive bench`. `scripts/skydive/mac-app/` is its menu bar app.
- `apps/OpenComputerUse` + `packages/OpenComputerUseKit`: the signed native app (accessibility tree, actions,
  focus guard, window capture and recording, agent display parking). `packages/OpenComputerUseVirtualDisplayShim`
  backs `windowPlacement: "agent_display"`.
- `packages/agent-secrets`: the Bitwarden broker used by `login`/`fillCredential`. See its `README.md`.
- `browser/`: the Brave MV3 extension (`apps/chrome-extension/`), Go native messaging host (`cmd/open-browser-use/`,
  `internal/`) and Mac staging scripts (`scripts/mac/`).
- `scripts/dev/`: `build-signed.sh`, `install-local.sh`, `focus-watch.swift`, `focus-gate.sh` (regression gate),
  `update-public-suffix-list.sh` (refreshes the vault matcher's Public Suffix List).

## Verify

- `scripts/ci.sh`: `scripts/lint` (comment check, ruff, shellcheck, SwiftLint `--strict`; pinned tools, downloaded on
  first use), `scripts/cua/lint.mjs` (syntax, unused imports, whitespace, `bash -n`), node tests (cua, skydive, browser
  extension), Go vet/test in `browser/` when Go is installed (or `GO=<path to go>`), and agent-secrets tests.
  Runs on macOS or Linux with Node 22+ and Python 3. `browser/scripts/verify` runs the browser-only subset.
- Swift: `scripts/dev/build-signed.sh` on a Mac. `swift test` covers the pure-logic Kit tests.
- Accuracy: `scripts/cua/bench/compare.sh` on the Mac, or elsewhere with `MAC_HOST=<mac ssh host>` (`BEFORE_MCP`/`AFTER_MCP`
  wrappers, interleaved rounds).
  `node scripts/cua/bench/footprint.mjs` for startup, memory and fixed tokens.
- Run `.build/dev/focus-watch` during any live test.
- Launch, reopen and quit tests never use your own apps: build the throwaway apps with
  `scripts/cua/tests/launch-fixture/build.sh ~/Applications/cua-launch-fixtures` (quiet, activates, nowindow,
  reopenactivates; found by name), then delete that folder and the fixture entries in
  `~/Library/Caches/open-computer-use/self-activating.json`.

## Install

- JS server on the Mac: `scripts/cua/install.sh mac`, then `claude mcp add -s user cua -- ~/.local/bin/cua-mcp`.
- From another machine over ssh: `scripts/cua/install.sh remote <mac ssh host>` there, then the same `claude mcp add`.
- App: `scripts/dev/install-local.sh` replaces `/Applications/Open Computer Use.app` (backup in
  `~/Library/Caches/open-computer-use/app-backup`) and runs `doctor --json`.
- Brave extension and native host: `MAC_HOST=<mac ssh host> browser/scripts/mac/install-mac.sh`.
- Skydive app: `scripts/skydive/mac-app/build-and-install.sh` (ad-hoc signed unless `SKYDIVE_SIGN_ID` names an
  identity in your keychain).

## Configuration

| Variable | Default | Used for |
| --- | --- | --- |
| `CUA_SECRETS_DIR` | `~/.config/cua/secrets` | `gemini-api-key`, `elevenlabs-api-key`, `deepgram-api-key` files (or `GEMINI_API_KEY`, `ELEVENLABS_API_KEY`, `DEEPGRAM_API_KEY`) |
| `OCU_SIGNING_IDENTITY` | `-` (ad-hoc) | code signing identity for `build-signed.sh` |
| `OCU_SIGNING_KEYCHAIN_DIR` | unset | folder with `signing.keychain-db` and its `pass` file, when the identity lives in its own keychain |
| `SKYDIVE_SIGN_ID` | unset (ad-hoc) | signing identity for the Skydive app |
| `CUA_CLAUDE_BIN` | `claude` | Claude CLI used by Skydive's Claude engines |
| `CUA_REMOTE_HOSTS` | unset | comma-separated ssh hosts whose agent tabs the ADE sweep checks remotely |
| `CUA_ASLEEP_HINT` | unset | extra text the remote relay shows when the Mac is asleep |
| `CUA_RECIPES_FILE` | `~/.local/share/cua/recipes.json` | `off` disables per-site recipes |
| `CUA_LOG_DIR` | `~/Library/Logs/cua` | `off` disables the call log |
| `COMMENT_CHECK_MODULES` | pinned TypeScript cache | `node_modules` folder with TypeScript for the comment check |

## Landmines

- Signing: the app's bundle id is `com.ifuryst.opencomputeruse`. Changing the bundle id or the signing identity
  drops the Accessibility and Screen Recording grants.
- Running `cua-mcp` processes keep old code until their Claude session restarts.
- Screen captures use WindowServer per-window capture so the ScreenCaptureKit consent alert never appears;
  do not switch capture to ScreenCaptureKit.
- Never take focus, act only in agent tabs and the agent's own windows, call `cua.finalize()` after use, and make
  no visible launches while the user is active (`cua_status` idle < 600 s). The hidden, non-activating launch in
  `AppLauncher` is allowed any time; `release_apps` (finalize and session end) quits what it opened.
- No comments in code. `scripts/comment-check/` enforces it; it does not read Objective-C or HTML.

## Traps in the native code

- A password field's value is never read or read back: AppKit answers an empty string, which once made `type_text`
  replace the whole password, and an app that answers in clear would leak it into snapshots and logs.
- An AX error does not always mean nothing happened. For a click action, `cannotComplete`, `failure`,
  `attributeUnsupported` or `noValue` can come after the app already acted (`clickActionRan` throws, and counts
  `attributeUnsupported` from `AXOpen` as done). For attribute writes only the refusals listed in
  `clickAttributeWasSet` and `accessibilityWriteProvesNothingApplied` prove nothing applied. Never retry or resend
  input through another path unless the code proves it was refused. `AXPress` on a disabled `NSButton` reports
  success and does nothing.
- Some apps (WhatsApp, Messages) list no AX windows while theirs sit on another Space; `RemoteWindows` finds them
  by remote token. A reopen event to an app with a minimized window makes it activate itself, so minimized windows are
  read as they are.
- An occlusion pin (`WindowOcclusionKeepAlive`) freezes the app's own idea of whether its window is visible, for every
  later change, until released, and a release does not tell the app the current state. Pin only windows WindowServer
  reports on screen: a window pinned while on another Space or hidden stays "hidden" to Chromium after the user brings
  it back, so it stops drawing.
- Binding a target: AX windows leave sheets out (a sheet is the focused window); AX geometry can be NaN or infinite
  and `Int(Double)` traps on it.
- Threads without a run loop (stdio reader, app-agent connection) need an `autoreleasepool` per request, or every
  screenshot stays in memory for the session.
- `DateComparison.swift` exists because debug builds on Xcode 26.6 crash in `Date`'s `Comparable` witness; keep using it.
- Private SkyLight ABI lives in `SkyLightSPI.swift` and `FocusGuard.swift`; its recipes come from Cua Driver and
  yabai (`THIRD_PARTY_NOTICES.md`). In `TimingLog.swift`, the focus-settle and click-scale defaults were benchmarked
  on macOS 27 (click scale 0 fails every click), so re-measure before lowering them.
