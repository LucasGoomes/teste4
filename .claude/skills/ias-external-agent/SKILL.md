---
name: ias-external-agent
description: Use when an external Claude/Codex terminal agent needs to participate in an IAS-governed repo or Hub workflow without becoming the local agent runtime.
allowed-tools: Read, Grep, Glob, Bash
---

# IAS external agent (Claude wrapper)

Canonical skill: `apps/ias-agent-framework/.agents/skills/ias-external-agent/SKILL.md`

Claude discovers project skills from `.claude/skills/`.

Before proceeding, load the canonical skill above and follow it.

Do not edit this wrapper for substantive behavior changes; edit the canonical skill instead.
