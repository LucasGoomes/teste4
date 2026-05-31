import { buildRuntimeValidatorPlan, createDefaultValidatorRegistry, createValidatorRegistry, getBlockingFailures, getHardStops, optionalPlanBoolean, getRepairableFailures, } from "../../ias-shared/dist/validators.mjs";
const DEFAULT_PHASE = "pre-complete";
const DEFAULT_REPAIR_DELAY_MS = 15_000;
/**
 * @typedef {import("../../ias-shared/dist/validators.mjs").RuntimeValidatorPlanEntry} RuntimeValidatorPlanEntryJs
 * @typedef {import("../../ias-shared/dist/validators.mjs").ValidatorFeedback} ValidatorFeedbackJs
 * @typedef {import("../../ias-shared/dist/validators.mjs").ValidatorKind} ValidatorKindJs
 * @typedef {import("../../ias-shared/dist/validators.mjs").ValidatorRepairAttempt} ValidatorRepairAttemptJs
 * @typedef {import("../../ias-shared/dist/validators.mjs").ValidatorStatus} ValidatorStatusJs
 * @typedef {import("../../ias-shared/dist/validators.mjs").ValidatorStructuredFeedback} ValidatorStructuredFeedbackJs
 */
/** @type {RuntimeValidatorPlanEntryJs[]} */
const DEFAULT_VALIDATOR_PLAN = [
    { validatorId: "tests-pass", kind: "repairable", required: true, blocking: true },
    { validatorId: "typecheck-pass", kind: "repairable", required: true, blocking: true },
    { validatorId: "required-checks-ran", kind: "evidence", required: true, blocking: true },
];
const VALIDATOR_KINDS = new Set(["hard_stop", "repairable", "policy", "evidence"]);
const VALIDATOR_STATUSES = new Set(["pass", "fail", "skipped"]);
/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
 * @param {unknown} value
 * @param {ValidatorKindJs} [fallback]
 * @returns {ValidatorKindJs}
 */
function validatorKind(value, fallback = "policy") {
    const raw = String(value ?? "");
    if (VALIDATOR_KINDS.has(raw)) {
        const kind = ( /** @type {ValidatorKindJs} */(raw));
        return kind;
    }
    return fallback;
}
/**
 * @param {unknown} value
 * @param {boolean} passed
 * @returns {ValidatorStatusJs}
 */
function validatorStatus(value, passed) {
    const raw = String(value ?? "");
    if (VALIDATOR_STATUSES.has(raw)) {
        const status = ( /** @type {ValidatorStatusJs} */(raw));
        return status;
    }
    return passed ? "pass" : "fail";
}
/**
 * @param {string} validatorId
 * @returns {ValidatorKindJs}
 */
function defaultKindForValidatorId(validatorId) {
    const found = DEFAULT_VALIDATOR_PLAN.find((entry) => entry.validatorId === validatorId);
    if (found)
        return found.kind;
    if (validatorId.includes("hard-stop") || validatorId.includes("hard_stop"))
        return "hard_stop";
    return "policy";
}
function scalarEvidenceValue(value) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
        return value;
    if (value === null || value === undefined)
        return undefined;
    if (Array.isArray(value)) {
        return value
            .map((item) => {
            if (typeof item === "string" || typeof item === "number" || typeof item === "boolean")
                return item;
            if (item === null || item === undefined)
                return undefined;
            return String(item);
        })
            .filter((item) => item !== undefined);
    }
    return String(value);
}
/**
 * @param {unknown} feedback
 * @returns {ValidatorStructuredFeedbackJs | undefined}
 */
function sanitizeStructuredFeedback(feedback) {
    if (!isRecord(feedback))
        return undefined;
    const out = {};
    for (const [key, value] of Object.entries(feedback)) {
        const normalized = scalarEvidenceValue(value);
        if (normalized !== undefined)
            out[key] = normalized;
    }
    if (Object.keys(out).length === 0)
        return undefined;
    const sanitized = ( /** @type {ValidatorStructuredFeedbackJs} */(out));
    return sanitized;
}
/**
 * @param {unknown} value
 * @returns {ValidatorRepairAttemptJs[]}
 */
