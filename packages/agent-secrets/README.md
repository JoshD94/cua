# agent-secrets

A credential broker for computer-use agents on macOS. An agent asks for a login to be filled; the broker
types the username, password or 2FA code straight into the target field and answers `filled`. The secret
never enters the model's context, tool results or logs.

It is built for prompt-injection resistance: the agent picks the field, but the broker decides whether the
field may receive the secret, using facts the UI reports itself.

## Guards

1. **Origin match.** The page URL comes from the browser's accessibility tree (the web area that contains
   the field, so iframes count as their own origin), or the app's bundle id for native apps. The vault item
   must match it under Bitwarden URI rules (domain, host, starts with, exact, regex, never). "Domain" is the
   registrable domain from the Public Suffix List shipped in the package (`public_suffix_list.dat`, refreshed with
   `scripts/dev/update-public-suffix-list.sh`), so two tenants of a shared host never match each other. The page must
   be https; plain http fills only when the saved URI is itself http on a loopback or private address. Regex URIs
   must match the whole address, starts-with and host rules need the same host and port, and an address that
   carries credentials is refused. A host must be plain ASCII letters, digits, hyphens and dots on both the saved
   URI and the page: an international name matches only when both sides carry its `xn--` form, and nothing is
   mapped or folded. A saved URI with a scheme other than http or https never matches a web page. An item with no
   URI matches by name only when the name is the site's own label. A truncated or damaged suffix list counts as
   missing, and then only exact hosts match. Native apps use
   `macapp://<bundle id>` URIs. A browser's own bundle id never matches web content.
2. **Masked fields only.** Passwords and hidden custom fields go only into secure text fields, which
   accessibility APIs do not read back, so the agent cannot read a filled password from the UI tree.
3. **No reveal API.** Listing returns item names, ids, URIs and `has_totp`. There is no "get password" tool.
4. **Policy.** Optional `allowed_folders` and `denied_items`; a fills-per-minute limit.
5. **Audit.** Every attempt (filled, refused, error) goes to `~/.local/state/agent-secrets/audit.jsonl`
   with item, field, target app/URL, element and caller; never a value.
6. **Page-change check.** The target is inspected again after the fill; a navigation during the fill is
   reported and audited.

What it does not do: stop an agent that has an unrestricted shell as the same macOS user. Such an agent can
read the stored unlock credentials. Unattended unlock and same-user isolation cannot both be had; see
"Threat model" below for the stronger setup.

## Install (macOS)

```sh
brew install bitwarden-cli
packages/agent-secrets/scripts/install.sh   # copies to ~/.local/share, links ~/.local/bin, installs the LaunchAgent
```

Store the unlock credentials (each read from stdin, never argv):

```sh
agent-secrets store-secret bw-client-id --stdin        # personal API key (Settings > Security > Keys)
agent-secrets store-secret bw-client-secret --stdin
agent-secrets store-secret bw-master-password --stdin
agent-secrets store-secret macos-login-password --stdin   # optional: sudo askpass, keychain unlock
```

Config lives in `~/.config/agent-secrets/config.json` (see `agent_secrets/config.py` for every key):

```json
{"server_url": "https://vault.example.com", "lock_after_minutes": 30, "allowed_folders": null}
```

With a second vault added by `agent-secrets add-vault work https://vault.example-corp.com`, set `"work_vault": "work"` and
`"work_domains": ["example-corp.com"]` so that vault ranks first on those domains and the personal vault ranks
first everywhere else.

## Use

- MCP: `agent-secrets mcp` (stdio). Tools: `list_credentials`, `fill_credential`, `get_totp`,
  `vault_status`, `vault_sync`. From another host: `ssh <mac-host> ~/.local/bin/agent-secrets mcp`.
- CLI: `agent-secrets list github`, `agent-secrets fill --app Brave --window Agent --element 42 --field password`,
  `agent-secrets audit`, `agent-secrets status`.
- Privileged: `agent-secrets sudo -- <command>` (sudo -A with an askpass helper that answers only sudo),
  `agent-secrets unlock-keychain [path]`.

Fill engines live in `agent_secrets/targets.py`. `hands` drives the Agent Hands accessibility service over its
Unix socket. Another engine implements `inspect(target)` (app id, page URL, field kind) and
`fill(target, value, kind)` and registers in `BACKENDS`.

## Vault lifecycle

- `bw` keeps its own data directory (`~/.config/agent-secrets/bw`), separate from the desktop app.
- First use logs in with the API key (no 2FA prompt), unlocks with the master password and syncs.
- The session key is cached in a 0600 file. The LaunchAgent runs `agent-secrets maintain` every 5 minutes:
  it locks after `lock_after_minutes` idle and syncs every `sync_every_minutes` while unlocked.
  Any tool call unlocks again on demand.

## Threat model

| Attacker | Outcome |
|---|---|
| Web page or message text that tells the agent to fill a password elsewhere | Refused: the origin does not match the item |
| Look-alike or subdomain-of-attacker domain (`example.com.evil.io`), or a host with non-ASCII or invisible characters | Refused |
| Agent told to put a password into a visible text field, then read it back | Refused: masked fields only |
| Agent told to list or print secrets | Not possible through the tools; listing has no secrets |
| Page that navigates away during the fill | Reported and audited (cannot be undone) |
| Agent with an unrestricted same-user shell | Can read `~/.config/agent-secrets/secrets`. Mitigate with agent sandboxing or deny rules on that path, or run the broker as a separate macOS user and verify the fill engine's code signature on its socket (not implemented yet) |

## Tests

```sh
python3 -m unittest discover -s tests                     # unit tests, fake vault and engine
tests/e2e/disposable_vaultwarden.py --creds c.json ...     # throwaway Vaultwarden with a dummy account (Docker)
tests/e2e/vault_flow.py --creds-stdin < c.json             # real bw flow against it, PASS/FAIL only
```
