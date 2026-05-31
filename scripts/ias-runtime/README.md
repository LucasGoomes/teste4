# IAS Local Agent Runtime (local Mac daemon) — WIP

Local worker that will claim jobs from the IAS Hub control plane (HTTP/OpenAPI) and execute them against a **local repo checkout**.

This package is intentionally self-contained and designed to run even when the target repo is not a Node project.

## Status

WIP: control-plane polling loop supports `install_ias`, `create_run`, `context_architect`, `update_git_policy`, `git_repair`, and `apply_decision` (heartbeat → claim → execute → report commit SHA / PR URL). Job taxonomy is defined in `ias-shared/job-taxonomy.mts` with three families: execution, infrastructure, governance.

Remaining work:

- Executing `work`/`pr_review` jobs in HTTP mode (handled by the local runtime today via `node scripts/ias-runtime/run.mjs cp-run-loop`).
- Richer status reporting.
- Tighter lease/lock recovery.

## Goals (invariants)

- Repo remains canonical truth (`docs/ias/**` + code + git history).
- Execution stays local (no code/diffs uploaded to the control plane by default).
- Every applied human decision is “applied back to git” and reported as evidence (commit SHA / PR URL).
- Capability gating prevents silent model downgrades.

## Config

Default config path:

- `~/.ias/agent.json`

Repo allowlist:

- The worker will only claim jobs for repos it can map to a local checkout.
- Supported runnable mapping form:
  - `{ repoId: "<convex repo _id>", localPath: "/path/to/repo" }` (`repos/<id>` also accepted)
- Legacy/path-only mappings are treated as degraded and skipped until `ias repo repair <repoRoot>` pins `repoId`.

Auth note:

- Recommended (developer machines): run `node run.mjs auth-login` once to approve the machine in the browser (Clerk/SSO). The resulting token is stored globally at `~/.ias/auth.json` and reused across projects.
- Recommended (automation/CI): set `controlPlane.httpServiceToken` and use the Hub control-plane HTTP/OpenAPI surface. Use a workspace-scoped service principal token minted in Hub.

Runner compliance note:

- The worker heartbeat now reports compliance facts used for claim-time policy gating (egress + OpenAI auth mode). Configure these under `capabilities.*` in `~/.ias/agent.json` (see generated config for fields).

Create a scaffold:

```bash
cd apps/ias-agent-framework/scripts/ias-runtime
node run.mjs init-config
```

Compute the `remoteUrlHash` for a local checkout (and check IAS scaffold presence):

```bash
node run.mjs inspect-repo /path/to/repo
```

## Commands (currently)

