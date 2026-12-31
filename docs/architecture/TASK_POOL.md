# Optimization Task Pool — TeleBox-Plugins

Status legend: `todo` / `in-progress` / `done` / `pending-decision` / `blocked`.

| ID | Priority | Status | Task | Notes / acceptance |
|---|---|---|---|---|
| P-C-01 | P0 | todo | Add canonical static validators: `scripts/validate-plugins.cjs` + `scripts/check-plugin-arch.cjs` | `plugins.json` schema/canonical URLs/file existence/reserved names/README sync; `@utils/*` allowlist; Classic forbidden imports (`@mtcute/*`, `messageContext`, `thtml`); single-file relative-import rule; fixture tests for each rule (positive+negative) |
| P-C-02 | P0 | todo | Extract `scripts/update-readme.js` from workflow YAML; rewrite `update-readme.yml` | PR read-only check, push main/schedule writes; fixes Classic missing `desc` null guard + PR write-back bug; byte-identical canonical logic with Next repo |
| P-C-03 | P0 | todo | Add `.github/workflows/ci.yml` (validate + core contract typecheck vs `TeleBoxOrg/TeleBox` main) | stage catalog plugins flat in core worktree, `npm ci` + `npx tsc --noEmit`; baseline 0 errors |
| P-C-04 | P0 | todo | Fix `plugins.json` `exec` URL: `TeleBox_Plugins` → `TeleBox-Plugins` | canonical URL; README unaffected (desc same); validator covers |
| P-C-05 | P0 | todo | Fix Classic `exec/exec.ts` cross-edition contamination (`msg: any` + `msg.text`) | align with Classic canonical `src/plugin/exec.ts` behavior (teleproto `Api.Message`, `msg.message`, description/strings match); decide removal separately (pending) |
| P-C-06 | P1 | todo | Fix phantom npm deps: 3 plugins import `@vitalets/google-translate-api` without `npm_install`; `speedtest` `require("adm-zip")` without `npm_install` | follow plugin dependency policy: call `npm_install` before dynamic require (non-blocking fallback preserved); verify via quick script (not full run) |
| P-C-07 | P1 | todo | Fix `daily-commit-summary.yml` / shared script refs audit | keep identical script copies; verify repo refs valid for Classic (Classic summary already points Classic repos) |
| P-C-08 | P2 | todo | Ensure shared files byte-identical with Next repo (`scripts/*`, validators, docs templates except `repo-meta.json`) | diff check in governance review |
| P-C-09 | P2 | todo | Audit plugin `panelAdapter` + storage patterns consistency (read-only inventory) | report anomalies, no mass migration (old-core compat) |


## Pending product decisions (recorded, do not execute)

- Delete `outdated/` (3 legacy plugins), `sanitizeFileName/`, Classic-only `codeInterceptor/` — unlisted from catalog, zero static importers (except direct URL users unknown).
- Remove duplicate built-in `exec` from both `plugins.json` catalogs and delete `exec/` dirs (core ships `src/plugin/exec.ts`; built-in shadows catalog copy; Classic copy has cross-edition `msg.text` bug).
- Port Classic-only `autoextend` plugin (PR #274) to Next catalog?
- Batch lowdb7 old-core compatibility wrapper for the remaining 54 plugins (asked once 2026-12-13, no answer — do not re-ask).
- Merge/deploy branches to `main` (public catalog auto-updates on all user bots).
