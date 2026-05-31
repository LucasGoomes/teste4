/**
 * Unified claim-and-dispatch loop.
 *
 * Replaces the older split claim loops with a single, shared module.
 * Wires `isOperationAllowed` capability-state gating at the dispatch boundary.
 *
 * See LUC-9 for context.
 */
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildRuntimeValidatorPlan } from "../../ias-shared/dist/validators.mjs";
// ---------------------------------------------------------------------------
// Dynamic import of capability-states from the ias-shared dist.
// The local runtime and ias-shared are compiled under separate rootDirs, so
// static imports across them are not allowed by tsc. We follow the same
// dynamic-import pattern used in control-plane-worker-http.mts for
// redact-details.
// ---------------------------------------------------------------------------
const capabilityStatesModulePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../ias-shared/dist/capability-states.mjs");
const { isOperationAllowed: _isOperationAllowed } = await import(pathToFileURL(capabilityStatesModulePath).href);
// ---------------------------------------------------------------------------
// Dynamic import of job-taxonomy from the ias-shared dist.
// Same cross-rootDir pattern as capability-states above.
// ---------------------------------------------------------------------------
const jobTaxonomyModulePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../ias-shared/dist/job-taxonomy.mjs");
const { JOB_KIND_OPERATION_MAP: _JOB_KIND_OPERATION_MAP, } = await import(pathToFileURL(jobTaxonomyModulePath).href);
/** Strongly-typed wrapper around the dynamically imported function. */
function isOperationAllowed(state, operation) {
    return _isOperationAllowed(state, operation);
}
/**
 * Re-exported from ias-shared/job-taxonomy so existing consumers
 * (control-plane-worker-http, runner, tests) don't need to change imports.
 */
