---
name: ship-pr
description: End-to-end checklist for verifying, committing, and opening a clean pull request targeting main on NotNANtoN/NovaJS.
---

# Ship a Pull Request

Follow this checklist before committing or opening a PR against `main`.

## 1. Run Full Verification
```bash
bun run verify
```
All five stages must exit 0:
1. `bun run typecheck` (0 TypeScript errors)
2. `bun run lint` (0 oxlint errors)
3. `bun run check:invariants` (all 5 invariant checks green)
4. `bun run build` (browser bundle, parse worker, server bundle)
5. `bun run test` (0 failures across all active `*_test.ts` files)

If `deploy/` files changed, also run `deploy/tests/run.sh`.

## 2. Inspect Diff & Hygiene
- Run `git status` and `git diff --stat main`.
- Confirm **zero** retail EV Nova data files (`Nova_Data/`, `Nova Files`, `Plug-ins`), **zero** secrets/tokens, and **zero** generated artifacts (`dist/`, `build_info.json`, `__pycache__/`, `*.pyc`) are staged.
- Confirm git author/committer matches `NotNANtoN` and target branch is `main`.

## 3. Commit & Open PR
- Write concise, descriptive commit messages explaining *why* the change was made.
- Push your feature branch and open a PR targeting `main` using `.github/pull_request_template.md`, pasting the exact `bun run verify` results.
- Watch the `Quality` GitHub Actions workflow until green before merging.
