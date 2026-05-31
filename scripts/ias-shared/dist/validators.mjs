/**
 * Validator taxonomy — deterministic rule evaluation for the IAS framework.
 *
 * Validators observe execution context and produce feedback envelopes.
 * They never mutate repository state directly or call LLMs. The four kinds
 * describe the failure domain; explicit plan fields (`required`, `blocking`)
 * decide whether a failing result gates the session.
 *
 * This module is the canonical source for the validator taxonomy.
 */
import { exec } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
const execAsync = promisify(exec);
export const DEFAULT_RUNTIME_VALIDATOR_PLAN = [
    { validatorId: "tests-pass", kind: "repairable", required: true, blocking: true },
    { validatorId: "typecheck-pass", kind: "repairable", required: true, blocking: true },
    { validatorId: "required-checks-ran", kind: "evidence", required: true, blocking: true },
];
function isPlanRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function planValidatorKind(value, fallback) {
    return value === "hard_stop" || value === "repairable" || value === "policy" || value === "evidence"
        ? value
        : fallback;
}
function defaultPlanValidatorKind(validatorId, defaultPlan) {
    const found = defaultPlan.find((entry) => entry.validatorId === validatorId);
    if (found)
        return found.kind;
    if (validatorId.includes("hard-stop") || validatorId.includes("hard_stop"))
        return "hard_stop";
    return "policy";
}
function validSourceLayer(value) {
    return value === "enterprise" || value === "team" || value === "repo" ? value : undefined;
}
function planPolicyRuleIds(value) {
    if (!isPlanRecord(value))
        return undefined;
    const ids = Array.isArray(value.ruleIds)
        ? value.ruleIds
        : value.ruleId === undefined
            ? []
            : [value.ruleId];
    const out = ids.map((item) => String(item ?? "").trim()).filter(Boolean).slice(0, 20);
    return out.length > 0 ? out : undefined;
}
export function optionalPlanBoolean(value, defaultValue) {
    if (value === undefined)
        return defaultValue;
    return value === true;
}
export function buildRuntimeValidatorPlan(args) {
    const defaultPlan = args.defaultPlan ?? DEFAULT_RUNTIME_VALIDATOR_PLAN;
    const baselines = Array.isArray(args.effectivePolicySnapshot?.validatorBaselines)
        ? args.effectivePolicySnapshot.validatorBaselines
        : [];
    if (baselines.length === 0) {
        return defaultPlan.map((entry) => ({ ...entry, plannedAt: args.plannedAt }));
    }
    const planned = baselines
        .map((baseline) => {
        if (!isPlanRecord(baseline))
            return null;
        const validatorId = String(baseline.validatorId ?? "").trim();
        if (!validatorId)
            return null;
        const minConfig = isPlanRecord(baseline.minConfig) ? baseline.minConfig : {};
        const kind = planValidatorKind(minConfig.kind, defaultPlanValidatorKind(validatorId, defaultPlan));
        const required = optionalPlanBoolean(baseline.required, true);
        const sourceLayer = validSourceLayer(baseline.sourceLayer);
        const sourceProfileId = typeof baseline.sourceProfileId === "string"
            ? baseline.sourceProfileId.trim() || undefined
            : undefined;
        const policyRuleIds = planPolicyRuleIds(minConfig);
        return {
            validatorId,
            kind,
            required,
            blocking: required || kind === "hard_stop",
            plannedAt: args.plannedAt,
            ...(sourceLayer ? { sourceLayer } : {}),
            ...(sourceProfileId ? { sourceProfileId } : {}),
            ...(policyRuleIds ? { policyRuleIds } : {}),
        };
    })
        .filter((entry) => Boolean(entry));
    return planned.length > 0
        ? planned
        : defaultPlan.map((entry) => ({ ...entry, plannedAt: args.plannedAt }));
}
// ---------------------------------------------------------------------------
// Registry factory
// ---------------------------------------------------------------------------
export function createValidatorRegistry() {
    const validators = new Map();
    return {
        register(validator) {
            if (!validator || !validator.id) {
                throw new Error("validator must have an id");
            }
            if (validators.has(validator.id)) {
                throw new Error(`validator already registered: ${validator.id}`);
            }
            validators.set(validator.id, validator);
        },
        async evaluate(context) {
            const results = [];
            for (const validator of validators.values()) {
                try {
                    results.push(await validator.evaluate(context));
                }
                catch (err) {
                    results.push({
                        validatorId: validator.id,
                        kind: "hard_stop",
                        passed: false,
                        message: `Validator threw unexpectedly: ${err instanceof Error ? err.message : String(err)}`,
                        blockReason: "validator_error",
                    });
                }
            }
            return results;
        },
        getById(id) {
            return validators.get(id);
        },
        list() {
            return Array.from(validators.values());
        },
    };
}
// ---------------------------------------------------------------------------
// Feedback helpers
// ---------------------------------------------------------------------------
/** True when the feedback is a failure that should gate the session. */
export function isBlockingFailure(feedback) {
    if (feedback.passed)
        return false;
    if (feedback.blocking === false)
        return false;
    if (feedback.blocking === true || feedback.required === true)
        return true;
    return feedback.kind === "hard_stop" || feedback.kind === "repairable";
}
/** Filter feedback to all explicit or kind-derived blocking failures. */
export function getBlockingFailures(feedback) {
    return feedback.filter(isBlockingFailure);
}
/** True when any feedback in the set is a blocking failure. */
export function hasBlockingFailure(feedback) {
    return feedback.some(isBlockingFailure);
}
/** Filter feedback to only hard-stop failures. */
export function getHardStops(feedback) {
    return feedback.filter((f) => !f.passed && f.kind === "hard_stop");
}
/** Filter feedback to only repairable failures. */
export function getRepairableFailures(feedback) {
    return feedback.filter((f) => !f.passed && f.kind === "repairable" && (f.status ?? "fail") === "fail");
}
// ---------------------------------------------------------------------------
// Default validator helpers
// ---------------------------------------------------------------------------
const DEFAULT_VALIDATOR_PHASE = "pre-complete";
const COMMAND_OUTPUT_TAIL_MAX = 4_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
function now(context) {
    return (context.now ?? Date.now)();
}
function phaseFor(context) {
    return context.phase ?? DEFAULT_VALIDATOR_PHASE;
}
function requiredFor(context) {
    return context.required ?? true;
}
function blockingFor(context, required) {
    return context.blocking ?? required;
}
function commandFromContext(context, validatorId) {
    const value = context.validatorCommands?.[validatorId];
    if (typeof value !== "string")
        return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}