export const JOB_KIND_OPERATION_MAP = _JOB_KIND_OPERATION_MAP;
export const PRE_RUN_RECEIPT_EXEMPT_JOB_KINDS = new Set([
    "install_ias",
    "init_repo_context",
    "create_run",
    "context_architect",
    "provision_repo",
]);
const PRE_RUN_RECEIPT_RETRY_DELAY_MS = 30_000;
const CLAIM_DISPATCH_LOG_SOURCE = "apps/ias-agent-framework/src/ias-worker/claim-dispatch-loop";
// ---------------------------------------------------------------------------
// Helpers (re-exported for reuse)
// ---------------------------------------------------------------------------
export function normalizeClaimGeneration(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0)
        return null;
    return Math.floor(n);
}
export function withClaimGeneration(cp, claimGeneration, logPrefix, options = {}) {
    return withClaimGenerationForJob(cp, claimGeneration, undefined, logPrefix, options);
}
export function withClaimGenerationForJob(cp, claimGeneration, job, logPrefix, options = {}) {
    return {
        ...cp,
        heartbeatJob(payload = {}) {
            const p = payload && typeof payload === "object" ? payload : {};
            return cp.heartbeatJob({ ...p, claimGeneration });
        },
        completeJob(payload = {}) {
            const p = payload && typeof payload === "object" ? payload : {};
            const merged = finalizeGovernanceEvidenceEnvelope({ payload: { ...p, claimGeneration }, job });
            return completeJobWithRetry((pl) => cp.completeJob(pl), merged, logPrefix, options.completeJobMaxRetries);
        },
    };
}
const GOVERNED_COMPLETION_OUTCOMES = new Set(["done", "failed", "blocked", "canceled"]);
const EVIDENCE_RECEIPT_KINDS = new Set([
    "commit",
    "pull_request",
    "run_ref",
    "run_state",
    "validator_result",
    "decision_request",
    "policy_exception",
    "context_pack",
    "promotion",
    "artifact",
    "custom",
]);
const CONTEXT_RECEIPT_SOURCE_KINDS = new Set([
    "project_context_item",
    "project_knowledge_artifact",
    "text_extract",
    "integration_fetch",
    "run_context_pack",
]);
const CONTEXT_RECEIPT_STATES = new Set(["included", "omitted", "redacted", "truncated"]);
const RECEIPT_VALUE_MAX_LEN = 500;
const RECEIPT_LABEL_MAX_LEN = 120;
const RECEIPT_METADATA_VALUE_MAX_LEN = 200;
const UNSAFE_METADATA_KEY = /(?:api[_-]?key|auth|authorization|bearer|credential|jwt|oauth|password|secret|session|token)/i;
function completionOutcome(value) {
    const outcome = String(value ?? "").trim();
    return GOVERNED_COMPLETION_OUTCOMES.has(outcome) ? outcome : null;
}
function safeReceiptString(value, maxLen = RECEIPT_VALUE_MAX_LEN) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")
        return null;
    const out = String(value).trim();
    return out ? clip(out, maxLen) : null;
}
function safeReceiptMetadata(value) {
    const out = {};
    for (const [key, raw] of Object.entries(value)) {
        if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key))
            continue;
        if (UNSAFE_METADATA_KEY.test(key))
            continue;
        if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean" || raw === null) {
            out[key] = typeof raw === "string" ? clip(raw, RECEIPT_METADATA_VALUE_MAX_LEN) : raw;
        }
        else if (Array.isArray(raw)) {
            const values = raw
                .filter((item) => typeof item === "string" || typeof item === "number" || typeof item === "boolean" || item === null)
                .slice(0, 20)
                .map((item) => typeof item === "string" ? clip(item, RECEIPT_METADATA_VALUE_MAX_LEN) : item);
            if (values.length > 0)
                out[key] = values;
        }
    }
    return Object.keys(out).length > 0 ? out : undefined;
}
function safeReasonCode(payload) {
    const reason = asRecord(payload.outcomeReason);
    const raw = safeReceiptString(reason?.code, RECEIPT_LABEL_MAX_LEN);
    if (!raw)
        return undefined;
    return /^[A-Za-z0-9_.:-]{1,120}$/.test(raw) ? raw : undefined;
}
function normalizedEvidence(payload) {
    return asRecord(payload.evidence) ? { ...payload.evidence } : {};
}
function existingEnvelope(evidence) {
    const envelope = asRecord(evidence.evidenceEnvelope);
    return envelope && envelope.version === 2 ? { ...envelope } : {};
}
function receiptId(kind, value, label) {
    return `${kind}:${sha256Hex(stableJson({ value, label: label ?? null })).slice(0, 24)}`;
}
function addReceipt(args) {
    if (!args.value)
        return;
    const label = safeReceiptString(args.label, RECEIPT_LABEL_MAX_LEN);
    const refTable = safeReceiptString(args.refTable, RECEIPT_LABEL_MAX_LEN);
    const refId = safeReceiptString(args.refId, RECEIPT_VALUE_MAX_LEN);
    const url = safeReceiptString(args.url, RECEIPT_VALUE_MAX_LEN);
    const key = `${args.kind}\0${args.value}\0${label ?? ""}`;
    if (args.seen.has(key))
        return;
    args.seen.add(key);
    args.receipts.push({
        receiptId: receiptId(args.kind, args.value, label),
        kind: args.kind,
        value: args.value,
        ...(label ? { label } : {}),
        ...(refTable ? { refTable } : {}),
        ...(refId ? { refId } : {}),
        ...(url ? { url } : {}),
        createdAt: args.createdAt,
        ...(args.metadata ? { metadata: args.metadata } : {}),
    });
}
function finiteTimestamp(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.floor(n) : fallback;
}
function preserveReceipt(receipts, seen, receipt, finalizedAt) {
    const kind = safeReceiptString(receipt.kind, RECEIPT_LABEL_MAX_LEN);
    if (!kind || !EVIDENCE_RECEIPT_KINDS.has(kind))
        return;
    addReceipt({
        receipts,
        seen,
        kind,
        value: safeReceiptString(receipt.value),
        label: safeReceiptString(receipt.label, RECEIPT_LABEL_MAX_LEN),
        refTable: safeReceiptString(receipt.refTable, RECEIPT_LABEL_MAX_LEN),
        refId: safeReceiptString(receipt.refId),
        url: safeReceiptString(receipt.url),
        createdAt: finiteTimestamp(receipt.createdAt, finalizedAt),
        metadata: safeReceiptMetadata(asRecord(receipt.metadata) ?? {}),
    });
}
function promotedArtifactIds(evidence, envelope) {
    const ids = Array.isArray(evidence.promotedArtifactIds)
        ? evidence.promotedArtifactIds
        : Array.isArray(envelope.promotedArtifactIds)
            ? envelope.promotedArtifactIds
            : [];
    return Array.from(new Set(ids.map((id) => String(id ?? "").trim()).filter(Boolean))).slice(0, 50);
}
function contextReceipts(envelope) {
    const out = [];
    for (const raw of arrayOrEmpty(envelope.contextReceipts)) {
        const receipt = asRecord(raw);
        if (!receipt)
            continue;
        const sourceKind = safeReceiptString(receipt.sourceKind, RECEIPT_LABEL_MAX_LEN);
        const sourceId = safeReceiptString(receipt.sourceId);
        const state = safeReceiptString(receipt.state, RECEIPT_LABEL_MAX_LEN);
        if (!sourceKind || !CONTEXT_RECEIPT_SOURCE_KINDS.has(sourceKind) || !sourceId || !state || !CONTEXT_RECEIPT_STATES.has(state)) {
            continue;
        }
        const fetchedAt = Number(receipt.fetchedAt);
        const freshnessMs = Number(receipt.freshnessMs);
        out.push({
            sourceKind,
            sourceId,
            state,
            ...(safeReceiptString(receipt.contentHash) ? { contentHash: safeReceiptString(receipt.contentHash) } : {}),
            ...(Number.isFinite(fetchedAt) ? { fetchedAt: Math.floor(fetchedAt) } : {}),
            ...(Number.isFinite(freshnessMs) ? { freshnessMs: Math.floor(freshnessMs) } : {}),
            ...(safeReceiptString(receipt.reason) ? { reason: safeReceiptString(receipt.reason) } : {}),
            ...(safeReceiptMetadata(asRecord(receipt.metadata) ?? {}) ? { metadata: safeReceiptMetadata(asRecord(receipt.metadata) ?? {}) } : {}),
        });
        if (out.length >= 100)
            break;
    }
    return out;
}
function runBoundId(payload, job) {
    return normalizeConvexId(payload.runId) ?? normalizeConvexId(job?.runId);
}
function runRefReceiptValue(evidence, runId) {
    return safeReceiptString(evidence.runRef) ?? runId;
}
export function finalizeGovernanceEvidenceEnvelope(args) {
    const outcome = completionOutcome(args.payload.outcome);
    const runId = runBoundId(args.payload, args.job);
    const jobKind = String(args.job?.kind ?? args.payload.jobKind ?? "").trim();
    if (!outcome || !runId || PRE_RUN_RECEIPT_EXEMPT_JOB_KINDS.has(jobKind))
        return args.payload;
    const finalizedAt = Math.floor((args.now ?? Date.now)());
    const evidence = normalizedEvidence(args.payload);
    const envelope = existingEnvelope(evidence);
    const receipts = [];
    const seen = new Set();
    for (const receipt of arrayOrEmpty(envelope.receipts).slice(0, 100)) {
        const record = asRecord(receipt);
        if (record)
            preserveReceipt(receipts, seen, record, finalizedAt);
    }
    const runRef = runRefReceiptValue(evidence, runId);
    addReceipt({ receipts, seen, kind: "run_ref", value: runRef, refTable: "runs", refId: runId, createdAt: finalizedAt });
    addReceipt({ receipts, seen, kind: "run_state", value: safeReceiptString(evidence.runStatePath), createdAt: finalizedAt });
    addReceipt({ receipts, seen, kind: "context_pack", value: safeReceiptString(evidence.contextPackVersionId), createdAt: finalizedAt });
    addReceipt({ receipts, seen, kind: "commit", value: safeReceiptString(evidence.commitSha), createdAt: finalizedAt });
    addReceipt({ receipts, seen, kind: "pull_request", value: safeReceiptString(evidence.prUrl), url: safeReceiptString(evidence.prUrl), createdAt: finalizedAt });
    for (const result of arrayOrEmpty(evidence.validatorResults).slice(0, 50)) {
        const record = asRecord(result);
        if (!record)
            continue;
        const validatorId = safeReceiptString(record.validatorId, RECEIPT_LABEL_MAX_LEN);
        const status = safeReceiptString(record.status, 40);
        if (!validatorId || !status)
            continue;
        addReceipt({
            receipts,
            seen,
            kind: "validator_result",
            value: `${validatorId}:${status}`,
            label: validatorId,
            createdAt: Number.isFinite(Number(record.completedAt)) ? Math.floor(Number(record.completedAt)) : finalizedAt,
            metadata: safeReceiptMetadata({
                status,
                kind: safeReceiptString(record.kind, 40),
                policyRuleIds: Array.isArray(record.policyRuleIds) ? record.policyRuleIds : [],
            }),
        });
    }
    return {
        ...args.payload,
        runId,
        evidence: {
            ...evidence,
            evidenceEnvelope: {
                version: 2,
                outcome,
                ...(safeReasonCode(args.payload) ? { reasonCode: safeReasonCode(args.payload) } : {}),
                receipts,
                promotedArtifactIds: promotedArtifactIds(evidence, envelope),
                contextReceipts: contextReceipts(envelope),
                finalizedAt,
            },
        },
    };
}
// ---------------------------------------------------------------------------
// Transient error detection + retry for completeJob
// ---------------------------------------------------------------------------
/**
 * Determine whether an error from the control-plane HTTP layer is transient
 * (network error, timeout, HTTP 5xx, HTTP 429) vs. a permanent client error
 * (4xx other than 429, like CLAIM_GENERATION_MISMATCH / JOB_RUN_MISMATCH).
 *
 * Exported so tests can verify classification without coupling to internals.
 */
