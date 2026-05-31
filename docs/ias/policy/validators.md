# Validator Taxonomy

Validators are **deterministic, stateless rule evaluators** that observe execution context and produce feedback envelopes. They never call LLMs and they do not mutate repository state directly. Command validators may run configured local proof commands such as tests or typechecks, then summarize exit code and output for the session.

Validator `kind` describes the failure domain. The resolved validator plan decides whether a failure gates the session through explicit `required` and `blocking` fields.

## The Four Kinds

### `hard_stop`

Blocks execution immediately. Cannot be overridden.

- **When to use:** Irreversible or high-risk operations that must never proceed without explicit human action.
- **Example:** Production repo with a destructive migration detected.
- **Feedback includes:** `blockReason` explaining why execution cannot continue.

```typescript
{
  validatorId: "destructive-migration",
  kind: "hard_stop",
  passed: false,
  message: "Destructive migration detected in production repo",
  blockReason: "DROP TABLE detected in migration 0042"
}
```

### `repairable`

Blocks execution but provides a repair hint that the session kernel can act on.

- **When to use:** Problems that can be resolved without human intervention, given the right guidance.
- **Example:** High-impact assumption pending review.
- **Feedback includes:** `repairHint` describing how to resolve the issue.

```typescript
{
  validatorId: "checkpoint_assumptions",
  kind: "repairable",
  passed: false,
  message: "2 high/critical impact assumptions require review",
  repairHint: "Review and resolve assumptions: ASM-001, ASM-002"
}
```

### `policy`

Records a deterministic policy compliance signal. It blocks only when the validator plan marks it `required` or `blocking`.

- **When to use:** Conventions, profile rules, or compliance requirements.
- **Example:** Branch prefix doesn't match org convention.
- **Feedback includes:** rule ids and structured details when policy requires them.

```typescript
{
  validatorId: "branch-convention",
  kind: "policy",
  passed: false,
  status: "fail",
  required: false,
  blocking: false,
  message: "Branch does not match convention: feature/* expected, got fix/typo"
}
```

### `evidence`

Verifies or captures execution evidence for audit trails. It can block completion when required evidence is missing.

- **When to use:** Recording observable facts or proving required checks ran.
- **Example:** Required validators did not all produce current results.
- **Feedback includes:** `evidenceRef` for artifacts, or `structuredFeedback.missingEvidenceKeys` / `missingValidatorIds` when evidence is incomplete.

```typescript
{
  validatorId: "required-checks-ran",
  kind: "evidence",
  passed: false,
  status: "fail",
  required: true,
  blocking: true,
  message: "Required validator inventory incomplete for pre-complete",
  structuredFeedback: {
    phase: "pre-complete",
    missingValidatorIds: ["tests-pass"],
    missingEvidenceKeys: ["validator:tests-pass:result"],
    suggestedAction: "gate"
  }
}
```

## Default Validators

The framework ships three default validators for the beta quality boundary:

| Validator | Kind | Default phase | What it does |
|---|---|---:|---|
| `tests-pass` | `repairable` | `pre-complete` | Runs the discovered or configured test command. For JavaScript repos, `npm test` is used when `package.json` defines a useful `scripts.test`. |
| `typecheck-pass` | `repairable` | `pre-complete` | Runs the discovered or configured typecheck command. It prefers `npm run typecheck`, then `tsc --noEmit` when a TypeScript config exists. |
| `required-checks-ran` | `evidence` | `pre-complete` | Verifies every required validator in the current validator plan has a current passing result for this session/run, excluding itself. |

Each default emits B1-compatible structured feedback: `phase`, `command`, `cwd`, `exitCode`, stdout/stderr tails, `retryable`, `suggestedAction`, and missing validator/evidence ids where relevant.

Validator plan `required` and `blocking` fields must be JSON booleans. Malformed values such as string `"false"` are treated as disabled rather than blocking.

## Boundary: Validators vs. Agentic Behavior

| Property | Validators | Agents |
|---|---|---|
| Determinism | Always deterministic | Non-deterministic (LLM-driven) |
| State mutation | No direct repository mutation | May mutate (governed writes) |
| Input | `ValidatorContext` (repo root, phase, job kind, session/run IDs, capability state, validator plan/results) | Full execution context + conversation history |
| Output | `ValidatorFeedback` envelope with `passed`, `status`, `required`, `blocking`, and optional `structuredFeedback` | Structured agent output (code, decisions, evidence) |
| Side effects | No framework-owned repo mutation; command validators may run local proof commands | File writes, commits, API calls |
| Execution time | Milliseconds | Seconds to minutes |

Validators run **before and after** agentic execution. They gate whether an agent session should start, and they verify what an agent session produced. Agents should never contain hardcoded validation rules — those belong in validators.

## How to Add a New Validator

1. **Define the validator** in the appropriate module (or create a new file under `src/ias-shared/` or `src/ias-worker/`):

```typescript
import type { ValidatorDefinition, ValidatorContext, ValidatorFeedback } from "../ias-shared/validators.mjs";

export const myValidator: ValidatorDefinition = {
  id: "my_validator",
  name: "My Validator",
  kind: "policy",  // or hard_stop, repairable, evidence
  description: "Checks something specific",
  evaluate: (context: ValidatorContext): ValidatorFeedback => {
    // Your deterministic check here
    const passed = /* your logic */ true;
    return {
      validatorId: "my_validator",
      kind: "policy",
      passed,
      message: passed ? "Check passed" : "Check failed: reason",
    };
  },
};
```

2. **Register it** in the validator registry at startup:

```typescript
import { createValidatorRegistry } from "../ias-shared/validators.mjs";
import { myValidator } from "./my-validator.mjs";

const registry = createValidatorRegistry();
registry.register(myValidator);
```

Default validators can be installed together:

```typescript
import { createValidatorRegistry, registerDefaultValidators } from "../ias-shared/validators.mjs";

const registry = registerDefaultValidators(createValidatorRegistry());
```

3. **Write tests** in `tests/validators.test.mjs` or a new test file using `node:test`.

4. **Verify**: `npm run build && npm run typecheck && npm test`

## Key Constraints

- Validators must be **deterministic** — same input always produces same output.
- Validators must not **mutate** state directly — they observe and report only.
- Validators must not make **LLM calls**.
- Command validators should run local proof commands and report bounded output tails, not stream raw logs into control-plane evidence.
- The registry is in-process; there is no file-discovery plugin system (yet).
- All validators run to completion; there is no short-circuit on first failure.
