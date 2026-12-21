#!/usr/bin/env bash
set -euo pipefail
mode="${1:-mac}"
bin="$HOME/.local/bin"
mkdir -p "$bin"
case "$mode" in
  mac)
    here="$(cd "$(dirname "$0")" && pwd)"
    share="$HOME/.local/share/cua"
    release="$share/releases/$(date +%Y%m%d-%H%M%S)"
    mkdir -p "$release/cua" "$release/skydive"
    rsync -a --exclude tests --exclude bench --exclude lint.mjs --exclude README.md "$here/" "$release/cua/"
    if [ -d "$here/../skydive" ]; then
      rsync -a --exclude tests "$here/../skydive/" "$release/skydive/"
    fi
    node_bin="$(command -v node || echo /opt/homebrew/bin/node)"
    printf '#!/bin/sh\nexec "%s" "%s/cua/cua-mcp.mjs" "$@"\n' "$node_bin" "$release" > "$bin/cua-mcp"
    printf '#!/bin/sh\nexec "%s" "%s/cua/cua-report.mjs" "$@"\n' "$node_bin" "$release" > "$bin/cua-report"
    printf '#!/bin/sh\nexec "%s" "%s/cua/ade-sweep.mjs" "$@"\n' "$node_bin" "$release" > "$bin/cua-ade-sweep"
    printf '#!/bin/sh\nexec "%s" "%s/skydive/cli.mjs" "$@"\n' "$node_bin" "$release" > "$bin/skydive"
    chmod 755 "$bin/cua-report" "$bin/cua-ade-sweep" "$bin/skydive"
    running="$(ps -axww -o command)"
    for old in "$share"/releases/*; do
      [ "$old" = "$release" ] || grep -qF "$old/" <<<"$running" || rm -rf "$old"
    done
    grep -qF "$share/scripts/" <<<"$running" || rm -rf "$share/scripts" "$share/runtime"
    ;;
  remote)
    host="${2:-mac}"
    here="$(cd "$(dirname "$0")" && pwd)"
    report="$HOME/.local/share/cua/report"
    skydive_dir="$HOME/.local/share/cua/skydive"
    mkdir -p "$report" "$skydive_dir" "$HOME/.local/share/cua/cua"
    cp "$here/cua-report.mjs" "$here/calllog.mjs" "$here/elements.mjs" "$here/util.mjs" "$here/remote-relay.mjs" "$report/"
    rsync -a --exclude tests --exclude bench --exclude lint.mjs --exclude README.md "$here/" "$HOME/.local/share/cua/cua/"
    if [ -d "$here/../skydive" ]; then
      rsync -a --exclude tests "$here/../skydive/" "$skydive_dir/"
    fi
    node_bin="$(command -v node)"
    printf '#!/bin/sh\nexec "%s" "%s/cli.mjs" "$@"\n' "$node_bin" "$skydive_dir" > "$bin/skydive"
    chmod 755 "$bin/skydive"
    cat > "$bin/cua-report" <<SH
#!/bin/sh
logs="\$HOME/.local/state/cua/logs"
mkdir -p "\$logs"
rsync -a -e "ssh -o BatchMode=yes -o ConnectTimeout=10" $host:Library/Logs/cua/ "\$logs/" || echo "($host unreachable: report from the local copy)" >&2
find "\$logs" -name 'cua-*.jsonl' -mtime +30 -delete
exec "$node_bin" "$report/cua-report.mjs" --dir "\$logs" "\$@"
SH
    chmod 755 "$bin/cua-report"
    cat > "$bin/cua-mcp" <<SH
#!/bin/sh
client="\${CUA_CLIENT:-\$(hostname -s 2>/dev/null || echo remote)}"
thread_env=""
case "\${T3CODE_THREAD_ID:-}" in
  ""|*[!A-Za-z0-9:._/%-]*) ;;
  *) thread_env="CUA_THREAD_ID=\${T3CODE_THREAD_ID}" ;;
esac
set -- ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=10 \\
  -o ServerAliveCountMax=2 -o ControlMaster=no -o ControlPath=none \\
  $host "CUA_CLIENT=\$client" \$thread_env .local/bin/cua-mcp
[ -x "$node_bin" ] && exec "$node_bin" "$report/remote-relay.mjs" "\$@"
exec "\$@"
SH
    ;;
  *) echo "usage: $0 mac|remote [host]" >&2; exit 2 ;;
esac
chmod 755 "$bin/cua-mcp"
echo "installed $bin/cua-mcp ($mode)"
