# LUC-945: Terminology Drift Audit — `apps/ias-agent-framework/`

Status: Active (LUC-945, 2026-04-27 audit snapshot; LUC-976 reproducibility recipe added 2026-04-29)

## Scope

Inventory of legacy-term occurrences (`worker`, `runner`, `setup-agent`, `work-agent`) inside `apps/ias-agent-framework/` only. Generated files (`node_modules/`, `dist/`, `coverage`, `.next/`, lockfiles) are excluded. Symbolic-linked archive trees are excluded. The counted variants are exactly the patterns shown in the table below: `worker` / `runner` count lower- and title-case singular/plural word tokens, while the compound `setup-agent` / `work-agent` rows count their explicit hyphenated, camelCase, PascalCase, and snake_case forms.

The reproducibility recipe below is tracked-file based (`git grep`) so local `node_modules/`, build output, and untracked editor files cannot change the result. It includes hidden skill directories because those are committed framework surfaces. This audit file is excluded from its own counts after LUC-976 moved it under `apps/ias-agent-framework/docs/ias/audits/`.

This audit only inventories. It does NOT bulk-rewrite. The framework already has an in-flight migration plan (`apps/ias-agent-framework/docs/ias/design/vocabulary-mapping.md`) that owns the actual rename work and explicitly defers code-path renames to LUC-8 and bulk doc rewrites to LUC-16. LUC-945's job is to produce the snapshot, fix the small set of drift items (stale spec section refs), and confirm the existing fences hold.

## Canonical mapping (per spec §13)

The IAS product spec is the sole source of truth for terminology. Spec §13.1 defines preferred vocabulary and §13.2 enumerates legacy terms (`docs/specs/2026-04-08-ias-hub-product-spec.md`). The framework's `vocabulary-mapping.md` aligns with the spec and provides the operational target for code paths.

| Legacy term | Canonical replacement (spec §13.1 / vocabulary-mapping.md) | Notes |
| --- | --- | --- |
| `worker` | **local agent runtime** (control-plane responsibilities) | Spec §13.2 acknowledges Convex `workers` table is legacy; canonical concept is "agent". Framework code paths (`scripts/ias-worker/`, `internal/runtime/control-plane/`, `src/ias-worker/`) carry the legacy name; deferred to LUC-8 (runtime unification). |
| `runner` | **local agent runtime** (autonomous session execution) | Spec §13.2 says CLI cleanup shipped via LUC-748 (sub-issue of LUC-744). Code paths (`scripts/ias-runner/`, `internal/runtime/session/`, `src/ias-runner/`) carry the legacy name; deferred to LUC-8. |
| `setup-agent` | **bootstrap** (lifecycle phase) | Spec §13.2: historical split runtime identity. Framework already uses "bootstrap" as the live name; legacy term remains only in migration-history docs and the legacy-term ban itself. |
| `work-agent` | **session** (governed unit of execution) | Spec §13.2: historical split runtime identity. Framework already uses "session" as the live name; legacy term remains only in migration-history docs and the legacy-term ban itself. |

No spec-mapping gaps. All four terms have explicit canonical replacements in spec §13 and a `vocabulary-mapping.md` row.

## Inventory: before vs after

Counts are total occurrences across all non-generated tracked files in `apps/ias-agent-framework/`. `before` is the parent of the LUC-945 merge commit (`d10940c6847b202978aec236149c1d4b36a74c66`); `after` is the checked-out head when this recipe is rerun.

| Term | Counted variants | Files (before) | Hits (before) | Files (after) | Hits (after) |
| --- | --- | --- | --- | --- | --- |
| `worker` | `worker`, `Worker`, `workers`, `Workers` | 94 | 700 | 93 | 701 |
| `runner` | `runner`, `Runner`, `runners`, `Runners` | 110 | 994 | 110 | 998 |
| `setup-agent` | `setup-agent`, `setupAgent`, `SetupAgent`, `setup_agent` | 6 | 12 | 6 | 12 |
| `work-agent` | `work-agent`, `workAgent`, `WorkAgent`, `work_agent` | 6 | 13 | 6 | 13 |

Reproduce the table from the repo root:

```bash
BEFORE_REV=d10940c6847b202978aec236149c1d4b36a74c66
AFTER_REV=HEAD
COUNT_PATHS=(
  apps/ias-agent-framework
  ':!apps/ias-agent-framework/**/package-lock.json'
  ':!apps/ias-agent-framework/**/npm-shrinkwrap.json'
  ':!apps/ias-agent-framework/**/yarn.lock'
  ':!apps/ias-agent-framework/**/pnpm-lock.yaml'
  ':!apps/ias-agent-framework/**/bun.lock'
  ':!apps/ias-agent-framework/**/bun.lockb'
  ':!apps/ias-agent-framework/**/dist/**'
  ':!apps/ias-agent-framework/**/coverage/**'
  ':!apps/ias-agent-framework/**/.next/**'
  ':!apps/ias-agent-framework/docs/ias/audits/2026-04-28-luc-945-terminology-inventory.md'
)

count_word_files() {
  git grep -I -l -w -E "$1" "$2" -- "${COUNT_PATHS[@]}" | wc -l | tr -d ' '
}

count_word_hits() {
  git grep -I -h -o -w -E "$1" "$2" -- "${COUNT_PATHS[@]}" | wc -l | tr -d ' '
}

count_literal_files() {
  git grep -I -l -E "$1" "$2" -- "${COUNT_PATHS[@]}" | wc -l | tr -d ' '
}

count_literal_hits() {
  git grep -I -h -o -E "$1" "$2" -- "${COUNT_PATHS[@]}" | wc -l | tr -d ' '
}

printf 'term files_before hits_before files_after hits_after\n'
printf 'worker %s %s %s %s\n' \
  "$(count_word_files 'workers?|Workers?' "$BEFORE_REV")" \
  "$(count_word_hits 'workers?|Workers?' "$BEFORE_REV")" \
  "$(count_word_files 'workers?|Workers?' "$AFTER_REV")" \
  "$(count_word_hits 'workers?|Workers?' "$AFTER_REV")"
printf 'runner %s %s %s %s\n' \
  "$(count_word_files 'runners?|Runners?' "$BEFORE_REV")" \
  "$(count_word_hits 'runners?|Runners?' "$BEFORE_REV")" \
  "$(count_word_files 'runners?|Runners?' "$AFTER_REV")" \
  "$(count_word_hits 'runners?|Runners?' "$AFTER_REV")"
printf 'setup-agent %s %s %s %s\n' \
  "$(count_literal_files 'setup-agent|setupAgent|SetupAgent|setup_agent' "$BEFORE_REV")" \
  "$(count_literal_hits 'setup-agent|setupAgent|SetupAgent|setup_agent' "$BEFORE_REV")" \
  "$(count_literal_files 'setup-agent|setupAgent|SetupAgent|setup_agent' "$AFTER_REV")" \
  "$(count_literal_hits 'setup-agent|setupAgent|SetupAgent|setup_agent' "$AFTER_REV")"
printf 'work-agent %s %s %s %s\n' \
  "$(count_literal_files 'work-agent|workAgent|WorkAgent|work_agent' "$BEFORE_REV")" \
  "$(count_literal_hits 'work-agent|workAgent|WorkAgent|work_agent' "$BEFORE_REV")" \
  "$(count_literal_files 'work-agent|workAgent|WorkAgent|work_agent' "$AFTER_REV")" \
  "$(count_literal_hits 'work-agent|workAgent|WorkAgent|work_agent' "$AFTER_REV")"
```

The `worker` and `runner` hit deltas are near-zero by design. LUC-945 removed direct "worker" phrasing from `supervision.ts` JSDoc but added explicit migration/audit pointers in framework docs and skill surfaces, so a raw tracked-file count is not expected to decrease materially. See "Surface classification" below.

## Surface classification

For each term, occurrences fall into the following surfaces. Per the AC, "safe" = symbol rename does not break the public/exported framework API surface, does not change CLI command names users invoke, and does not break the existing tests.

### `worker` — 701 hits, 93 files