export function isTransientControlPlaneError(err) {
    if (!err || typeof err !== "object")
        return false;
    const status = err.status;
    const code = String(err.code ?? "").trim();
    // Network-level failures (status 0, code NETWORK_ERROR / TIMEOUT from postJson)
    if (status === 0)
        return true;
    // HTTP 5xx — server-side transient
    if (typeof status === "number" && status >= 500 && status < 600)
        return true;
    // HTTP 429 — rate limited, retry after backoff
    if (status === 429)
        return true;
    // Node.js low-level network errors (fetch failures that don't produce an HTTP status)
    if (code === "ECONNRESET" || code === "ECONNREFUSED" || code === "ETIMEDOUT" || code === "EPIPE" || code === "EAI_AGAIN") {
        return true;
    }
    return false;
}
const SAFE_ERROR_NAMES = new Set([
    "AggregateError",
    "Error",
    "EvalError",
    "RangeError",
    "ReferenceError",
    "SyntaxError",
    "TypeError",
    "URIError",
]);
function safeErrorName(error) {
    if (!(error instanceof Error))
        return typeof error;
    const name = String(error.name ?? "").trim();
    return SAFE_ERROR_NAMES.has(name) ? name : "Error";
}
function failureDiagnostics(error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
        errorName: safeErrorName(error),
        messageLength: message.length,
        claimGenerationMismatch: isClaimGenerationMismatch(error),
    };
}
function jobKindDiagnostics(jobKind) {
    const text = String(jobKind ?? "");
    return {
        hasJobKind: text.trim().length > 0,
        jobKindLength: text.length,
    };
}
function logClaimDispatchFailure(level, event, details) {
    if (level === "warn") {
        console.warn({
            ts: new Date().toISOString(),
            level,
            event,
            source: CLAIM_DISPATCH_LOG_SOURCE,
            ...details,
        });
        return;
    }
    console.error({
        ts: new Date().toISOString(),
        level,
        event,
        source: CLAIM_DISPATCH_LOG_SOURCE,
        ...details,
    });
}
const COMPLETE_JOB_MAX_RETRIES = 3;
const COMPLETE_JOB_BASE_DELAY_MS = 1_000;
/**
 * Retry `completeJob` on transient failures with exponential backoff (1s, 3s, 9s).
 * Permanent errors (4xx like CLAIM_GENERATION_MISMATCH) are re-thrown immediately.
 */