function sanitizeRepairAttempts(value) {
    if (!Array.isArray(value))
        return [];
    return value
        .map((item) => {
        if (!isRecord(item))
            return null;
        const attempt = Number(item.attempt);
        const startedAt = Number(item.startedAt);
        const completedAtRaw = item.completedAt === null ? null : Number(item.completedAt);
        const outcomeRaw = String(item.outcome ?? "");
        /** @type {ValidatorRepairAttemptJs["outcome"] | null} */
        let outcome = null;
        if (outcomeRaw === "repaired")
            outcome = "repaired";
        if (outcomeRaw === "failed")
            outcome = "failed";
        if (outcomeRaw === "no_change")
            outcome = "no_change";
        if (outcomeRaw === "skipped")
            outcome = "skipped";
        if (!Number.isFinite(attempt) || !Number.isFinite(startedAt))
            return null;
        if (completedAtRaw !== null && !Number.isFinite(completedAtRaw))
            return null;
        if (!outcome)
            return null;
        return {
            attempt: Math.max(0, Math.floor(attempt)),
            startedAt: Math.floor(startedAt),
            completedAt: completedAtRaw === null ? null : Math.floor(completedAtRaw),
            outcome,
            ...(item.summary === undefined ? {} : { summary: String(item.summary) }),
        };
    })
        .filter((item) => Boolean(item));
}
function policyRuleIds(value) {
    if (!Array.isArray(value))
        return undefined;
    const ids = value.map((item) => String(item ?? "").trim()).filter(Boolean).slice(0, 20);
    return ids.length > 0 ? ids : undefined;
}
/**
 * @param {unknown} value
 * @returns {ValidatorFeedbackJs | null}
 */
