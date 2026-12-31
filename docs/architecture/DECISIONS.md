# Architecture Decision Records — TeleBox-Plugins

## ADR-0001: Architecture governance campaign baseline (2026-12-31, accepted)
- Govern incremental verified batches on `refactor/arch-governance` worktrees; docs + task pool maintained; product decisions recorded as pending; no direct `main` pushes/merges.

## ADR-0002: Plugin distribution contract (accepted)
- `plugins.json` maps plugin name → single raw `.ts` URL + desc; flat runtime `plugins/<name>.ts`; single-file plugins only; no sibling imports; runtime npm deps via `@utils/npm_install`; frozen `@utils/*` allowlist for old-core compatibility; reserved built-in names forbidden in catalog.

## ADR-0003: Static validation + core-contract typecheck CI (accepted)
- Plugin repos gain canonical static validators (`validate-plugins.cjs`, `check-plugin-arch.cjs`) and a CI typecheck job that clones `TeleBoxOrg/TeleBox` main, installs deps, stages all catalog plugins into `plugins/`, and runs core `tsc --noEmit`. Single-file constraint means no shared plugin package and intentional local helper duplication (e.g. 3-line `codeTag`) is retained where old cores cannot supply it.

## ADR-0004: README workflow ownership (accepted)
- `scripts/update-readme.js` is the canonical generator/checker; workflow YAML contains no inline JS. PR = read-only check; push to `main`/schedule = commit back. README list is derived from `plugins.json` (single source of truth).

## ADR-0005: Webhook/workflow parity across editions (accepted)
- Shared script files across both plugin repos stay byte-identical except a tiny `scripts/repo-meta.json` (repo slug + core repo) so editions differ only by declared metadata.
