---
name: ias-external-agent
description: Use when an external Claude/Codex terminal agent needs to participate in an IAS-governed repo or Hub workflow without becoming the local agent runtime.
metadata:
  short-description: IAS external terminal-agent boundaries
---

# IAS external agent

Use this when you are a terminal agent operating near IAS Hub or a bootstrapped repo, but you are not the managed `ias start` local agent runtime.

## Hard boundaries

- Do not read, parse, copy, summarize, or print `~/.ias/auth.json`.
- Do not print bearer tokens, service tokens, authorization headers, cookies, or secrets.
- Do not call `/mcp/*` endpoints. Use documented repo CLI/runtime surfaces or stop for operator support.
- Do not treat generated local files as authoritative for Hub state; re-check through documented IAS commands or the active run artifacts.
- Do not claim to be the managed runtime unless you are actually running through `ias start` or the bundled runtime command.

## Workflow

1. Confirm the repo is bootstrapped by checking `AGENTS.md`, `docs/ias/project-context.md`, and `./scripts/ias --help`.
2. Load the role skill that matches your job (`ias-orchestrating`, `ias-implementing`, `ias-testing`, or `ias-reviewing`).
3. Use `ias start` for normal runtime operation, or `node scripts/ias-runtime/run.mjs ...` only when the operator or docs require a lower-level runtime command.
4. Record evidence as safe pointers: PR URL, commit SHA, verification command, run artifact path, or sanitized error message.
5. If a needed Hub action is unavailable through documented commands, stop and report the missing capability. Do not fall back to auth files, bearer tokens, or `/mcp/*`.
