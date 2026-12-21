#!/bin/sh
set -eu
src=$(cd "$(dirname "$0")/.." && pwd)
dest=${AGENT_SECRETS_PREFIX:-$HOME/.local/share/agent-secrets}
umask 077
mkdir -p "$dest" "$HOME/.local/bin" "$HOME/.config/agent-secrets/secrets" "$HOME/.local/state/agent-secrets"
chmod 700 "$HOME/.config/agent-secrets" "$HOME/.config/agent-secrets/secrets" "$HOME/.local/state/agent-secrets"
rm -rf "${dest:?}/agent_secrets" "${dest:?}/bin"
cp -R "$src/agent_secrets" "$src/bin" "$dest/"
find "$dest" -name __pycache__ -type d -prune -exec rm -rf {} +
chmod 755 "$dest/bin/agent-secrets" "$dest/bin/agent-secrets-askpass"
ln -sf "$dest/bin/agent-secrets" "$HOME/.local/bin/agent-secrets"
ln -sf "$dest/bin/agent-secrets-askpass" "$HOME/.local/bin/agent-secrets-askpass"
tmutil addexclusion "$HOME/.config/agent-secrets/secrets" 2>/dev/null || true
if [ ! -f "$HOME/.config/agent-secrets/config.json" ]; then
  printf '{\n  "server_url": null,\n  "lock_after_minutes": 30\n}\n' > "$HOME/.config/agent-secrets/config.json"
fi
command -v bw >/dev/null 2>&1 || [ -x /opt/homebrew/bin/bw ] || echo "note: install the Bitwarden CLI: brew install bitwarden-cli"
/usr/bin/python3 "$dest/bin/agent-secrets" launchd install
/usr/bin/python3 "$dest/bin/agent-secrets" status || true
