---
name: ias-control-plane
description: Uses the IAS Hub (Convex) control plane from a bootstrapped IAS repo to inspect local-runtime jobs, resolve uncertainties, and publish run/repo pointers; includes an OpenAPI surface for tool calling.
metadata:
  short-description: IAS Hub control-plane operations (local agent runtime)
---

# IAS Control Plane (Convex)

Use this when the local agent runtime needs to communicate with the IAS Hub backend (Convex).

The operator-facing runtime entry is `ias start`. Direct `scripts/ias-runtime/`
commands are a lower-level debugging surface for bootstrapped repos.

For terminal agents that are assisting near IAS Hub but are not the managed
runtime, load `ias-external-agent` first and keep Hub interaction inside its
token, auth-file, and `/mcp/*` boundaries.

<!-- TODO(LUC-1301): `~/.ias/worker.json` keeps its legacy filename until the runtime config rename ships. -->

## Preconditions

- You are in a repo with IAS scaffold (bootstrapped via `./scripts/ias bootstrap ...`).
- Prefer `ias start` for normal runtime operation.
- Local runtime config exists at `~/.ias/worker.json` (legacy filename; or pass `--path` / `--cp-config`).
- Convex deps are installed for the command you're running:
  - Local runtime operations: `cd scripts/ias-runtime && npm ci`

## Primary Runtime Surface

- Start the local runtime: `ias start`
- Start in daemon mode when supported by the installed CLI: `ias start --daemon`

## Runtime Control-Plane Commands

- Heartbeat/register local agent: `node scripts/ias-runtime/run.mjs cp-worker-heartbeat`
- List jobs: `node scripts/ias-runtime/run.mjs cp-list-jobs`
- Claim next job + print CLI prompt: `node scripts/ias-runtime/run.mjs cp-claim-next`
- Heartbeat a running job (extend lease): `node scripts/ias-runtime/run.mjs cp-heartbeat-job --job-id <id>`
- Complete a job with evidence pointers: `node scripts/ias-runtime/run.mjs cp-complete-job --job-id <id> --outcome done --commit-sha <sha>`

## Higher-level control plane operations

- Print OpenAPI URLs (Convex HTTP surface): `node scripts/ias-runtime/run.mjs cp-openapi-url`
- Upsert/register a repo (by local checkout or hash): `node scripts/ias-runtime/run.mjs cp-upsert-repo --repo <path>`
- Upsert a run pointer: `node scripts/ias-runtime/run.mjs cp-upsert-run --repo-id <id> --run-ref <YYYYMMDD-slug> --status running`
- Inspect job event timeline: `node scripts/ias-runtime/run.mjs cp-list-job-events --job-id <id>`
- Resolve/close an uncertainty: `node scripts/ias-runtime/run.mjs cp-add-uncertainty-resolution --uncertainty-id <id> --mode assumed|explicit|decided|invalidated --value "..."`
- Convenience dismissal: `node scripts/ias-runtime/run.mjs cp-invalidate-uncertainty --uncertainty-id <id> --reason "..."`

## Runtime Session Execution

- Heartbeat/register local agent: `node scripts/ias-runtime/run.mjs cp-worker-heartbeat`
- List jobs: `node scripts/ias-runtime/run.mjs cp-list-jobs`
- Print OpenAPI URLs: `node scripts/ias-runtime/run.mjs cp-openapi-url`
- Claim 1 job from Convex and execute it as a governed session: `node scripts/ias-runtime/run.mjs cp-run-once --latest`

## ID format note

When supplying `repoId` / `jobId` / `runId`, both of these forms are accepted by IAS tooling:

- `<convex _id>` (preferred)
- `table/<convex _id>` (also accepted; IAS tooling normalizes it)
