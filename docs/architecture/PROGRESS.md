# Governance Progress Log — TeleBox-Plugins

Baseline commit: `5858a54`.

## Round 0 — Baseline & architecture docs (2026-12-31)
- - Catalog entries: **128** (`autoextend` added by PR #274 just before governance branch); 133 `.ts` files / 98,159 lines; unlisted dirs: `outdated/`, `sanitizeFileName/`, `codeInterceptor/`, `scripts/`.
- Typecheck contract baseline: all 127 catalog plugins at original baseline + `autoextend` staged flat into Classic core `5858a54`: **0 errors**.
- README sync: in sync (sorted, desc exact) at baseline.
- Static import scan: 130 plugins import `@utils/pluginBase`; 114 `@utils/pluginManager` (110 only `getPrefixes`); 95 `runtimeManager`; 100 `htmlEscape`; 68 `pathHelpers`; 67 `safeGetMessages`; 55 `lowdbStore`; 45 `panelAdapter` usages.

- Audited against core `TeleBoxOrg/TeleBox` and sibling edition plugin repo.
- Added `docs/architecture/{README,DECISIONS,TASK_POOL,PROGRESS}.md`.

## Round 1 — Architecture entropy reduction (governance campaign)
- Branch `refactor/arch-governance` pushed to origin; PR: https://github.com/TeleBoxOrg/TeleBox-Plugins/pull/278
- Commits: docs architecture map/ADRs/task pool; `chore(ci)` catalog validators + CI typecheck job (mirrors Classic edition, targets `TeleBoxOrg/TeleBox-Next`).
- Metrics: 127 catalog plugins; validators pass; README in sync; CI typecheck job runs `TeleBox-Next` core on GitHub Actions on push/PR.
