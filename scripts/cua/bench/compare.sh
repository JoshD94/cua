#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
node="${NODE:-$(command -v node || echo /opt/homebrew/bin/node)}"
out="${1:-$HOME/Library/Caches/cua/bench/compare-$(date +%Y%m%d-%H%M%S)}"
rounds="${ROUNDS:-3}"
runs="${RUNS:-2}"
before_mcp="${BEFORE_MCP:-$HOME/.local/bin/cua-mcp}"
after_mcp="${AFTER_MCP:-$HOME/.local/bin/cua-mcp}"
mkdir -p "$out"
dirs=()
for round in $(seq 1 "$rounds"); do
  CUA_MCP="$before_mcp" "$node" "$here/tasks.mjs" --variant=before --runs="$runs" --out="$out/before-$round" ${ONLY:+--only=$ONLY}
  CUA_MCP="$after_mcp" "$node" "$here/tasks.mjs" --variant=after --runs="$runs" --out="$out/after-$round" ${ONLY:+--only=$ONLY}
  dirs+=("$out/before-$round" "$out/after-$round")
done
"$node" "$here/compare.mjs" "$out/compare.md" "${dirs[@]}"
