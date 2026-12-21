#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
"$root/scripts/lint"
node "$root/scripts/cua/lint.mjs"
CUA_RECIPES_FILE=off node --test "$root"/scripts/cua/tests/*.test.mjs "$root"/scripts/skydive/tests/*.test.mjs "$root"/browser/apps/chrome-extension/*.test.mjs
for f in "$root"/browser/apps/chrome-extension/*.js "$root"/browser/apps/chrome-extension/*.mjs; do node --check "$f"; done
GO="${GO:-$(command -v go || true)}"
if [ -n "$GO" ] && [ -x "$GO" ]; then
  (
    cd "$root/browser"
    export GOTOOLCHAIN=local
    unformatted="$("$(dirname "$GO")/gofmt" -l cmd internal)"
    [ -z "$unformatted" ] || { echo "gofmt: $unformatted" >&2; exit 1; }
    "$GO" vet ./...
    "$GO" test ./...
  )
fi
(cd "$root/packages/agent-secrets" && PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests -q)
find "$root/packages/agent-secrets" "$root/scripts/dev" -name '*.py' -print0 | xargs -0 env PYTHONDONTWRITEBYTECODE=1 python3 -m py_compile
echo "verify ok"
