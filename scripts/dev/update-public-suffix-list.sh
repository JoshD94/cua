#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
target="$root/packages/agent-secrets/agent_secrets/public_suffix_list.dat"
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT

curl -fsS --max-time 60 -o "$tmp" https://publicsuffix.org/list/public_suffix_list.dat
grep -q '^// ===BEGIN ICANN DOMAINS===$' "$tmp"
grep -q '^// ===END PRIVATE DOMAINS===$' "$tmp"
[ "$(wc -l < "$tmp")" -gt 10000 ]
install -m 0644 "$tmp" "$target"
grep -m1 '^// VERSION:' "$target"
(cd "$root/packages/agent-secrets" && python3 -m unittest tests.test_agent_secrets.SiteMatchHardeningTests)