async function completeJobWithRetry(fn, payload, logPrefix, maxRetries = COMPLETE_JOB_MAX_RETRIES) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
            return await fn(payload);
        }
        catch (err) {
            const transient = isTransientControlPlaneError(err);
            if (!transient || attempt === maxRetries)
                throw err;
            const delay = Math.pow(3, attempt) * COMPLETE_JOB_BASE_DELAY_MS; // 1s, 3s, 9s
            logClaimDispatchFailure("warn", "claim_dispatch.complete_job_retry_failed", {
                logPrefix: logPrefix ?? "[loop]",
                attempt: attempt + 1,
                maxAttempts: maxRetries + 1,
                retryDelayMs: delay,
                outcome: typeof payload.outcome === "string" ? payload.outcome : "unknown",
                hasJobId: typeof payload.jobId === "string" && payload.jobId.length > 0,
                ...failureDiagnostics(err),
            });
            await sleep(delay);
        }
    }
}
function clip(s, maxLen) {
    const t = String(s ?? "");
    if (t.length <= maxLen)
        return t;
    return t.slice(0, Math.max(0, maxLen - 1)) + "\u2026";
}
function normalizeConvexId(value) {
    const s = String(value ?? "").trim();
    if (!s)
        return null;
    const m = s.match(/^[a-zA-Z_][a-zA-Z0-9_]*\/(?<id>.+)$/);
    return (m?.groups?.id ? String(m.groups.id) : s).trim();
}
function asRecord(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function arrayOrEmpty(value) {
    return Array.isArray(value) ? value : [];
}
function optionalString(value) {
    const out = String(value ?? "").trim();
    return out ? out : undefined;
}
function safeControlPlaneStatus(error) {
    const status = error?.status;
    return typeof status === "number" && Number.isFinite(status) ? Math.floor(status) : undefined;
}
function safeControlPlaneErrorCode(error) {
    const raw = optionalString(error?.code);
    if (raw && /^[A-Z][A-Z0-9_]{1,63}$/.test(raw))
        return raw;
    const status = safeControlPlaneStatus(error);
    if (status !== undefined && status >= 100 && status <= 599)
        return `HTTP_${status}`;
    return undefined;
}
function buildRunStartValidatorPlan(policy, plannedAt) {
    return buildRuntimeValidatorPlan({
        effectivePolicySnapshot: asRecord(policy) ?? undefined,
        plannedAt,
    });
}
function writebackReceiptConfirmed(value) {
    const rec = asRecord(value);
    return Boolean(rec && rec.ok === true);
}
function missingRunStartReceiptConfirmations(writeback) {
    const requiredReceipts = [
        ["effectivePolicy", writeback.effectivePolicy],
        ["contextPack", writeback.contextPack],
        ["validatorPlan", writeback.validatorPlan],
    ];
    return requiredReceipts
        .filter(([, value]) => !writebackReceiptConfirmed(value))
        .map(([receiptName]) => receiptName);
}
function hasRunStartReceipts(job) {
    const evidence = asRecord(job.evidence);
    if (!evidence)
        return false;
    return Boolean(asRecord(evidence.effectivePolicySnapshot) &&
        typeof evidence.contextPackVersionId === "string" &&
        evidence.contextPackVersionId.trim() &&
        Array.isArray(evidence.validatorPlan));
}
function stableJson(value) {
    if (value === null || typeof value !== "object")
        return JSON.stringify(value);
    if (Array.isArray(value))
        return `[${value.map((item) => stableJson(item)).join(",")}]`;
    const rec = value;
    return `{${Object.keys(rec).sort().map((key) => `${JSON.stringify(key)}:${stableJson(rec[key])}`).join(",")}}`;
}
function sha256Hex(value) {
    return crypto.createHash("sha256").update(value).digest("hex");
}
function sourceIdFromContext(context) {
    const rec = asRecord(context);
    if (!rec)
        return null;
    for (const key of ["contextItemId", "knowledgeArtifactId", "sourceId", "id"]) {
        const value = typeof rec[key] === "string" ? String(rec[key]).trim() : "";
        if (value)
            return value;
    }
    return null;
}
function isTruncatedContext(context) {
    const rec = asRecord(context);
    if (!rec)
        return false;
    if (rec.truncated === true)
        return true;
    const truncated = asRecord(rec.truncated);
    return truncated ? Object.values(truncated).some(Boolean) : false;
}
function contextSourceIds(value) {
    return arrayOrEmpty(value)
        .map(sourceIdFromContext)
        .filter((sourceId) => Boolean(sourceId));
}
function omittedSourceIdsFromPack(pack) {
    const omitted = asRecord(pack.omitted);
    const raw = omitted?.sourceIds;
    return Array.isArray(raw) ? raw.map((id) => String(id ?? "").trim()).filter(Boolean) : [];
}
function buildContextPackSummary(packValue) {
    const pack = asRecord(packValue) ?? {};
    const contexts = arrayOrEmpty(pack.contexts);
    const includedSourceIds = contextSourceIds(contexts);
    const omittedSourceIds = omittedSourceIdsFromPack(pack);
    const truncatedSourceIds = contexts
        .filter(isTruncatedContext)
        .map(sourceIdFromContext)
        .filter((sourceId) => Boolean(sourceId));
    const redactedSourceIds = [];
    const liveResolvedSourceIds = [];
    const sourceIds = Array.from(new Set([...includedSourceIds, ...omittedSourceIds, ...truncatedSourceIds]));
    const omitted = asRecord(pack.omitted);
    const omittedCountRaw = Number(omitted?.contexts ?? omittedSourceIds.length);
    return {
        includedCount: contexts.length,
        omittedCount: Number.isFinite(omittedCountRaw) && omittedCountRaw >= 0 ? Math.floor(omittedCountRaw) : omittedSourceIds.length,
        redactedCount: redactedSourceIds.length,
        truncatedCount: truncatedSourceIds.length,
        liveResolvedCount: liveResolvedSourceIds.length,
        sourceIds,
        includedSourceIds,
        omittedSourceIds,
        redactedSourceIds,
        truncatedSourceIds,
        liveResolvedSourceIds,
    };
}
function buildEffectivePolicySnapshot(args) {
    const policy = asRecord(args.policy) ?? {};
    const snapshotBasis = {
        workspaceId: args.workspaceId,
        repoId: args.repoId,
        policy,
    };
    return {
        version: 1,
        snapshotId: `policy:${sha256Hex(stableJson(snapshotBasis))}`,
        resolvedAt: args.resolvedAt,
        scopeKind: "repo",
        scopeId: args.repoId,
        workspaceId: args.workspaceId,
        layers: arrayOrEmpty(policy.layers),
        rules: arrayOrEmpty(policy.rules),
        validatorBaselines: arrayOrEmpty(policy.validatorBaselines),
        activeExceptions: arrayOrEmpty(policy.activeExceptions),
        conflicts: arrayOrEmpty(policy.conflicts),
        pendingExceptions: arrayOrEmpty(policy.pendingExceptions),
        missingLayers: arrayOrEmpty(policy.missingLayers),
    };
}
export async function runStart(args) {
    const runId = normalizeConvexId(args.job.runId);
    const repoId = normalizeConvexId(args.job.repoId);
    if (!runId || !repoId)
        return { recorded: false, reason: "missing_run_or_repo" };
    const cp = args.session.cp;
    const missingMethods = [
        !cp.getEffectivePolicy ? "getEffectivePolicy" : null,
        !cp.buildRunContextPackV1 ? "buildRunContextPackV1" : null,
        !cp.recordRunStart ? "recordRunStart" : null,
    ].filter((method) => Boolean(method));
    if (missingMethods.length > 0) {
        return preRunReceiptFailure({
            reason: "control_plane_method_unavailable",
            code: "pre_run_governance_receipts_missing_methods",
            retryable: false,
            summary: "Control plane is missing required run-start governance receipt methods.",
            details: { missingMethods, runId, repoId, jobKind: String(args.job.kind ?? "") },
        });
    }
    try {
        const resolvedAt = (args.now ?? Date.now)();
        const policyResponse = await cp.getEffectivePolicy({ workspaceId: args.session.workspaceId, repoId });
        const policyEnvelope = asRecord(policyResponse);
        const policy = policyEnvelope && "policy" in policyEnvelope ? policyEnvelope.policy : policyResponse;
        const effectivePolicySnapshot = buildEffectivePolicySnapshot({
            workspaceId: args.session.workspaceId,
            repoId,
            policy,
            resolvedAt,
        });
        const validatorPlan = buildRunStartValidatorPlan(policy, resolvedAt);
        const contextResponse = await cp.buildRunContextPackV1({ workspaceId: args.session.workspaceId, runId });
        const contextEnvelope = asRecord(contextResponse);
        const contextPack = contextEnvelope && "contextPack" in contextEnvelope ? contextEnvelope.contextPack : contextResponse;
        const contextPackVersionId = `context-pack:${sha256Hex(stableJson(contextPack))}`;
        const contextPackSummary = buildContextPackSummary(contextPack);
        const writeback = await cp.recordRunStart({
            workspaceId: args.session.workspaceId,
            runId,
            effectivePolicySnapshot,
            contextPackVersionId,
            contextPackSummary,
            validatorPlan,
        });
        const writebackRecord = asRecord(writeback);
        if (!writebackRecord || writebackRecord.ok !== true) {
            return preRunReceiptFailure({
                reason: "invalid_response",
                code: "pre_run_governance_receipts_invalid_response",
                retryable: false,
                summary: "Control plane did not confirm pre-run governance receipt writeback.",
                details: { runId, repoId, jobKind: String(args.job.kind ?? "") },
            });
        }
        const missingReceiptConfirmations = missingRunStartReceiptConfirmations(writebackRecord);
        if (missingReceiptConfirmations.length > 0) {
            return preRunReceiptFailure({
                reason: "invalid_response",
                code: "pre_run_governance_receipts_invalid_response",
                retryable: false,
                summary: "Control plane did not confirm all pre-run governance receipt writebacks.",
                details: { runId, repoId, jobKind: String(args.job.kind ?? ""), missingReceiptConfirmations },
            });
        }
        return { recorded: true, runId, contextPackVersionId };
    }
    catch (error) {
        const retryable = isTransientControlPlaneError(error);
        const status = safeControlPlaneStatus(error);
        const errorCode = safeControlPlaneErrorCode(error);
        if (status === 400 && errorCode === "RUN_START_EVIDENCE_MISMATCH") {
            return { recorded: true, runId, contextPackVersionId: "existing" };
        }
        return preRunReceiptFailure({
            reason: retryable ? "write_failed" : "invalid_response",
            code: retryable
                ? "pre_run_governance_receipts_write_failed"
                : "pre_run_governance_receipts_invalid_response",
            retryable,
            summary: retryable
                ? "Control plane could not persist pre-run governance receipts."
                : "Control plane rejected or returned invalid pre-run governance receipts.",
            recommendedDelayMs: retryable ? PRE_RUN_RECEIPT_RETRY_DELAY_MS : undefined,
            details: {
                runId,
                repoId,
                jobKind: String(args.job.kind ?? ""),
                ...(status === undefined ? {} : { status }),
                ...(errorCode ? { errorCode } : {}),
            },
        });
    }
}
function preRunReceiptFailure(args) {
    return {
        recorded: false,
        reason: args.reason,
        code: args.code,
        retryable: args.retryable,
        summary: args.summary,
        details: args.details,
        ...(args.recommendedDelayMs === undefined ? {} : { recommendedDelayMs: args.recommendedDelayMs }),
    };
}
function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}
function outcomeReasonV1(payload) {
    const out = {
        version: 1,
        category: payload.category,
        code: clip(String(payload.code ?? "").trim(), 64),
        retryable: Boolean(payload.retryable),
    };
    if (payload.recommendedDelayMs !== undefined) {
        const delay = Number(payload.recommendedDelayMs);
        if (Number.isFinite(delay) && delay >= 0)
            out.recommendedDelayMs = Math.floor(delay);
    }
    if (payload.summary !== undefined) {
        out.summary = payload.summary === null ? null : clip(String(payload.summary), 400);
    }
    if (payload.details !== undefined && payload.details && typeof payload.details === "object") {
        out.details = payload.details;
    }
    return out;
}
function isClaimGenerationMismatch(error) {
    const code = String(error?.code ?? "").trim();
    return code === "CLAIM_GENERATION_MISMATCH" || code === "LEASE_MISMATCH";
}
function startJobHeartbeat({ cp, workspaceId, workerId, jobId, leaseMs, intervalMs, message, logPrefix }) {
    let stopped = false;
    let consecutiveHeartbeatFailures = 0;
    const send = async (msg) => {
        if (stopped)
            return;
        try {
            await cp.heartbeatJob({ workspaceId, jobId, workerId, leaseMs, message: msg });
            consecutiveHeartbeatFailures = 0;
        }
        catch (err) {
            consecutiveHeartbeatFailures++;
            logClaimDispatchFailure("warn", "claim_dispatch.heartbeat_failed", {
                logPrefix: logPrefix ?? "[loop]",
                hasJobId: jobId.length > 0,
                jobIdLength: jobId.length,
                attempt: consecutiveHeartbeatFailures,
                leaseMs,
                intervalMs,
                ...failureDiagnostics(err),
            });
            if (isClaimGenerationMismatch(err)) {
                logClaimDispatchFailure("error", "claim_dispatch.lease_lost", {
                    logPrefix: logPrefix ?? "[loop]",
                    hasJobId: jobId.length > 0,
                    jobIdLength: jobId.length,
                    ...failureDiagnostics(err),
                });
                stopped = true;
            }
        }
    };
    void send(message); // Immediate first heartbeat (matches worker behavior).
    const timer = setInterval(() => void send(message), intervalMs);
    timer.unref?.();
    return () => {
        stopped = true;
        clearInterval(timer);
    };
}
// ---------------------------------------------------------------------------
// Core loop
// ---------------------------------------------------------------------------
export async function runClaimDispatchLoop(options) {
    const { session, handlers, intervalMs = 1500, leaseMs = 60_000, maxMessageLen = 500, once = false, stopWhenIdle = false, shouldContinue = () => true, shouldClaim = () => true, resolveCapabilityState, resolveMissingRepoRoot, logPrefix = "[loop]", sleepFn = sleep, } = options;
    // Held by reference — mutations to the same object (e.g. the worker mutating
    // resolved.repoRootByRepoId on its heartbeat timer) are visible between iterations.
    // Reassigning options.cfg/resolved to a new object will NOT propagate.
    const cfg = options.cfg;
    const resolved = options.resolved;
    let lastIdleLogAt = Date.now();
    const idleLogEveryMs = 15_000;
    // LUC-62: Track skip counts per repo to apply exponential backoff when the
    // agent keeps claiming jobs for repos whose local path isn't available yet.
    const recentSkipsByRepoId = new Map();
    const SKIP_BACKOFF_BASE_MS = 2_000;
    const SKIP_BACKOFF_MAX_MS = 30_000;
    const workerHeartbeatIntervalMs = Number(cfg?.polling?.workerHeartbeatIntervalMs ?? 15_000);
    // LUC-2056: After this many consecutive no_local_path skips for the same
    // repo, escalate to a terminal blocked outcome so the head of the queue
    // can move on instead of being permanently jammed.
    const MAX_NO_LOCAL_PATH_SKIPS = 5;
    // Decay only after the configured heartbeat window has had enough time to
    // accumulate the full skip budget. Long-heartbeat agents otherwise reset
    // between every retry and never reach terminal escalation.
    const SKIP_DECAY_MS = Math.max(120_000, workerHeartbeatIntervalMs * (MAX_NO_LOCAL_PATH_SKIPS + 1));
    const runStartsRecordedByRunId = new Set();
    while (true) {
        const now = Date.now();
        if (!shouldContinue())
            return;
        // -----------------------------------------------------------------------
        // 1. Claim
        // -----------------------------------------------------------------------
        if (!shouldClaim()) {
            if (once || stopWhenIdle)
                return;
            await sleepFn(intervalMs);
            continue;
        }
        let claim;
        try {
            claim = await session.cp.claimNextJob({
                workspaceId: session.workspaceId,
                workerId: session.workerId,
                leaseMs,
            });
        }
        catch (error) {
            logClaimDispatchFailure("error", "claim_dispatch.claim_next_failed", {
                logPrefix,
                ...failureDiagnostics(error),
            });
            await sleepFn(intervalMs);
            continue;
        }
        if (!claim?.jobId || !claim?.job) {
            if (!shouldContinue())
                return;
            if (once || stopWhenIdle) {
                if (once)
                    console.log(`${logPrefix} no jobs available (once=true); exiting`);
                return;
            }
            if (now - lastIdleLogAt >= idleLogEveryMs) {
                console.log(`${logPrefix} idle: no jobs available`);
                lastIdleLogAt = now;
            }
            await sleepFn(intervalMs);
            continue;
        }
        // -----------------------------------------------------------------------
        // 2. Normalize claim
        // -----------------------------------------------------------------------
        const job = claim.job;
        const jobId = normalizeConvexId(claim.jobId) ?? String(claim.jobId);
        const claimGenerationRaw = "claimGeneration" in claim ? claim.claimGeneration : undefined;
        const claimGeneration = normalizeClaimGeneration(claimGenerationRaw);
        if (claimGeneration === null) {
            throw new Error(`claimNextJob missing claimGeneration for claimed job ${jobId}`);
        }
        const jobCp = withClaimGenerationForJob(session.cp, claimGeneration, job, logPrefix);
        if (!shouldContinue()) {
            const shutdownJobCp = withClaimGeneration(session.cp, claimGeneration, logPrefix, { completeJobMaxRetries: 0 });
            try {
                await shutdownJobCp.completeJob({
                    workspaceId: session.workspaceId,
                    jobId,
                    workerId: session.workerId,
                    outcome: "skipped",
                    skipReason: "runtime_shutdown",
                    outcomeReason: outcomeReasonV1({
                        category: "skipped",
                        code: "runtime_shutdown",
                        retryable: true,
                        summary: "Runtime shutdown requested after job claim",
                        recommendedDelayMs: Math.max(1_000, Math.min(leaseMs, workerHeartbeatIntervalMs)),
                    }),
                    message: clip("runtime shutdown requested after job claim; requeueing job", maxMessageLen),
                });
            }
            catch (skipErr) {
                if (!isClaimGenerationMismatch(skipErr)) {
                    logClaimDispatchFailure("warn", "claim_dispatch.shutdown_skip_failed", {
                        logPrefix,
                        hasJobId: jobId.length > 0,
                        jobIdLength: jobId.length,
                        ...failureDiagnostics(skipErr),
                    });
                }
            }
            return;
        }
        console.log(`${logPrefix} claimed job: ${jobId} kind=${job.kind} repoId=${job.repoId ?? "(none)"} claimGeneration=${claimGeneration}`);
        // -----------------------------------------------------------------------
        // 3. Resolve handler
        // -----------------------------------------------------------------------
        const handler = handlers.get(job.kind);
        if (!handler) {
            await jobCp.completeJob({
                workspaceId: session.workspaceId,
                jobId,
                workerId: session.workerId,
                outcome: "blocked",
                outcomeReason: outcomeReasonV1({
                    category: "blocked",
                    code: "unsupported_job_kind",
                    retryable: false,
                    summary: "Job kind not supported by this runtime",
                    details: { jobKind: String(job.kind ?? "") },
                }),
                message: clip(`unsupported job kind: ${job.kind}`, maxMessageLen),
            });
            console.log(`${logPrefix} completed job: ${jobId} (blocked: unsupported kind)`);
            if (once)
                return;
            continue;
        }
        // -----------------------------------------------------------------------
        // 4. Resolve repo root
        // -----------------------------------------------------------------------
        const repoIdNorm = normalizeConvexId(job.repoId) ?? String(job.repoId ?? "");
        let repoRoot = repoIdNorm ? (resolved.repoRootByRepoId.get(repoIdNorm) ?? null) : null;
        if (repoIdNorm && !repoRoot && job.kind !== "provision_repo" && resolveMissingRepoRoot) {
            let stopMissingRepoRootHeartbeat = null;
            try {
                stopMissingRepoRootHeartbeat = startJobHeartbeat({
                    cp: jobCp,
                    workspaceId: session.workspaceId,
                    workerId: session.workerId,
                    jobId,
                    leaseMs,
                    intervalMs: Math.max(10_000, Math.min(30_000, Math.floor(leaseMs / 2))),
                    message: `${logPrefix} resolving missing repo checkout`,
                    logPrefix,
                });
                const resolvedRoot = await resolveMissingRepoRoot({
                    claim: { jobId, job, claimGeneration },
                    job,
                    jobId,
                    claimGeneration,
                    jobCp,
                    session,
                    repoId: repoIdNorm,
                    resolved,
                    cfg,
                    maxMessageLen,
                    logPrefix,
                });
                if (resolvedRoot)
                    repoRoot = resolvedRoot;
            }
            catch (error) {
                logClaimDispatchFailure("warn", "claim_dispatch.missing_repo_root_resolution_failed", {
                    logPrefix,
                    hasJobId: jobId.length > 0,
                    jobIdLength: jobId.length,
                    ...jobKindDiagnostics(job.kind),
                    hasRepoId: repoIdNorm.length > 0,
                    repoIdLength: repoIdNorm.length,
                    ...failureDiagnostics(error),
                });
            }
            finally {
                stopMissingRepoRootHeartbeat?.();
            }
        }
        if (repoIdNorm && repoRoot) {
            recentSkipsByRepoId.delete(repoIdNorm);
        }
        // provision_repo creates the local path — it must not be skipped for missing mapping
        if (repoIdNorm && !repoRoot && job.kind !== "provision_repo") {
            // LUC-62: Track skip count for this repo and apply exponential backoff
            // to prevent the skip → re-claim → skip loop from exhausting max attempts.
            const prev = recentSkipsByRepoId.get(repoIdNorm);
            const previousSkipCount = (prev && (now - prev.lastAt < SKIP_DECAY_MS)) ? prev.count : 0;
            const skipCount = previousSkipCount + 1;
            // LUC-2056: After MAX_NO_LOCAL_PATH_SKIPS, escalate to a terminal blocked
            // outcome so the queue can move past the unmappable job. Reset the counter
            // only after the control plane records the block so failed completions keep
            // their exhausted skip budget.
            if (previousSkipCount >= MAX_NO_LOCAL_PATH_SKIPS) {
                let blockedRecorded = false;
                try {
                    await jobCp.completeJob({
                        workspaceId: session.workspaceId,
                        jobId,
                        workerId: session.workerId,
                        outcome: "blocked",
                        outcomeReason: outcomeReasonV1({
                            category: "blocked",
                            code: "repo_unmappable_after_max_skips",
                            retryable: false,
                            summary: `repo ${repoIdNorm} unmappable after ${MAX_NO_LOCAL_PATH_SKIPS} skips`,
                            details: {
                                repoId: repoIdNorm,
                                skipCount,
                                jobKind: String(job.kind ?? ""),
                            },
                        }),
                        message: clip(`repo ${repoIdNorm} has no local path after ${MAX_NO_LOCAL_PATH_SKIPS} skip attempts — open the checkout, run 'ias repo link .', then re-enqueue this job from the Hub`, maxMessageLen),
                    });
                    recentSkipsByRepoId.delete(repoIdNorm);
                    blockedRecorded = true;
                }
                catch (blockErr) {
                    if (!isClaimGenerationMismatch(blockErr)) {
                        logClaimDispatchFailure("warn", "claim_dispatch.blocked_complete_failed", {
                            logPrefix,
                            hasJobId: jobId.length > 0,
                            jobIdLength: jobId.length,
                            hasRepoId: repoIdNorm.length > 0,
                            repoIdLength: repoIdNorm.length,
                            skipCount,
                            ...failureDiagnostics(blockErr),
                        });
                    }
                }
                if (blockedRecorded) {
                    console.log(`${logPrefix} agent escalated job ${jobId} to blocked: repo ${repoIdNorm} unmappable after ${MAX_NO_LOCAL_PATH_SKIPS} skips. Operator must run 'ias repo link .' and re-enqueue from Hub.`);
                }
                if (once)
                    return;
                continue;
            }
            const computedBackoffMs = Math.min(SKIP_BACKOFF_MAX_MS, SKIP_BACKOFF_BASE_MS * Math.pow(2, skipCount - 1));
            const backoffMs = Math.max(computedBackoffMs, workerHeartbeatIntervalMs);
            // Explicitly complete the job with outcome "skipped" so the control plane
            // can re-queue it immediately rather than waiting for the lease to expire.
            try {
                await jobCp.completeJob({
                    workspaceId: session.workspaceId,
                    jobId,
                    workerId: session.workerId,
                    outcome: "skipped",
                    skipReason: "no_local_path",
                    outcomeReason: outcomeReasonV1({
                        category: "skipped",
                        code: "no_local_path",
                        retryable: true,
                        summary: `no local path for repo ${repoIdNorm}`,
                        recommendedDelayMs: backoffMs,
                    }),
                    message: clip(`no local path for repo ${repoIdNorm} — open the checkout and run 'ias repo link .'`, maxMessageLen),
                });
                recentSkipsByRepoId.set(repoIdNorm, { count: skipCount, lastAt: now });
            }
            catch (skipErr) {
                if (!isClaimGenerationMismatch(skipErr)) {
                    logClaimDispatchFailure("warn", "claim_dispatch.no_local_path_skip_failed", {
                        logPrefix,
                        hasJobId: jobId.length > 0,
                        jobIdLength: jobId.length,
                        hasRepoId: repoIdNorm.length > 0,
                        repoIdLength: repoIdNorm.length,
                        skipCount,
                        backoffMs,
                        ...failureDiagnostics(skipErr),
                    });
                }
            }
            console.log(`${logPrefix} agent skipped job ${jobId}: no local path for repo ${repoIdNorm} (skip #${skipCount}, backoff ${backoffMs}ms). Open the checkout and run 'ias repo link .'`);
            if (once)
                return;
            // Apply backoff before next claim to avoid rapid skip-retry cycles
            await sleepFn(backoffMs);
            continue;
        }
        // -----------------------------------------------------------------------
        // 5. Capability-state gate
        // -----------------------------------------------------------------------
        if (repoIdNorm) {
            const capState = resolveCapabilityState(repoIdNorm);
            // Infrastructure/setup operations must run regardless of capability state.
            // Gating them by state is logically circular: they create the state that the gate requires.
            // The Console validates prerequisites before enqueuing, so agent-side gating is redundant.
            const isSetupJob = PRE_RUN_RECEIPT_EXEMPT_JOB_KINDS.has(String(job.kind ?? ""));
            if (capState !== null) {
                const allowed = isSetupJob || isOperationAllowed(capState, handler.requiredOperation);
                if (!allowed) {
                    await jobCp.completeJob({
                        workspaceId: session.workspaceId,
                        jobId,
                        workerId: session.workerId,
                        outcome: "blocked",
                        outcomeReason: outcomeReasonV1({
                            category: "blocked",
                            code: "capability_state_insufficient",
                            retryable: false,
                            summary: `Repo capability state "${capState}" does not allow operation "${handler.requiredOperation}"`,
                            details: {
                                repoId: repoIdNorm,
                                capabilityState: capState,
                                requiredOperation: handler.requiredOperation,
                                jobKind: String(job.kind ?? ""),
                            },
                        }),
                        message: clip(`capability state "${capState}" does not allow ${handler.requiredOperation} for job kind ${job.kind}`, maxMessageLen),
                    });
                    console.log(`${logPrefix} completed job: ${jobId} (blocked: capability state ${capState} insufficient for ${handler.requiredOperation})`);
                    if (once)
                        return;
                    continue;
                }
            }
            // capState === null means no state could be resolved. In that case,
            // allow the job to proceed — the handler may have its own validation.
        }
        // -----------------------------------------------------------------------
        // 6. Record run-start receipts, start heartbeat, dispatch, stop heartbeat
        // -----------------------------------------------------------------------
        let stopHeartbeat = null;
        try {
            stopHeartbeat = startJobHeartbeat({
                cp: jobCp,
                workspaceId: session.workspaceId,
                workerId: session.workerId,
                jobId,
                leaseMs,
                intervalMs: Math.max(10_000, Math.min(30_000, Math.floor(leaseMs / 2))),
                message: `${logPrefix} preparing job`,
                logPrefix,
            });
            const runIdNorm = normalizeConvexId(job.runId);
            const isPreRunReceiptExempt = PRE_RUN_RECEIPT_EXEMPT_JOB_KINDS.has(String(job.kind ?? ""));
            if (runIdNorm && !isPreRunReceiptExempt && !runStartsRecordedByRunId.has(runIdNorm)) {
                if (hasRunStartReceipts(job)) {
                    runStartsRecordedByRunId.add(runIdNorm);
                }
                else {
                    const result = await runStart({ session, job });
                    if (result.recorded === true)
                        runStartsRecordedByRunId.add(runIdNorm);
                    else if ("code" in result) {
                        await jobCp.completeJob({
                            workspaceId: session.workspaceId,
                            jobId,
                            workerId: session.workerId,
                            outcome: "blocked",
                            outcomeReason: outcomeReasonV1({
                                category: "blocked",
                                code: result.code,
                                retryable: result.retryable,
                                summary: result.summary,
                                details: result.details,
                                ...(result.recommendedDelayMs === undefined ? {} : { recommendedDelayMs: result.recommendedDelayMs }),
                            }),
                            message: clip(result.summary, maxMessageLen),
                        });
                        console.log(`${logPrefix} blocked job: ${jobId} (${result.code})`);
                        if (once)
                            return;
                        continue;
                    }
                }
            }
            let handlerCompletionOutcome = null;
            const dispatchJobCp = {
                ...jobCp,
                async completeJob(payload = {}) {
                    await jobCp.completeJob(payload);
                    handlerCompletionOutcome = payload.outcome;
                },
            };
            const context = {
                claim: { jobId, job, claimGeneration },
                job,
                jobId,
                claimGeneration,
                jobCp: dispatchJobCp,
                session,
                repoRoot,
                resolved,
                cfg,
            };
            await handler.handle(context);
            if (repoIdNorm && String(job.kind ?? "") === "provision_repo" && completionOutcome(handlerCompletionOutcome) === "done") {
                recentSkipsByRepoId.delete(repoIdNorm);
            }
        }
        catch (error) {
            const message = clip(error instanceof Error ? error.message : String(error), maxMessageLen);
            logClaimDispatchFailure("error", "claim_dispatch.job_failed", {
                logPrefix,
                hasJobId: jobId.length > 0,
                jobIdLength: jobId.length,
                ...jobKindDiagnostics(job.kind),
                hasRepoId: Boolean(job.repoId),
                hasRunId: Boolean(job.runId),
                ...failureDiagnostics(error),
            });
            try {
                await jobCp.completeJob({
                    workspaceId: session.workspaceId,
                    jobId,
                    workerId: session.workerId,
                    outcome: "failed",
                    outcomeReason: outcomeReasonV1({
                        category: "failed",
                        code: "dispatch_job_error",
                        retryable: true,
                        summary: "Unhandled job error in dispatch loop",
                        details: { summary: message },
                    }),
                    message,
                });
            }
            catch (completeError) {
                // Lease mismatch means the job was already reclaimed — safe to ignore.
                // All other errors should surface so they don't silently disappear.
                if (!isClaimGenerationMismatch(completeError)) {
                    logClaimDispatchFailure("error", "claim_dispatch.error_recovery_complete_failed", {
                        logPrefix,
                        hasJobId: jobId.length > 0,
                        jobIdLength: jobId.length,
                        ...jobKindDiagnostics(job.kind),
                        ...failureDiagnostics(completeError),
                    });
                }
            }
        }
        finally {
            stopHeartbeat?.();
        }
        if (once)
            return;
    }
}
// ---------------------------------------------------------------------------
// Capability state resolution helper
// ---------------------------------------------------------------------------
/**
 * Resolve a repo's capability state from config mappings.
 * Priority: config mapping override > "attached" (safe default).
 *
 * When no explicit mapping exists (globally-mapped repos), returns null
 * to skip the capability gate entirely. The Console validates prerequisites
 * before enqueuing jobs, so the agent-side gate is a redundant safety net
 * that should only apply when explicitly configured.
 */
export function resolveCapabilityStateForRepo(repoId, resolved) {
    const mapping = resolved.mappingByRepoId?.get?.(repoId) ?? null;
    if (mapping?.capabilityState) {
        const override = String(mapping.capabilityState);
        if (override === "discovered" || override === "attached" || override === "managed") {
            return override;
        }
    }
    // No explicit mapping — return null to skip the gate.
    // The Console already validates readiness before enqueuing.
    return null;
}
//# sourceMappingURL=claim-dispatch-loop.mjs.map
