#!/usr/bin/env bash
# Deterministic SHA-256 of the vendored agentx/ tree.
#
#   ./scripts/agentx-tree-sha.sh            # print the current hash
#   ./scripts/agentx-tree-sha.sh --write    # (re)write tree_sha256: into agentx/VENDORED_SHA.txt
#   ./scripts/agentx-tree-sha.sh --check    # exit 1 if the tree drifted from VENDORED_SHA.txt
#
# The hash covers every source file under agentx/ except VENDORED_SHA.txt
# itself (that file stores the expected value, so it cannot be part of it).
# The file list comes from git (tracked + untracked-but-not-ignored), so build
# junk like __pycache__/ or .pytest_cache/ never changes the value between a
# developer machine and CI. Paths are sorted with LC_ALL=C and the manifest is
# hashed, so the result is stable across machines.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if [ ! -d agentx ]; then
  echo "ERROR: agentx/ not found (run from the repo root)" >&2
  exit 2
fi

if command -v sha256sum >/dev/null 2>&1; then
  SHA=sha256sum
else
  SHA="shasum -a 256"
fi

compute() {
  if git -C "$ROOT" rev-parse --git-dir >/dev/null 2>&1; then
    git -C "$ROOT" ls-files --cached --others --exclude-standard agentx \
      | grep -v '^agentx/VENDORED_SHA\.txt$' \
      | grep -vE '(^|/)(__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache)/' \
      | grep -vE '\.pyc$'
  else
    find agentx -type f ! -name VENDORED_SHA.txt ! -name '*.pyc' \
      ! -path '*/__pycache__/*' ! -path '*/.pytest_cache/*'
  fi | LC_ALL=C sort | xargs -d '\n' -r $SHA | $SHA | cut -d' ' -f1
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