function normalizeExistingValidatorResult(value) {
    if (!isRecord(value))
        return null;
    /** @type {Record<string, unknown>} */
    const record = value;
    const validatorId = String(record.validatorId ?? "").trim();
    if (!validatorId)
        return null;
    const explicitPassed = typeof record.passed === "boolean" ? record.passed : undefined;
    const status = validatorStatus(record.status, explicitPassed ?? false);
    const passed = explicitPassed ?? status === "pass";
    const kind = validatorKind(record.kind, defaultKindForValidatorId(validatorId));
    /** @type {ValidatorFeedbackJs} */
    const feedback = {
        validatorId,
        kind,
        passed,
        status,
        message: String(record.message ?? (passed ? `${validatorId} passed.` : `${validatorId} failed.`)),
        structuredFeedback: sanitizeStructuredFeedback(record.structuredFeedback),
        repairAttempts: sanitizeRepairAttempts(record.repairAttempts),
        invokedAt: Number.isFinite(Number(record.invokedAt)) ? Math.floor(Number(record.invokedAt)) : Date.now(),
        completedAt: Number.isFinite(Number(record.completedAt)) ? Math.floor(Number(record.completedAt)) : Date.now(),
        policyRuleIds: policyRuleIds(record.policyRuleIds),
    };
    return feedback;
}
function validatorResultForEvidence(result) {
    const status = result.status ?? (result.passed ? "pass" : "fail");
    const invokedAt = Number.isFinite(Number(result.invokedAt)) ? Number(result.invokedAt) : Date.now();
    const completedAt = Number.isFinite(Number(result.completedAt)) ? Number(result.completedAt) : invokedAt;
    const structuredFeedback = sanitizeStructuredFeedback(result.structuredFeedback);
    return {
        validatorId: result.validatorId,
        status,
        kind: result.kind,
        message: result.message,
        ...(structuredFeedback ? { structuredFeedback } : {}),
        repairAttempts: sanitizeRepairAttempts(result.repairAttempts),
        invokedAt: Math.floor(invokedAt),
        completedAt: Math.floor(completedAt),
        ...(result.policyRuleIds && result.policyRuleIds.length > 0 ? { policyRuleIds: result.policyRuleIds } : {}),
    };
}
function existingValidatorResultsFromEvidence(evidence) {
    const raw = evidence?.validatorResults;
    if (!Array.isArray(raw))
        return [];
    return raw.map(normalizeExistingValidatorResult).filter((item) => Boolean(item));
}
function validatorPlanFromEvidence(evidence, plannedAt) {
    if (Array.isArray(evidence?.validatorPlan) && evidence.validatorPlan.length > 0) {
        return evidence.validatorPlan
            .map((entry) => {
            if (!isRecord(entry))
                return null;
            const validatorId = String(entry.validatorId ?? "").trim();
            if (!validatorId)
                return null;
            const kind = validatorKind(entry.kind, defaultKindForValidatorId(validatorId));
            return {
                validatorId,
                kind,
                required: optionalPlanBoolean(entry.required, true),
                blocking: optionalPlanBoolean(entry.blocking, true),
                plannedAt: Number.isFinite(Number(entry.plannedAt)) ? Math.floor(Number(entry.plannedAt)) : plannedAt,
                ...(entry.sourceLayer ? { sourceLayer: String(entry.sourceLayer) } : {}),
                ...(entry.sourceProfileId ? { sourceProfileId: String(entry.sourceProfileId) } : {}),
                ...(policyRuleIds(entry.policyRuleIds) ? { policyRuleIds: policyRuleIds(entry.policyRuleIds) } : {}),
            };
        })
            .filter((item) => Boolean(item));
    }
    return buildRuntimeValidatorPlan({
        effectivePolicySnapshot: isRecord(evidence?.effectivePolicySnapshot)
            ? { validatorBaselines: Array.isArray(evidence.effectivePolicySnapshot.validatorBaselines) ? evidence.effectivePolicySnapshot.validatorBaselines : [] }
            : undefined,
        plannedAt,
        defaultPlan: DEFAULT_VALIDATOR_PLAN,
    });
}
function planIncludes(plan, validatorId) {
    return plan.some((entry) => entry.validatorId === validatorId);
}
function stringField(record, key) {
    const value = record?.[key];
    if (typeof value !== "string" && typeof value !== "number")
        return undefined;
    const text = String(value).trim();
    return text || undefined;
}
async function evaluateDefaultValidators(args) {
    const defaultRegistry = createDefaultValidatorRegistry();
    const commandRegistry = createValidatorRegistry();
    for (const validatorId of ["tests-pass", "typecheck-pass"]) {
        if (!planIncludes(args.plan, validatorId))
            continue;
        const validator = defaultRegistry.getById(validatorId);
        if (!validator)
            continue;
        commandRegistry.register(validator);
    }
    const commandResults = await commandRegistry.evaluate({
        repoRoot: args.repoRoot,
        jobKind: args.jobKind,
        ...(args.sessionId ? { sessionId: args.sessionId } : {}),
        ...(args.runId ? { runId: args.runId } : {}),
        runRef: args.runRef,
        phase: DEFAULT_PHASE,
        validatorPlan: args.plan,
        now: args.now,
    });
    const byId = new Map();
    for (const result of args.existingResults)
        byId.set(result.validatorId, result);
    for (const result of commandResults)
        byId.set(result.validatorId, result);
    const requiredChecks = defaultRegistry.getById("required-checks-ran");
    if (requiredChecks) {
        const metaRegistry = createValidatorRegistry();
        metaRegistry.register(requiredChecks);
        const [result] = await metaRegistry.evaluate({
            repoRoot: args.repoRoot,
            jobKind: args.jobKind,
            ...(args.runId ? { runId: args.runId } : {}),
            runRef: args.runRef,
            phase: DEFAULT_PHASE,
            validatorPlan: args.plan,
            now: args.now,
            validatorResults: Array.from(byId.values()),
        });
        if (result)
            byId.set(result.validatorId, result);
    }
    return Array.from(byId.values());
}
function summarizeFailures(failures) {
    const first = failures[0];
    if (!first)
        return "Validation blocked completion.";
    if (failures.length === 1)
        return first.message;
    return `${first.message} (${failures.length} validator failures)`;
}
/**
 * Spec §3.6 / §3.9: hard-stop validator failures must surface a
 * deterministic, machine-readable reason that quotes the failing
 * validatorId(s) and points the Hub at the persisted JobEvidence entry
 * via a canonical `evidenceKey` of the form `validator:<id>:result`.
 *
 * The first failure is treated as the "primary" so single-failure
 * consumers stay correlatable; full lists are surfaced via
 * `failingValidatorIds` / `validatorIds` / `evidenceKeys` so downstream
 * consumers do not have to re-parse the summary string.
 */
