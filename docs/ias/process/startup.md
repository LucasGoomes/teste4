# Startup workflow (deploy + prerequisites)

IAS always starts from a local folder that is (or becomes) a git repository.

Goal: minimize human interaction while ensuring the agent has enough context to run safely and produce high-quality output.

## Prerequisites (machine)

- `git` installed
- a terminal agent runtime:
  - Claude Code, or
  - Codex CLI

Current framework note:

- Node.js 18+ (required for SDK-based runtime execution)

Optional:

- Node.js (common for web repos; needed for many toolchains)

## Prerequisites (repo)

- If the folder is not a git repo, IAS can initialize it (`./scripts/ias preflight --fix`).
- IAS scaffold must exist locally:
  - `docs/ias/` (at least: `project-context.md`, `gaps.md`, `context/`, `decisions/`, `runs/`)

## Minimal human-provided inputs (the “input contract”)

To start an autonomous run, the human should provide:

- Base goal (filled): `docs/ias/context/base-goal.md`
- World-model snapshot fields (filled enough): `docs/ias/project-context.md`
  - `production: true|false`
  - deployed version reference if production
  - `sensitive_data` (at least `none` or a short description)
  - non-negotiable constraints (hard constraints; at least one non-TODO bullet)

Strongly recommended (and required for production/brownfield runs by `preflight`):

- `docs/ias/context/inputs.md` should include at least one non-TODO bullet (links/notes to relevant docs).

Everything else can be discovered by the agent or logged as decisions/gaps.

## Quality gate: preflight

Before starting a substantial run, the orchestrator should run:

- `./scripts/ias preflight`

Note: After bootstrapping into a new repo, `preflight` is expected to fail until the human sets the new repo’s base goal and project context (it should not inherit goals from other projects).

In client-safe mode, `preflight` also checks that framework/IP files are not tracked by git (see `docs/ias/process/ip-boundary.md`).

## Suggested startup sequence

Before any product-level `ias start` command in a fresh workspace clone, make the framework CLI available:

```bash
cd apps/ias-agent-framework
npm install
npm run build
node bin/ias.mjs --help
```

For day-to-day local development, optionally link the built package so `ias` is on PATH:

```bash
npm link
ias --help
```

If global linking would overwrite an existing `ias`, keep using `node bin/ias.mjs ...` from `apps/ias-agent-framework` or link with an isolated npm prefix for verification.

1) Bootstrap into a target repo:
   - internal repo: `./scripts/ias bootstrap /path/to/repo`
   - client repo: `./scripts/ias bootstrap /path/to/repo --local-only`
2) In the target repo:
   - `./scripts/ias preflight --fix`
   - `./scripts/ias new-run <slug>`
   - (optional) `./scripts/ias start-branch <slug>`
   - start the local agent runtime: `ias start` (or `ias start --profile prod` for production)
3) Follow `docs/ias/process/run-protocol.md`.

Runtime lifecycle semantics for beta:

- `ias start` is the normal local runtime entrypoint in both foreground and daemon mode.
- `online` means the runtime is heartbeating and eligible to claim new work.
- `draining` means the runtime is still visible but will not claim new work while it stops or pauses.
- When the supervised runtime drops below `full` readiness but is still running, heartbeats advertise `draining` until the required components recover.
- `offline` means the runtime is not usable for new work; `ias status` and `ias doctor` surface this alongside `full` / `partial` / `offline` daemon readiness.

Starting the archived legacy web app is a separate workflow; it does not build, link, or start the framework CLI/runtime. New control-plane UI work belongs in IAS Hub.