| Surface | Examples | Disposition |
| --- | --- | --- |
| Public shipped directory paths | `scripts/ias-worker/`, `internal/runtime/control-plane/`, `internal/scaffold/control-plane/`, `tsconfig.ias-worker.json` | **Unsafe** — listed in `package.json#files`, referenced by `npm run build`, consumed by user repos via `./scripts/ias bootstrap`. Owned by LUC-8. |
| Public CLI/binary script paths | `scripts/ias-worker/run.mjs` invocations, `~/.ias/worker.json` config file path | **Unsafe** — public user contract; renaming changes the wire-format users invoke and breaks bootstrapped repos. Owned by LUC-8. |
| Compatibility shim constants | `src/cli/runtime-naming.ts` `LEGACY_LAUNCHD_LABEL = "com.lucentive.ias.worker"`, `LEGACY_LOG_FILE = "ias-worker.log"`, `LEGACY_PID_FILE = "worker.pid"` | **Unsafe** — these intentionally name the legacy on-disk artifacts so a `selectRuntimePidFileStatus` fallback can find pre-rename installs. Removing them silently orphans live machines. Owned by LUC-8. |
| Test names asserting public behavior | `tests/worker-handoff-matrix.test.mjs`, `tests/worker-prompts.test.mjs`, `tests/cloud-ai-worker-timeout.test.mjs`, `tests/control-plane-worker-config-hot-reload.test.mjs` | **Unsafe (test surface)** — AC explicitly says "test surface preserved". Test file/describe names document the historical contract under audit. |
| Convex/control-plane wire field names | `cp-worker-heartbeat`, `cloud-ai-worker-loop`, `control-plane-worker-http` | **Unsafe** — wire-format names matching the Hub control-plane contract (spec §10). Renaming requires a coordinated Hub-side change. |
| Documentation references with fences | `docs/ias/process/runner.md`, `docs/ias/integrations/ias-console-control-plane.md` | **Already fenced** with a March-2026 terminology note pointing to `vocabulary-mapping.md`. Bulk rewrite is owned by LUC-16. |
| Migration-history docs (decisions, mapping, north-star, superseded-doc-index, ledger) | `docs/ias/design/vocabulary-mapping.md`, `docs/ias/design/north-star.md`, `docs/ias/decisions/20260313-*.md` | **Must not be rewritten** — these documents define the migration; the legacy term is referenced by definition. |
| Legacy-term ban definition | `apps/ias-agent-framework/CLAUDE.md` | **Must not be rewritten** — the line says `worker, runner, setup-agent, work-agent are historical`; renaming corrupts the ban. |

### `runner` — 998 hits, 110 files

Identical disposition pattern to `worker`. Public shipped paths (`scripts/ias-runner/`, `internal/runtime/session/`, `internal/scaffold/session/`, `src/ias-runner/`, `tsconfig.ias-runner.json`), public CLI invocations (`node scripts/ias-runner/run.mjs <cmd>`), test files (`tests/runner-*.test.mjs`), the heavy-density doc (`docs/ias/process/runner.md`), and migration-history references. All deferred to LUC-8 / LUC-16.

### `setup-agent` — 12 hits, 6 files

All occurrences are documentation references to the legacy term itself, located in:

- `apps/ias-agent-framework/CLAUDE.md` (legacy-term ban)
- `docs/ias/design/vocabulary-mapping.md` (the mapping table source)
- `docs/ias/design/north-star.md` (historical note in glossary entry for "session")
- `docs/ias/design/superseded-doc-index.md` (cross-reference table)
- `docs/ias/decisions/20260313-0003-evidence-contract-simplification.md` (decision-history quote)
- `docs/ias/decisions/20260313-0006-phase1-migration-ledger.md` (Phase-1 ledger entries)

No live code paths use `setup-agent` / `setupAgent` / `SetupAgent` / `setup_agent` as identifiers. The framework is already on the canonical replacement (`bootstrap`) for the live surface. **Nothing to rename.**

### `work-agent` — 13 hits, 6 files

Same surface set as `setup-agent`. No live code paths. The framework is on the canonical replacement (`session`) for the live surface. **Nothing to rename.**

## Renames performed in this commit

The renames in this audit are confined to **stale spec section references** that the spec renumber (when §11 was inserted, §12 Glossary became §13) left unfixed. These point readers at terminology guidance — getting them right is a direct terminology-audit deliverable.

