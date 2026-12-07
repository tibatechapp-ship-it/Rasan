#!/usr/bin/env bash
# Deterministic SHA-256 of the vendored agentx/ tree.
#
#   ./scripts/agentx-tree-sha.sh            # print the current hash
#   ./scripts/agentx-tree-sha.sh --write    # (re)write tree_sha256: into agentx/VENDORED_SHA.txt
#   ./scripts/agentx-tree-sha.sh --check    # exit 1 if the tree drifted from VENDORED_SHA.txt
#
# The hash covers every tracked file under agentx/ except VENDORED_SHA.txt
# itself (that file stores the expected value, so it cannot be part of it).
# Paths are sorted with LC_ALL=C and sha256sum is applied over the manifest,
# so the value is stable across machines — CI verifies it on every push/PR.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [ ! -d agentx ]; then
  echo "ERROR: agentx/ not found (run from the repo root)" >&2
  exit 2
fi

compute() {
  find agentx -type f ! -name VENDORED_SHA.txt -print \
    | LC_ALL=C sort \
    | xargs -r sha256sum \
    | sha256sum \
    | cut -d' ' -f1
}

HASH="$(compute)"
MODE="${1:-print}"

case "$MODE" in
print)
  echo "$HASH"
  ;;
--write)
  TMPF="$(mktemp "${TMPDIR:-/tmp}/vendored-sha.XXXXXX")"
  grep -v '^tree_sha256:' agentx/VENDORED_SHA.txt >"$TMPF" || true
  echo "tree_sha256: $HASH" >>"$TMPF"
  mv "$TMPF" agentx/VENDORED_SHA.txt
  echo "WROTE tree_sha256: $HASH"
  ;;
--check)
  WANT="$(sed -n 's/^tree_sha256:[[:space:]]*//p' agentx/VENDORED_SHA.txt)"
  if [ -z "$WANT" ]; then
    echo "FAIL: agentx/VENDORED_SHA.txt has no tree_sha256 line" >&2
    exit 1
  fi
  if [ "$HASH" = "$WANT" ]; then
    echo "OK: agentx tree matches VENDORED_SHA.txt ($HASH)"
  else
    echo "FAIL: agentx tree drifted" >&2
    echo "  expected: $WANT" >&2
    echo "  actual:   $HASH" >&2
    echo "  fix: ./scripts/agentx-tree-sha.sh --write after an intentional re-sync" >&2
    exit 1
  fi
  ;;
*)
  echo "usage: $0 [--write|--check]" >&2
  exit 2
  ;;
esac