async function fileExists(filePath) {
    try {
        await fs.access(filePath);
        return true;
    }
    catch {
        return false;
    }
}
async function readPackageJson(repoRoot) {
    try {
        const raw = await fs.readFile(path.join(repoRoot, "package.json"), "utf8");
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === "object" ? parsed : null;
    }
    catch {
        return null;
    }
}
function packageScript(pkg, name) {
    const scripts = pkg?.scripts;
    if (!scripts || typeof scripts !== "object")
        return null;
    const value = scripts[name];
    if (typeof value !== "string")
        return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}
function isUsefulTestScript(script) {
    if (!script)
        return false;
    const normalized = script.toLowerCase();
    return !(normalized.includes("error: no test specified") && normalized.includes("exit 1"));
}
async function resolveTestsCommand(context) {
    const configured = commandFromContext(context, "tests-pass");
    if (configured)
        return configured;
    const pkg = await readPackageJson(context.repoRoot);
    return isUsefulTestScript(packageScript(pkg, "test")) ? "npm test" : null;
}
async function resolveTypecheckCommand(context) {
    const configured = commandFromContext(context, "typecheck-pass");
    if (configured)
        return configured;
    const pkg = await readPackageJson(context.repoRoot);
    if (packageScript(pkg, "typecheck"))
        return "npm run typecheck";
    if (await fileExists(path.join(context.repoRoot, "tsconfig.json")))
        return "tsc --noEmit";
    return null;
}
function tailText(value, maxLen = COMMAND_OUTPUT_TAIL_MAX) {
    const text = String(value ?? "");
    if (text.length <= maxLen)
        return text;
    return text.slice(text.length - maxLen);
}
function extractTypecheckErrors(stdout, stderr) {
    return `${stdout ?? ""}\n${stderr ?? ""}`
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /\berror TS\d+[:\s]/i.test(line))
        .slice(0, 10);
}
async function runDefaultCommand(request) {
    try {
        const result = await execAsync(request.command, {
            cwd: request.cwd,
            env: request.env ?? process.env,
            maxBuffer: 10 * 1024 * 1024,
            timeout: request.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        });
        return {
            exitCode: 0,
            stdout: String(result.stdout ?? ""),
            stderr: String(result.stderr ?? ""),
        };
    }
    catch (err) {
        const e = err;
        return {
            exitCode: typeof e.code === "number" ? e.code : null,
            stdout: String(e.stdout ?? ""),
            stderr: String(e.stderr ?? ""),
            error: String(e.message ?? err),
            timedOut: e.killed === true || e.signal === "SIGTERM",
        };
    }
}
function commonStructuredFeedback(context, extra = {}) {
    return {
        phase: phaseFor(context),
        ...(context.jobKind ? { jobKind: context.jobKind } : {}),
        ...(context.sessionId ? { sessionId: context.sessionId } : {}),
        ...(context.runId ? { runId: context.runId } : {}),
        ...(context.runRef ? { runRef: context.runRef } : {}),
        ...extra,
    };
}
async function evaluateCommandValidator(context, options) {
    const invokedAt = now(context);
    const phase = phaseFor(context);
    const required = requiredFor(context);
    const blocking = blockingFor(context, required);
    const command = await options.resolveCommand(context);
    if (!command) {
        const completedAt = now(context);
        return {
            validatorId: options.id,
            kind: "repairable",
            passed: true,
            status: "skipped",
            phase,
            required,
            blocking,
            message: `${options.name} not applicable: no command configured or discovered`,
            repairHint: `Configure a command for ${options.id} or approve an explicit exception.`,
            structuredFeedback: commonStructuredFeedback(context, {
                cwd: context.repoRoot,
                skipReason: options.missingCommandReason,
                retryable: false,
            }),
            repairAttempts: [],
            invokedAt,
            completedAt,
            policyRuleIds: [],
        };
    }
    const runner = context.commandRunner ?? runDefaultCommand;
    const commandResult = await runner({
        command,
        cwd: context.repoRoot,
        timeoutMs: context.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        env: context.commandEnv ?? process.env,
    });
    const completedAt = now(context);
    const passed = commandResult.exitCode === 0;
    const typecheckErrors = options.typecheck
        ? extractTypecheckErrors(commandResult.stdout, commandResult.stderr)
        : undefined;
    return {
        validatorId: options.id,
        kind: "repairable",
        passed,
        status: passed ? "pass" : "fail",
        phase,
        required,
        blocking,
        message: passed
            ? `${options.name} passed: ${command}`
            : `${options.name} failed: ${command}`,
        ...(passed ? {} : { repairHint: `Repair the failure and rerun ${command}.` }),
        structuredFeedback: commonStructuredFeedback(context, {
            command,
            cwd: context.repoRoot,
            exitCode: commandResult.exitCode,
            stdoutTail: tailText(commandResult.stdout),
            stderrTail: tailText(commandResult.stderr || commandResult.error || ""),
            retryable: true,
            suggestedAction: "repair",
            ...(typecheckErrors ? { typecheckErrors } : {}),
            ...(commandResult.timedOut ? { timedOut: true } : {}),
        }),
        repairAttempts: [],
        invokedAt,
        completedAt,
        policyRuleIds: [],
    };
}
function entryAppliesToPhase(entry, phase) {
    if (!Array.isArray(entry.phases) || entry.phases.length === 0)
        return true;
    return entry.phases.includes(phase);
}
function resultStatus(result) {
    if (result.status)
        return result.status;
    return result.passed ? "pass" : "fail";
}
function resultMatchesCurrentContext(context, result, phase) {
    const sf = result.structuredFeedback ?? {};
    if (result.phase && result.phase !== phase)
        return false;
    if (sf.phase && sf.phase !== phase)
        return false;
    if (context.sessionId && sf.sessionId && sf.sessionId !== context.sessionId)
        return false;
    if (context.runId && sf.runId && sf.runId !== context.runId)
        return false;
    if (context.runRef && sf.runRef && sf.runRef !== context.runRef)
        return false;
    return true;
}
function requiredPlanEntriesForContext(context, phase) {
    return (context.validatorPlan ?? [])
        .filter((entry) => entry.validatorId !== "required-checks-ran")
        .filter((entry) => entry.required === true)
        .filter((entry) => entryAppliesToPhase(entry, phase));
}
function evidenceKeyForValidator(validatorId) {
    return `validator:${validatorId}:result`;
}
// ---------------------------------------------------------------------------
// Default validators
// ---------------------------------------------------------------------------
export const testsPassValidator = {
    id: "tests-pass",
    name: "Tests Pass",
    kind: "repairable",
    description: "Runs the repo test command and blocks completion when tests fail",
    evaluate(context) {
        return evaluateCommandValidator(context, {
            id: "tests-pass",
            name: "Tests",
            missingCommandReason: "missing_test_command",
            resolveCommand: resolveTestsCommand,
        });
    },
};
export const typecheckPassValidator = {
    id: "typecheck-pass",
    name: "Typecheck Pass",
    kind: "repairable",
    description: "Runs the repo typecheck command and reports the first TypeScript errors",
    evaluate(context) {
        return evaluateCommandValidator(context, {
            id: "typecheck-pass",
            name: "Typecheck",
            missingCommandReason: "missing_typecheck_command",
            resolveCommand: resolveTypecheckCommand,
            typecheck: true,
        });
    },
};
export const requiredChecksRanValidator = {
    id: "required-checks-ran",
    name: "Required Checks Ran",
    kind: "evidence",
    description: "Verifies all required validator plan entries have current results for this run",
    evaluate(context) {
        const invokedAt = now(context);
        const phase = phaseFor(context);
        const required = requiredFor(context);
        const blocking = blockingFor(context, required);
        const planned = requiredPlanEntriesForContext(context, phase);
        const results = context.validatorResults ?? [];
        const missingValidatorIds = [];
        const failedValidatorIds = [];
        const skippedValidatorIds = [];
        const staleValidatorIds = [];
        for (const entry of planned) {
            const matchingResults = results.filter((result) => result.validatorId === entry.validatorId);
            if (matchingResults.length === 0) {
                missingValidatorIds.push(entry.validatorId);
                continue;
            }
            const currentResult = matchingResults.find((result) => resultMatchesCurrentContext(context, result, phase));
            if (!currentResult) {
                staleValidatorIds.push(entry.validatorId);
                continue;
            }
            const status = resultStatus(currentResult);
            if (status === "pass" && currentResult.passed !== false) {
                continue;
            }
            if (status === "skipped" && currentResult.passed !== false) {
                continue;
            }
            if (status === "skipped") {
                skippedValidatorIds.push(entry.validatorId);
                continue;
            }
            failedValidatorIds.push(entry.validatorId);
        }
        const missingEvidenceKeys = [
            ...missingValidatorIds,
            ...failedValidatorIds,
            ...skippedValidatorIds,
            ...staleValidatorIds,
        ].map(evidenceKeyForValidator);
        const passed = missingValidatorIds.length === 0 &&
            failedValidatorIds.length === 0 &&
            skippedValidatorIds.length === 0 &&
            staleValidatorIds.length === 0;
        const completedAt = now(context);
        return {
            validatorId: "required-checks-ran",
            kind: "evidence",
            passed,
            status: passed ? "pass" : "fail",
            phase,
            required,
            blocking,
            message: passed
                ? `All required validators ran for ${phase}`
                : `Required validator inventory incomplete for ${phase}`,
            structuredFeedback: commonStructuredFeedback(context, {
                missingValidatorIds,
                failedValidatorIds,
                skippedValidatorIds,
                staleValidatorIds,
                missingEvidenceKeys,
                retryable: !passed,
                suggestedAction: passed ? undefined : "gate",
            }),
            repairAttempts: [],
            invokedAt,
            completedAt,
            policyRuleIds: Array.from(new Set(planned.flatMap((entry) => entry.policyRuleIds ?? []))),
        };
    },
};
export const DEFAULT_VALIDATORS = Object.freeze([
    testsPassValidator,
    typecheckPassValidator,
    requiredChecksRanValidator,
]);
export function registerDefaultValidators(registry) {
    for (const validator of DEFAULT_VALIDATORS) {
        registry.register(validator);
    }
    return registry;
}
export function createDefaultValidatorRegistry() {
    return registerDefaultValidators(createValidatorRegistry());
}
//# sourceMappingURL=validators.mjs.map