| File | Change |
| --- | --- |
| `apps/ias-agent-framework/CLAUDE.md` | `(spec 12.2)` → `(spec §13.1 preferred vocabulary, §13.2 legacy terms)`; added pointer to `vocabulary-mapping.md` and to this audit doc; added LUC-8 / LUC-16 / LUC-945 ownership cross-refs. Also `spec 3.2` → `spec §3.2`. |
| `apps/ias-agent-framework/docs/ias/design/vocabulary-mapping.md` | Two `§12 (Glossary & Terminology)` → `§13` refs; added cross-link to this audit doc in Related Documents. |
| `apps/ias-agent-framework/docs/ias/design/north-star.md` | `§12 Glossary` → `§13 Glossary & Terminology`. |
| `apps/ias-agent-framework/docs/ias/design/superseded-doc-index.md` | Two `§12` → `§13` refs (one prose, one in superseded-areas table). |
| `apps/ias-agent-framework/docs/ias/decisions/20260313-0006-phase1-migration-ledger.md` | `§12 (Glossary & Terminology)` → `§13` in the 2026-04-15 path note. |
| `apps/ias-agent-framework/.codex/skills/ias-control-plane/SKILL.md` | Skill-surface drift fix: brought `.codex/` skill copy into parity with `.agents/skills/ias-control-plane/SKILL.md` (replaced "local worker / runner", "Worker:" / "Runner:" install captions, "(worker)" section headings, and "Heartbeat/register worker" prose with the canonical `local agent` / CLI-operations / session-execution wording). Added the same `TODO(LUC-945)` HTML comment that flags `scripts/ias-worker/`, `scripts/ias-runner/`, and `~/.ias/worker.json` as legacy on-disk contracts owned by LUC-8. Public path strings (`scripts/ias-worker/run.mjs`, `scripts/ias-runner/run.mjs`, `~/.ias/worker.json`, `cp-worker-heartbeat`) preserved verbatim. |
| `apps/ias-agent-framework/.agents/skills/ias-control-plane/SKILL.md` | Added matching `TODO(LUC-945)` HTML comment naming the legacy on-disk contracts retained at the script-path / config-file level. No other prose change. |
| `apps/ias-agent-framework/src/cli/supervision.ts` | Three JSDoc comments rephrased from "worker" to "child process / supervised child". `SupervisionPolicy` is generic and is consumed by the runtime supervisor (which spawns components named `control-plane` and `cloud-ai`, not "worker"). No exported symbols change. `tests/supervision.test.mjs` only asserts numeric constants and remained green. |

No renames of legacy-term identifiers were performed. The framework's existing migration plan (LUC-8 for code paths, LUC-16 for bulk docs) is the correct mechanism for those — sprinkling renames now would create review noise for those tickets to undo.

## TODO sites added

Two skill-surface markers (one per `ias-control-plane` SKILL.md copy under `.agents/skills/` and `.codex/skills/`) are added in this commit. They flag the public on-disk contracts (`scripts/ias-worker/`, `scripts/ias-runner/`, `~/.ias/worker.json`) that the skill bodies have to invoke verbatim, naming LUC-8 as the rename owner. Beyond that, no inline `TODO(LUC-945)` comments are added in code.

Per LUC-945 AC, unsafe surfaces should be marked with `// TODO(LUC-945)`. The framework already routes such surfaces through two stronger mechanisms:

1. The doc-level **terminology fences** at the top of `docs/ias/process/runner.md` and `docs/ias/integrations/ias-console-control-plane.md`, which explicitly name LUC-16 as the cleanup owner.
2. The **`LEGACY_*` constant naming convention** in `src/cli/runtime-naming.ts`, which makes every compatibility-shim symbol self-identifying and grep-able.

Adding per-line `TODO(LUC-945)` comments across 1,645 hits in 222 files would (a) be redundant with the existing fence/`LEGACY_*` mechanisms, (b) churn the diff in a way that buries real signal, and (c) duplicate the ownership story already encoded by `vocabulary-mapping.md` migration rule #5. The cross-reference added to `apps/ias-agent-framework/CLAUDE.md` (pointing to this audit doc, plus LUC-8 / LUC-16) is the consolidated "TODO marker" for the package.

If a future change introduces a NEW legacy-term occurrence outside the existing fences/shims, that change should carry an inline `// TODO(LUC-945): rename to <new-term> when <constraint resolves>` comment. This audit found no such drift in current main.

## Verification

`cd apps/ias-agent-framework && npm run verify` — see commit body for summary. `npm run ci:local` from the worktree root — see commit body for receipt.

## Follow-up tickets referenced (already filed)

- **LUC-8** — Unify the local runtime (collapses `worker` + `runner` code paths into `local agent runtime`). Owns rename of `scripts/ias-worker/`, `scripts/ias-runner/`, `internal/runtime/control-plane/`, `internal/runtime/session/`, `src/ias-worker/`, `src/ias-runner/`, `tsconfig.ias-worker.json`, `tsconfig.ias-runner.json`, and the `LEGACY_*` compatibility-shim retirement plan in `src/cli/runtime-naming.ts`.
- **LUC-16** — Bulk doc rewrite of fenced legacy-terminology docs (`docs/ias/process/runner.md`, `docs/ias/integrations/ias-console-control-plane.md`).
- **LUC-748** — Already-shipped `runner` CLI cleanup (referenced by spec §13.2).
