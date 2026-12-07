#!/usr/bin/env bash
# Re-sync the vendored copy of rasan-agentx into ./agentx
#
#   ./scripts/sync-agentx.sh <commit-or-tag>
#
# Keeps the vendoring metadata (VENDORED_SHA.txt, NOTICE, LICENSE, README.md)
# and preserves the upstream README as README.upstream.md. Review the diff
# before committing: git diff --stat agentx/
set -euo pipefail

SHA="${1:-}"
if [ -z "$SHA" ]; then
  echo "usage: $0 <commit-or-tag>" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/agentx"
SRC_URL="${AGENTX_SOURCE_URL:-https://github.com/tibatechapp-ship-it/rasan-agentx}"
KEEP="VENDORED_SHA.txt NOTICE LICENSE README.md DEPENDENCIES.md"

if ! command -v git >/dev/null 2>&1; then
  echo "ERROR: git not found" >&2
  exit 1
fi

TMP_BASE="${TMPDIR:-$(mktemp -d)}"
WORK="$(mktemp -d "$TMP_BASE/sync-agentx.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

echo "==> cloning $SRC_URL"
git clone --quiet "$SRC_URL" "$WORK/src"
if ! git -C "$WORK/src" rev-parse --verify --quiet "${SHA}^{commit}" >/dev/null; then
  echo "ERROR: '$SHA' is not a commit in $SRC_URL" >&2
  exit 1
fi
git -C "$WORK/src" -c advice.detachedHead=false checkout --quiet "$SHA"

FULL_SHA="$(git -C "$WORK/src" rev-parse HEAD)"
VERSION="$(git -C "$WORK/src" describe --tags --always 2>/dev/null || echo "$FULL_SHA")"
echo "==> resolved $SHA -> $FULL_SHA ($VERSION)"

mkdir -p "$WORK/stage"
git -C "$WORK/src" archive "$FULL_SHA" | tar -x -C "$WORK/stage"

# upstream README stays available, our wrapper README.md wins
if [ -f "$WORK/stage/README.md" ]; then
  mv "$WORK/stage/README.md" "$WORK/stage/README.upstream.md"
fi

# restore vendoring metadata from the current tree
for f in $KEEP; do
  if [ -f "$DEST/$f" ]; then
    cp "$DEST/$f" "$WORK/stage/$f"
  fi
done

printf '%s\n' \
  "$FULL_SHA ($VERSION)" \
  "source: $SRC_URL" \
  "date: $(date -u +%Y-%m-%d)" > "$WORK/stage/VENDORED_SHA.txt"

rm -rf "$DEST"
mv "$WORK/stage" "$DEST"

# The tree hash is stored inside agentx/ itself, so it is written last.
"$ROOT/scripts/agentx-tree-sha.sh" --write

# The lock is platform-specific and is NOT taken from upstream: it stays in
# place, but a changed requirements.txt makes it stale.
if ! git -C "$ROOT" diff --quiet -- "$DEST/requirements.txt"; then
  echo "WARN: agentx/requirements.txt changed — regenerate agentx/requirements.lock"
  echo "      (see agentx/DEPENDENCIES.md; hashes must match PyPI)."
fi

echo "==> agentx/ now at $FULL_SHA ($VERSION)"
echo "==> REVIEW THE DIFF BEFORE COMMITTING:"
echo "    git -C '$ROOT' diff --stat agentx/"
echo "==> then: ./scripts/agentx-tree-sha.sh --check"