- `node run.mjs init-config [--path <file>]`
- `node run.mjs print-config [--path <file>]`
- `node run.mjs inspect-repo <repoRoot>`
- `node run.mjs acquire-lock <repoRoot> [--ttl-ms <ms>] [--owner <name>]`
- `node run.mjs release-lock <repoRoot> --owner <name> [--force true|false]`
- `node run.mjs print-job-prompt --role <orchestrator|implementer|reviewer|researcher|ux|test-runner|pm> --prompt "<text>" [--run <YYYYMMDD-slug>] [--repo <path>]`
- `node run.mjs init-job --repo <path> --job-id <id> --role <role> --prompt "<text>" [--run <YYYYMMDD-slug>]`
- `node run.mjs print-job --repo <path> --job-id <id>`
- `node run.mjs complete-job --repo <path> --job-id <id> --commit-sha <sha> [--changed-paths "<comma-separated-paths>"]`
- `node run.mjs run-control-plane [--path <file>] [--once true|false]`
- `node run.mjs auth-login [--path <file>] [--app-url <url>] [--open true|false] [--timeout-ms <ms>]`
- `node run.mjs auth-status [--path <file>]`
- `node run.mjs auth-logout [--path <file>] [--revoke true|false]`
- `node run.mjs cp-worker-heartbeat [--path <file>] [--status online|offline|draining]`
- `node run.mjs cp-list-jobs [--path <file>] [--status pending|running|done|failed|blocked|canceled]`
- `node run.mjs cp-enqueue-job --repo-id <id> --kind <kind> --role <role> (--prompt "<text>" | --prompt-file <file>) [--run-id <id>] [--path <file>] [--priority <n>] [--execution-mode cli|hybrid|either] [--model-policy prefer_latest|require_5_2|allow_5_1] [--write-required true|false] [--network-required true|false] [--openai-auth-mode-required codex_cli_sso_supervised|api_key]`
- `node run.mjs cp-claim-next [--path <file>] [--lease-ms <ms>] [--init-local true|false]`
- `node run.mjs cp-heartbeat-job --job-id <id> [--path <file>] [--lease-ms <ms>] [--message "<text>"]`
- `node run.mjs cp-complete-job --job-id <id> --outcome done|failed|blocked|canceled [--path <file>] [--message "<text>"] [--commit-sha <sha>] [--pr-url <url>] [--changed-paths "<comma-separated-paths>"]`
- `node run.mjs cp-openapi-url [--path <file>]`
- `node run.mjs cp-upsert-repo [--path <file>] (--repo <path> | --remote-url-hash <64-hex>) [--label "<text>"] [--status active|archived]`
- `node run.mjs cp-upsert-run --repo-id <id> --run-ref <YYYYMMDD-slug> --status idle|running|blocked|done|failed [--path <file>] [--current-milestone "<M#>"] [--run-state-path "<path>"]`
- `node run.mjs cp-upsert-run-v2 --run-id <id> --status idle|running|blocked|done|failed [--path <file>] [--current-milestone "<M#>"] [--run-state-path "<path>"]`
- `node run.mjs cp-claim-next-cloud-ai-job [--path <file>] [--lease-ms <ms>]`
- `node run.mjs cp-heartbeat-cloud-ai-job --job-id <id> --lease-id <id> [--path <file>] [--extend-ms <ms>] [--message "<text>"]`
- `node run.mjs cp-complete-cloud-ai-job --job-id <id> --lease-id <id> --outcome done|failed|blocked [--path <file>] [--result "<json>"] [--result-file <file>] [--error "<text>"]`
- `node run.mjs cp-build-run-context-pack-v1 --run-id <id> [--path <file>]` (defaults to summary-only; use `--full true` to print the full pack)
- `node run.mjs cp-list-job-events --job-id <id> [--path <file>] [--limit <n>]`
- `node run.mjs cp-add-uncertainty-resolution --uncertainty-id <id> --mode assumed|explicit|decided|invalidated (--value "<text>" | --value-file <file>) [--path <file>] [--commit-sha <sha>] [--confidence low|medium|high] [--created-by-job-id <id>]`
- `node run.mjs cp-invalidate-uncertainty --uncertainty-id <id> (--reason "<text>" | --reason-file <file>) [--path <file>] [--commit-sha <sha>] [--confidence low|medium|high] [--created-by-job-id <id>]`
- `node run.mjs run-cloud-ai [--path <file>] [--once true|false] [--idle-ms <ms>] [--lease-ms <ms>]` (local inference loop; set `IAS_LOCAL_INFERENCE_MODE=codex-sdk` to enable Codex SDK)

In `codex-sdk` mode, SDK import/runtime/inference failures complete the Cloud AI job as failed instead of reporting a successful local inference.
When Codex SDK inference times out, the loop sends an abort signal before reporting the job failed and waits for that inference to stop before starting another Codex SDK inference.

## Control plane auth

Worker control-plane operations are **HTTP-only**.

- Developer machines: `node run.mjs auth-login` stores a device token in `~/.ias/auth.json`.
- Automation/CI: set `controlPlane.httpServiceToken` in `~/.ias/agent.json` (or an explicit `--path`) to a workspace-scoped service principal token.

## Smoke harness (manual)

For a real end-to-end validation (Hub ↔ control plane ↔ worker ↔ git), use:

- `apps/ias-agent-framework/scripts/control-plane-e2e-smoke/run.mjs`
