# agentx/ — dependencies & supply-chain checks

`agentx/` is a vendored copy of [`rasan-agentx`](https://github.com/tibatechapp-ship-it/rasan-agentx)
at the commit recorded in [`VENDORED_SHA.txt`](./VENDORED_SHA.txt). This file
explains how its Python dependencies are locked and how the tree is verified.

## Runtime dependencies

Only the PDF toolchain is third-party — the core, evaluation harness and tools
are **pure Python stdlib**. [`requirements.txt`](./requirements.txt) declares the
bounds:

| Package | Used by |
|---|---|
| `reportlab` | `rasan_agentx/tools/pdf_report.py` — PDF rendering |
| `pypdf` | page counting / text extraction of generated PDFs |
| `arabic-reshaper` | Arabic letter shaping in PDF |
| `python-bidi` | RTL ordering in PDF |

`reportlab` pulls `pillow` and `charset-normalizer` transitively; the lock pins
all six.

## The lock

[`requirements.lock`](./requirements.lock) is a **fully pinned, hash-checked**
lock (`--require-hashes`) resolved for the CI target: **CPython 3.12 on
`x86_64-manylinux`**. Installing anywhere else is unsupported by this file —
generate your own lock for another target (see below).

Two locks exist, both hash-checked:

| File | Contents | Used by |
|---|---|---|
| `requirements.lock` | runtime only (the six packages above) | anything embedding the PDF tools |
| `requirements-dev.lock` | runtime **+ `pytest`** and its deps | the `agentx (isolated)` workflow |

Install exactly the runtime set:

```bash
python -m pip install --require-hashes -r agentx/requirements.lock
```

Install the test set (superset — this is what CI does):

```bash
python -m pip install --require-hashes -r agentx/requirements-dev.lock
```

SHA-256 digests are taken from the PyPI JSON API (`digests.sha256`). Both the
`manylinux x86_64` wheels and the sdists are listed, so a runner without a
matching wheel can still build from source without breaking `--require-hashes`.

### Regenerating after a `requirements.txt` change

On any glibc Linux/macOS host with [uv](https://docs.astral.sh/uv/):

```bash
uv pip compile agentx/requirements.txt \
  --python-version 3.12 \
  --python-platform x86_64-manylinux_2_28 \
  --generate-hashes --no-header \
  --output-file agentx/requirements.lock
```

For the dev lock, add `pytest` to the input (runtime bounds + `pytest>=8,<10`)
and write to `agentx/requirements-dev.lock`. `pip-compile --generate-hashes`
(pip-tools, run on the target platform) produces an equivalent file. Android/Termux **cannot** run this
step: uv refuses to resolve because bionic exposes neither glibc nor musl, so
regenerate on a Linux host or in the `agentx (isolated)` workflow instead of on
the phone.

Commit the regenerated lock together with the `requirements.txt` change —
`agentx (isolated)` installs from the lock only, so a stale lock fails CI.

## Vendored-tree integrity

`VENDORED_SHA.txt` carries an extra line:

```
tree_sha256: <hex>
```

It is the SHA-256 of the deterministic manifest of **every file under
`agentx/` except `VENDORED_SHA.txt`** (that file stores the value). Verified in
two places:

- `.github/workflows/ci.yml` — every push/PR to `main`, before the JS job.
- `.github/workflows/agentx-test.yml` — on any `agentx/**` change.

Commands:

```bash
./scripts/agentx-tree-sha.sh           # print current hash
./scripts/agentx-tree-sha.sh --check   # verify against VENDORED_SHA.txt
./scripts/agentx-tree-sha.sh --write   # rewrite after an intentional change
```

`scripts/sync-agentx.sh <sha>` calls `--write` automatically, so a re-sync
updates both the commit line and the tree hash; review `git diff agentx/`
before committing.

**Consequence:** editing any file inside `agentx/` (including this one or the
lock) changes the hash. That is intentional — it makes silent edits visible —
so run `--write` as part of the same commit when the change is deliberate.

## What is *not* covered

- No Python dependency is installed at runtime by the app itself; the lock exists
  for tests/PDF tools only.
- The vendored code is **not wired** into the product: `RASAN_AGENTX_ENABLED`
  stays unset ⇒ `POST /api/v1/assistant/*` answers `503 assistant_disabled`.