function evidenceKeyForValidator(validatorId) {
    return `validator:${validatorId}:result`;
}
function summarizeHardStops(failures) {
    const first = failures[0];
    if (!first)
        return "Validation hard-stopped completion.";
    if (failures.length === 1) {
        return `${first.validatorId}: ${first.message}`;
    }
    return `${failures.length} validators hard-stopped completion (first: ${first.validatorId}: ${first.message})`;
}
function hardStopDecision(args) {
    // Compose via decisionForFeedback so the returned shape stays unioned
    // with the other branches (downstream JS-checked consumers narrow on
    // optional `recommendedDelayMs`); then overwrite the details with the
    // hard-stop-specific evidence pointers (evidenceKey + evidenceKeys +
    // failingValidatorIds) the Hub uses to dereference JobEvidence.
    const summary = summarizeHardStops(args.failures);
    const decision = decisionForFeedback({
        outcome: "blocked",
        code: "hard_stop_validator_failure",
        retryable: false,
        message: summary,
        runRef: args.runRef,
        failures: args.failures,
        evidence: args.evidence,
    });
    const first = args.failures[0];
    const failingValidatorIds = args.failures.map((failure) => failure.validatorId);
    const evidenceKeys = failingValidatorIds.map(evidenceKeyForValidator);
    decision.outcomeReason.details = {
        runRef: args.runRef,
        ...(first
            ? {
                validatorId: first.validatorId,
                validatorKind: first.kind,
                validatorStatus: first.status ?? (first.passed ? "pass" : "fail"),
                evidenceKey: evidenceKeyForValidator(first.validatorId),
            }
            : {}),
        failingValidatorIds,
        validatorIds: failingValidatorIds,
        evidenceKeys,
    };
    return decision;
}
function decisionForFeedback(args) {
    const first = args.failures[0];
    // Built as a Record so the inferred shape accepts the extra
    // hard-stop fields (`failingValidatorIds`, `evidenceKey`, ...) that
    // hardStopDecision overlays after construction. Keeping the literal
    // narrowly-typed here would make those overlays a TS2353 error in
    // the JS-checked local-agent dist.
    const details = {
        runRef: args.runRef,
    };
    if (first) {
        details.validatorId = first.validatorId;
        details.validatorKind = first.kind;
        details.validatorStatus = first.status ?? (first.passed ? "pass" : "fail");
    }
    return {
        outcome: args.outcome,
        outcomeReason: {
            category: args.outcome,
            code: args.code,
            retryable: args.retryable,
            ...(args.recommendedDelayMs === undefined ? {} : { recommendedDelayMs: args.recommendedDelayMs }),
            summary: args.message,
            details,
        },
        message: args.message,
        evidence: args.evidence,
    };
}
export function legacyCheckpointAssumptionFailureResult(args) {
    const ts = Math.floor(args.now ?? Date.now());
    return validatorResultForEvidence({
        validatorId: "checkpoint_assumptions",
        kind: "repairable",
        passed: false,
        status: "fail",
        message: args.message,
        structuredFeedback: {
            phase: DEFAULT_PHASE,
            runRef: args.runRef,
            retryable: true,
            suggestedAction: "request_input",
            highImpactAssumptionIds: args.highImpactIds ?? [],
        },
        repairAttempts: [],
        invokedAt: ts,
        completedAt: ts,
        policyRuleIds: [],
    });
}
export async function evaluateValidateCheckpointRuntime(input) {
    const now = input.now ?? Date.now;
    const plannedAt = now();
    const baseEvidence = {
        ...(input.baseEvidence ?? {}),
        runRef: input.runRef,
        ...(input.runStatePath ? { runStatePath: input.runStatePath } : {}),
    };
    const jobEvidence = isRecord(input.job?.evidence) ? input.job.evidence : {};
    const mergedSeedEvidence = { ...jobEvidence, ...baseEvidence };
    const plan = validatorPlanFromEvidence(mergedSeedEvidence, plannedAt);
    const existingResults = existingValidatorResultsFromEvidence(mergedSeedEvidence);
    const jobKind = input.jobKind ?? stringField(input.job, "kind") ?? "validate_checkpoints";
    const sessionId = input.sessionId ?? stringField(input.job, "sessionId");
    const runId = input.runId ?? stringField(input.job, "runId");
    const existingHardStops = getHardStops(existingResults);
    const results = existingHardStops.length > 0
        ? existingResults
        : await evaluateDefaultValidators({
            repoRoot: input.repoRoot,
            jobKind,
            ...(sessionId ? { sessionId } : {}),
            ...(runId ? { runId } : {}),
            runRef: input.runRef,
            plan,
            existingResults,
            now,
        });
    const evidence = {
        ...baseEvidence,
        validatorPlan: plan.map((entry) => ({
            validatorId: entry.validatorId,
            kind: entry.kind,
            required: entry.required ?? true,
            blocking: entry.blocking ?? true,
            plannedAt: entry.plannedAt ?? plannedAt,
            ...(entry.sourceLayer ? { sourceLayer: entry.sourceLayer } : {}),
            ...(entry.sourceProfileId ? { sourceProfileId: entry.sourceProfileId } : {}),
            ...(entry.policyRuleIds && entry.policyRuleIds.length > 0 ? { policyRuleIds: entry.policyRuleIds } : {}),
        })),
        validatorResults: results.map(validatorResultForEvidence),
    };
    const hardStops = getHardStops(results);
    if (hardStops.length > 0) {
        // LUC-1207: hard-stop validator failures unconditionally block
        // run completion. The Hub-facing reason carries the canonical
        // evidenceKey(s) so reviewers can dereference the persisted
        // ValidatorFeedback in JobEvidence without re-parsing the summary.
        return hardStopDecision({
            runRef: input.runRef,
            failures: hardStops,
            evidence,
        });
    }
    const repairableFailures = getRepairableFailures(results);
    if (repairableFailures.length > 0) {
        const message = summarizeFailures(repairableFailures);
        return decisionForFeedback({
            outcome: "blocked",
            code: "validator_repairable_failure",
            retryable: true,
            recommendedDelayMs: DEFAULT_REPAIR_DELAY_MS,
            message,
            runRef: input.runRef,
            failures: repairableFailures,
            evidence,
        });
    }
    const blockingFailures = getBlockingFailures(results);
    if (blockingFailures.length > 0) {
        const message = summarizeFailures(blockingFailures);
        return decisionForFeedback({
            outcome: "blocked",
            code: "validator_blocking_failure",
            retryable: false,
            message,
            runRef: input.runRef,
            failures: blockingFailures,
            evidence,
        });
    }
    return decisionForFeedback({
        outcome: "done",
        code: "checkpoints_ok",
        retryable: false,
        message: "All validators passed.",
        runRef: input.runRef,
        failures: [],
        evidence,
    });
}
//# sourceMappingURL=validate-checkpoints-runtime.mjs.map
