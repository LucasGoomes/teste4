import os from "node:os";
import path from "node:path";
import process from "node:process";
import fsNative from "node:fs";
import fs from "node:fs/promises";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig } from "./config.mjs";
import { acquireRepoLock, releaseRepoLock, resolveGitDir } from "./locks.mjs";
import { openControlPlaneSessionHttp } from "./control-plane-http-ops.mjs";
import { fetchWithTimeout } from "./http.mjs";
import { normalizeGitPolicy, resolveGitBaseAndPrefix, readIasGitPolicyFromRepo, detectDefaultBranch } from "./git-policy.mjs";
import { applyInitRepoContextMarkdown } from "./repo-context-init.mjs";
import { validateCheckpointsForRunDir } from "./checkpoints.mjs";
import { sanitizedGitEnv } from "./git-env.mjs";
import { buildPlaywrightNpxInvocation, commandForPlatform, ensureMacArm64HeadlessShellAlias, probePlaywrightScreenshotRuntime, resolvePlaywrightBrowsersPath, summarizePlaywrightScreenshotCaptureFailure, summarizePlaywrightRuntimeError, } from "./playwright-runtime.mjs";
import { capabilityBoolean } from "../../ias-shared/dist/control-plane-capabilities.mjs";
import { inferMappingState } from "../../ias-shared/dist/repo-mapping-state.mjs";
import { parseApplyDecisionPrompt as parseApplyDecisionPromptShared, decisionEntryMarkdown as decisionEntryMarkdownShared, parseInstallIasPrompt, parseCreateRunPrompt, parseInitRepoContextPrompt, parseContextArchitectPrompt, parseUpdateGitPolicyPrompt, parseGitRepairPrompt, parseValidateCheckpointsPrompt, parseLocalJobRescueInspectPrompt, parseScreenshotPrompt, parseProvisionRepoPrompt, } from "./prompts.mjs";
import { cloneExistingRepo, provisionRepo } from "./provision-repo.mjs";
import { evaluateValidateCheckpointRuntime, legacyCheckpointAssumptionFailureResult, } from "./validate-checkpoints-runtime.mjs";
import { runClaimDispatchLoop, resolveCapabilityStateForRepo, JOB_KIND_OPERATION_MAP, } from "./claim-dispatch-loop.mjs";
const execFileAsync = promisify(execFile);
const CONTROL_PLANE_WORKER_LOG_SOURCE = "ias-agent-framework/control-plane-worker-http";
function nonEmpty(value) {
    return String(value ?? "").trim().length > 0;
}
function safeErrorName(value) {
    const name = String(value ?? "").trim();
    return /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name) ? name : "Error";
}
function errorDiagnostics(error) {
    const errorName = error instanceof Error
        ? safeErrorName(error.constructor?.name ?? error.name)
        : safeErrorName(typeof error);
    const message = error instanceof Error ? error.message : String(error ?? "");
    return {
        errorName,
        messageLength: message.length,
    };
}
function buildControlPlaneWorkerDiagnostic(input) {
    const payload = {
        ts: new Date().toISOString(),
        level: input.level,
        event: input.event,
        source: CONTROL_PLANE_WORKER_LOG_SOURCE,
    };
    if (input.operation)
        payload.operation = input.operation;
    if ("branchName" in input)
        payload.branchPresent = nonEmpty(input.branchName);
    if ("baseBranch" in input)
        payload.baseBranchPresent = nonEmpty(input.baseBranch);
    if ("installBranch" in input)
        payload.installBranchPresent = nonEmpty(input.installBranch);
    if ("localJobId" in input)
        payload.localJobIdPresent = nonEmpty(input.localJobId);
    if (input.heartbeatStatus)
        payload.heartbeatStatus = input.heartbeatStatus;
    const timeoutMs = Number(input.timeoutMs);
    if (Number.isFinite(timeoutMs) && timeoutMs >= 0)
        payload.timeoutMs = timeoutMs;
    if ("error" in input)
        Object.assign(payload, errorDiagnostics(input.error));
    return payload;
}
export function buildControlPlaneWorkerDiagnosticForTest(input) {
    return buildControlPlaneWorkerDiagnostic(input);
}
function warnControlPlaneWorker(input) {
    console.warn({
        ...buildControlPlaneWorkerDiagnostic({ ...input, level: "warn" }),
    });
}
function errorControlPlaneWorker(input, logger = console) {
    logger?.error?.({
        ...buildControlPlaneWorkerDiagnostic({ ...input, level: "error" }),
    });
}
function gitSubprocessOptions(opts = {}, timeout = 60_000) {
    return { timeout, ...opts, env: sanitizedGitEnv(opts.env) };
}
function ghSubprocessOptions(opts = {}, timeout = 5 * 60_000) {
    return { timeout, ...opts, env: sanitizedGitEnv(opts.env) };
}
export function replaceRecordInPlace(target, next) {
    for (const key of Object.keys(target)) {
        if (!Object.prototype.hasOwnProperty.call(next, key))
            delete target[key];
    }
    Object.assign(target, next);
    return target;
}
export function replaceConfigReferencesInPlace(cfg, sessionCfg, next) {
    const updatedCfg = replaceRecordInPlace(cfg, next);
    const updatedSessionCfg = sessionCfg && sessionCfg !== cfg
        ? replaceRecordInPlace(sessionCfg, next)
        : updatedCfg;
    return { cfg: updatedCfg, sessionCfg: updatedSessionCfg };
}
function scopeForRuntimeConfig(cfg) {
    return cfg?.agent?.scope ?? cfg?.worker?.scope ?? "global";
}
function reposAllowedKey(reposAllowed) {
    return reposAllowed === null ? "__global__" : reposAllowed.slice().sort().join(",");
}
export function repoLocalPathsFromResolvedMappings(resolved) {
    const roots = resolved?.repoRootByRepoId;
    if (!roots || typeof roots.entries !== "function")
        return [];
    const out = [];
    for (const [repoIdRaw, localPathRaw] of roots.entries()) {
        const repoId = normalizeConvexId(repoIdRaw);
        const localPath = localPathRaw ? path.resolve(String(localPathRaw)) : "";
        if (repoId && localPath)
            out.push({ repoId, localPath });
    }
    return out;
}
export async function refreshRuntimeConfigIfChanged({ configPath, configMtimeMs, cfg, sessionCfg, cp, workspaceId, resolved, effectiveReposAllowed, statFile = fs.stat, loadConfigFile = loadConfig, resolveMappings = resolveRepoMappings, logger = console, }) {
    try {
        const nextMtimeMs = Number((await statFile(configPath)).mtimeMs ?? 0);
        if (!(nextMtimeMs > configMtimeMs)) {
            return {
                cfg,
                scope: scopeForRuntimeConfig(cfg),
                effectiveReposAllowed,
                configMtimeMs,
                refreshed: false,
                failed: false,
            };
        }
        const nextCfg = await loadConfigFile(configPath);
        const nextScope = scopeForRuntimeConfig(nextCfg);
        const nextResolved = await resolveMappings(nextCfg, cp, workspaceId);
        const nextEffectiveReposAllowed = nextScope === "global"
            ? null
            : (nextResolved.reposAllowed.length > 0 ? nextResolved.reposAllowed : []);
        const prevKey = reposAllowedKey(effectiveReposAllowed);
        const nextKey = reposAllowedKey(nextEffectiveReposAllowed);
        const synced = replaceConfigReferencesInPlace(cfg, sessionCfg, nextCfg);
        // Mutate the existing Maps in place so the claim-dispatch loop (which holds
        // a reference to `resolved`) sees the updated mappings without restart.
        resolved.repoRootByRepoId.clear();
        for (const [k, v] of nextResolved.repoRootByRepoId)
            resolved.repoRootByRepoId.set(k, v);
        resolved.mappingByRepoId.clear();
        for (const [k, v] of nextResolved.mappingByRepoId)
            resolved.mappingByRepoId.set(k, v);
        if (prevKey !== nextKey) {
            logger?.log?.(`[agent] repo mappings updated: reposAllowed=${nextEffectiveReposAllowed === null ? 'all (global)' : nextEffectiveReposAllowed.length}`);
        }
        return {
            cfg: synced.cfg,
            scope: nextScope,
            effectiveReposAllowed: nextEffectiveReposAllowed,
            configMtimeMs: nextMtimeMs,
            refreshed: true,
            failed: false,
        };
    }
    catch (error) {
        errorControlPlaneWorker({
            event: "control_plane_worker.config_reload_failed",
            operation: "refresh_runtime_config",
            error,
        }, logger);
        return {
            cfg,
            scope: scopeForRuntimeConfig(cfg),
            effectiveReposAllowed,
            configMtimeMs,
            refreshed: false,
            failed: true,
        };
    }
}
function runtimeComponentsFromEnv(env = process.env) {
    return String(env?.IAS_RUNTIME_COMPONENTS ?? "")
        .split(",")
        .map((component) => component.trim())
        .filter(Boolean);
}
const SUPERVISED_RUNTIME_STATE_FRESHNESS_MS = 90_000;
const REQUIRED_SUPERVISED_RUNTIME_COMPONENTS = ["control-plane", "cloud-ai"];
const WORKER_HEARTBEAT_HTTP_TIMEOUT_MS = 30_000;
const WORKER_LIFECYCLE_HEARTBEAT_TIMEOUT_MS = 1500;
const CLAIM_HEARTBEAT_FRESHNESS_MS = 60_000;
export const MAX_CREATE_RUN_UPLOAD_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const REPO_LOCKED_MESSAGE = "repo is locked; retry later";
function defaultIsPidLive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch {
        return false;
    }
}
/** @param {{ now?: number; isPidLive?: (pid: number) => boolean }} [options] */
function resolveSupervisorNow(options = {}) {
    return Number.isFinite(options?.now) ? Number(options.now) : Date.now();
}
/** @param {{ now?: number; isPidLive?: (pid: number) => boolean }} [options] */
function resolveSupervisorPidChecker(options = {}) {
    return typeof options?.isPidLive === "function" ? options.isPidLive : defaultIsPidLive;
}
function readSupervisedRuntimeStateFromEnv(env = process.env) {
    const statePath = String(env?.IAS_RUNTIME_STATE_PATH ?? "").trim();
    if (!statePath)
        return null;
    try {
        const parsed = JSON.parse(fsNative.readFileSync(statePath, "utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            return null;
        return parsed;
    }
    catch {
        return null;
    }
}
function normalizePathForCompare(value) {
    const raw = String(value ?? "").trim();
    if (!raw)
        return "";
    try {
        return fsNative.realpathSync.native(path.resolve(raw));
    }
    catch {
        return path.resolve(raw);
    }
}
function classifySupervisedRuntimeReadiness(configPath, state, options = {}) {
    if (!state || typeof state !== "object")
        return "partial";
    const now = resolveSupervisorNow(options);
    const isPidLive = resolveSupervisorPidChecker(options);
    const updatedAt = Number(state.updatedAt ?? NaN);
    if (!Number.isFinite(updatedAt) || now - updatedAt > SUPERVISED_RUNTIME_STATE_FRESHNESS_MS)
        return "partial";
    const expectedConfig = normalizePathForCompare(configPath);
    const stateConfig = normalizePathForCompare(state.configPath);
    if (expectedConfig && stateConfig && expectedConfig !== stateConfig)
        return "partial";
    if (expectedConfig && !stateConfig)
        return "partial";
    const components = state.components && typeof state.components === "object" ? state.components : {};
    for (const componentName of REQUIRED_SUPERVISED_RUNTIME_COMPONENTS) {
        const component = components[componentName];
        const pid = Number(component?.pid ?? NaN);
        if (!component || component.state !== "running" || !Number.isInteger(pid) || pid <= 0 || !isPidLive(pid)) {
            return "partial";
        }
    }
    return "full";
}
function supervisedCloudAiComponentIsLive(env = process.env, options = {}) {
    if (!runtimeComponentsFromEnv(env).includes("cloud-ai"))
        return false;
    const parsed = readSupervisedRuntimeStateFromEnv(env);
    if (!parsed)
        return false;
    const now = resolveSupervisorNow(options);
    const isPidLive = resolveSupervisorPidChecker(options);
    try {
        const updatedAt = Number(parsed.updatedAt ?? NaN);
        if (!Number.isFinite(updatedAt) || now - updatedAt > SUPERVISED_RUNTIME_STATE_FRESHNESS_MS)
            return false;
        const component = parsed.components && typeof parsed.components === "object" ? parsed.components["cloud-ai"] : null;
        const pid = Number(component?.pid ?? NaN);
        if (!component || component.state !== "running" || !Number.isInteger(pid) || pid <= 0)
            return false;
        return Boolean(isPidLive(pid));
    }
    catch {
        return false;
    }
}
export function deriveControlPlaneHeartbeatExecutionModes(cfg, env = process.env, options = {}) {
    const configuredModes = parseNonEmptyCapabilityStringArray(cfg?.capabilities?.executionModes, "capabilities.executionModes", ["cli", "hybrid"]);
    const modes = [];
    for (const mode of configuredModes) {
        const value = mode.trim();
        if (value && !modes.includes(value))
            modes.push(value);
    }
    if (supervisedCloudAiComponentIsLive(env, options) && !modes.includes("cloud_ai_local")) {
        modes.push("cloud_ai_local");
    }
    return modes;
}
function parseNonEmptyCapabilityStringArray(value, fieldName, defaultValue) {
    if (value === undefined || value === null)
        return defaultValue;
    if (!Array.isArray(value) || value.length === 0)
        throw new Error(`${fieldName} must be a non-empty array`);
    const strings = value.map((item) => (typeof item === "string" ? item.trim() : ""));
    if (strings.some((item) => !item))
        throw new Error(`${fieldName} must contain only non-empty strings`);
    return strings;
}
function optionalCapabilityStringOrNull(capabilities, key) {
    const value = capabilities[key];
    if (value === undefined)
        return undefined;
    if (value === null)
        return null;
    if (typeof value !== "string" || !value.trim())
        throw new Error(`capabilities.${key} must be a string or null`);
    return value.trim();
}
function optionalSupportedEgressModes(capabilities) {
    const raw = capabilities.supportedEgressModes;
    if (raw === undefined || raw === null)
        return undefined;
    if (!Array.isArray(raw))
        throw new Error("capabilities.supportedEgressModes must be an array");
    const modes = raw.map((mode) => (typeof mode === "string" ? mode.trim() : ""));
    if (modes.some((mode) => mode !== "open" && mode !== "standard" && mode !== "restricted")) {
        throw new Error("capabilities.supportedEgressModes contains invalid mode");
    }
    return modes;
}
function optionalOpenAiAuthMode(capabilities) {
    const raw = capabilities.openaiAuthMode;
    if (raw === undefined || raw === null)
        return undefined;
    if (typeof raw !== "string")
        throw new Error("capabilities.openaiAuthMode is invalid");
    const value = raw.trim();
    if (value !== "codex_cli_sso_supervised" && value !== "api_key")
        throw new Error("capabilities.openaiAuthMode is invalid");
    return value;
}
export function buildWorkerHeartbeatPayload({ session, cfg, effectiveReposAllowed, repoLocalPaths = [], agentVersion, status, env = process.env, supervisorStateOptions = {}, }) {
    const capabilities = cfg && typeof cfg === "object" && cfg.capabilities && typeof cfg.capabilities === "object"
        ? cfg.capabilities
        : {};
    const models = parseNonEmptyCapabilityStringArray(capabilities.models, "capabilities.models", ["gpt-5.2"]);
    const supportedEgressModes = optionalSupportedEgressModes(capabilities) ?? ["open"];
    const enforcedAllowlistHash = optionalCapabilityStringOrNull(capabilities, "enforcedAllowlistHash") ?? null;
    const openaiAuthMode = optionalOpenAiAuthMode(capabilities) ?? "codex_cli_sso_supervised";
    return {
        workspaceId: session.workspaceId,
        displayName: session.displayName,
        machineFingerprint: session.machineFingerprint ?? null,
        status,
        capabilities: {
            executionModes: deriveControlPlaneHeartbeatExecutionModes(cfg, env, supervisorStateOptions),
            models,
            canWrite: capabilityBoolean(capabilities, "canWrite", false),
            canUseNetwork: capabilityBoolean(capabilities, "canUseNetwork", false),
            reposAllowed: effectiveReposAllowed,
            repoLocalPaths,
            supportedEgressModes,
            enforcedAllowlistHash,
            supportsRunTests: capabilityBoolean(capabilities, "supportsRunTests", true),
            openaiAuthMode,
            agentVersion,
        },
        agentVersion,
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        configuredRepoIds: effectiveReposAllowed ?? [],
    };
}
async function withTimeout(promise, timeoutMs) {
    let timer = null;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
                timer.unref?.();
            }),
        ]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
export function deriveControlPlaneHeartbeatStatus({ configPath, requestedStatus = "online", env = process.env, supervisorStateOptions = {}, }) {
    if (requestedStatus !== "online")
        return requestedStatus;
    if (!runtimeComponentsFromEnv(env).includes("cloud-ai"))
        return "online";
    if (!String(env?.IAS_RUNTIME_STATE_PATH ?? "").trim())
        return "online";
    const state = readSupervisedRuntimeStateFromEnv(env);
    const now = resolveSupervisorNow(supervisorStateOptions);
    const isPidLive = resolveSupervisorPidChecker(supervisorStateOptions);
    return classifySupervisedRuntimeReadiness(configPath, state, { now, isPidLive }) === "full" ? "online" : "draining";
}
/**
 * TTL in ms for {@link createCachedControlPlaneHeartbeatStatus}. The
 * underlying derive reads `IAS_RUNTIME_STATE_PATH` from disk via
 * readFileSync; a 1s memo keeps tight claim loops from re-reading the
 * supervisor state file on every tick (~40 reads/min at the default 1500ms
 * interval) without meaningfully delaying status transitions.
 */
export const CONTROL_PLANE_HEARTBEAT_STATUS_TTL_MS = 1_000;
/**
 * Build a memoized accessor over {@link deriveControlPlaneHeartbeatStatus}
 * keyed by `configPath`. The cache is per-instance, so callers that key by a
 * different `configPath` get isolated state; concurrent calls within the same
 * loop tick observe a consistent snapshot.
 */
export function createCachedControlPlaneHeartbeatStatus({ configPath, ttlMs = CONTROL_PLANE_HEARTBEAT_STATUS_TTL_MS, now = Date.now, derive = deriveControlPlaneHeartbeatStatus, }) {
    let lastDerivedAt = null;
    let lastDerivedValue = null;
    return () => {
        const t = now();
        if (lastDerivedAt !== null &&
            lastDerivedValue !== null &&
            t - lastDerivedAt < ttlMs) {
            return lastDerivedValue;
        }
        const value = derive({ configPath });
        lastDerivedAt = t;
        lastDerivedValue = value;
        return value;
    };
}
export function hasFreshOnlineHeartbeat({ lastAdvertisedStatus, lastSuccessfulOnlineHeartbeatAt, now = Date.now(), freshnessMs, }) {
    return (lastAdvertisedStatus === "online" &&
        lastSuccessfulOnlineHeartbeatAt !== null &&
        now - lastSuccessfulOnlineHeartbeatAt <= freshnessMs);
}
function startJobHeartbeat({ cp, workspaceId, workerId, jobId, leaseMs, intervalMs, message }) {
    let stopped = false;
    const send = async (msg) => {
        if (stopped)
            return;
        try {
            await cp.heartbeatJob({
                workspaceId,
                jobId,
                workerId,
                leaseMs,
                message: msg,
            });
        }
        catch {
            // Best-effort heartbeats; job lease enforcement lives in the control plane.
        }
    };
    void send(message);
    const timer = setInterval(() => void send(message), intervalMs);
    timer.unref?.();
    return () => {
        stopped = true;
        clearInterval(timer);
    };
}
function clip(s, maxLen) {
    const t = String(s ?? "");
    if (t.length <= maxLen)
        return t;
    return t.slice(0, Math.max(0, maxLen - 1)) + "…";
}
function clipMiddle(s, maxLen, headRatio = 0.35) {
    const t = String(s ?? "");
    if (t.length <= maxLen)
        return t;
    const r = Number.isFinite(headRatio) ? Math.max(0.1, Math.min(headRatio, 0.9)) : 0.35;
    const headLen = Math.max(0, Math.floor((maxLen - 1) * r));
    const tailLen = Math.max(0, maxLen - 1 - headLen);
    return t.slice(0, headLen) + "…" + t.slice(t.length - tailLen);
}
const JOB_OUTCOME_REASON_CODE_MAX = 64;
const JOB_OUTCOME_REASON_SUMMARY_MAX = 400;
const JOB_OUTCOME_REASON_DETAILS_VALUE_MAX = 240;
const JOB_OUTCOME_REASON_DETAILS_MAX_ITEMS = 24;
function normalizeOutcomeReasonDetails(details) {
    const redacted = redactOutcomeDetails(details);
    const out = {};
    for (const [keyRaw, value] of Object.entries(redacted).slice(0, JOB_OUTCOME_REASON_DETAILS_MAX_ITEMS)) {
        const key = String(keyRaw ?? "").trim();
        if (!key)
            continue;
        if (Array.isArray(value)) {
            out[key] = value
                .slice(0, JOB_OUTCOME_REASON_DETAILS_MAX_ITEMS)
                .map((item) => {
                if (typeof item === "string")
                    return clip(item, JOB_OUTCOME_REASON_DETAILS_VALUE_MAX);
                if (typeof item === "number")
                    return Number.isFinite(item) ? item : null;
                if (typeof item === "boolean" || item === null)
                    return item;
                return clip(String(item), JOB_OUTCOME_REASON_DETAILS_VALUE_MAX);
            });
            continue;
        }
        if (typeof value === "string") {
            out[key] = clip(value, JOB_OUTCOME_REASON_DETAILS_VALUE_MAX);
            continue;
        }
        if (typeof value === "number") {
            out[key] = Number.isFinite(value) ? value : null;
            continue;
        }
        if (typeof value === "boolean") {
            out[key] = value;
            continue;
        }
        if (value === null) {
            out[key] = null;
            continue;
        }
        out[key] = clip(String(value), JOB_OUTCOME_REASON_DETAILS_VALUE_MAX);
    }
    return Object.keys(out).length > 0 ? out : undefined;
}
function outcomeReasonV1(payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    const out = {
        version: 1,
        category: p.category,
        code: clip(String(p.code ?? "").trim(), JOB_OUTCOME_REASON_CODE_MAX),
        retryable: Boolean(p.retryable),
    };
    if (p.recommendedDelayMs !== undefined) {
        const delay = Number(p.recommendedDelayMs);
        if (Number.isFinite(delay) && delay >= 0)
            out.recommendedDelayMs = Math.floor(delay);
    }
    if (p.summary !== undefined) {
        out.summary = p.summary === null ? null : clip(String(p.summary), JOB_OUTCOME_REASON_SUMMARY_MAX);
    }
    if (p.details !== undefined) {
        const details = normalizeOutcomeReasonDetails(p.details);
        if (details)
            out.details = details;
    }
    return out;
}
const sharedRedactDetailsModulePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../ias-shared/dist/redact-details.mjs");
const { redactDetails } = await import(pathToFileURL(sharedRedactDetailsModulePath).href);
function redactOutcomeDetails(details) {
    const input = details && typeof details === "object" ? details : {};
    return redactDetails(input);
}
function redactOutcomeMessage(message) {
    const redacted = redactOutcomeDetails({ message: String(message ?? "") });
    return typeof redacted.message === "string" ? redacted.message : String(message ?? "");
}
function jobAllowsNetwork(job) {
    return Boolean(job?.requirements?.networkRequired);
}
function optionalPromptBoolean(value, defaultValue = false) {
    if (value === undefined)
        return defaultValue;
    return value === true;
}
export function normalizeAutoRepairAttempt(value) {
    const attempt = Number(value ?? 0);
    return Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
}
async function failNetworkRequired({ cp, workspaceId, workerId, jobId, jobKind, requiredBy, maxMessageLen }) {
    const reasons = Array.isArray(requiredBy) ? requiredBy.filter(Boolean) : [];
    await cp.completeJob({
        workspaceId,
        jobId,
        workerId,
        outcome: "failed",
        outcomeReason: outcomeReasonV1({
            category: "failed",
            code: "network_required",
            retryable: false,
            summary: "Job requires network but networkRequired=false",
            details: { jobKind, requiredBy: reasons },
        }),
        message: clip(`networkRequired=false but ${jobKind} requires network${reasons.length ? ` (${reasons.join(", ")})` : ""}`, maxMessageLen),
    });
}
async function completeInvalidPayload({ cp, workspaceId, workerId, jobId, jobKind, message, maxMessageLen }) {
    await cp.completeJob({
        workspaceId,
        jobId,
        workerId,
        outcome: "failed",
        outcomeReason: outcomeReasonV1({
            category: "failed",
            code: "invalid_payload",
            retryable: false,
            summary: `Invalid ${jobKind} payload`,
            details: { jobKind },
        }),
        message: clip(message, maxMessageLen),
    });
}
function normalizeExecText(value) {
    if (value == null)
        return "";
    if (typeof value === "string")
        return value;
    if (Buffer.isBuffer(value))
        return value.toString("utf8");
    return String(value);
}
function tailLines(text, maxLines = 32) {
    const lines = String(text ?? "")
        .split(/\r?\n/)
        .map((l) => l.trimEnd());
    if (lines.length <= maxLines)
        return lines.join("\n");
    return lines.slice(lines.length - maxLines).join("\n");
}
function summarizeExecError(e) {
    const message = e instanceof Error ? e.message : String(e);
    const stderr = normalizeExecText(e && typeof e === "object" && "stderr" in e ? e.stderr : "");
    const stdout = normalizeExecText(e && typeof e === "object" && "stdout" in e ? e.stdout : "");
    const detail = stderr || stdout || message;
    const cmdLine = String(message ?? "").split(/\r?\n/)[0] || "Command failed";
    const tail = tailLines(detail, 36);
    if (!tail)
        return cmdLine;
    if (tail.startsWith(cmdLine))
        return tail;
    return `${cmdLine}\n${tail}`;
}
function isGitIndexLockPermissionError(text) {
    const t = String(text ?? "").toLowerCase();
    return t.includes("index.lock") && (t.includes("operation not permitted") || t.includes("permission denied"));
}
function extractFirstPrUrl(text) {
    const t = String(text ?? "");
    const m = t.match(/https:\/\/github\.com\/[^\s]+\/pull\/\d+/);
    return m ? String(m[0]).trim() : null;
}
async function findExistingOpenPrUrl(repoRoot, branchName) {
    const head = String(branchName ?? "").trim();
    if (!head)
        return null;
    try {
        const res = await execFileAsync("gh", ["pr", "list", "--head", head, "--state", "open", "--json", "url"], ghSubprocessOptions({ cwd: repoRoot }, 60_000));
        const parsed = JSON.parse(String(res.stdout ?? "[]"));
        if (Array.isArray(parsed)) {
            const first = parsed.find((item) => item && typeof item === "object" && typeof item.url === "string");
            if (first?.url)
                return String(first.url).trim();
        }
        return extractFirstPrUrl(res.stdout) ?? extractFirstPrUrl(res.stderr);
    }
    catch (e) {
        warnControlPlaneWorker({
            event: "control_plane_worker.gh_pr_lookup_failed",
            operation: "find_existing_open_pr",
            error: e,
            branchName: head,
        });
        return null;
    }
}
function normalizeConvexId(value) {
    const s = String(value ?? "").trim();
    if (!s)
        return null;
    const m = s.match(/^[a-zA-Z_][a-zA-Z0-9_]*\/(?<id>.+)$/);
    return (m?.groups?.id ? String(m.groups.id) : s).trim();
}
async function repoRootForLocalPath(localPath) {
    const p = path.resolve(String(localPath ?? ""));
    if (!p)
        return null;
    try {
        const res = await execFileAsync("git", ["-C", p, "rev-parse", "--show-toplevel"], gitSubprocessOptions({}, 5000));
        const top = String(res.stdout ?? "").trim();
        return top ? path.resolve(top) : p;
    }
    catch {
        return p;
    }
}
export async function resolveRepoMappings(cfg, cp, workspaceId) {
    const mappings = Array.isArray(cfg?.repos?.mappings) ? cfg.repos.mappings : [];
    const repoRootByRepoId = new Map();
    const mappingByRepoId = new Map();
    const allowed = new Set();
    for (const m of mappings) {
        if (!m || typeof m !== "object")
            continue;
        // LUC-751: degraded/unlinked mappings, including legacy path-only entries
        // inferred as degraded, are not runnable until `ias repo repair` pins repoId.
        const mappingState = inferMappingState(m);
        if (mappingState === "degraded" || mappingState === "unlinked")
            continue;
        const localPath = m.localPath ? path.resolve(String(m.localPath)) : null;
        if (!localPath)
            continue;
        const repoRoot = await repoRootForLocalPath(localPath);
        if (!repoRoot)
            continue;
        const repoId = m.repoId ? normalizeConvexId(m.repoId) : null;
        if (!repoId)
            continue;
        repoRootByRepoId.set(repoId, repoRoot);
        mappingByRepoId.set(repoId, m);
        allowed.add(repoId);
    }
    return { reposAllowed: Array.from(allowed), repoRootByRepoId, mappingByRepoId };
}
function workerGitPolicyForRepo(cfg, repoId, resolved) {
    const mapping = resolved?.mappingByRepoId?.get?.(String(repoId)) ?? null;
    const mappingPolicy = normalizeGitPolicy(mapping?.gitPolicy);
    if (mappingPolicy)
        return mappingPolicy;
    return normalizeGitPolicy(cfg?.gitPolicy);
}
async function fetchRepoRecordSafeHttp(cp, workspaceId, repoId) {
    try {
        const res = await cp.getRepo({ workspaceId, repoId });
        return res?.repo ?? null;
    }
    catch {
        return null;
    }
}
async function fetchAgentSettingsSafeHttp(cp, workspaceId) {
    if (typeof cp?.getAgentSettings !== "function")
        return null;
    try {
        const res = await cp.getAgentSettings({ workspaceId });
        return res?.settings ?? null;
    }
    catch {
        return null;
    }
}
function parseOwnerRepoLabel(label) {
    const raw = String(label ?? "").trim();
    const parts = raw.split("/").map((part) => part.trim()).filter(Boolean);
    if (parts.length !== 2)
        return null;
    return { owner: parts[0], repo: parts[1] };
}
async function resolveInstallIasMissingRepoRootHttp({ session, jobCp, job, jobId, repoId, resolved, configPath, maxMessageLen, }) {
    if (String(job?.kind ?? "") !== "install_ias")
        return null;
    const repoRecord = await fetchRepoRecordSafeHttp(session.cp, session.workspaceId, repoId);
    const ownerRepo = parseOwnerRepoLabel(repoRecord?.label);
    if (!ownerRepo)
        return null;
    const settings = await fetchAgentSettingsSafeHttp(session.cp, session.workspaceId);
    const workspaceDir = typeof settings?.workspaceDir === "string" ? settings.workspaceDir.trim() : "";
    if (!workspaceDir)
        return null;
    const result = await cloneExistingRepo({
        repoId,
        repoOwner: ownerRepo.owner,
        repoName: ownerRepo.repo,
        workspaceDir,
    }, {
        configPath,
        onProgress: async (message) => {
            await jobCp.heartbeatJob({
                workspaceId: session.workspaceId,
                jobId,
                workerId: session.workerId,
                leaseMs: 60_000,
                message: clip(`Preparing checkout: ${message}`, maxMessageLen),
            });
        },
    });
    resolved.repoRootByRepoId.set(repoId, result.cloneDir);
    resolved.mappingByRepoId.set(repoId, {
        repoId,
        localPath: result.cloneDir,
        state: "linked",
    });
    if (Array.isArray(resolved.reposAllowed) && !resolved.reposAllowed.includes(repoId)) {
        resolved.reposAllowed.push(repoId);
    }
    return result.cloneDir;
}
function parseApplyDecisionPrompt(prompt) {
    return parseApplyDecisionPromptShared(prompt);
}
function decisionEntryMarkdown(payload, { appliedAtIso }) {
    return decisionEntryMarkdownShared(payload, { appliedAtIso });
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
async function findIasScriptRoot(startDir) {
    let current = path.resolve(startDir);
    while (true) {
        const scriptPath = await resolveIasScriptPathForRoot(current);
        const docsPath = path.join(current, "docs", "ias");
        if (scriptPath && (await fileExists(docsPath))) {
            return { root: current, scriptPath };
        }
        const parent = path.dirname(current);
        if (parent === current)
            break;
        current = parent;
    }
    return null;
}
async function resolveIasScriptPathForRoot(rootDir) {
    const cmdPath = path.join(rootDir, "scripts", "ias.cmd");
    const unixPath = path.join(rootDir, "scripts", "ias");
    if (process.platform === "win32") {
        if (await fileExists(unixPath))
            return unixPath;
        if (await fileExists(cmdPath))
            return cmdPath;
        return null;
    }
    if (await fileExists(unixPath))
        return unixPath;
    return null;
}
async function resolveIasScaffoldForRoot(rootDir) {
    const scriptPath = await resolveIasScriptPathForRoot(rootDir);
    const docsPath = path.join(rootDir, "docs", "ias");
    const docsExists = await fileExists(docsPath);
    return { scriptPath, docsExists };
}
async function execIasScript(scriptPath, args, opts = {}) {
    const invocation = buildIasScriptInvocationForHost(scriptPath, args);
    const execOptions = invocation.windowsVerbatimArguments
        ? { ...opts, windowsVerbatimArguments: true }
        : opts;
    return await execFileAsync(invocation.cmd, invocation.args, execOptions);
}
export function buildIasScriptInvocationForHost(scriptPath, args, { platform = process.platform, env = process.env } = {}) {
    const script = String(scriptPath ?? "");
    const argv = Array.isArray(args) ? args.map((a) => String(a)) : [];
    const candidates = [
        path.join(env.ProgramFiles || "", "Git", "bin", "bash.exe"),
        path.join(env.ProgramFiles || "", "Git", "usr", "bin", "bash.exe"),
        path.join(env["ProgramFiles(x86)"] || "", "Git", "bin", "bash.exe"),
        path.join(env["ProgramFiles(x86)"] || "", "Git", "usr", "bin", "bash.exe"),
        path.join(env.LOCALAPPDATA || "", "Programs", "Git", "bin", "bash.exe"),
        path.join(env.LOCALAPPDATA || "", "Programs", "Git", "usr", "bin", "bash.exe"),
    ].filter(Boolean);
    let bashExe = "";
    for (const candidate of candidates) {
        if (candidate && fsNative.existsSync(candidate)) {
            bashExe = candidate;
            break;
        }
    }
    // Fallback: enumerate PATH via `where bash`, skip WindowsApps/WSL shims (matches CLI and runner shell logic).
    if (!bashExe) {
        let whereStdout = "";
        try {
            whereStdout = String(execFileSync("where", ["bash"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) ?? "");
        }
        catch {
            whereStdout = "";
        }
        for (const line of whereStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
            if (!fsNative.existsSync(line))
                continue;
            if (isUnsupportedWindowsBashPath(line))
                continue;
            bashExe = line;
            break;
        }
    }
    if (!bashExe)
        bashExe = "bash";
    const useGitBash = /\\git\\(?:usr\\)?bin\\bash\.exe$/i.test(String(bashExe ?? "").replace(/\//g, "\\"));
    const toBashPath = (value) => {
        const normalizedPath = String(value ?? "").replace(/\\/g, "/");
        const m = normalizedPath.match(/^([A-Za-z]):\/(.*)$/);
        if (m?.[1]) {
            const drive = m[1].toLowerCase();
            const rest = m[2] ?? "";
            return useGitBash ? `/${drive}/${rest}` : `/mnt/${drive}/${rest}`;
        }
        return normalizedPath;
    };
    const isWindows = platform === "win32";
    const useCmdShim = isWindows && /\.(cmd|bat)$/i.test(script);
    const normalized = script.replace(/\\/g, "/");
    const useBashShim = isWindows && !useCmdShim && normalized.endsWith("/scripts/ias");
    if (useCmdShim) {
        const commandLine = ["call", quoteWindowsCmdArg(script), ...argv.map(quoteWindowsCmdArg)].join(" ");
        return {
            cmd: String(env.ComSpec || env.COMSPEC || "cmd.exe").trim() || "cmd.exe",
            args: ["/d", "/s", "/c", commandLine],
            windowsVerbatimArguments: true,
        };
    }
    if (useBashShim) {
        return {
            cmd: bashExe,
            args: [toBashPath(script), ...argv.map((a) => (/^[A-Za-z]:[\\/]/.test(a) ? toBashPath(a) : a))],
        };
    }
    return { cmd: script, args: argv };
}
function quoteWindowsCmdArg(value) {
    return `"${String(value).replace(/%/g, "%%").replace(/"/g, '""')}"`;
}
function isUnsupportedWindowsBashPath(value) {
    const normalized = String(value ?? "").replace(/\//g, "\\").toLowerCase();
    return normalized.endsWith("\\microsoft\\windowsapps\\bash.exe") || normalized.endsWith("\\windows\\system32\\bash.exe");
}
export async function resolveBootstrapScript() {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
        here,
        path.resolve(here, ".."),
        path.resolve(here, "../.."),
        path.resolve(here, "../../.."),
        path.resolve(here, "../../../.."),
        process.cwd(),
    ];
    for (const candidate of candidates) {
        const found = await findIasScriptRoot(candidate);
        if (found)
            return found;
    }
    return null;
}
function normalizeMcpServers(raw) {
    const arr = Array.isArray(raw) ? raw : [];
    return arr
        .map((s) => {
        if (!s || typeof s !== "object")
            return null;
        const name = String(s.name ?? "").trim();
        const transport = String(s.transport ?? "").trim();
        const url = s.url === null || s.url === undefined ? null : String(s.url).trim();
        if (!name)
            return null;
        if (transport !== "http" && transport !== "stdio")
            return null;
        return { name, transport, url: transport === "http" ? (url && url.length > 0 ? url : null) : null };
    })
        .filter(Boolean);
}
export function buildMcpServerTemplate({ name, transport, url }, { platform = process.platform } = {}) {
    const key = String(name ?? "").trim().toLowerCase();
    if (!key)
        return null;
    const npxCommand = commandForPlatform("npx", platform);
    if (key === "perplexity") {
        return {
            name: "perplexity",
            config: {
                command: npxCommand,
                args: ["-y", "@perplexity-ai/mcp-server"],
                env: { PERPLEXITY_API_KEY: "" },
            },
        };
    }
    if (key === "context7") {
        if (transport === "http") {
            return {
                name: "context7",
                config: {
                    url: url && url.length > 0 ? url : "https://mcp.context7.com/mcp",
                    headers: { CONTEXT7_API_KEY: "YOUR_API_KEY" },
                },
            };
        }
        return {
            name: "context7",
            config: {
                command: npxCommand,
                args: ["-y", "@upstash/context7-mcp", "--api-key", "YOUR_API_KEY"],
            },
        };
    }
    if (transport === "http") {
        if (!url)
            return null;
        return { name: key, config: { url } };
    }
    return null;
}
async function upsertRepoMcpJson(repoRoot, servers) {
    const mcpPath = path.join(repoRoot, ".mcp.json");
    let base = { mcpServers: {} };
    try {
        const raw = await fs.readFile(mcpPath, "utf8");
        const parsed = raw ? JSON.parse(raw) : null;
        if (parsed &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            parsed.mcpServers &&
            typeof parsed.mcpServers === "object" &&
            !Array.isArray(parsed.mcpServers)) {
            base = parsed;
        }
    }
    catch {
        // ignore (missing/invalid); start fresh
    }
    const mcpServers = base.mcpServers && typeof base.mcpServers === "object" ? { ...base.mcpServers } : {};
    for (const s of servers) {
        const templ = buildMcpServerTemplate(s);
        if (!templ)
            continue;
        mcpServers[templ.name] = templ.config;
    }
    const out = { ...base, mcpServers };
    await fs.writeFile(mcpPath, `${JSON.stringify(out, null, 2)}\n`, "utf8");
}
async function readText(filePath) {
    return await fs.readFile(filePath, "utf8");
}
async function writeText(filePath, text) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, text, "utf8");
}
function replaceFirstLine(text, matcher, replacementLine) {
    const lines = String(text ?? "").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        if (matcher.test(lines[i])) {
            lines[i] = replacementLine;
            return lines.join("\n");
        }
    }
    return lines.join("\n");
}
function injectBulletsUnderHeader(text, header, bullets) {
    const lines = String(text ?? "").split(/\r?\n/);
    const headerIdx = lines.findIndex((l) => l.trim() === header.trim());
    if (headerIdx === -1 || bullets.length === 0)
        return text;
    const start = headerIdx + 1;
    let end = lines.length;
    for (let i = start; i < lines.length; i++) {
        if (lines[i].trim().startsWith("## ")) {
            end = i;
            break;
        }
    }
    const existingBullets = new Set(lines
        .slice(start, end)
        .filter((l) => l.trim().startsWith("- "))
        .map((l) => l.trim().slice(2).trim()));
    const toAdd = bullets
        .map((b) => String(b ?? "").trim())
        .filter(Boolean)
        .filter((b) => !existingBullets.has(b));
    if (toAdd.length === 0)
        return text;
    const injected = [...lines.slice(0, end), ...toAdd.map((b) => `- ${b}`), ...lines.slice(end)];
    return injected.join("\n");
}
function replaceBulletsInSection(text, header, bullets, _opts = {}) {
    void _opts;
    const lines = String(text ?? "").split(/\r?\n/);
    const headerIdx = lines.findIndex((l) => l.trim() === header.trim());
    if (headerIdx === -1)
        return text;
    const start = headerIdx + 1;
    let end = lines.length;
    for (let i = start; i < lines.length; i++) {
        if (lines[i].trim().startsWith("## ")) {
            end = i;
            break;
        }
    }
    const existingNonTodoBullets = lines
        .slice(start, end)
        .filter((l) => l.trim().startsWith("- "))
        .map((l) => l.trim().slice(2).trim())
        .filter((t) => t && t !== "TODO" && t !== "(none)");
    const normalized = bullets.map((b) => String(b ?? "").trim()).filter(Boolean);
    const finalBullets = normalized.length > 0 ? normalized : existingNonTodoBullets;
    if (finalBullets.length === 0)
        return text;
    const replaced = [...lines.slice(0, start), ...finalBullets.map((b) => `- ${b}`), "", ...lines.slice(end)];
    return replaced.join("\n");
}
function normalizeRunRefFromSlug(slug) {
    const s = String(slug ?? "").trim().toLowerCase();
    const cleaned = s.replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
    return cleaned || null;
}
async function findRunRefForSlug(repoRoot, slug) {
    const runsRoot = path.join(repoRoot, "docs", "ias", "runs");
    try {
        const entries = await fs.readdir(runsRoot, { withFileTypes: true });
        const wanted = `-${slug}`;
        const matches = [];
        for (const entry of entries) {
            if (!entry.isDirectory() || !entry.name.endsWith(wanted) || !/^20\d{6}-/.test(entry.name))
                continue;
            const runRef = entry.name;
            const runDir = path.join(runsRoot, runRef);
            const scaffoldPaths = [
                path.join(runsRoot, `${runRef}.md`),
                path.join(runDir, "run-state.md"),
            ];
            const scaffoldReady = (await Promise.all(scaffoldPaths.map((candidate) => fileExists(candidate)))).every(Boolean);
            if (!scaffoldReady)
                continue;
            matches.push(runRef);
        }
        matches.sort();
        return matches[matches.length - 1] ?? null;
    }
    catch {
        return null;
    }
}
async function git(repoRoot, args, opts = {}) {
    const res = await execFileAsync("git", ["-C", repoRoot, ...args], gitSubprocessOptions(opts));
    return String(res.stdout ?? "").trim();
}
async function gitRefExists(repoRoot, ref) {
    try {
        await git(repoRoot, ["show-ref", "--verify", "--quiet", ref]);
        return true;
    }
    catch {
        return false;
    }
}
function isNonFastForwardPushError(error) {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return (message.includes("non-fast-forward") ||
        message.includes("fetch first") ||
        message.includes("Updates were rejected") ||
        message.includes("[rejected]"));
}
async function recoverCreateRunRemoteBranchPush({ repoRoot, branchName, runStagePaths }) {
    const branch = String(branchName ?? "").trim();
    if (!branch || branch === "HEAD" || !Array.isArray(runStagePaths) || runStagePaths.length === 0) {
        return { ok: false, reason: "missing_branch_or_paths" };
    }
    const remoteRef = `refs/remotes/origin/${branch}`;
    try {
        await git(repoRoot, ["fetch", "origin", `${branch}:${remoteRef}`], { timeout: 10 * 60_000 });
    }
    catch (e) {
        return {
            ok: false,
            reason: "fetch_failed",
            stderr: e instanceof Error ? e.message : String(e),
        };
    }
    if (!(await gitRefExists(repoRoot, remoteRef))) {
        return { ok: false, reason: "remote_branch_missing" };
    }
    const diff = await execFileAsync("git", ["-C", repoRoot, "diff", "--quiet", remoteRef, "HEAD", "--", ...runStagePaths], gitSubprocessOptions({}, 60_000)).then(() => ({ code: 0 }), (e) => ({ code: typeof e?.code === "number" ? e.code : 1, stderr: e instanceof Error ? e.message : String(e) }));
    if (diff.code !== 0) {
        return { ok: false, reason: "remote_branch_diverged", remoteRef };
    }
    await git(repoRoot, ["reset", "--hard", remoteRef], { timeout: 60_000 });
    return { ok: true, remoteRef };
}
async function autoMergeInstallBranch({ repoRoot, installBranch, baseBranch }) {
    const base = String(baseBranch ?? "").trim();
    if (!base)
        return null;
    const hasBase = (await gitRefExists(repoRoot, `refs/remotes/origin/${base}`)) ||
        (await gitRefExists(repoRoot, `refs/heads/${base}`));
    if (!hasBase) {
        try {
            await git(repoRoot, ["checkout", "-b", base, installBranch]);
            await git(repoRoot, ["push", "-u", "origin", base], { timeout: 10 * 60_000 });
            console.log(`[agent] install_ias: created base branch ${base} from ${installBranch} (new repo)`);
            return null;
        }
        catch (createErr) {
            console.warn({ event: "install_ias.create_base_branch_failed", baseBranch: base, errorName: createErr instanceof Error ? createErr.name : "Error", messageLength: createErr instanceof Error ? createErr.message.length : 0 });
            return null;
        }
    }
    try {
        await git(repoRoot, ["checkout", base]);
        await git(repoRoot, ["merge", installBranch, "--no-edit"]);
        await git(repoRoot, ["push", "origin", base], { timeout: 10 * 60_000 });
        console.log(`[agent] install_ias: auto-merged ${installBranch} into ${base}`);
        return null;
    }
    catch (mergeErr) {
        const autoMergeWarning = `auto-merge failed: ${mergeErr instanceof Error ? mergeErr.message : String(mergeErr)}`;
        warnControlPlaneWorker({
            event: "control_plane_worker.install_auto_merge_failed",
            operation: "install_ias_auto_merge",
            error: mergeErr,
            baseBranch: base,
            installBranch,
        });
        // Restore branch state so cleanup doesn't fail.
        try {
            await git(repoRoot, ["merge", "--abort"]);
        }
        catch { /* ignore */ }
        try {
            await git(repoRoot, ["checkout", installBranch]);
        }
        catch { /* ignore */ }
        return autoMergeWarning;
    }
}
function safeRelativePath(rootDir, candidate) {
    const relative = path.relative(path.resolve(rootDir), path.resolve(candidate));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
        return null;
    return relative.replace(/\\/g, "/");
}
async function inspectLocalJobRescueForRuntime(repoRoot, localJobId) {
    const gitDir = await resolveGitDir(repoRoot);
    const runsRoot = path.join(gitDir, "ias", "runs");
    const runEntries = await fs.readdir(runsRoot, { withFileTypes: true }).catch(() => []);
    let localJobDir = null;
    let runDirName = null;
    for (const entry of runEntries) {
        if (!entry.isDirectory())
            continue;
        const candidate = path.join(runsRoot, entry.name, "runner", "jobs", localJobId);
        if (!safeRelativePath(runsRoot, candidate))
            continue;
        const stat = await fs.stat(candidate).catch(() => null);
        if (stat?.isDirectory()) {
            localJobDir = candidate;
            runDirName = entry.name;
            break;
        }
    }
    const runnerError = localJobDir
        ? await fs.readFile(path.join(localJobDir, "error.txt"), "utf8").catch(() => null)
        : null;
    const porcelain = await git(repoRoot, ["status", "--porcelain=v1"]).catch(() => "");
    const dirtyPaths = porcelain
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter(Boolean)
        .map((line) => normalizePorcelainPath(line.slice(3).split(" -> ").at(-1) ?? line.slice(3)))
        .filter(Boolean)
        .slice(0, 40);
    const headSha = await git(repoRoot, ["rev-parse", "HEAD"]).catch(() => null);
    return {
        version: 1,
        localJobId,
        localJobDir: localJobDir ? safeRelativePath(repoRoot, localJobDir) : null,
        runDirName,
        hasRunnerError: Boolean(String(runnerError ?? "").trim()),
        dirtyPaths,
        headSha,
        rescueAvailable: dirtyPaths.length > 0,
    };
}
export function buildLocalJobRescueInspectHandler({ session, maxMessageLen, inspectLocalJobRescue = inspectLocalJobRescueForRuntime, logger = console, logError = undefined, }) {
    return {
        requiredOperation: JOB_KIND_OPERATION_MAP.local_job_rescue_inspect,
        async handle(ctx) {
            const { jobCp, job, jobId, repoRoot } = ctx;
            const payload = parseLocalJobRescueInspectPrompt(job.prompt);
            if (!payload) {
                await completeInvalidPayload({
                    cp: jobCp,
                    workspaceId: session.workspaceId,
                    workerId: session.workerId,
                    jobId,
                    jobKind: "local_job_rescue_inspect",
                    message: "local_job_rescue_inspect prompt must be a JSON payload (type=local_job_rescue_inspect, version=1, localJobId required)",
                    maxMessageLen,
                });
                return;
            }
            try {
                const inspection = await inspectLocalJobRescue(repoRoot, payload.localJobId);
                await jobCp.completeJob({
                    workspaceId: session.workspaceId,
                    jobId,
                    workerId: session.workerId,
                    outcome: "done",
                    message: clip("local rescue inspection complete", maxMessageLen),
                    evidence: { localJobRescueInspection: inspection },
                });
            }
            catch (error) {
                const diagnosticInput = {
                    event: "control_plane_worker.local_job_rescue_inspect_failed",
                    operation: "local_job_rescue_inspect",
                    error,
                    localJobId: payload.localJobId,
                };
                if (logError) {
                    logError({
                        ...buildControlPlaneWorkerDiagnostic({ ...diagnosticInput, level: "error" }),
                    });
                }
                else {
                    errorControlPlaneWorker(diagnosticInput, logger);
                }
                await jobCp.completeJob({
                    workspaceId: session.workspaceId,
                    jobId,
                    workerId: session.workerId,
                    outcome: "blocked",
                    outcomeReason: outcomeReasonV1({
                        category: "blocked",
                        code: "local_rescue_inspection_failed",
                        retryable: true,
                        recommendedDelayMs: 30_000,
                        summary: "Local rescue inspection failed in the mapped runtime",
                    }),
                    message: clip("local rescue inspection failed", maxMessageLen),
                });
            }
        },
    };
}
function hasTrackedChangesFromPorcelain(porcelain) {
    const lines = String(porcelain ?? "")
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter(Boolean);
    return lines.some((l) => !l.startsWith("?? "));
}
function normalizePorcelainPath(raw) {
    let p = String(raw ?? "").trim();
    if (!p)
        return "";
    if (p.startsWith('"') && p.endsWith('"')) {
        p = p.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    return p.replace(/^\.\//, "").replace(/\\/g, "/");
}
export function normalizeRepoRelativeEvidencePath(raw) {
    return normalizePorcelainPath(raw);
}
export function normalizeScreenshotEvidencePath(repoRoot, outputPath, platform = process.platform) {
    const pathLib = platform === "win32" ? path.win32 : path;
    return normalizeRepoRelativeEvidencePath(pathLib.relative(repoRoot, outputPath));
}
export function isPathInsideRootForHost(candidatePath, rootPath, options = {}) {
    const platform = options.platform ?? process.platform;
    const pathApi = platform === "win32" ? path.win32 : path;
    const candidate = pathApi.resolve(String(candidatePath ?? ""));
    const root = pathApi.resolve(String(rootPath ?? ""));
    const comparableCandidate = platform === "win32" ? candidate.toLowerCase() : candidate;
    const comparableRoot = platform === "win32" ? root.toLowerCase() : root;
    if (comparableCandidate === comparableRoot)
        return true;
    const rootWithSep = comparableRoot.endsWith(pathApi.sep) ? comparableRoot : `${comparableRoot}${pathApi.sep}`;
    return comparableCandidate.startsWith(rootWithSep);
}
function trackedPathsFromPorcelain(porcelain) {
    const lines = String(porcelain ?? "")
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter(Boolean);
    const out = [];
    for (const line of lines) {
        if (line.startsWith("?? "))
            continue;
        if (line.length < 3)
            continue;
        let rest = "";
        if (line.length >= 3 && line[2] === " ") {
            rest = line.slice(3);
        }
        else if (line.length >= 2 && line[1] === " ") {
            rest = line.slice(2);
        }
        else {
            continue;
        }
        if (!rest)
            continue;
        if (rest.includes(" -> ")) {
            const parts = rest.split(" -> ");
            for (const part of parts) {
                const normalized = normalizePorcelainPath(part);
                if (normalized)
                    out.push(normalized);
            }
            continue;
        }
        const normalized = normalizePorcelainPath(rest);
        if (normalized)
            out.push(normalized);
    }
    return out;
}
function isLikelyGitRelatedErrorText(text) {
    const t = String(text ?? "").toLowerCase();
    if (!t)
        return false;
    return (t.includes("git ") ||
        t.includes("fatal:") ||
        t.includes("pathspec") ||
        t.includes("worktree") ||
        t.includes("index.lock") ||
        t.includes("refusing to bootstrap") ||
        t.includes("uncommitted changes") ||
        t.includes("tracked/staged changes") ||
        t.includes("would be overwritten by checkout") ||
        t.includes("not a git repository"));
}
function stripBootstrapPrArgs(args) {
    const out = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === "--pr" || a === "--open-pr")
            continue;
        if (a === "--pr-base") {
            i++;
            continue;
        }
        out.push(a);
    }
    return out;
}
const IAS_SCOPED_STAGE_PATHS = [
    "docs/ias",
    "scripts/ias",
    "scripts/ias.cmd",
    "scripts/ias-runtime",
    ".agents",
    ".claude",
    ".codex",
    ".mcp.json",
    "AGENTS.md",
    "CLAUDE.md",
    ".gitignore",
];
function isIasScopedPath(pathname) {
    const p = normalizePorcelainPath(pathname);
    if (!p)
        return false;
    return IAS_SCOPED_STAGE_PATHS.some((base) => p === base || p.startsWith(`${base}/`));
}
async function gitAddIasScoped(repoRoot, extraPaths = []) {
    const extraNormalized = extraPaths
        .map((p) => String(p ?? "").trim().replace(/^\/+/, ""))
        .filter(Boolean);
    const candidates = [...IAS_SCOPED_STAGE_PATHS, ...extraNormalized]
        .map((p) => String(p ?? "").trim().replace(/^\/+/, ""))
        .filter(Boolean);
    const seen = new Set();
    const forced = [];
    const existing = [];
    for (const rel of candidates) {
        if (seen.has(rel))
            continue;
        seen.add(rel);
        if (extraNormalized.includes(rel)) {
            forced.push(rel);
            continue;
        }
        if (await fileExists(path.join(repoRoot, rel)))
            existing.push(rel);
    }
    const paths = [...existing, ...forced];
    if (paths.length === 0)
        return;
    await git(repoRoot, ["add", "-A", "--", ...paths]);
}
async function gitHasStagedIasScopedChangesComparedToRef(repoRoot, ref) {
    await gitAddIasScoped(repoRoot);
    try {
        await git(repoRoot, ["diff", "--cached", "--quiet", ref, "--", ...IAS_SCOPED_STAGE_PATHS]);
        return false;
    }
    catch (e) {
        const code = e && typeof e === "object" ? e.code : undefined;
        if (code === 1 || code === "1")
            return true;
        throw e;
    }
}
async function copyIasScopedPaths(sourceRoot, targetRoot) {
    for (const rel of IAS_SCOPED_STAGE_PATHS) {
        const src = path.join(sourceRoot, rel);
        if (!(await fileExists(src)))
            continue;
        const dest = path.join(targetRoot, rel);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        try {
            await fs.cp(src, dest, { recursive: true, force: true });
        }
        catch {
            // Best-effort; missing optional paths should not block.
        }
    }
}
async function ensureIasScaffoldInWorktree(sourceRoot, targetRoot) {
    const scriptPath = await resolveIasScriptPathForRoot(targetRoot);
    const docsPath = path.join(targetRoot, "docs", "ias");
    const scriptExists = Boolean(scriptPath);
    const docsExists = await fileExists(docsPath);
    if (!scriptExists || !docsExists) {
        await copyIasScopedPaths(sourceRoot, targetRoot);
    }
    const projectContextTarget = path.join(targetRoot, "docs", "ias", "project-context.md");
    if (!(await fileExists(projectContextTarget))) {
        const projectContextTemplate = path.join(sourceRoot, "docs", "ias", "templates", "project-context.md");
        if (await fileExists(projectContextTemplate)) {
            await fs.mkdir(path.dirname(projectContextTarget), { recursive: true });
            await fs.copyFile(projectContextTemplate, projectContextTarget);
        }
    }
}
async function hasIasProjectContext(repoRoot) {
    const projectContext = path.join(repoRoot, "docs", "ias", "project-context.md");
    return fileExists(projectContext);
}
async function snapshotIasScopedPaths(sourceRoot) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ias-scaffold-"));
    await copyIasScopedPaths(sourceRoot, tmpDir);
    const cleanup = async () => {
        try {
            await fs.rm(tmpDir, { recursive: true, force: true });
        }
        catch {
            // ignore
        }
    };
    return { snapshotRoot: tmpDir, cleanup };
}
async function createTempInstallWorktree(repoRoot, baseBranch) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ias-install-worktree-"));
    const base = String(baseBranch ?? "").trim();
    let baseRef = "HEAD";
    if (base) {
        if (await gitRefExists(repoRoot, `refs/remotes/origin/${base}`))
            baseRef = `origin/${base}`;
        else if (await gitRefExists(repoRoot, `refs/heads/${base}`))
            baseRef = base;
    }
    await git(repoRoot, ["worktree", "add", "--detach", tmpDir, baseRef], { timeout: 5 * 60_000 });
    const cleanup = async () => {
        try {
            await git(repoRoot, ["worktree", "remove", "--force", tmpDir], { timeout: 2 * 60_000 });
        }
        catch {
            // ignore
        }
        try {
            await fs.rm(tmpDir, { recursive: true, force: true });
        }
        catch {
            // ignore
        }
        try {
            await git(repoRoot, ["worktree", "prune"]);
        }
        catch {
            // ignore
        }
    };
    return { worktreeRoot: tmpDir, cleanup };
}
async function createTempInstallClone(repoRoot, baseBranch) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ias-install-clone-"));
    let originUrl = "";
    try {
        originUrl = await git(repoRoot, ["config", "--get", "remote.origin.url"]);
    }
    catch {
        originUrl = "";
    }
    if (!originUrl) {
        throw new Error("cannot create temp clone: missing git remote 'origin'");
    }
    const base = String(baseBranch ?? "").trim();
    const cloneArgs = ["clone", "--depth", "50"];
    if (base)
        cloneArgs.push("--branch", base);
    cloneArgs.push(originUrl, tmpDir);
    await execFileAsync("git", cloneArgs, gitSubprocessOptions({}, 10 * 60_000));
    const cleanup = async () => {
        try {
            await fs.rm(tmpDir, { recursive: true, force: true });
        }
        catch {
            // ignore
        }
    };
    return { worktreeRoot: tmpDir, cleanup };
}
async function readJsonFileIfExists(filePath) {
    try {
        const raw = await fs.readFile(filePath, "utf8");
        return JSON.parse(raw);
    }
    catch {
        return null;
    }
}
function normalizeTechItem(value) {
    const s = String(value ?? "").trim().toLowerCase();
    if (!s)
        return null;
    return s.length > 64 ? s.slice(0, 64) : s;
}
function normalizeKeyPath(value) {
    const s = String(value ?? "").trim().replace(/^\/+/, "");
    if (!s)
        return null;
    return s.length > 200 ? s.slice(0, 200) : s;
}
async function buildRepoContext(repoRoot) {
    const tech = new Set();
    const keyPaths = [];
    const trackedFiles = await git(repoRoot, ["ls-files"], { timeout: 120_000 });
    const files = trackedFiles
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 20_000);
    const fileSet = new Set(files);
    const topDirCounts = new Map();
    for (const f of files) {
        const parts = f.split("/");
        if (parts.length < 2)
            continue;
        const top = parts[0];
        topDirCounts.set(top, (topDirCounts.get(top) ?? 0) + 1);
    }
    const topDirs = Array.from(topDirCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(([dir]) => dir);
    for (const f of [
        "README.md",
        "package.json",
        "pnpm-lock.yaml",
        "yarn.lock",
        "package-lock.json",
        "tsconfig.json",
        "pyproject.toml",
        "requirements.txt",
        "go.mod",
        "Cargo.toml",
        "Dockerfile",
        "docker-compose.yml",
    ]) {
        if (!fileSet.has(f))
            continue;
        const norm = normalizeKeyPath(f);
        if (norm)
            keyPaths.push(norm);
    }
    for (const d of ["src", "apps", "packages", "server", "client", "backend", "frontend", "docs", ".github"]) {
        if (topDirs.includes(d)) {
            const norm = normalizeKeyPath(`${d}/`);
            if (norm && !keyPaths.includes(norm))
                keyPaths.push(norm);
        }
    }
    for (const d of topDirs) {
        const norm = normalizeKeyPath(`${d}/`);
        if (!norm)
            continue;
        if (keyPaths.includes(norm))
            continue;
        keyPaths.push(norm);
        if (keyPaths.length >= 50)
            break;
    }
    if (fileSet.has("package.json")) {
        tech.add("nodejs");
        if (fileSet.has("tsconfig.json") || files.some((f) => f.endsWith(".ts") || f.endsWith(".tsx")))
            tech.add("typescript");
        const pkg = await readJsonFileIfExists(path.join(repoRoot, "package.json"));
        const deps = {
            ...(pkg?.dependencies && typeof pkg.dependencies === "object" ? pkg.dependencies : {}),
            ...(pkg?.devDependencies && typeof pkg.devDependencies === "object" ? pkg.devDependencies : {}),
        };
        const depKeys = new Set(Object.keys(deps));
        if (depKeys.has("next"))
            tech.add("nextjs");
        if (depKeys.has("react"))
            tech.add("react");
        if (depKeys.has("convex"))
            tech.add("convex");
        if (depKeys.has("vite"))
            tech.add("vite");
        if (depKeys.has("express"))
            tech.add("express");
        if (depKeys.has("nestjs"))
            tech.add("nestjs");
    }
    if (fileSet.has("pyproject.toml") || fileSet.has("requirements.txt") || files.some((f) => f.endsWith(".py")))
        tech.add("python");
    if (fileSet.has("go.mod") || files.some((f) => f.endsWith(".go")))
        tech.add("go");
    if (fileSet.has("Cargo.toml") || files.some((f) => f.endsWith(".rs")))
        tech.add("rust");
    if (files.some((f) => f.endsWith(".java") || f.endsWith(".kt")))
        tech.add("jvm");
    if (fileSet.has("Dockerfile") || fileSet.has("docker-compose.yml"))
        tech.add("docker");
    const techStack = Array.from(tech)
        .map(normalizeTechItem)
        .filter(Boolean)
        .slice(0, 40);
    const summary = techStack.length > 0 ? `Detected: ${techStack.join(", ")}.` : "Detected: unknown stack.";
    return { summary, techStack, keyPaths: keyPaths.map(normalizeKeyPath).filter(Boolean).slice(0, 50) };
}
function safeAttachmentFileName(name, fallback) {
    const base = String(name ?? "").split(/[\\/]/).pop() || "";
    const cleaned = base
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");
    if (!cleaned || cleaned === "." || cleaned === "..")
        return fallback;
    return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned;
}
function declaredContentLengthBytes(headers) {
    const raw = headers.get("content-length")?.trim();
    if (!raw)
        return null;
    const declared = Number(raw);
    return Number.isSafeInteger(declared) && declared >= 0 ? declared : null;
}
export function assertCreateRunUploadAttachmentSize(sizeBytes, maxBytes = MAX_CREATE_RUN_UPLOAD_ATTACHMENT_BYTES) {
    if (typeof sizeBytes === "number" && sizeBytes > maxBytes) {
        throw new Error(`upload too large: ${sizeBytes} exceeds ${maxBytes}`);
    }
}
export async function readResponseBufferWithLimit(res, maxBytes) {
    const max = Math.max(0, Math.floor(maxBytes));
    if (!Number.isSafeInteger(max))
        throw new Error("invalid maxBytes");
    const declaredBytes = declaredContentLengthBytes(res.headers);
    if (declaredBytes !== null && declaredBytes > max) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`response too large: content-length ${declaredBytes} exceeds ${max}`);
    }
    if (!res.body) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > max)
            throw new Error(`response too large: ${buf.byteLength} exceeds ${max}`);
        return buf;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            const chunk = Buffer.from(value);
            total += chunk.byteLength;
            if (total > max) {
                await reader.cancel(`response too large: ${total} exceeds ${max}`);
                throw new Error(`response too large: ${total} exceeds ${max}`);
            }
            chunks.push(chunk);
        }
    }
    finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
}
async function writeRunRequirementsFile({ repoRoot, runRef, runDir, goal, links, requirementsText, acceptanceCriteria, hardConstraints, attachments, }) {
    const p = path.join(runDir, "requirements.md");
    const lines = [];
    lines.push("# Requirements");
    lines.push("");
    if (goal) {
        lines.push("## Goal");
        lines.push("");
        lines.push(goal);
        lines.push("");
    }
    if (hardConstraints.length > 0) {
        lines.push("## Hard constraints");
        lines.push("");
        for (const c of hardConstraints)
            lines.push(`- ${c}`);
        lines.push("");
    }
    if (acceptanceCriteria.length > 0) {
        lines.push("## Acceptance criteria");
        lines.push("");
        for (const a of acceptanceCriteria)
            lines.push(`- [ ] ${a}`);
        lines.push("");
    }
    if (links.length > 0) {
        lines.push("## Links");
        lines.push("");
        for (const l of links)
            lines.push(`- ${l}`);
        lines.push("");
    }
    if (attachments.length > 0) {
        lines.push("## Uploaded files");
        lines.push("");
        for (const a of attachments) {
            const rel = path.posix.join("docs", "ias", "runs", runRef, "attachments", a.fileName);
            lines.push(`- \`${rel}\``);
        }
        lines.push("");
    }
    if (requirementsText) {
        lines.push("## Notes");
        lines.push("");
        lines.push(requirementsText);
        lines.push("");
    }
    await writeText(p, lines.join("\n"));
}
async function createRunJobHttp({ cp, cfg, resolved, workspaceId, workerId, jobId, job, repoRoot, payload, maxMessageLen }) {
    const lockRes = await acquireRepoLock(repoRoot, { ttlMs: 10 * 60 * 1000 });
    if (!lockRes.ok) {
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            outcome: "blocked",
            outcomeReason: outcomeReasonV1({
                category: "blocked",
                code: "repo_locked",
                retryable: true,
                recommendedDelayMs: 60_000,
                summary: "Repo is locked by another process",
                details: { repoRoot },
            }),
            message: clip(REPO_LOCKED_MESSAGE, maxMessageLen),
        });
        return;
    }
    let effectiveRepoRoot = repoRoot;
    let cleanupWorktree = null;
    let resolutionUsed = null;
    let autosaveBranch = null;
    let scaffoldSnapshot = null;
    let cleanupSnapshot = null;
    try {
        const iasScaffoldRoot = await resolveIasScaffoldForRoot(repoRoot);
        if (!iasScaffoldRoot.scriptPath || !iasScaffoldRoot.docsExists) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "ias_not_installed",
                    retryable: true,
                    summary: "IAS is not installed in this repo",
                    details: { repoRoot },
                }),
                message: clip("IAS is not installed in this repo (missing scripts/ias or docs/ias). Run Install IAS first.", maxMessageLen),
            });
            return;
        }
        const networkAllowed = jobAllowsNetwork(job);
        if (networkAllowed) {
            try {
                await git(repoRoot, ["fetch", "--all", "--prune"], { timeout: 60_000 });
            }
            catch {
                // Best-effort; base/prefix heuristics tolerate stale refs.
            }
        }
        const workerPolicy = workerGitPolicyForRepo(cfg, job.repoId, resolved);
        const repoPolicy = await readIasGitPolicyFromRepo(repoRoot);
        const repoRecord = await fetchRepoRecordSafeHttp(cp, workspaceId, job.repoId);
        const consolePolicy = normalizeGitPolicy(repoRecord?.gitPolicy);
        const payloadBase = payload.baseBranch === undefined ? "auto" : String(payload.baseBranch ?? "").trim();
        const payloadPrefix = payload.branchPrefix === undefined ? "auto" : String(payload.branchPrefix ?? "").trim();
        const { baseBranch, branchPrefix } = await resolveGitBaseAndPrefix({
            repoRoot,
            payloadBase,
            payloadPrefix,
            workerPolicy,
            consolePolicy,
            repoPolicy,
        });
        const startBranch = optionalPromptBoolean(payload.startBranch, true);
        const openPr = payload.openPr === undefined ? Boolean(repoPolicy?.pr?.openPr ?? consolePolicy?.pr?.openPr ?? false) : optionalPromptBoolean(payload.openPr);
        const push = optionalPromptBoolean(payload.push, openPr);
        const draft = payload.draft === undefined ? Boolean(repoPolicy?.pr?.draft ?? consolePolicy?.pr?.draft ?? false) : optionalPromptBoolean(payload.draft);
        const kickoff = optionalPromptBoolean(payload.kickoff);
        const kickoffPromptRaw = payload.kickoffPrompt === undefined ? "" : String(payload.kickoffPrompt ?? "");
        // RUN_REF_MAX (64) minus date-prefix length ("YYYYMMDD-" = 9) → max slug = 55
        const RUN_SLUG_MAX = 55;
        const slugRaw = normalizeRunRefFromSlug(payload.runSlug);
        const slug = slugRaw && slugRaw.length > RUN_SLUG_MAX ? slugRaw.slice(0, RUN_SLUG_MAX).replace(/-$/, "") : slugRaw;
        if (!slug) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "invalid_payload_run_slug",
                    retryable: false,
                    summary: "create_run payload missing/invalid runSlug",
                }),
                message: clip("create_run payload missing runSlug (kebab-case)", maxMessageLen),
            });
            return;
        }
        try {
            const porcelain = await git(repoRoot, ["status", "--porcelain=v1"]);
            const trackedPaths = trackedPathsFromPorcelain(porcelain);
            if (trackedPaths.length > 0) {
                const iasDirtyPaths = trackedPaths.filter((p) => isIasScopedPath(p));
                const allIasScoped = iasDirtyPaths.length === trackedPaths.length;
                if (allIasScoped) {
                    const shortJobId = String(jobId ?? "").split("/").pop() || "job";
                    const dateStamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
                    autosaveBranch = `ias/autosave/${dateStamp}-${shortJobId}`;
                    await git(repoRoot, ["checkout", "-B", autosaveBranch], { timeout: 60_000 });
                    await gitAddIasScoped(repoRoot, iasDirtyPaths);
                    const staged = await git(repoRoot, ["diff", "--cached", "--name-only"]);
                    if (String(staged ?? "").trim()) {
                        await git(repoRoot, ["commit", "-m", `IAS: autosave ${autosaveBranch}`], { timeout: 60_000 });
                    }
                    resolutionUsed = "autosave_branch";
                    if (!(await hasIasProjectContext(repoRoot))) {
                        const wt = await createTempInstallWorktree(repoRoot, baseBranch);
                        effectiveRepoRoot = wt.worktreeRoot;
                        cleanupWorktree = wt.cleanup;
                        await ensureIasScaffoldInWorktree(repoRoot, effectiveRepoRoot);
                    }
                }
                else {
                    const wt = await createTempInstallWorktree(repoRoot, baseBranch);
                    effectiveRepoRoot = wt.worktreeRoot;
                    cleanupWorktree = wt.cleanup;
                    await ensureIasScaffoldInWorktree(repoRoot, effectiveRepoRoot);
                    resolutionUsed = "worktree_isolated";
                }
            }
        }
        catch {
            // Best-effort; start-branch will surface git failures.
        }
        let iasScript = await resolveIasScriptPathForRoot(effectiveRepoRoot);
        if (!iasScript) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "ias_not_installed",
                    retryable: true,
                    summary: "IAS is not installed in the effective repo/worktree",
                    details: { repoRoot: effectiveRepoRoot },
                }),
                message: clip("IAS is not installed in this repo (missing scripts/ias or docs/ias). Run Install IAS first.", maxMessageLen),
            });
            return;
        }
        if (startBranch) {
            try {
                const snapshot = await snapshotIasScopedPaths(repoRoot);
                scaffoldSnapshot = snapshot.snapshotRoot;
                cleanupSnapshot = snapshot.cleanup;
            }
            catch {
                // ignore snapshot failures
            }
        }
        const goal = payload.goal === undefined ? "" : String(payload.goal ?? "").trim();
        const requirementsText = payload.requirementsText === undefined ? "" : String(payload.requirementsText ?? "").trim();
        const links = Array.isArray(payload.links) ? payload.links.map((s) => String(s).trim()).filter(Boolean) : [];
        const acceptanceCriteria = Array.isArray(payload.acceptanceCriteria)
            ? payload.acceptanceCriteria.map((s) => String(s).trim()).filter(Boolean)
            : [];
        const hardConstraints = Array.isArray(payload.hardConstraints)
            ? payload.hardConstraints.map((s) => String(s).trim()).filter(Boolean)
            : [];
        const uploads = Array.isArray(payload.uploadIds) ? payload.uploadIds.map((s) => String(s).trim()).filter(Boolean) : [];
        if (!networkAllowed) {
            const requiredBy = [];
            if (push)
                requiredBy.push("push");
            if (openPr)
                requiredBy.push("open_pr");
            if (uploads.length > 0)
                requiredBy.push("uploads");
            if (requiredBy.length > 0) {
                await failNetworkRequired({
                    cp,
                    workspaceId,
                    workerId,
                    jobId,
                    jobKind: "create_run",
                    requiredBy,
                    maxMessageLen,
                });
                return;
            }
        }
        let legacyStartBranchUsedExistingBranch = null;
        try {
            if (startBranch) {
                await execIasScript(iasScript, ["start-branch", slug, "--base", baseBranch, "--prefix", branchPrefix], { timeout: 60_000 });
            }
        }
        catch (e) {
            // Real-world robustness: older bootstrapped repos may have an outdated `scripts/ias` without branch-exists idempotency.
            // If `start-branch` failed because the branch already exists, try to switch to it and continue.
            const message = e instanceof Error ? e.message : String(e);
            const existingBranch = (() => {
                const m = String(message ?? "").match(/cannot create branch:\s*([^\s]+)/);
                return m?.[1] ? String(m[1]).trim() : null;
            })();
            const refExists = async (ref) => {
                try {
                    await git(effectiveRepoRoot, ["show-ref", "--verify", "--quiet", ref]);
                    return true;
                }
                catch {
                    return false;
                }
            };
            if (existingBranch && (await refExists(`refs/heads/${existingBranch}`))) {
                let switched = false;
                try {
                    await git(effectiveRepoRoot, ["switch", existingBranch], { timeout: 60_000 });
                    switched = true;
                }
                catch {
                    try {
                        await git(effectiveRepoRoot, ["checkout", existingBranch], { timeout: 60_000 });
                        switched = true;
                    }
                    catch {
                        // Fall through to failure below.
                    }
                }
                if (switched)
                    legacyStartBranchUsedExistingBranch = existingBranch;
            }
            if (!legacyStartBranchUsedExistingBranch) {
                await cp.completeJob({
                    workspaceId,
                    jobId,
                    workerId,
                    outcome: "failed",
                    outcomeReason: outcomeReasonV1({
                        category: "failed",
                        code: "start_branch_failed",
                        retryable: true,
                        summary: "Failed to create run branch",
                        details: { repoRoot },
                    }),
                    message: clip(`failed to create run branch: ${message}`, maxMessageLen),
                });
                return;
            }
        }
        if (scaffoldSnapshot) {
            try {
                await ensureIasScaffoldInWorktree(scaffoldSnapshot, effectiveRepoRoot);
            }
            catch {
                // ignore
            }
        }
        if (startBranch) {
            const refreshedIasScript = await resolveIasScriptPathForRoot(effectiveRepoRoot);
            if (refreshedIasScript) {
                iasScript = refreshedIasScript;
            }
            else {
                await cp.completeJob({
                    workspaceId,
                    jobId,
                    workerId,
                    outcome: "failed",
                    outcomeReason: outcomeReasonV1({
                        category: "failed",
                        code: "ias_not_installed",
                        retryable: true,
                        summary: "IAS is not installed in the effective repo/worktree after branch checkout",
                        details: { repoRoot: effectiveRepoRoot },
                    }),
                    message: clip("IAS is not installed in this repo after branch checkout (missing scripts/ias). Run Install IAS first.", maxMessageLen),
                });
                return;
            }
        }
        let runRef = await findRunRefForSlug(effectiveRepoRoot, slug);
        if (!runRef) {
            try {
                await execIasScript(iasScript, ["new-run", slug], { timeout: 60_000 });
                runRef = await findRunRefForSlug(effectiveRepoRoot, slug);
            }
            catch (e) {
                await cp.completeJob({
                    workspaceId,
                    jobId,
                    workerId,
                    outcome: "failed",
                    outcomeReason: outcomeReasonV1({
                        category: "failed",
                        code: "run_creation_failed",
                        retryable: true,
                        summary: "Failed to scaffold run directory",
                        details: redactOutcomeDetails({
                            command: `scripts/ias new-run ${slug}`,
                            stderr: e instanceof Error ? e.message : String(e),
                        }),
                    }),
                    message: clip(`failed to create run: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
                });
                return;
            }
        }
        if (!runRef) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "run_ref_not_resolved",
                    retryable: true,
                    summary: "Run was created but runRef could not be determined",
                    details: redactOutcomeDetails({ repoPath: effectiveRepoRoot, branchName: slug }),
                }),
                message: clip("run created but runRef could not be resolved", maxMessageLen),
            });
            return;
        }
        const currentBranch = await git(effectiveRepoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "");
        if (!currentBranch.trim()) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "branch_not_created",
                    retryable: true,
                    summary: "Branch was not created or could not be resolved after create_run",
                    details: redactOutcomeDetails({ repoPath: effectiveRepoRoot, branchName: slug }),
                }),
                message: clip("create_run could not resolve current branch after branch creation", maxMessageLen),
            });
            return;
        }
        const runDir = path.join(effectiveRepoRoot, "docs", "ias", "runs", runRef);
        const runLogPath = path.join(effectiveRepoRoot, "docs", "ias", "runs", `${runRef}.md`);
        const attachmentsDir = path.join(runDir, "attachments");
        await fs.mkdir(attachmentsDir, { recursive: true });
        const downloaded = [];
        const downloadTimeoutMs = 120_000;
        for (const uploadId of uploads) {
            try {
                const info = await cp.getUploadDownloadUrl({ workspaceId, uploadId });
                const downloadUrl = info?.downloadUrl ? String(info.downloadUrl) : "";
                if (!downloadUrl)
                    throw new Error("missing downloadUrl");
                assertCreateRunUploadAttachmentSize(info?.sizeBytes);
                const originalName = info?.fileName ? String(info.fileName) : "";
                const fileName = safeAttachmentFileName(originalName, `upload-${uploadId}`);
                const res = await fetchWithTimeout({ url: downloadUrl, timeoutMs: downloadTimeoutMs });
                if (!res.ok)
                    throw new Error(`download failed: HTTP ${res.status}`);
                const buf = await readResponseBufferWithLimit(res, MAX_CREATE_RUN_UPLOAD_ATTACHMENT_BYTES);
                await fs.writeFile(path.join(attachmentsDir, fileName), buf);
                downloaded.push({ uploadId, fileName });
            }
            catch (e) {
                await cp.completeJob({
                    workspaceId,
                    jobId,
                    workerId,
                    outcome: "failed",
                    outcomeReason: outcomeReasonV1({
                        category: "failed",
                        code: "upload_download_failed",
                        retryable: true,
                        summary: "Failed to download one of the uploaded artifacts",
                        details: redactOutcomeDetails({
                            summary: `uploadId=${uploadId}`,
                            stderr: e instanceof Error ? e.message : String(e),
                        }),
                    }),
                    message: clip(`failed to download upload ${uploadId}: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
                });
                return;
            }
        }
        try {
            if (goal) {
                let log = await readText(runLogPath);
                log = replaceFirstLine(log, /^## Goal\\s*$/m, "## Goal\n\n" + goal + "\n");
                await writeText(runLogPath, log);
            }
            const intakePath = path.join(runDir, "intake.md");
            if (await fileExists(intakePath)) {
                let intake = await readText(intakePath);
                if (hardConstraints.length > 0) {
                    intake = injectBulletsUnderHeader(intake, "## Non-negotiable constraints (hard constraints)", hardConstraints);
                }
                if (links.length > 0 || downloaded.length > 0) {
                    const ctx = [];
                    if (links.length > 0)
                        ctx.push(...links);
                    if (downloaded.length > 0) {
                        for (const a of downloaded)
                            ctx.push(`docs/ias/runs/${runRef}/attachments/${a.fileName}`);
                    }
                    intake = injectBulletsUnderHeader(intake, "## Context and inputs", ctx);
                }
                if (acceptanceCriteria.length > 0) {
                    intake = injectBulletsUnderHeader(intake, "## Success criteria", acceptanceCriteria);
                }
                await writeText(intakePath, intake);
            }
            const acceptancePath = path.join(runDir, "acceptance-criteria.md");
            if (await fileExists(acceptancePath)) {
                let ac = await readText(acceptancePath);
                if (hardConstraints.length > 0)
                    ac = injectBulletsUnderHeader(ac, "## Non-negotiables (hard constraints)", hardConstraints);
                if (acceptanceCriteria.length > 0) {
                    const items = acceptanceCriteria.map((a) => `[ ] ${a}`);
                    ac = replaceBulletsInSection(ac, "## Success criteria (checklist)", items, { checkbox: true });
                }
                await writeText(acceptancePath, ac);
            }
            await writeRunRequirementsFile({
                repoRoot: effectiveRepoRoot,
                runRef,
                runDir,
                goal,
                links,
                requirementsText,
                acceptanceCriteria,
                hardConstraints,
                attachments: downloaded,
            });
            const runStatePath = path.join(runDir, "run-state.md");
            if (await fileExists(runStatePath)) {
                let rs = await readText(runStatePath);
                const iso = new Date().toISOString().slice(0, 10);
                rs = replaceFirstLine(rs, /^- last_updated:\\s.*$/m, `- last_updated: ${iso}`);
                rs = replaceFirstLine(rs, /^- current_milestone:\\s.*$/m, `- current_milestone: M0`);
                const branch = await git(effectiveRepoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "");
                if (branch)
                    rs = replaceFirstLine(rs, /^- branch:\\s.*$/m, `- branch: ${branch}`);
                await writeText(runStatePath, rs);
            }
        }
        catch (e) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "run_artifacts_write_failed",
                    retryable: true,
                    summary: "Failed to write run artifacts",
                    details: redactOutcomeDetails({
                        repoPath: effectiveRepoRoot,
                        stderr: e instanceof Error ? e.message : String(e),
                    }),
                }),
                message: clip(`failed to write run artifacts: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
            });
            return;
        }
        let prSkippedReason = null;
        let prUrl = null;
        try {
            const runStagePaths = [`docs/ias/runs/${runRef}.md`, `docs/ias/runs/${runRef}`];
            const dirty = await git(effectiveRepoRoot, ["status", "--porcelain", "--", ...runStagePaths]);
            if (dirty) {
                await git(effectiveRepoRoot, ["add", "-A", "--", ...runStagePaths]);
                const stillDirty = await git(effectiveRepoRoot, ["diff", "--cached", "--name-only", "--", ...runStagePaths]);
                if (stillDirty) {
                    await git(effectiveRepoRoot, ["commit", "-m", `IAS: start run ${runRef}`]);
                }
            }
            if (push || openPr) {
                try {
                    await git(effectiveRepoRoot, ["push", "-u", "origin", "HEAD"], { timeout: 10 * 60_000 });
                }
                catch (e) {
                    if (!isNonFastForwardPushError(e))
                        throw e;
                    const recovered = await recoverCreateRunRemoteBranchPush({
                        repoRoot: effectiveRepoRoot,
                        branchName: currentBranch,
                        runStagePaths,
                    });
                    if (recovered.ok) {
                        // Existing matching run artifacts are enough to make this retry idempotent.
                    }
                    else if (recovered.reason === "remote_branch_diverged") {
                        await cp.completeJob({
                            workspaceId,
                            jobId,
                            workerId,
                            outcome: "blocked",
                            outcomeReason: outcomeReasonV1({
                                category: "blocked",
                                code: "create_run_remote_branch_diverged",
                                retryable: true,
                                summary: "Remote run branch already exists with different run artifacts",
                                details: redactOutcomeDetails({
                                    branchName: currentBranch,
                                    runRef,
                                    paths: runStagePaths,
                                }),
                            }),
                            message: clip(`remote run branch ${currentBranch} already exists with different run artifacts for ${runRef}; inspect or rename the branch, then retry create_run`, maxMessageLen),
                        });
                        return;
                    }
                    else {
                        throw e;
                    }
                }
            }
            if (openPr) {
                try {
                    const args = ["pr", "create", "--base", baseBranch, "--fill"];
                    if (draft)
                        args.push("--draft");
                    const res = await execFileAsync("gh", args, ghSubprocessOptions({ cwd: effectiveRepoRoot }));
                    prUrl = extractFirstPrUrl(res.stdout) ?? extractFirstPrUrl(res.stderr);
                }
                catch (e) {
                    const message = e instanceof Error ? e.message : String(e);
                    if (message.includes("ENOENT") || message.toLowerCase().includes("not found")) {
                        prSkippedReason = "gh not found; pushed branch but did not open PR";
                    }
                    else {
                        prSkippedReason = `failed to open PR: ${message}`;
                    }
                }
            }
        }
        catch (e) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "git_commit_push_failed",
                    retryable: true,
                    summary: "Git commit or push failed while finalizing create_run",
                    details: redactOutcomeDetails({
                        command: "git add/commit/push",
                        stderr: e instanceof Error ? e.message : String(e),
                    }),
                }),
                message: clip(`git commit/push failed: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
            });
            return;
        }
        let commitSha = null;
        let changedPaths = null;
        try {
            commitSha = await git(effectiveRepoRoot, ["rev-parse", "HEAD"]);
            const names = await git(effectiveRepoRoot, ["show", "--name-only", "--pretty=", "HEAD"]);
            changedPaths = names
                .split("\n")
                .map((s) => s.trim())
                .filter(Boolean);
        }
        catch {
            commitSha = null;
            changedPaths = null;
        }
        let runId = null;
        try {
            const out = await cp.upsertRun({
                workspaceId,
                repoId: job.repoId,
                runRef,
                status: "idle",
                currentMilestone: "M0",
                runStatePath: `docs/ias/runs/${runRef}/run-state.md`,
            });
            runId = out?.runId ? normalizeConvexId(out.runId) ?? String(out.runId) : null;
        }
        catch {
            runId = null;
        }
        let kickoffJobId = null;
        const kickoffWouldTargetMissingLocalRunDir = Boolean(kickoff && runId) && resolutionUsed === "worktree_isolated" && effectiveRepoRoot !== repoRoot;
        if (kickoffWouldTargetMissingLocalRunDir) {
            const msgParts = [
                `created runRef=${runRef}`,
                "kickoff work not queued: run artifacts were created in a temporary worktree because the mapped repo has dirty tracked files",
                `clean or switch the mapped repo to ${currentBranch.trim()} before starting work`,
            ];
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                ...(runId ? { runId } : {}),
                outcome: "blocked",
                outcomeReason: outcomeReasonV1({
                    category: "blocked",
                    code: "worktree_isolated_kickoff_not_queued",
                    retryable: true,
                    summary: "Kickoff work was not queued because run artifacts exist only in a temporary worktree",
                    details: {
                        repoRoot,
                        worktreeRoot: effectiveRepoRoot,
                        branch: currentBranch.trim() || undefined,
                        runRef,
                    },
                }),
                message: clip(msgParts.join(" • "), maxMessageLen),
                evidence: {
                    runRef,
                    runStatePath: `docs/ias/runs/${runRef}/run-state.md`,
                    ...(commitSha ? { commitSha: commitSha ?? undefined } : {}),
                    ...(prUrl ? { prUrl: prUrl ?? undefined } : {}),
                    ...(changedPaths ? { changedPaths: changedPaths ?? undefined } : {}),
                },
            });
            return;
        }
        if (kickoff && runId) {
            try {
                const kickoffPrompt = kickoffPromptRaw && kickoffPromptRaw.trim()
                    ? kickoffPromptRaw.trim()
                    : "Fill run artifacts, propose the next milestone, and queue the next PR-sized job.";
                const out = await cp.enqueueJob({
                    workspaceId,
                    repoId: job.repoId,
                    runId,
                    kind: "work",
                    prompt: kickoffPrompt,
                    requirements: {
                        executionMode: "hybrid",
                        modelPolicy: "require_5_2",
                        writeRequired: true,
                        networkRequired: false,
                    },
                    priority: 150,
                });
                kickoffJobId = out?.jobId ? normalizeConvexId(out.jobId) ?? String(out.jobId) : null;
            }
            catch {
                kickoffJobId = null;
            }
        }
        const msgParts = [];
        msgParts.push(`created runRef=${runRef}`);
        if (legacyStartBranchUsedExistingBranch)
            msgParts.push(`start-branch: switched to existing branch (${legacyStartBranchUsedExistingBranch})`);
        if (kickoffJobId)
            msgParts.push(`kickoffJobId=${kickoffJobId}`);
        if (prSkippedReason)
            msgParts.push(prSkippedReason);
        const evidence = {
            runRef,
            runStatePath: `docs/ias/runs/${runRef}/run-state.md`,
            ...(commitSha ? { commitSha: commitSha ?? undefined } : {}),
            ...(prUrl ? { prUrl: prUrl ?? undefined } : {}),
            ...(changedPaths ? { changedPaths: changedPaths ?? undefined } : {}),
        };
        const completionReason = resolutionUsed === "autosave_branch"
            ? outcomeReasonV1({
                category: "done",
                code: "autosave_branch",
                retryable: false,
                summary: "Committed IAS-scoped dirty changes on an autosave branch before create_run",
                details: {
                    repoRoot,
                    autosaveBranch: autosaveBranch ?? undefined,
                    ...(effectiveRepoRoot !== repoRoot ? { worktreeRoot: effectiveRepoRoot } : {}),
                },
            })
            : resolutionUsed === "worktree_isolated"
                ? outcomeReasonV1({
                    category: "done",
                    code: "worktree_isolated",
                    retryable: false,
                    summary: "Used a temporary worktree to avoid dirty tracked files",
                    details: { repoRoot, worktreeRoot: effectiveRepoRoot },
                })
                : undefined;
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            ...(runId ? { runId } : {}),
            outcome: "done",
            ...(completionReason ? { outcomeReason: completionReason } : {}),
            message: msgParts.length > 0 ? clip(msgParts.join(" • "), maxMessageLen) : undefined,
            evidence,
        });
    }
    finally {
        try {
            if (cleanupWorktree)
                await cleanupWorktree();
        }
        catch (e) {
            errorControlPlaneWorker({
                event: "control_plane_worker.temp_worktree_cleanup_failed",
                operation: "cleanup_temp_worktree",
                error: e,
            });
        }
        try {
            if (cleanupSnapshot)
                await cleanupSnapshot();
        }
        catch (e) {
            errorControlPlaneWorker({
                event: "control_plane_worker.scaffold_snapshot_cleanup_failed",
                operation: "cleanup_scaffold_snapshot",
                error: e,
            });
        }
        try {
            await releaseRepoLock(repoRoot, { owner: lockRes.lock.owner });
        }
        catch (e) {
            errorControlPlaneWorker({
                event: "control_plane_worker.repo_lock_release_failed",
                operation: "release_repo_lock",
                error: e,
            });
        }
    }
}
function normalizeStringList(value, { maxItems, maxLen }) {
    const raw = Array.isArray(value) ? value : [];
    const out = [];
    for (const v of raw) {
        const s = String(v ?? "").trim();
        if (!s)
            continue;
        out.push(s.length > maxLen ? s.slice(0, maxLen) : s);
        if (out.length >= maxItems)
            break;
    }
    return out;
}
// Note: repo-context markdown editing helpers live in `repo-context-init.mts` (test-covered).
async function initRepoContextJobHttp({ cp, cfg, resolved, workspaceId, workerId, jobId, job, repoRoot, payload, maxMessageLen }) {
    const lockRes = await acquireRepoLock(repoRoot, { ttlMs: 10 * 60 * 1000 });
    if (!lockRes.ok) {
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            outcome: "blocked",
            outcomeReason: outcomeReasonV1({
                category: "blocked",
                code: "repo_locked",
                retryable: true,
                recommendedDelayMs: 60_000,
                summary: "Repo is locked by another process",
                details: { repoRoot },
            }),
            message: clip(REPO_LOCKED_MESSAGE, maxMessageLen),
        });
        return;
    }
    let effectiveRepoRoot = repoRoot;
    let cleanupWorktree = null;
    // --- LUC-145: validate checkout state and checkout default branch ---
    let _origBranch = null;
    let _originalBranchHasIasScaffold = false;
    try {
        const defaultBranch = await detectDefaultBranch(repoRoot);
        let currentBranch = null;
        try {
            currentBranch = await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
        }
        catch {
            // detached HEAD or bare — leave as-is
        }
        if (currentBranch && currentBranch !== "HEAD") {
            const originalScaffold = await resolveIasScaffoldForRoot(repoRoot);
            _originalBranchHasIasScaffold = Boolean(originalScaffold.scriptPath && originalScaffold.docsExists);
        }
        // Dirty primary checkouts require an explicit operator action before branch switching.
        const porcelainPre = await git(repoRoot, ["status", "--porcelain=v1"]).catch(() => "");
        if (porcelainPre.trim()) {
            try {
                await cp.completeJob({
                    workspaceId,
                    jobId,
                    workerId,
                    outcome: "blocked",
                    outcomeReason: outcomeReasonV1({
                        category: "blocked",
                        code: "dirty_checkout_requires_operator_action",
                        retryable: false,
                        summary: "init_repo_context requires operator action for a dirty checkout",
                        details: {
                            currentBranch: currentBranch ?? undefined,
                            defaultBranch,
                        },
                    }),
                    message: clip("init_repo_context blocked: local changes would be rewritten; clean, stash, or move them explicitly before retrying", maxMessageLen),
                });
            }
            finally {
                try {
                    await releaseRepoLock(repoRoot, { owner: lockRes.lock.owner });
                }
                catch (e) {
                    errorControlPlaneWorker({
                        event: "control_plane_worker.repo_lock_release_failed",
                        operation: "release_repo_lock",
                        error: e,
                    });
                }
            }
            return;
        }
        // Checkout default branch if not already on it
        if (currentBranch && currentBranch !== defaultBranch && currentBranch !== "HEAD") {
            _origBranch = currentBranch;
            try {
                await git(repoRoot, ["checkout", defaultBranch], { timeout: 60_000 });
                console.log(`[agent] init_repo_context: checked out default branch ${defaultBranch} (was ${currentBranch})`);
            }
            catch (e) {
                warnControlPlaneWorker({
                    event: "control_plane_worker.init_repo_default_branch_checkout_failed",
                    operation: "init_repo_context_checkout_default_branch",
                    error: e,
                    branchName: defaultBranch,
                });
                _origBranch = null; // don't try to restore if checkout failed
            }
        }
    }
    catch (e) {
        // Best-effort; don't block the job if branch detection fails
        warnControlPlaneWorker({
            event: "control_plane_worker.init_repo_preflight_failed",
            operation: "init_repo_context_preflight",
            error: e,
        });
    }
    // --- end LUC-145 ---
    // --- Sync local clone before scaffold check ---
    // The scaffold (scripts/ias, docs/ias/) may only exist on origin (e.g. install_ias
    // auto-merged) but the local clone was never updated. Fetch+pull BEFORE the check.
    const networkAllowed = jobAllowsNetwork(job);
    if (networkAllowed) {
        try {
            await git(repoRoot, ["fetch", "--all", "--prune"], { timeout: 60_000 });
        }
        catch {
            // Best-effort — network may be unavailable.
        }
        try {
            await git(repoRoot, ["pull", "--ff-only"], { timeout: 60_000 });
        }
        catch {
            // Best-effort — may fail on diverged branches; scaffold check will still run on local state.
        }
    }
    // --- end sync ---
    try {
        let scaffold = await resolveIasScaffoldForRoot(repoRoot);
        if ((!scaffold.scriptPath || !scaffold.docsExists) && _origBranch && _originalBranchHasIasScaffold) {
            try {
                await git(repoRoot, ["checkout", _origBranch], { timeout: 60_000 });
                console.log(`[agent] init_repo_context: restored ${_origBranch} because default branch lacks IAS scaffold`);
                scaffold = await resolveIasScaffoldForRoot(repoRoot);
            }
            catch (e) {
                warnControlPlaneWorker({
                    event: "control_plane_worker.init_repo_restore_scaffold_branch_failed",
                    operation: "init_repo_context_restore_scaffold_branch",
                    error: e,
                    branchName: _origBranch,
                });
            }
        }
        if (!scaffold.scriptPath || !scaffold.docsExists) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "ias_not_installed",
                    retryable: true,
                    summary: "IAS is not installed in this repo",
                    details: { repoRoot },
                }),
                message: clip("IAS is not installed in this repo (missing scripts/ias or docs/ias). Run Install IAS first.", maxMessageLen),
            });
            return;
        }
        const iasScript = scaffold.scriptPath;
        const workerPolicy = workerGitPolicyForRepo(cfg, job.repoId, resolved);
        const repoPolicy = await readIasGitPolicyFromRepo(repoRoot);
        const repoRecord = await fetchRepoRecordSafeHttp(cp, workspaceId, job.repoId);
        const consolePolicy = normalizeGitPolicy(repoRecord?.gitPolicy);
        const payloadBase = payload.baseBranch === undefined ? "auto" : String(payload.baseBranch ?? "").trim();
        const payloadPrefix = payload.branchPrefix === undefined ? "auto" : String(payload.branchPrefix ?? "").trim();
        const { baseBranch, branchPrefix } = await resolveGitBaseAndPrefix({
            repoRoot,
            payloadBase,
            payloadPrefix,
            workerPolicy,
            consolePolicy,
            repoPolicy,
        });
        const openPr = payload.openPr === undefined ? Boolean(repoPolicy?.pr?.openPr ?? consolePolicy?.pr?.openPr ?? false) : optionalPromptBoolean(payload.openPr);
        const push = optionalPromptBoolean(payload.push, openPr);
        const draft = payload.draft === undefined ? Boolean(repoPolicy?.pr?.draft ?? consolePolicy?.pr?.draft ?? false) : optionalPromptBoolean(payload.draft);
        const force = optionalPromptBoolean(payload.force);
        if (!networkAllowed && (push || openPr)) {
            await failNetworkRequired({
                cp,
                workspaceId,
                workerId,
                jobId,
                jobKind: "init_repo_context",
                requiredBy: [push ? "push" : null, openPr ? "open_pr" : null],
                maxMessageLen,
            });
            return;
        }
        // If we need to commit, ensure we aren't clobbering tracked changes: use a detached worktree.
        const willCommit = Boolean(openPr || push);
        try {
            const porcelain = await git(repoRoot, ["status", "--porcelain=v1"]);
            if (willCommit && hasTrackedChangesFromPorcelain(porcelain)) {
                const wt = await createTempInstallWorktree(repoRoot, baseBranch);
                effectiveRepoRoot = wt.worktreeRoot;
                cleanupWorktree = wt.cleanup;
                const wtIasScript = await resolveIasScriptPathForRoot(effectiveRepoRoot);
                const wtIasDocs = path.join(effectiveRepoRoot, "docs", "ias");
                if (!wtIasScript || !(await fileExists(wtIasDocs))) {
                    await cp.completeJob({
                        workspaceId,
                        jobId,
                        workerId,
                        outcome: "failed",
                        outcomeReason: outcomeReasonV1({
                            category: "failed",
                            code: "ias_not_installed",
                            retryable: true,
                            summary: "IAS scaffold is missing from the effective branch/worktree",
                            details: { repoRoot: effectiveRepoRoot, baseBranch },
                        }),
                        message: clip(`IAS scaffold is missing on ${baseBranch || "the selected base branch"}. Merge/bootstrap IAS on that branch, then retry Build Context.`, maxMessageLen),
                    });
                    return;
                }
            }
        }
        catch {
            // ignore
        }
        const baseGoal = String(payload.baseGoal ?? "").trim();
        if (!baseGoal) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "missing_base_goal",
                    retryable: false,
                    summary: "init_repo_context missing baseGoal",
                }),
                message: clip("init_repo_context payload missing baseGoal", maxMessageLen),
            });
            return;
        }
        const engagementType = payload.engagementType === "brownfield" ? "brownfield" : "greenfield";
        const production = optionalPromptBoolean(payload.production);
        const deployedVersionRef = production ? String(payload.deployedVersionRef ?? "").trim() : "";
        if (production && (!deployedVersionRef || deployedVersionRef === "n/a")) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "missing_deployed_version_ref",
                    retryable: false,
                    summary: "production repo context init missing deployedVersionRef",
                }),
                message: clip("production repo context init requires a deployedVersionRef (not n/a)", maxMessageLen),
            });
            return;
        }
        const sensitiveData = String(payload.sensitiveData ?? "none").trim() || "none";
        const inputs = normalizeStringList(payload.inputs, { maxItems: 40, maxLen: 400 });
        const hardConstraints = normalizeStringList(payload.hardConstraints, { maxItems: 40, maxLen: 240 });
        const mcpPackRaw = payload?.mcp?.pack ? String(payload.mcp.pack) : null;
        const mcpPack = mcpPackRaw === "research_pro" || mcpPackRaw === "devdocs" || mcpPackRaw === "custom" ? mcpPackRaw : mcpPackRaw === null ? null : "none";
        const mcpBudget = payload?.mcp?.maxCallsPerTask === undefined ? null : Number(payload?.mcp?.maxCallsPerTask);
        const mcpServers = normalizeMcpServers(payload?.mcp?.servers);
        const includeMcpInRepo = payload?.version === 2 && optionalPromptBoolean(payload?.mcp?.includeInRepo) && mcpPack !== "none" && mcpPack !== null && mcpServers.length > 0;
        if (hardConstraints.length === 0) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "missing_hard_constraints",
                    retryable: false,
                    summary: "repo context init requires at least one hard constraint",
                }),
                message: clip("repo context init requires at least one hard constraint", maxMessageLen),
            });
            return;
        }
        if ((production || engagementType === "brownfield") && inputs.length === 0) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "missing_inputs",
                    retryable: false,
                    summary: "repo context init requires at least one input link/note for production or brownfield",
                }),
                message: clip("repo context init requires at least one input link/note for production or brownfield", maxMessageLen),
            });
            return;
        }
        let prUrl = null;
        let prSkippedReason = null;
        let alreadyUpToDate = false;
        let branchName = null;
        let branchNeedsRefresh = false;
        let remoteBranchExists = false;
        let localBranchExists = false;
        let existingBranchRef = null;
        // Reruns should reapply the deterministic context transform on top of the
        // current base branch so newer scaffold updates are not skipped.
        if (willCommit) {
            const refExists = async (ref) => {
                try {
                    await git(effectiveRepoRoot, ["show-ref", "--verify", "--quiet", ref]);
                    return true;
                }
                catch {
                    return false;
                }
            };
            let baseRef = "HEAD";
            if (baseBranch) {
                if (await refExists(`refs/remotes/origin/${baseBranch}`))
                    baseRef = `origin/${baseBranch}`;
                else if (await refExists(`refs/heads/${baseBranch}`))
                    baseRef = baseBranch;
            }
            const branchNameRaw = payload.branchName === undefined ? "" : String(payload.branchName ?? "").trim();
            branchName = branchNameRaw || `${branchPrefix}context-init`;
            remoteBranchExists = await refExists(`refs/remotes/origin/${branchName}`);
            localBranchExists = await refExists(`refs/heads/${branchName}`);
            if (remoteBranchExists) {
                // Prefer the published remote tip when both refs exist; local refs can lag behind a newer fetch.
                existingBranchRef = await git(effectiveRepoRoot, ["rev-parse", `refs/remotes/origin/${branchName}`]);
            }
            else if (localBranchExists) {
                existingBranchRef = await git(effectiveRepoRoot, ["rev-parse", branchName]);
            }
            else {
                existingBranchRef = null;
            }
            try {
                await git(effectiveRepoRoot, ["checkout", "-B", branchName, baseRef], { timeout: 60_000 });
            }
            catch (e) {
                await cp.completeJob({
                    workspaceId,
                    jobId,
                    workerId,
                    outcome: "failed",
                    outcomeReason: outcomeReasonV1({
                        category: "failed",
                        code: "branch_create_failed",
                        retryable: true,
                        summary: "failed to create branch",
                        details: redactOutcomeDetails({ stderr: e instanceof Error ? e.message : String(e), branchName }),
                    }),
                    message: clip(`failed to create branch: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
                });
                return;
            }
        }
        // Apply deterministic edits.
        const baseGoalPath = path.join(effectiveRepoRoot, "docs", "ias", "context", "base-goal.md");
        const projectContextPath = path.join(effectiveRepoRoot, "docs", "ias", "project-context.md");
        const inputsPath = path.join(effectiveRepoRoot, "docs", "ias", "context", "inputs.md");
        const missingRequiredPaths = [];
        if (!(await fileExists(baseGoalPath)))
            missingRequiredPaths.push("docs/ias/context/base-goal.md");
        if (!(await fileExists(projectContextPath)))
            missingRequiredPaths.push("docs/ias/project-context.md");
        if (inputs.length > 0 && !(await fileExists(inputsPath)))
            missingRequiredPaths.push("docs/ias/context/inputs.md");
        if (missingRequiredPaths.length > 0) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "ias_context_files_missing",
                    retryable: true,
                    summary: "IAS context scaffold files are missing",
                    details: { repoRoot: effectiveRepoRoot, missing: missingRequiredPaths.join(",") },
                }),
                message: clip(`Build Context prerequisites missing: ${missingRequiredPaths.join(", ")}. Run Bootstrap IAS and verify it on the base branch, then retry.`, maxMessageLen),
            });
            return;
        }
        const baseGoalMarkdown = await readText(baseGoalPath);
        const projectContextMarkdown = await readText(projectContextPath);
        const inputsMarkdown = inputs.length > 0 ? await readText(inputsPath) : null;
        const applied = applyInitRepoContextMarkdown({
            baseGoalMarkdown,
            projectContextMarkdown,
            inputsMarkdown,
            baseGoal,
            production,
            deployedVersionRef,
            engagementType,
            sensitiveData,
            ...(payload?.version === 2
                ? {
                    mcpPack: mcpPack ?? "none",
                    mcpBudgetCallsPerTask: mcpBudget,
                    preferredMcpServers: mcpServers.map((s) => String(s.name ?? "").trim()).filter(Boolean),
                }
                : {}),
            hardConstraints,
            inputs,
            force,
        });
        await writeText(baseGoalPath, applied.baseGoalMarkdown);
        await writeText(projectContextPath, applied.projectContextMarkdown);
        if (inputs.length > 0 && applied.inputsMarkdown !== null) {
            await writeText(inputsPath, applied.inputsMarkdown);
        }
        if (includeMcpInRepo) {
            await upsertRepoMcpJson(effectiveRepoRoot, mcpServers);
        }
        // Git commit/push/PR (optional).
        if (willCommit) {
            if (existingBranchRef) {
                try {
                    if (await gitHasStagedIasScopedChangesComparedToRef(effectiveRepoRoot, existingBranchRef)) {
                        branchNeedsRefresh = true;
                    }
                }
                catch {
                    branchNeedsRefresh = true;
                }
            }
            else {
                branchNeedsRefresh = true;
            }
            if (!branchNeedsRefresh && existingBranchRef) {
                alreadyUpToDate = true;
                try {
                    await git(effectiveRepoRoot, ["reset", "--hard", existingBranchRef], { timeout: 60_000 });
                }
                catch (e) {
                    await cp.completeJob({
                        workspaceId,
                        jobId,
                        workerId,
                        outcome: "failed",
                        outcomeReason: outcomeReasonV1({
                            category: "failed",
                            code: "branch_checkout_failed",
                            retryable: true,
                            summary: "failed to restore existing context branch",
                            details: redactOutcomeDetails({ stderr: e instanceof Error ? e.message : String(e), branchName }),
                        }),
                        message: clip(`failed to restore existing context branch: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
                    });
                    return;
                }
            }
            else {
                let hasContextChanges = false;
                try {
                    await gitAddIasScoped(effectiveRepoRoot);
                    const staged = await git(effectiveRepoRoot, ["diff", "--cached", "--name-only"]);
                    hasContextChanges = Boolean(String(staged ?? "").trim());
                    if (hasContextChanges) {
                        await git(effectiveRepoRoot, ["commit", "-m", "Initialize IAS repo context"], { timeout: 60_000 });
                    }
                    else {
                        alreadyUpToDate = true;
                    }
                }
                catch (e) {
                    await cp.completeJob({
                        workspaceId,
                        jobId,
                        workerId,
                        outcome: "failed",
                        outcomeReason: outcomeReasonV1({
                            category: "failed",
                            code: "git_commit_failed",
                            retryable: true,
                            summary: "git commit failed",
                            details: redactOutcomeDetails({ stderr: e instanceof Error ? e.message : String(e) }),
                        }),
                        message: clip(`git commit failed: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
                    });
                    return;
                }
                branchNeedsRefresh = hasContextChanges;
            }
            try {
                if ((push || openPr) && (branchNeedsRefresh || !remoteBranchExists)) {
                    // Reruns intentionally republish the deterministic branch tip; lease protection still guards
                    // against overwriting any unrelated remote advance.
                    await git(effectiveRepoRoot, ["push", "--force-with-lease", "-u", "origin", "HEAD"], { timeout: 10 * 60_000 });
                }
                if (openPr) {
                    prUrl = await findExistingOpenPrUrl(effectiveRepoRoot, branchName);
                    if (!prUrl) {
                        try {
                            const args = ["pr", "create", "--base", baseBranch, "--fill"];
                            if (draft)
                                args.push("--draft");
                            const res = await execFileAsync("gh", args, ghSubprocessOptions({ cwd: effectiveRepoRoot }));
                            prUrl = extractFirstPrUrl(res.stdout) ?? extractFirstPrUrl(res.stderr);
                        }
                        catch (e) {
                            const message = e instanceof Error ? e.message : String(e);
                            if (message.includes("ENOENT") || message.toLowerCase().includes("not found")) {
                                prSkippedReason = "gh not found; pushed branch but did not open PR";
                            }
                            else {
                                prSkippedReason = `failed to open PR: ${message}`;
                            }
                        }
                    }
                }
                else if (alreadyUpToDate && remoteBranchExists) {
                    prSkippedReason = "repo context already up to date; reused existing context branch";
                }
                else if (alreadyUpToDate) {
                    prSkippedReason = "repo context already up to date";
                }
            }
            catch (e) {
                await cp.completeJob({
                    workspaceId,
                    jobId,
                    workerId,
                    outcome: "failed",
                    outcomeReason: outcomeReasonV1({
                        category: "failed",
                        code: "git_push_or_pr_failed",
                        retryable: true,
                        summary: "git push/PR failed",
                        details: redactOutcomeDetails({ stderr: e instanceof Error ? e.message : String(e) }),
                    }),
                    message: clip(`git push/PR failed: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
                });
                return;
            }
        }
        let commitSha = null;
        let changedPaths = null;
        try {
            commitSha = await git(effectiveRepoRoot, ["rev-parse", "HEAD"]);
            const names = await git(effectiveRepoRoot, ["show", "--name-only", "--pretty=", "HEAD"]);
            changedPaths = names
                .split("\n")
                .map((s) => s.trim())
                .filter(Boolean);
        }
        catch {
            commitSha = null;
            changedPaths = null;
        }
        const msgParts = [];
        msgParts.push(alreadyUpToDate ? "repo context already up to date" : "initialized repo context");
        if (prSkippedReason)
            msgParts.push(prSkippedReason);
        const evidence = {
            ...(commitSha ? { commitSha: commitSha ?? undefined } : {}),
            ...(prUrl ? { prUrl: prUrl ?? undefined } : {}),
            ...(changedPaths ? { changedPaths: changedPaths ?? undefined } : {}),
        };
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            outcome: "done",
            message: msgParts.length > 0 ? clip(msgParts.join(" • "), maxMessageLen) : undefined,
            evidence,
        });
    }
    finally {
        // --- LUC-145: restore original branch ---
        if (_origBranch) {
            try {
                await git(repoRoot, ["checkout", _origBranch], { timeout: 60_000 });
                console.log(`[agent] init_repo_context: restored original branch ${_origBranch}`);
            }
            catch (e) {
                warnControlPlaneWorker({
                    event: "control_plane_worker.init_repo_restore_original_branch_failed",
                    operation: "init_repo_context_restore_original_branch",
                    error: e,
                    branchName: _origBranch,
                });
            }
        }
        // --- end LUC-145 ---
        try {
            await releaseRepoLock(repoRoot, { owner: lockRes.lock.owner });
        }
        catch (e) {
            errorControlPlaneWorker({
                event: "control_plane_worker.repo_lock_release_failed",
                operation: "release_repo_lock",
                error: e,
            });
        }
        if (cleanupWorktree) {
            try {
                await cleanupWorktree();
            }
            catch {
                // ignore
            }
        }
    }
}
async function contextArchitectJobHttp({ cp, workspaceId, workerId, jobId, repoRoot, maxMessageLen }) {
    let commitSha = null;
    try {
        commitSha = await git(repoRoot, ["rev-parse", "HEAD"]);
    }
    catch (e) {
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            outcome: "failed",
            outcomeReason: outcomeReasonV1({
                category: "failed",
                code: "git_head_read_failed",
                retryable: true,
                summary: "failed to read repo HEAD",
                details: redactOutcomeDetails({ stderr: e instanceof Error ? e.message : String(e), repoPath: repoRoot }),
            }),
            message: clip(`failed to read repo HEAD: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
        });
        return;
    }
    let repoContext = null;
    try {
        repoContext = await buildRepoContext(repoRoot);
    }
    catch (e) {
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            outcome: "failed",
            outcomeReason: outcomeReasonV1({
                category: "failed",
                code: "context_architect_failed",
                retryable: true,
                summary: "context_architect failed",
                details: redactOutcomeDetails({ stderr: e instanceof Error ? e.message : String(e), repoPath: repoRoot }),
            }),
            message: clip(`context_architect failed: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
        });
        return;
    }
    await cp.completeJob({
        workspaceId,
        jobId,
        workerId,
        outcome: "done",
        message: clip(`context_architect: ${repoContext.summary}`, maxMessageLen),
        evidence: { commitSha: commitSha ?? undefined, repoContext },
    });
}
function todayYmd() {
    const iso = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    return iso || "00000000";
}
async function isGitRepoDirty(repoRoot) {
    try {
        const out = await git(repoRoot, ["status", "--porcelain"]);
        return Boolean(String(out ?? "").trim());
    }
    catch {
        return false;
    }
}
async function updateGitPolicyJobHttp({ cp, cfg, resolved, workspaceId, workerId, jobId, job, repoRoot, payload, maxMessageLen }) {
    const lockRes = await acquireRepoLock(repoRoot, { ttlMs: 10 * 60 * 1000 });
    if (!lockRes.ok) {
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            outcome: "blocked",
            outcomeReason: outcomeReasonV1({
                category: "blocked",
                code: "repo_locked",
                retryable: true,
                recommendedDelayMs: 60_000,
                summary: "Repo is locked by another process",
                details: { repoRoot },
            }),
            message: clip(REPO_LOCKED_MESSAGE, maxMessageLen),
        });
        return;
    }
    try {
        if (await isGitRepoDirty(repoRoot)) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "blocked",
                outcomeReason: outcomeReasonV1({
                    category: "blocked",
                    code: "repo_dirty",
                    retryable: true,
                    summary: "Repo has uncommitted changes",
                    details: { repoRoot },
                }),
                message: clip("repo has uncommitted changes; please clean working tree and retry", maxMessageLen),
            });
            return;
        }
        const networkAllowed = jobAllowsNetwork(job);
        if (!networkAllowed) {
            await failNetworkRequired({
                cp,
                workspaceId,
                workerId,
                jobId,
                jobKind: "update_git_policy",
                requiredBy: ["push", "open_pr"],
                maxMessageLen,
            });
            return;
        }
        try {
            await git(repoRoot, ["fetch", "--all", "--prune"], { timeout: 60_000 });
        }
        catch {
            // ignore
        }
        const workerPolicy = workerGitPolicyForRepo(cfg, job.repoId, resolved);
        const repoPolicy = await readIasGitPolicyFromRepo(repoRoot);
        const repoRecord = await fetchRepoRecordSafeHttp(cp, workspaceId, job.repoId);
        const consolePolicy = normalizeGitPolicy(repoRecord?.gitPolicy);
        const desired = normalizeGitPolicy(payload);
        if (!desired) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "invalid_payload",
                    retryable: false,
                    summary: "update_git_policy prompt must be a JSON payload",
                }),
                message: clip("update_git_policy prompt must be a JSON payload (type=update_git_policy, version=1)", maxMessageLen),
            });
            return;
        }
        const { baseBranch, branchPrefix } = await resolveGitBaseAndPrefix({
            repoRoot,
            payloadBase: desired.baseBranch,
            payloadPrefix: desired.branchPrefix,
            workerPolicy,
            consolePolicy,
            repoPolicy,
        });
        const branch = `${branchPrefix}${todayYmd()}-git-policy`;
        try {
            await execFileAsync("git", ["-C", repoRoot, "check-ref-format", "--branch", branch], gitSubprocessOptions({}, 5000));
        }
        catch {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "invalid_branch_name",
                    retryable: false,
                    summary: "invalid branch name",
                    details: redactOutcomeDetails({ branchName: branch }),
                }),
                message: clip(`invalid branch name: ${branch}`, maxMessageLen),
            });
            return;
        }
        try {
            const originHasBase = await execFileAsync("git", ["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/remotes/origin/${baseBranch}`], gitSubprocessOptions({}, 5000)).then(() => true, () => false);
            if (originHasBase) {
                await execFileAsync("git", ["-C", repoRoot, "checkout", "-B", baseBranch, `origin/${baseBranch}`], gitSubprocessOptions());
            }
            else {
                const hasLocalBase = await execFileAsync("git", ["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${baseBranch}`], {
                    ...gitSubprocessOptions({}, 5000),
                }).then(() => true, () => false);
                if (hasLocalBase) {
                    await execFileAsync("git", ["-C", repoRoot, "checkout", baseBranch], gitSubprocessOptions());
                }
                else {
                    await execFileAsync("git", ["-C", repoRoot, "checkout", "-b", baseBranch], gitSubprocessOptions());
                }
            }
            await execFileAsync("git", ["-C", repoRoot, "pull", "--ff-only"], gitSubprocessOptions()).catch(() => { });
            const hasLocalBranch = await execFileAsync("git", ["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
                ...gitSubprocessOptions({}, 5000),
            }).then(() => true, () => false);
            if (hasLocalBranch) {
                await execFileAsync("git", ["-C", repoRoot, "checkout", branch], gitSubprocessOptions());
            }
            else {
                await execFileAsync("git", ["-C", repoRoot, "checkout", "-b", branch], gitSubprocessOptions());
            }
        }
        catch (e) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "branch_prepare_failed",
                    retryable: true,
                    summary: "failed to prepare branch",
                    details: redactOutcomeDetails({ stderr: e instanceof Error ? e.message : String(e), branchName: branch }),
                }),
                message: clip(`failed to prepare branch: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
            });
            return;
        }
        const policyPath = path.join(repoRoot, "docs", "ias", "policy", "git.json");
        try {
            await fs.mkdir(path.dirname(policyPath), { recursive: true });
            await fs.writeFile(policyPath, JSON.stringify({
                version: 1,
                baseBranch: desired.baseBranch,
                branchPrefix: desired.branchPrefix,
                pr: desired.pr ?? undefined,
            }, null, 2) + "\n");
        }
        catch (e) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "policy_file_write_failed",
                    retryable: true,
                    summary: "failed to write docs/ias/policy/git.json",
                    details: redactOutcomeDetails({
                        stderr: e instanceof Error ? e.message : String(e),
                        filePath: "docs/ias/policy/git.json",
                    }),
                }),
                message: clip(`failed to write docs/ias/policy/git.json: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
            });
            return;
        }
        try {
            await git(repoRoot, ["add", "docs/ias/policy/git.json"]);
            const staged = await git(repoRoot, ["diff", "--cached", "--name-only"]);
            if (!staged.trim()) {
                const commitSha = await git(repoRoot, ["rev-parse", "HEAD"]).catch(() => null);
                await cp.completeJob({
                    workspaceId,
                    jobId,
                    workerId,
                    outcome: "done",
                    message: clip("git policy already up to date (no changes)", maxMessageLen),
                    evidence: { ...(commitSha ? { commitSha } : {}), changedPaths: [] },
                });
                return;
            }
            await git(repoRoot, ["commit", "-m", "IAS: update git policy"]);
        }
        catch (e) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "git_commit_failed",
                    retryable: true,
                    summary: "git commit failed",
                    details: redactOutcomeDetails({ stderr: e instanceof Error ? e.message : String(e) }),
                }),
                message: clip(`git commit failed: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
            });
            return;
        }
        let prUrl = null;
        let prSkippedReason = null;
        let autoMergeWarning = null;
        try {
            const openPr = desired?.pr?.openPr === undefined ? true : Boolean(desired.pr.openPr);
            const draft = Boolean(desired?.pr?.draft);
            const autoMerge = Boolean(desired?.pr?.autoMerge);
            const mergeMethod = String(desired?.pr?.mergeMethod ?? "squash");
            const deleteBranchOnMerge = desired?.pr?.deleteBranchOnMerge === undefined ? true : Boolean(desired.pr.deleteBranchOnMerge);
            await git(repoRoot, ["push", "-u", "origin", "HEAD"], { timeout: 10 * 60_000 });
            if (openPr) {
                try {
                    const title = "IAS: Update git policy";
                    const body = ["Updates `docs/ias/policy/git.json`.", "", `Base: \`${baseBranch}\``, `Branch: \`${branch}\``].join("\n");
                    const args = ["pr", "create", "--title", title, "--body", body, "--base", baseBranch, "--head", branch];
                    if (draft)
                        args.push("--draft");
                    const res = await execFileAsync("gh", args, ghSubprocessOptions({ cwd: repoRoot }));
                    prUrl = extractFirstPrUrl(res.stdout) ?? extractFirstPrUrl(res.stderr);
                    if (prUrl && autoMerge) {
                        const mergeFlag = mergeMethod === "merge" ? "--merge" : mergeMethod === "rebase" ? "--rebase" : "--squash";
                        const mergeArgs = ["pr", "merge", "--auto", mergeFlag];
                        if (deleteBranchOnMerge)
                            mergeArgs.push("--delete-branch");
                        try {
                            await execFileAsync("gh", [...mergeArgs, prUrl], ghSubprocessOptions({ cwd: repoRoot }));
                        }
                        catch (mergeErr) {
                            autoMergeWarning = "auto-merge failed";
                            console.warn({ event: "control_plane_worker.update_git_policy_auto_merge_failed", operation: "gh_pr_merge_auto", errorName: mergeErr instanceof Error ? mergeErr.name : "Error", messageLength: mergeErr instanceof Error ? mergeErr.message.length : 0 });
                        }
                    }
                }
                catch (e) {
                    const message = e instanceof Error ? e.message : String(e);
                    if (message.includes("ENOENT") || message.toLowerCase().includes("not found")) {
                        prSkippedReason = "gh not found; pushed branch but did not open PR";
                    }
                    else {
                        prSkippedReason = `failed to open PR: ${message}`;
                    }
                }
            }
        }
        catch (e) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "git_push_failed",
                    retryable: true,
                    summary: "git push failed",
                    details: redactOutcomeDetails({ stderr: e instanceof Error ? e.message : String(e) }),
                }),
                message: clip(`git push failed: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
            });
            return;
        }
        let commitSha = null;
        let changedPaths = null;
        try {
            commitSha = await git(repoRoot, ["rev-parse", "HEAD"]);
            const names = await git(repoRoot, ["show", "--name-only", "--pretty=", "HEAD"]);
            changedPaths = names
                .split("\n")
                .map((s) => s.trim())
                .filter(Boolean);
        }
        catch {
            commitSha = null;
            changedPaths = null;
        }
        const msgParts = [];
        msgParts.push("updated git policy");
        if (prUrl)
            msgParts.push("opened PR");
        if (prSkippedReason)
            msgParts.push(prSkippedReason);
        if (autoMergeWarning)
            msgParts.push(autoMergeWarning);
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            outcome: "done",
            message: clip(msgParts.join(" • "), maxMessageLen),
            evidence: {
                ...(commitSha ? { commitSha } : {}),
                ...(prUrl ? { prUrl } : {}),
                ...(changedPaths ? { changedPaths } : {}),
            },
        });
    }
    finally {
        try {
            await releaseRepoLock(repoRoot, { owner: lockRes.lock.owner });
        }
        catch (e) {
            errorControlPlaneWorker({
                event: "control_plane_worker.repo_lock_release_failed",
                operation: "release_repo_lock",
                error: e,
            });
        }
    }
}
async function enqueueGitRepairJobFromInstallFailureHttp({ cp, workspaceId, repoId, repoRoot, installJobId, installPayload, stage, errorMessage, }) {
    const porcelain = await git(repoRoot, ["status", "--porcelain=v1"]).catch(() => null);
    const prompt = JSON.stringify({
        type: "git_repair",
        version: 1,
        install: { jobId: String(installJobId), payload: installPayload },
        error: { stage: String(stage ?? "unknown"), message: String(errorMessage ?? "") },
        git: { porcelain },
    });
    try {
        const out = await cp.enqueueJob({
            workspaceId,
            repoId,
            kind: "git_repair",
            prompt,
            requirements: {
                executionMode: "cli",
                modelPolicy: "prefer_latest",
                writeRequired: true,
                networkRequired: false,
            },
            priority: 140,
        });
        return out?.jobId ? normalizeConvexId(out.jobId) ?? String(out.jobId) : null;
    }
    catch {
        return null;
    }
}
async function gitRepairJobHttp({ cp, workspaceId, workerId, jobId, job, repoRoot, payload, maxMessageLen }) {
    const lockRes = await acquireRepoLock(repoRoot, { ttlMs: 10 * 60 * 1000 });
    if (!lockRes.ok) {
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            outcome: "blocked",
            outcomeReason: outcomeReasonV1({
                category: "blocked",
                code: "repo_locked",
                retryable: true,
                recommendedDelayMs: 60_000,
                summary: "Repo is locked by another process",
                details: { repoRoot },
            }),
            message: clip(REPO_LOCKED_MESSAGE, maxMessageLen),
        });
        return;
    }
    try {
        const installPayload = payload?.install?.payload;
        if (!installPayload || typeof installPayload !== "object") {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "invalid_payload_install_payload_missing",
                    retryable: false,
                    summary: "git_repair payload missing install.payload",
                }),
                message: clip("git_repair payload missing install.payload", maxMessageLen),
            });
            return;
        }
        const before = await git(repoRoot, ["status", "--porcelain=v1"]).catch(() => "");
        const errorText = String(payload?.error?.message ?? "");
        await git(repoRoot, ["worktree", "prune"]).catch(() => { });
        if (hasTrackedChangesFromPorcelain(before) || errorText.toLowerCase().includes("would be overwritten by checkout")) {
            await git(repoRoot, ["stash", "push", "-u", "-m", `IAS git repair stash (${jobId})`]).catch(() => { });
        }
        const prevAttempt = normalizeAutoRepairAttempt(installPayload.autoRepairAttempt);
        const nextInstallPayload = {
            ...installPayload,
            type: "install_ias",
            version: 2,
            autoRepairAttempt: prevAttempt + 1,
            autoRepairFromJobId: String(jobId),
        };
        let nextJobId = null;
        try {
            const out = await cp.enqueueJob({
                workspaceId,
                repoId: normalizeConvexId(job.repoId) ?? String(job.repoId),
                kind: "install_ias",
                prompt: JSON.stringify(nextInstallPayload),
                requirements: {
                    executionMode: "cli",
                    modelPolicy: "prefer_latest",
                    writeRequired: true,
                    // Preserve network requirement: PR creation and push both need network access
                    networkRequired: optionalPromptBoolean(installPayload.openPr) || optionalPromptBoolean(installPayload.push),
                },
                priority: 150,
            });
            nextJobId = out?.jobId ? normalizeConvexId(out.jobId) ?? String(out.jobId) : null;
        }
        catch {
            nextJobId = null;
        }
        if (!nextJobId) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "blocked",
                message: clip("git_repair could not enqueue install_ias retry", maxMessageLen),
            });
            return;
        }
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            outcome: "done",
            message: clip(`re-enqueued install_ias as jobId=${nextJobId}`, maxMessageLen),
            evidence: {
                ...(await git(repoRoot, ["rev-parse", "HEAD"]).then((sha) => ({ commitSha: sha }), () => ({}))),
                changedPaths: [],
            },
        });
    }
    finally {
        try {
            await releaseRepoLock(repoRoot, { owner: lockRes.lock.owner });
        }
        catch (e) {
            errorControlPlaneWorker({
                event: "control_plane_worker.repo_lock_release_failed",
                operation: "release_repo_lock",
                error: e,
            });
        }
    }
}
async function screenshotJobHttp({ cp, workspaceId, workerId, jobId, job, repoRoot, payload, maxMessageLen }) {
    const playwrightEnv = { ...process.env };
    const browsersPath = resolvePlaywrightBrowsersPath({ env: playwrightEnv, cwd: repoRoot });
    // 1. Resolve output directory
    const outputDirRel = payload.outputDir
        ? String(payload.outputDir).trim()
        : payload.runRef
            ? `docs/ias/runs/${String(payload.runRef).trim()}/screenshots`
            : null;
    let outputDirAbs;
    if (outputDirRel) {
        outputDirAbs = path.resolve(repoRoot, outputDirRel);
        if (!isPathInsideRootForHost(outputDirAbs, repoRoot)) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "invalid_output_path",
                    retryable: false,
                    summary: "outputDir resolves outside repoRoot",
                    details: { outputDir: outputDirRel },
                }),
                message: clip(`outputDir resolves outside repoRoot: ${outputDirRel}`, maxMessageLen),
            });
            return;
        }
    }
    else {
        outputDirAbs = path.join(repoRoot, "docs", "ias", "screenshots");
    }
    // 2. Check Playwright availability
    try {
        const invocation = buildPlaywrightNpxInvocation(["-y", "playwright@latest", "--version"]);
        await execFileAsync(invocation.command, invocation.args, {
            cwd: repoRoot,
            env: playwrightEnv,
            timeout: 30_000,
        });
    }
    catch {
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            outcome: "blocked",
            outcomeReason: outcomeReasonV1({
                category: "blocked",
                code: "playwright_not_available",
                retryable: true,
                recommendedDelayMs: 60_000,
                summary: "Playwright CLI not available (npx playwright --version failed)",
            }),
            message: clip("Playwright CLI not available", maxMessageLen),
        });
        return;
    }
    // 3. Ensure Chromium is installed (idempotent)
    try {
        const invocation = buildPlaywrightNpxInvocation([
            "-y",
            "playwright@latest",
            "install",
            "chromium",
            "--only-shell",
        ]);
        await execFileAsync(invocation.command, invocation.args, {
            cwd: repoRoot,
            env: playwrightEnv,
            timeout: 120_000,
        });
        await ensureMacArm64HeadlessShellAlias({ browsersPath });
    }
    catch (e) {
        const installError = summarizePlaywrightRuntimeError(e);
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            outcome: "blocked",
            outcomeReason: outcomeReasonV1({
                category: "blocked",
                code: "chromium_install_failed",
                retryable: true,
                recommendedDelayMs: 60_000,
                summary: "Failed to install Chromium via Playwright",
                details: { error: installError },
            }),
            message: clip(`Chromium install failed (${installError})`, maxMessageLen),
        });
        return;
    }
    // 4. Ensure output directory exists
    await fs.mkdir(outputDirAbs, { recursive: true });
    const runtimeProbe = await probePlaywrightScreenshotRuntime({
        cwd: repoRoot,
        env: playwrightEnv,
        outputDir: outputDirAbs,
        timeoutMs: 30_000,
        execFileAsync,
    });
    if (!runtimeProbe.ok) {
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            outcome: "blocked",
            outcomeReason: outcomeReasonV1({
                category: "blocked",
                code: "chromium_runtime_not_ready",
                retryable: true,
                recommendedDelayMs: 60_000,
                summary: "Playwright Chromium runtime is not launchable on this worker",
                details: { error: runtimeProbe.error },
            }),
            message: clip(`Playwright runtime not ready (${runtimeProbe.error})`, maxMessageLen),
        });
        return;
    }
    // 5. Resolve viewports (default: desktop + mobile)
    const defaultViewports = [
        { label: "desktop", width: 1440, height: 900 },
        { label: "mobile", width: 390, height: 844 },
    ];
    const viewports = Array.isArray(payload.viewports) && payload.viewports.length > 0
        ? payload.viewports
        : defaultViewports;
    const fullPage = payload.fullPage !== false; // default true
    const waitTimeoutMs = typeof payload.waitTimeoutMs === "number" && payload.waitTimeoutMs > 0
        ? payload.waitTimeoutMs
        : 10_000;
    const processTimeout = waitTimeoutMs + 15_000;
    const url = String(payload.url).trim();
    // 6. Capture screenshots (using execFileAsync -- safe, non-shell)
    const succeeded = [];
    const failed = [];
    for (const vp of viewports) {
        const label = String(vp.label || `${vp.width}x${vp.height}`).replace(/[^a-zA-Z0-9_-]/g, "_");
        const outputPath = path.join(outputDirAbs, `${label}.png`);
        const args = ["-y", "playwright@latest", "screenshot", url, outputPath, `--viewport-size=${vp.width},${vp.height}`];
        if (fullPage)
            args.push("--full-page");
        if (payload.waitForSelector) {
            args.push(`--wait-for-selector=${String(payload.waitForSelector)}`);
        }
        if (payload.waitTimeoutMs) {
            args.push(`--wait-for-timeout=${waitTimeoutMs}`);
        }
        try {
            const invocation = buildPlaywrightNpxInvocation(args);
            await execFileAsync(invocation.command, invocation.args, {
                cwd: repoRoot,
                env: playwrightEnv,
                timeout: processTimeout,
            });
            const relPath = normalizeScreenshotEvidencePath(repoRoot, outputPath);
            succeeded.push(relPath);
        }
        catch (e) {
            failed.push(summarizePlaywrightScreenshotCaptureFailure(label, e));
        }
    }
    // 7. Report results
    const runRef = payload.runRef ? String(payload.runRef).trim() : undefined;
    if (succeeded.length === 0) {
        const failSummary = failed.map((f) => `${f.label}: ${clipMiddle(f.error, 80)}`).join("; ");
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            ...(job.runId ? { runId: String(job.runId) } : {}),
            outcome: "failed",
            outcomeReason: outcomeReasonV1({
                category: "failed",
                code: "all_captures_failed",
                retryable: true,
                summary: `All ${failed.length} screenshot(s) failed`,
                details: { url, failedCount: failed.length },
            }),
            message: clip(`All screenshots failed: ${failSummary}`, maxMessageLen),
        });
        return;
    }
    const code = failed.length > 0 ? "partial_capture" : "screenshots_captured";
    const msgParts = [`${succeeded.length}/${succeeded.length + failed.length} screenshot(s) captured`];
    if (failed.length > 0) {
        msgParts.push(`(${failed.length} failed: ${failed.map((f) => f.label).join(", ")})`);
    }
    await cp.completeJob({
        workspaceId,
        jobId,
        workerId,
        ...(job.runId ? { runId: String(job.runId) } : {}),
        outcome: "done",
        outcomeReason: outcomeReasonV1({
            category: "done",
            code,
            retryable: false,
            summary: msgParts.join(" "),
            details: { url, captured: succeeded.length, failed: failed.length },
        }),
        message: clip(msgParts.join(" "), maxMessageLen),
        evidence: {
            changedPaths: succeeded,
            ...(runRef ? { runRef } : {}),
        },
    });
}
async function installIasJobHttp({ cp, cfg, resolved, workspaceId, workerId, jobId, job, repoRoot, payload, maxMessageLen }) {
    const lockRes = await acquireRepoLock(repoRoot, { ttlMs: 10 * 60 * 1000 });
    if (!lockRes.ok) {
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            outcome: "blocked",
            outcomeReason: outcomeReasonV1({
                category: "blocked",
                code: "repo_locked",
                retryable: true,
                recommendedDelayMs: 60_000,
                summary: "Repo is locked by another process",
                details: { repoRoot },
            }),
            message: clip(REPO_LOCKED_MESSAGE, maxMessageLen),
        });
        return;
    }
    let effectiveRepoRoot = repoRoot;
    let cleanupWorktree = null;
    let usedTempClone = false;
    const bootstrapOnly = payload?.version === 3;
    const reportProgress = async (message) => {
        await cp.heartbeatJob({
            workspaceId,
            jobId,
            workerId,
            leaseMs: 60_000,
            message,
        });
    };
    try {
        const bootstrap = await resolveBootstrapScript();
        if (!bootstrap) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "ias_not_installed",
                    retryable: true,
                    summary: "Worker could not locate IAS bootstrap script",
                    details: redactOutcomeDetails({ repoPath: repoRoot }),
                }),
                message: clip("unable to locate scripts/ias (run agent from an IAS framework/bootstrapped repo)", maxMessageLen),
            });
            return;
        }
        const networkAllowed = jobAllowsNetwork(job);
        if (networkAllowed) {
            try {
                await git(repoRoot, ["fetch", "--all", "--prune"], { timeout: 60_000 });
            }
            catch {
                // ignore
            }
            try {
                await git(repoRoot, ["pull", "--ff-only"], { timeout: 60_000 });
            }
            catch {
                // Best-effort.
            }
        }
        const workerPolicy = workerGitPolicyForRepo(cfg, job.repoId, resolved);
        const repoPolicy = await readIasGitPolicyFromRepo(repoRoot);
        const repoRecord = await fetchRepoRecordSafeHttp(cp, workspaceId, job.repoId);
        const consolePolicy = normalizeGitPolicy(repoRecord?.gitPolicy);
        await reportProgress("Checking default branch");
        const { baseBranch } = await resolveGitBaseAndPrefix({
            repoRoot,
            payloadBase: payload.baseBranch === undefined ? "auto" : String(payload.baseBranch ?? "").trim(),
            payloadPrefix: "auto",
            workerPolicy,
            consolePolicy,
            repoPolicy,
        });
        const installBranch = String(payload.installBranch ?? "ias/bootstrap").trim() || "ias/bootstrap";
        await reportProgress("Creating IAS bootstrap branch");
        const openPr = payload.openPr === undefined ? Boolean(repoPolicy?.pr?.openPr ?? consolePolicy?.pr?.openPr ?? false) : optionalPromptBoolean(payload.openPr);
        const push = optionalPromptBoolean(payload.push, openPr);
        const localOnly = optionalPromptBoolean(payload.localOnly);
        const force = optionalPromptBoolean(payload.force);
        const profileRaw = payload.profile === undefined ? "" : String(payload.profile ?? "").trim();
        const profile = ["terminal", "runtime", "full"].includes(profileRaw) ? profileRaw : "runtime";
        const autoRepairAttempt = normalizeAutoRepairAttempt(payload.autoRepairAttempt);
        if (!networkAllowed && (push || openPr)) {
            await failNetworkRequired({
                cp,
                workspaceId,
                workerId,
                jobId,
                jobKind: "install_ias",
                requiredBy: [push ? "push" : null, openPr ? "open_pr" : null],
                maxMessageLen,
            });
            return;
        }
        try {
            const porcelain = await git(repoRoot, ["status", "--porcelain=v1"]);
            if (hasTrackedChangesFromPorcelain(porcelain)) {
                const wt = await createTempInstallWorktree(repoRoot, baseBranch);
                effectiveRepoRoot = wt.worktreeRoot;
                cleanupWorktree = wt.cleanup;
            }
        }
        catch {
            // ignore; bootstrap will surface actionable git errors
        }
        const baseGoal = String(payload.baseGoal ?? "").trim();
        const hasBaseGoal = Boolean(baseGoal);
        const engagementType = bootstrapOnly ? "greenfield" : payload.engagementType === "brownfield" ? "brownfield" : "greenfield";
        const production = bootstrapOnly ? false : optionalPromptBoolean(payload.production);
        const deployedVersionRef = production ? String(payload.deployedVersionRef ?? "").trim() : "";
        if (!bootstrapOnly && production && (!deployedVersionRef || deployedVersionRef === "n/a")) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "missing_deployed_version_ref",
                    retryable: false,
                    summary: "production install missing deployedVersionRef",
                }),
                message: clip("production installs require a deployedVersionRef (not n/a)", maxMessageLen),
            });
            return;
        }
        const sensitiveData = String(payload.sensitiveData ?? "none").trim() || "none";
        const inputs = Array.isArray(payload.inputs) ? payload.inputs.map((s) => String(s).trim()).filter(Boolean) : [];
        const hardConstraints = Array.isArray(payload.hardConstraints)
            ? payload.hardConstraints.map((s) => String(s).trim()).filter(Boolean)
            : [];
        const mcpPackRaw = payload?.mcp?.pack ? String(payload.mcp.pack) : "none";
        const mcpPack = mcpPackRaw === "research_pro" || mcpPackRaw === "devdocs" || mcpPackRaw === "custom" ? mcpPackRaw : "none";
        const mcpBudget = Number(payload?.mcp?.maxCallsPerTask ?? 3);
        const mcpServers = normalizeMcpServers(payload?.mcp?.servers);
        const includeMcpInRepo = optionalPromptBoolean(payload?.mcp?.includeInRepo) && mcpPack !== "none" && mcpServers.length > 0;
        if (!bootstrapOnly && engagementType === "brownfield" && inputs.length === 0) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "missing_inputs",
                    retryable: false,
                    summary: "brownfield install missing inputs",
                }),
                message: clip("brownfield installs require at least one input link/note", maxMessageLen),
            });
            return;
        }
        const args = ["bootstrap", effectiveRepoRoot];
        args.push("--profile", profile);
        if (force)
            args.push("--force");
        if (localOnly)
            args.push("--local-only");
        args.push("--commit");
        if (push || openPr)
            args.push("--push");
        args.push("--branch", installBranch);
        args.push("--base", baseBranch);
        let prSkippedReason = null;
        let prUrl = null;
        try {
            if (openPr)
                args.push("--pr", "--pr-base", baseBranch);
            await reportProgress("Installing IAS framework files");
            const res = await execIasScript(bootstrap.scriptPath, args, { timeout: 10 * 60_000 });
            if (push || openPr)
                await reportProgress("Pushing bootstrap branch");
            if (openPr)
                await reportProgress("Opening bootstrap PR");
            prUrl = openPr ? extractFirstPrUrl(res.stdout) ?? extractFirstPrUrl(res.stderr) : null;
        }
        catch (e) {
            const summary = summarizeExecError(e);
            if (!usedTempClone && (push || openPr) && isGitIndexLockPermissionError(summary)) {
                try {
                    const clone = await createTempInstallClone(repoRoot, baseBranch);
                    effectiveRepoRoot = clone.worktreeRoot;
                    cleanupWorktree = clone.cleanup;
                    usedTempClone = true;
                    args[1] = effectiveRepoRoot;
                    await reportProgress("Installing IAS framework files");
                    const res = await execIasScript(bootstrap.scriptPath, args, { timeout: 10 * 60_000 });
                    if (push || openPr)
                        await reportProgress("Pushing bootstrap branch");
                    if (openPr)
                        await reportProgress("Opening bootstrap PR");
                    prUrl = openPr ? extractFirstPrUrl(res.stdout) ?? extractFirstPrUrl(res.stderr) : null;
                }
                catch (eClone) {
                    const summaryClone = summarizeExecError(eClone);
                    await cp.completeJob({
                        workspaceId,
                        jobId,
                        workerId,
                        outcome: "failed",
                        outcomeReason: outcomeReasonV1({
                            category: "failed",
                            code: "bootstrap_failed",
                            retryable: true,
                            summary: "Bootstrap failed after temp clone fallback",
                            details: redactOutcomeDetails({ stderr: summaryClone }),
                        }),
                        message: clipMiddle(`bootstrap failed (temp clone fallback): ${summaryClone}`, maxMessageLen),
                    });
                    return;
                }
            }
            else if (openPr && summary.includes("GitHub CLI not found")) {
                prSkippedReason = "gh not found; pushed branch but did not open PR";
                try {
                    const fallbackArgs = stripBootstrapPrArgs(args);
                    await reportProgress("Installing IAS framework files");
                    const res = await execIasScript(bootstrap.scriptPath, fallbackArgs, { timeout: 10 * 60_000 });
                    if (push || openPr)
                        await reportProgress("Pushing bootstrap branch");
                    prUrl = null;
                    void res;
                }
                catch (e2) {
                    const summary2 = summarizeExecError(e2);
                    if (autoRepairAttempt < 1 && isLikelyGitRelatedErrorText(summary2)) {
                        const repairJobId = await enqueueGitRepairJobFromInstallFailureHttp({
                            cp,
                            workspaceId,
                            repoId: normalizeConvexId(job.repoId) ?? String(job.repoId),
                            repoRoot,
                            installJobId: jobId,
                            installPayload: payload,
                            stage: "bootstrap",
                            errorMessage: summary2,
                        });
                        if (repairJobId) {
                            await cp.completeJob({
                                workspaceId,
                                jobId,
                                workerId,
                                outcome: "blocked",
                                message: clip(`git issue during bootstrap; enqueued git_repair jobId=${repairJobId}`, maxMessageLen),
                            });
                            return;
                        }
                    }
                    await cp.completeJob({
                        workspaceId,
                        jobId,
                        workerId,
                        outcome: "failed",
                        outcomeReason: outcomeReasonV1({
                            category: "failed",
                            code: "bootstrap_failed",
                            retryable: true,
                            summary: "Bootstrap failed after retry without PR creation",
                            details: redactOutcomeDetails({ stderr: summary2 }),
                        }),
                        message: clipMiddle(`bootstrap failed: ${summary2}`, maxMessageLen),
                    });
                    return;
                }
            }
            else {
                if (autoRepairAttempt < 1 && isLikelyGitRelatedErrorText(summary)) {
                    const repairJobId = await enqueueGitRepairJobFromInstallFailureHttp({
                        cp,
                        workspaceId,
                        repoId: normalizeConvexId(job.repoId) ?? String(job.repoId),
                        repoRoot,
                        installJobId: jobId,
                        installPayload: payload,
                        stage: "bootstrap",
                        errorMessage: summary,
                    });
                    if (repairJobId) {
                        await cp.completeJob({
                            workspaceId,
                            jobId,
                            workerId,
                            outcome: "blocked",
                            message: clip(`git issue during bootstrap; enqueued git_repair jobId=${repairJobId}`, maxMessageLen),
                        });
                        return;
                    }
                }
                await cp.completeJob({
                    workspaceId,
                    jobId,
                    workerId,
                    outcome: "failed",
                    outcomeReason: outcomeReasonV1({
                        category: "failed",
                        code: "bootstrap_failed",
                        retryable: true,
                        summary: "Bootstrap failed",
                        details: redactOutcomeDetails({ stderr: summary }),
                    }),
                    message: clipMiddle(`bootstrap failed: ${summary}`, maxMessageLen),
                });
                return;
            }
        }
        await reportProgress("Verifying bootstrap result");
        const runnerPkg = path.join(effectiveRepoRoot, "scripts", "ias-runtime", "package.json");
        if (!(await fileExists(runnerPkg))) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "ias_not_installed",
                    retryable: true,
                    summary: "Bootstrap finished without runner package scaffold",
                    details: redactOutcomeDetails({ filePath: runnerPkg }),
                }),
                message: clip("bootstrap completed but scripts/ias-runtime/package.json is missing", maxMessageLen),
            });
            return;
        }
        if (bootstrapOnly) {
            let commitSha = null;
            let changedPaths = null;
            try {
                commitSha = await git(effectiveRepoRoot, ["rev-parse", "HEAD"]);
                const names = await git(effectiveRepoRoot, ["show", "--name-only", "--pretty=", "HEAD"]);
                changedPaths = names
                    .split("\n")
                    .map((s) => s.trim())
                    .filter(Boolean);
            }
            catch {
                commitSha = null;
                changedPaths = null;
            }
            // Auto-merge bootstrap branch into default branch so IAS files land immediately (LUC-146).
            let autoMergeWarning = null;
            if ((push || openPr) && !localOnly) {
                await reportProgress("Merging bootstrap into default branch");
                autoMergeWarning = await autoMergeInstallBranch({ repoRoot: effectiveRepoRoot, installBranch, baseBranch });
            }
            const bootstrapMsg = [
                autoMergeWarning,
                usedTempClone && prSkippedReason
                    ? `${prSkippedReason} • used temp clone (local repo not writable); pull updates in your local checkout`
                    : usedTempClone
                        ? "used temp clone (local repo not writable); pull updates in your local checkout"
                        : prSkippedReason || null,
            ].filter(Boolean).join(" • ") || undefined;
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "done",
                message: bootstrapMsg ? clip(bootstrapMsg, maxMessageLen) : undefined,
                evidence: commitSha || prUrl
                    ? { commitSha: commitSha ?? undefined, prUrl: prUrl ?? undefined, changedPaths: changedPaths ?? undefined }
                    : undefined,
            });
            return;
        }
        // Fill the minimum input contract for preflight (when provided).
        try {
            const baseGoalPath = path.join(effectiveRepoRoot, "docs", "ias", "context", "base-goal.md");
            if (hasBaseGoal) {
                const goalText = await readText(baseGoalPath);
                const goalLine = baseGoal
                    .split(/\\r?\\n/)
                    .map((s) => s.trim())
                    .filter(Boolean)
                    .join(" ");
                const replacedGoal = replaceFirstLine(goalText, /^TODO\\s*$/m, goalLine);
                await writeText(baseGoalPath, replacedGoal);
            }
            const projectContextPath = path.join(effectiveRepoRoot, "docs", "ias", "project-context.md");
            let pc = await readText(projectContextPath);
            pc = replaceFirstLine(pc, /^- production:\\s.*$/m, `- production: ${production ? "true" : "false"}`);
            if (production) {
                pc = replaceFirstLine(pc, /^- deployed_version_ref:\\s.*$/m, `- deployed_version_ref: ${deployedVersionRef}`);
            }
            pc = replaceFirstLine(pc, /^- engagement_type:\\s.*$/m, `- engagement_type: ${engagementType}`);
            pc = replaceFirstLine(pc, /^- sensitive_data:\\s.*$/m, `- sensitive_data: ${sensitiveData}`);
            pc = replaceFirstLine(pc, /^- mcp_pack:\\s.*$/m, `- mcp_pack: ${mcpPack}`);
            pc = replaceFirstLine(pc, /^- mcp_budget_calls_per_task:\\s.*$/m, `- mcp_budget_calls_per_task: ${Number.isFinite(mcpBudget) ? Math.max(0, Math.min(Math.floor(mcpBudget), 10)) : 3}`);
            if (mcpServers.length > 0) {
                const names = mcpServers.map((s) => String(s.name ?? "").trim().toLowerCase()).filter(Boolean);
                const lines = pc.split(/\\r?\\n/);
                const idx = lines.findIndex((l) => l.trim() === "- preferred_mcp_servers:" || l.trim().startsWith("- preferred_mcp_servers:"));
                if (idx !== -1) {
                    let end = lines.length;
                    for (let i = idx + 1; i < lines.length; i++) {
                        if (!lines[i].startsWith("  -"))
                            break;
                        end = i + 1;
                    }
                    const replacement = ["- preferred_mcp_servers:", ...(names.length > 0 ? names.map((n) => `  - ${n}`) : ["  - (none)"])];
                    pc = [...lines.slice(0, idx), ...replacement, ...lines.slice(end)].join("\\n");
                }
            }
            if (hardConstraints.length > 0) {
                pc = injectBulletsUnderHeader(pc, "## Non-negotiable constraints (hard constraints)", hardConstraints);
            }
            await writeText(projectContextPath, pc);
            if (inputs.length > 0) {
                const inputsPath = path.join(effectiveRepoRoot, "docs", "ias", "context", "inputs.md");
                let inputsText = await readText(inputsPath);
                inputsText = replaceBulletsInSection(inputsText, "## External links", inputs);
                await writeText(inputsPath, inputsText);
            }
            if (includeMcpInRepo) {
                await upsertRepoMcpJson(effectiveRepoRoot, mcpServers);
            }
        }
        catch (e) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "ias_inputs_write_failed",
                    retryable: true,
                    summary: "failed to write IAS inputs",
                    details: redactOutcomeDetails({ stderr: e instanceof Error ? e.message : String(e) }),
                }),
                message: clip(`failed to write IAS inputs: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
            });
            return;
        }
        const createFirstRun = optionalPromptBoolean(payload.createFirstRun);
        const slugRaw2 = createFirstRun ? normalizeRunRefFromSlug(payload.runSlug) : null;
        // RUN_REF_MAX (64) minus date-prefix length ("YYYYMMDD-" = 9) → max slug = 55
        const RUN_SLUG_MAX = 55;
        const slug = slugRaw2 && slugRaw2.length > RUN_SLUG_MAX ? slugRaw2.slice(0, RUN_SLUG_MAX).replace(/-$/, "") : slugRaw2;
        if (createFirstRun && !slug) {
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "invalid_payload_run_slug",
                    retryable: false,
                    summary: "createFirstRun enabled but runSlug missing/invalid",
                }),
                message: clip("createFirstRun enabled but runSlug is missing/invalid", maxMessageLen),
            });
            return;
        }
        let runRef = null;
        if (createFirstRun && slug) {
            runRef = await findRunRefForSlug(effectiveRepoRoot, slug);
            if (!runRef) {
                const iasScript = await resolveIasScriptPathForRoot(effectiveRepoRoot);
                if (!iasScript) {
                    await cp.completeJob({
                        workspaceId,
                        jobId,
                        workerId,
                        outcome: "failed",
                        outcomeReason: outcomeReasonV1({
                            category: "failed",
                            code: "ias_not_installed",
                            retryable: false,
                            summary: "IAS is not installed in this repo",
                            details: redactOutcomeDetails({ repoPath: effectiveRepoRoot }),
                        }),
                        message: clip("IAS is not installed in this repo (missing scripts/ias or docs/ias). Run Install IAS first.", maxMessageLen),
                    });
                    return;
                }
                try {
                    await execIasScript(iasScript, ["new-run", slug], {
                        timeout: 60_000,
                    });
                    runRef = await findRunRefForSlug(effectiveRepoRoot, slug);
                }
                catch (e) {
                    await cp.completeJob({
                        workspaceId,
                        jobId,
                        workerId,
                        outcome: "failed",
                        outcomeReason: outcomeReasonV1({
                            category: "failed",
                            code: "run_creation_failed",
                            retryable: true,
                            summary: "Failed to create first run during install_ias",
                            details: redactOutcomeDetails({
                                command: `scripts/ias new-run ${slug}`,
                                stderr: e instanceof Error ? e.message : String(e),
                            }),
                        }),
                        message: clip(`failed to create run: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
                    });
                    return;
                }
            }
        }
        try {
            await gitAddIasScoped(effectiveRepoRoot);
            const stillDirty = await git(effectiveRepoRoot, ["diff", "--cached", "--name-only"]);
            if (stillDirty) {
                await git(effectiveRepoRoot, ["commit", "-m", "IAS: initialize context and first run"]);
            }
            if (push || openPr) {
                await reportProgress("Pushing bootstrap branch");
                await git(effectiveRepoRoot, ["push"], { timeout: 10 * 60_000 });
            }
        }
        catch (e) {
            const message = e instanceof Error ? e.message : String(e);
            if (autoRepairAttempt < 1 && isLikelyGitRelatedErrorText(message)) {
                const repairJobId = await enqueueGitRepairJobFromInstallFailureHttp({
                    cp,
                    workspaceId,
                    repoId: normalizeConvexId(job.repoId) ?? String(job.repoId),
                    repoRoot,
                    installJobId: jobId,
                    installPayload: payload,
                    stage: "commit_push",
                    errorMessage: message,
                });
                if (repairJobId) {
                    await cp.completeJob({
                        workspaceId,
                        jobId,
                        workerId,
                        outcome: "blocked",
                        message: clip(`git issue during commit/push; enqueued git_repair jobId=${repairJobId}`, maxMessageLen),
                    });
                    return;
                }
            }
            await cp.completeJob({
                workspaceId,
                jobId,
                workerId,
                outcome: "failed",
                outcomeReason: outcomeReasonV1({
                    category: "failed",
                    code: "git_commit_push_failed",
                    retryable: true,
                    summary: "Git commit or push failed while finalizing install_ias",
                    details: redactOutcomeDetails({
                        command: "git add/commit/push",
                        stderr: message,
                    }),
                }),
                message: clip(`git commit/push failed: ${message}`, maxMessageLen),
            });
            return;
        }
        let commitSha = null;
        let changedPaths = null;
        try {
            commitSha = await git(effectiveRepoRoot, ["rev-parse", "HEAD"]);
            const names = await git(effectiveRepoRoot, ["show", "--name-only", "--pretty=", "HEAD"]);
            changedPaths = names
                .split("\n")
                .map((s) => s.trim())
                .filter(Boolean);
        }
        catch {
            commitSha = null;
            changedPaths = null;
        }
        if (runRef) {
            try {
                await cp.upsertRun({
                    workspaceId,
                    repoId: job.repoId,
                    runRef,
                    status: "idle",
                    currentMilestone: "M0",
                    runStatePath: `docs/ias/runs/${runRef}/run-state.md`,
                });
            }
            catch {
                // Ignore; the repo artifacts are canonical.
            }
        }
        // Auto-merge bootstrap branch into default branch so IAS files land immediately (LUC-146).
        let autoMergeWarning = null;
        if ((push || openPr) && !localOnly) {
            await reportProgress("Merging bootstrap into default branch");
            autoMergeWarning = await autoMergeInstallBranch({ repoRoot: effectiveRepoRoot, installBranch, baseBranch });
        }
        const finalMsg = [
            autoMergeWarning,
            usedTempClone && prSkippedReason
                ? `${prSkippedReason} • used temp clone (local repo not writable); pull updates in your local checkout`
                : usedTempClone
                    ? "used temp clone (local repo not writable); pull updates in your local checkout"
                    : prSkippedReason || null,
        ].filter(Boolean).join(" • ") || undefined;
        await cp.completeJob({
            workspaceId,
            jobId,
            workerId,
            outcome: "done",
            message: finalMsg ? clip(finalMsg, maxMessageLen) : undefined,
            evidence: commitSha || prUrl ? { commitSha: commitSha ?? undefined, prUrl: prUrl ?? undefined, changedPaths: changedPaths ?? undefined } : undefined,
        });
    }
    finally {
        try {
            await releaseRepoLock(repoRoot, { owner: lockRes.lock.owner });
        }
        catch (e) {
            errorControlPlaneWorker({
                event: "control_plane_worker.repo_lock_release_failed",
                operation: "release_repo_lock",
                error: e,
            });
        }
    }
}
export async function runControlPlaneWorkerHttp({ configPath, once = false }) {
    let startupShutdownSignal = null;
    const startupSignalHandlers = new Map();
    for (const signal of ["SIGTERM", "SIGINT"]) {
        const handler = () => {
            startupShutdownSignal = signal;
        };
        startupSignalHandlers.set(signal, handler);
        process.once(signal, handler);
    }
    const sessionFingerprintSuffix = once ? `once-${process.pid}` : `session-${process.pid}`;
    const session = await openControlPlaneSessionHttp({
        configPath,
        status: deriveControlPlaneHeartbeatStatus({ configPath }),
        timeoutMs: WORKER_HEARTBEAT_HTTP_TIMEOUT_MS,
        machineFingerprintSuffix: sessionFingerprintSuffix,
    });
    let cfg = session.cfg;
    let startupOfflineHeartbeatQueued = false;
    const sendStartupOfflineHeartbeat = async () => {
        if (startupOfflineHeartbeatQueued)
            return;
        startupOfflineHeartbeatQueued = true;
        try {
            await withTimeout(session.cp.upsertWorkerHeartbeat(buildWorkerHeartbeatPayload({
                session,
                cfg,
                effectiveReposAllowed: null,
                agentVersion: "unknown",
                status: "offline",
            }), { timeoutMs: WORKER_LIFECYCLE_HEARTBEAT_TIMEOUT_MS }), WORKER_LIFECYCLE_HEARTBEAT_TIMEOUT_MS);
        }
        catch (error) {
            errorControlPlaneWorker({
                event: "control_plane_worker.offline_heartbeat_failed",
                operation: "worker_lifecycle_heartbeat",
                error,
                heartbeatStatus: "offline",
                timeoutMs: WORKER_LIFECYCLE_HEARTBEAT_TIMEOUT_MS,
            });
        }
    };
    for (const [signal, handler] of startupSignalHandlers) {
        process.off(signal, handler);
        const nextHandler = () => {
            startupShutdownSignal = signal;
            void sendStartupOfflineHeartbeat();
        };
        startupSignalHandlers.set(signal, nextHandler);
        process.once(signal, nextHandler);
    }
    if (startupShutdownSignal) {
        await sendStartupOfflineHeartbeat();
        for (const [signal, handler] of startupSignalHandlers)
            process.off(signal, handler);
        return;
    }
    const intervalMs = Number(cfg?.polling?.intervalMs ?? 1500);
    const leaseMs = Number(cfg?.polling?.leaseMs ?? 60_000);
    const workerHeartbeatIntervalMs = Number(cfg?.polling?.workerHeartbeatIntervalMs ?? 15_000);
    const maxMessageLen = 500;
    // Resolve repo mappings and refresh agent heartbeat with effective allowlist.
    const resolved = await resolveRepoMappings(cfg, session.cp, session.workspaceId);
    let scope = cfg?.agent?.scope ?? cfg?.worker?.scope ?? "global";
    let effectiveReposAllowed = scope === "global" ? null : (resolved.reposAllowed.length > 0 ? resolved.reposAllowed : []);
    let configMtimeMs = 0;
    try {
        configMtimeMs = Number((await fs.stat(configPath)).mtimeMs ?? 0);
    }
    catch {
        configMtimeMs = 0;
    }
    // Read framework version for inventory reporting.
    let agentVersion = "unknown";
    try {
        const pkgPath = new URL("../../package.json", import.meta.url);
        const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8"));
        agentVersion = pkg.version ?? "unknown";
    }
    catch {
        // Best-effort — don't block startup.
    }
    console.log(`[agent] connected: workspaceId=${session.workspaceId} workerId=${session.workerId} reposAllowed=${effectiveReposAllowed === null ? 'all (global)' : effectiveReposAllowed.length} polling=${intervalMs}ms lease=${leaseMs}ms`);
    if (effectiveReposAllowed !== null && effectiveReposAllowed.length === 0) {
        console.log("[agent] note: no repo mappings found; agent will not claim any jobs until you run `ias repo link ...`");
    }
    let lastAdvertisedStatus = null;
    let lastSuccessfulOnlineHeartbeatAt = null;
    let heartbeatQueue = Promise.resolve(null);
    let lifecycleHeartbeatQueue = Promise.resolve(null);
    const upsertWorkerHeartbeat = async (status = "online", timeoutMs = WORKER_HEARTBEAT_HTTP_TIMEOUT_MS) => {
        const derivedStatus = deriveControlPlaneHeartbeatStatus({ configPath, requestedStatus: status });
        const heartbeatPromise = session.cp.upsertWorkerHeartbeat(buildWorkerHeartbeatPayload({
            session,
            cfg,
            effectiveReposAllowed,
            repoLocalPaths: repoLocalPathsFromResolvedMappings(resolved),
            agentVersion,
            status: derivedStatus,
        }), { timeoutMs });
        heartbeatPromise.catch(() => null);
        await withTimeout(heartbeatPromise, timeoutMs);
        lastAdvertisedStatus = derivedStatus;
        if (derivedStatus === "online") {
            lastSuccessfulOnlineHeartbeatAt = Date.now();
        }
        else {
            lastSuccessfulOnlineHeartbeatAt = null;
        }
        return derivedStatus;
    };
    const queueWorkerHeartbeat = (status = "online") => {
        const heartbeat = heartbeatQueue.catch(() => null).then(() => {
            if (shutdownRequested && status === "online")
                return null;
            return upsertWorkerHeartbeat(status);
        });
        heartbeatQueue = heartbeat.catch(() => null);
        return heartbeat;
    };
    // Keep the agent "online" even while executing long-running jobs, and pick up newly linked repos without restart.
    let heartbeatInFlight = false;
    const heartbeatTick = async () => {
        if (heartbeatInFlight)
            return;
        heartbeatInFlight = true;
        try {
            // Best-effort mapping refresh when `~/.ias/agent.json`  changes on disk.
            const refreshResult = await refreshRuntimeConfigIfChanged({
                configPath,
                configMtimeMs,
                cfg,
                sessionCfg: session.cfg,
                cp: session.cp,
                workspaceId: session.workspaceId,
                resolved,
                effectiveReposAllowed,
            });
            cfg = refreshResult.cfg;
            scope = refreshResult.scope;
            effectiveReposAllowed = refreshResult.effectiveReposAllowed;
            configMtimeMs = refreshResult.configMtimeMs;
            await queueWorkerHeartbeat();
        }
        catch (error) {
            // Best-effort: keep polling even if heartbeats fail.
            errorControlPlaneWorker({
                event: "control_plane_worker.heartbeat_failed",
                operation: "worker_heartbeat",
                error,
                heartbeatStatus: "online",
                timeoutMs: WORKER_HEARTBEAT_HTTP_TIMEOUT_MS,
            });
        }
        finally {
            heartbeatInFlight = false;
        }
    };
    let workerHeartbeatTimer = null;
    let shutdownRequested = false;
    const signalHandlers = new Map();
    const bestEffortLifecycleHeartbeat = async (status, timeoutMs = null) => {
        try {
            const effectiveTimeoutMs = timeoutMs ?? WORKER_HEARTBEAT_HTTP_TIMEOUT_MS;
            const heartbeat = lifecycleHeartbeatQueue.catch(() => null).then(() => upsertWorkerHeartbeat(status, effectiveTimeoutMs));
            lifecycleHeartbeatQueue = heartbeat.catch(() => null);
            await heartbeat;
        }
        catch (error) {
            errorControlPlaneWorker({
                event: "control_plane_worker.lifecycle_heartbeat_failed",
                operation: "worker_lifecycle_heartbeat",
                error,
                heartbeatStatus: status,
                timeoutMs: timeoutMs ?? WORKER_HEARTBEAT_HTTP_TIMEOUT_MS,
            });
        }
    };
    const waitForQueuedHeartbeat = async (timeoutMs) => {
        try {
            await withTimeout(heartbeatQueue.then(() => undefined), timeoutMs);
        }
        catch {
            // Shutdown must remain bounded even when the control plane is stalled.
        }
    };
    const requestShutdown = (signal) => {
        if (shutdownRequested)
            return;
        shutdownRequested = true;
        if (workerHeartbeatTimer)
            clearInterval(workerHeartbeatTimer);
        for (const [event, handler] of signalHandlers) {
            process.off(event, handler);
        }
        void (async () => {
            console.log(`[agent] received ${signal}; draining claims and marking runtime offline`);
            await waitForQueuedHeartbeat(WORKER_LIFECYCLE_HEARTBEAT_TIMEOUT_MS);
            await bestEffortLifecycleHeartbeat("draining", WORKER_LIFECYCLE_HEARTBEAT_TIMEOUT_MS);
        })();
    };
    for (const [signal, handler] of startupSignalHandlers) {
        process.off(signal, handler);
    }
    for (const signal of ["SIGTERM", "SIGINT"]) {
        const handler = () => requestShutdown(signal);
        signalHandlers.set(signal, handler);
        process.once(signal, handler);
    }
    if (startupShutdownSignal)
        requestShutdown(startupShutdownSignal);
    await heartbeatTick();
    workerHeartbeatTimer = setInterval(() => void heartbeatTick(), workerHeartbeatIntervalMs);
    workerHeartbeatTimer.unref?.();
    // Cap claim freshness at CLAIM_HEARTBEAT_FRESHNESS_MS (60s) so a stalled
    // heartbeat cannot widen the claim window arbitrarily when operators raise
    // polling.workerHeartbeatIntervalMs above the default. See global-cli docs.
    const claimHeartbeatFreshnessMs = Math.min(Math.max(workerHeartbeatIntervalMs * 4, 1_000), CLAIM_HEARTBEAT_FRESHNESS_MS);
    // ---------------------------------------------------------------------------
    // Register handlers for the unified claim-dispatch loop (LUC-9).
    // Repo-mapping resolution, missing_repo_mapping skip-and-expire, and
    // capability-state gating are centralized in runClaimDispatchLoop. Each
    // handler below receives a context with repoRoot already resolved.
    // ---------------------------------------------------------------------------
    const workerHandlers = new Map();
    workerHandlers.set("git_repair", {
        requiredOperation: JOB_KIND_OPERATION_MAP.git_repair,
        async handle(ctx) {
            console.log(`[agent] git_repair: repoRoot=${ctx.repoRoot}`);
            const payload = parseGitRepairPrompt(ctx.job.prompt);
            if (!payload) {
                await completeInvalidPayload({
                    cp: ctx.jobCp,
                    workspaceId: session.workspaceId,
                    workerId: session.workerId,
                    jobId: ctx.jobId,
                    jobKind: "git_repair",
                    message: "git_repair prompt must be a JSON payload (type=git_repair, version=1)",
                    maxMessageLen,
                });
                return;
            }
            await gitRepairJobHttp({
                cp: ctx.jobCp,
                workspaceId: session.workspaceId,
                workerId: session.workerId,
                jobId: ctx.jobId,
                job: ctx.job,
                repoRoot: ctx.repoRoot,
                payload,
                maxMessageLen,
            });
        },
    });
    workerHandlers.set("screenshot", {
        requiredOperation: JOB_KIND_OPERATION_MAP.screenshot,
        async handle(ctx) {
            console.log(`[agent] screenshot: repoRoot=${ctx.repoRoot}`);
            const payload = parseScreenshotPrompt(ctx.job.prompt);
            if (!payload) {
                await completeInvalidPayload({
                    cp: ctx.jobCp,
                    workspaceId: session.workspaceId,
                    workerId: session.workerId,
                    jobId: ctx.jobId,
                    jobKind: "screenshot",
                    message: "screenshot prompt must be a JSON payload (type=screenshot, version=1, url required)",
                    maxMessageLen,
                });
                return;
            }
            await screenshotJobHttp({
                cp: ctx.jobCp,
                workspaceId: session.workspaceId,
                workerId: session.workerId,
                jobId: ctx.jobId,
                job: ctx.job,
                repoRoot: ctx.repoRoot,
                payload,
                maxMessageLen,
            });
        },
    });
    workerHandlers.set("install_ias", {
        requiredOperation: JOB_KIND_OPERATION_MAP.install_ias,
        async handle(ctx) {
            console.log(`[agent] install_ias: repoRoot=${ctx.repoRoot}`);
            const payload = parseInstallIasPrompt(ctx.job.prompt);
            if (!payload) {
                await completeInvalidPayload({
                    cp: ctx.jobCp,
                    workspaceId: session.workspaceId,
                    workerId: session.workerId,
                    jobId: ctx.jobId,
                    jobKind: "install_ias",
                    message: "install_ias prompt must be a JSON payload (type=install_ias, version=1|2|3)",
                    maxMessageLen,
                });
                return;
            }
            await installIasJobHttp({
                cp: ctx.jobCp,
                cfg: ctx.cfg,
                resolved: ctx.resolved,
                workspaceId: session.workspaceId,
                workerId: session.workerId,
                jobId: ctx.jobId,
                job: ctx.job,
                repoRoot: ctx.repoRoot,
                payload,
                maxMessageLen,
            });
        },
    });
    workerHandlers.set("provision_repo", {
        requiredOperation: JOB_KIND_OPERATION_MAP.provision_repo,
        async handle(ctx) {
            console.log(`[agent] provision_repo: workspaceId=${session.workspaceId}`);
            const payload = parseProvisionRepoPrompt(ctx.job.prompt);
            if (!payload) {
                await completeInvalidPayload({
                    cp: ctx.jobCp,
                    workspaceId: session.workspaceId,
                    workerId: session.workerId,
                    jobId: ctx.jobId,
                    jobKind: "provision_repo",
                    message: "provision_repo prompt must be a JSON payload (type=provision_repo, version=1, repoId/repoOwner/repoName/visibility/workspaceDir required)",
                    maxMessageLen,
                });
                return;
            }
            try {
                const result = await provisionRepo(payload, {
                    configPath,
                    onProgress: async (message) => {
                        await ctx.jobCp.heartbeatJob({
                            workspaceId: session.workspaceId,
                            jobId: ctx.jobId,
                            workerId: session.workerId,
                            leaseMs: 60_000,
                            message,
                        });
                    },
                });
                const repoId = normalizeConvexId(payload.repoId) ?? String(payload.repoId);
                ctx.resolved.repoRootByRepoId.set(repoId, result.cloneDir);
                ctx.resolved.mappingByRepoId.set(repoId, {
                    repoId,
                    localPath: result.cloneDir,
                    state: "linked",
                });
                if (Array.isArray(ctx.resolved.reposAllowed) && !ctx.resolved.reposAllowed.includes(repoId)) {
                    ctx.resolved.reposAllowed.push(repoId);
                }
                const msgParts = [`provisioned ${payload.repoOwner}/${payload.repoName}`];
                if (result.alreadyExisted)
                    msgParts.push("(already existed, cloned)");
                msgParts.push(`branch=${result.repoDefaultBranch}`);
                await ctx.jobCp.completeJob({
                    workspaceId: session.workspaceId,
                    jobId: ctx.jobId,
                    workerId: session.workerId,
                    outcome: "done",
                    message: clip(msgParts.join(" "), maxMessageLen),
                    evidence: { repoDefaultBranch: result.repoDefaultBranch },
                });
            }
            catch (err) {
                const errMsg = redactOutcomeMessage(err instanceof Error ? err.message : String(err));
                await ctx.jobCp.completeJob({
                    workspaceId: session.workspaceId,
                    jobId: ctx.jobId,
                    workerId: session.workerId,
                    outcome: "failed",
                    outcomeReason: outcomeReasonV1({
                        category: "failed",
                        code: "provision_repo_error",
                        retryable: true,
                        summary: clip(errMsg, JOB_OUTCOME_REASON_SUMMARY_MAX),
                    }),
                    message: clip(`provision_repo failed: ${errMsg}`, maxMessageLen),
                });
            }
        },
    });
    workerHandlers.set("init_repo_context", {
        requiredOperation: JOB_KIND_OPERATION_MAP.init_repo_context,
        async handle(ctx) {
            console.log(`[agent] init_repo_context: repoRoot=${ctx.repoRoot}`);
            const payload = parseInitRepoContextPrompt(ctx.job.prompt);
            if (!payload) {
                await completeInvalidPayload({
                    cp: ctx.jobCp,
                    workspaceId: session.workspaceId,
                    workerId: session.workerId,
                    jobId: ctx.jobId,
                    jobKind: "init_repo_context",
                    message: "init_repo_context prompt must be a JSON payload (type=init_repo_context, version=1|2)",
                    maxMessageLen,
                });
                return;
            }
            await initRepoContextJobHttp({
                cp: ctx.jobCp,
                cfg: ctx.cfg,
                resolved: ctx.resolved,
                workspaceId: session.workspaceId,
                workerId: session.workerId,
                jobId: ctx.jobId,
                job: ctx.job,
                repoRoot: ctx.repoRoot,
                payload,
                maxMessageLen,
            });
        },
    });
    workerHandlers.set("create_run", {
        requiredOperation: JOB_KIND_OPERATION_MAP.create_run,
        async handle(ctx) {
            console.log(`[agent] create_run: repoRoot=${ctx.repoRoot}`);
            const payload = parseCreateRunPrompt(ctx.job.prompt);
            if (!payload) {
                await completeInvalidPayload({
                    cp: ctx.jobCp,
                    workspaceId: session.workspaceId,
                    workerId: session.workerId,
                    jobId: ctx.jobId,
                    jobKind: "create_run",
                    message: "create_run prompt must be a JSON payload (type=create_run, version=1)",
                    maxMessageLen,
                });
                return;
            }
            await createRunJobHttp({
                cp: ctx.jobCp,
                cfg: ctx.cfg,
                resolved: ctx.resolved,
                workspaceId: session.workspaceId,
                workerId: session.workerId,
                jobId: ctx.jobId,
                job: ctx.job,
                repoRoot: ctx.repoRoot,
                payload,
                maxMessageLen,
            });
        },
    });
    workerHandlers.set("context_architect", {
        requiredOperation: JOB_KIND_OPERATION_MAP.context_architect,
        async handle(ctx) {
            console.log(`[agent] context_architect: repoRoot=${ctx.repoRoot}`);
            const payload = parseContextArchitectPrompt(ctx.job.prompt);
            if (!payload) {
                await completeInvalidPayload({
                    cp: ctx.jobCp,
                    workspaceId: session.workspaceId,
                    workerId: session.workerId,
                    jobId: ctx.jobId,
                    jobKind: "context_architect",
                    message: "context_architect prompt must be a JSON payload (type=context_architect, version=1)",
                    maxMessageLen,
                });
                return;
            }
            await contextArchitectJobHttp({
                cp: ctx.jobCp,
                workspaceId: session.workspaceId,
                workerId: session.workerId,
                jobId: ctx.jobId,
                repoRoot: ctx.repoRoot,
                maxMessageLen,
            });
        },
    });
    workerHandlers.set("update_git_policy", {
        requiredOperation: JOB_KIND_OPERATION_MAP.update_git_policy,
        async handle(ctx) {
            console.log(`[agent] update_git_policy: repoRoot=${ctx.repoRoot}`);
            const payload = parseUpdateGitPolicyPrompt(ctx.job.prompt);
            if (!payload) {
                await completeInvalidPayload({
                    cp: ctx.jobCp,
                    workspaceId: session.workspaceId,
                    workerId: session.workerId,
                    jobId: ctx.jobId,
                    jobKind: "update_git_policy",
                    message: "update_git_policy prompt must be a JSON payload (type=update_git_policy, version=1)",
                    maxMessageLen,
                });
                return;
            }
            await updateGitPolicyJobHttp({
                cp: ctx.jobCp,
                cfg: ctx.cfg,
                resolved: ctx.resolved,
                workspaceId: session.workspaceId,
                workerId: session.workerId,
                jobId: ctx.jobId,
                job: ctx.job,
                repoRoot: ctx.repoRoot,
                payload,
                maxMessageLen,
            });
        },
    });
    workerHandlers.set("local_job_rescue_inspect", buildLocalJobRescueInspectHandler({ session, maxMessageLen }));
    workerHandlers.set("validate_checkpoints", {
        requiredOperation: JOB_KIND_OPERATION_MAP.validate_checkpoints,
        async handle(ctx) {
            const { jobCp, job, jobId, repoRoot } = ctx;
            console.log(`[agent] validate_checkpoints: repoRoot=${repoRoot}`);
            const payload = parseValidateCheckpointsPrompt(job.prompt);
            if (!payload) {
                await completeInvalidPayload({
                    cp: jobCp,
                    workspaceId: session.workspaceId,
                    workerId: session.workerId,
                    jobId,
                    jobKind: "validate_checkpoints",
                    message: "validate_checkpoints prompt must be a JSON payload (type=validate_checkpoints, version=1)",
                    maxMessageLen,
                });
                return;
            }
            const runRefRaw = payload.runRef === undefined ? "" : String(payload.runRef ?? "").trim();
            const runStatePathRaw = payload.runStatePath === undefined ? "" : String(payload.runStatePath ?? "").trim();
            const runStatePath = runStatePathRaw ? normalizePorcelainPath(runStatePathRaw) : null;
            let runRef = null;
            let runDirAbs = null;
            if (runStatePath) {
                const abs = path.resolve(repoRoot, runStatePath);
                if (!isPathInsideRootForHost(abs, repoRoot)) {
                    await jobCp.completeJob({
                        workspaceId: session.workspaceId,
                        jobId,
                        workerId: session.workerId,
                        ...(job.runId ? { runId: normalizeConvexId(job.runId) ?? String(job.runId) } : {}),
                        outcome: "failed",
                        outcomeReason: outcomeReasonV1({
                            category: "failed",
                            code: "invalid_run_state_path",
                            retryable: false,
                            summary: "validate_checkpoints runStatePath resolves outside repoRoot",
                            details: { runStatePath },
                        }),
                        message: clip(`runStatePath resolves outside repoRoot: ${runStatePath}`, maxMessageLen),
                    });
                    return;
                }
                runDirAbs = path.dirname(abs);
                runRef = path.basename(runDirAbs);
            }
            else if (runRefRaw) {
                runRef = runRefRaw;
                runDirAbs = path.join(repoRoot, "docs", "ias", "runs", runRef);
            }
            if (!runRef || !runDirAbs) {
                await completeInvalidPayload({
                    cp: jobCp,
                    workspaceId: session.workspaceId,
                    workerId: session.workerId,
                    jobId,
                    jobKind: "validate_checkpoints",
                    message: "validate_checkpoints payload must include runRef (or runStatePath)",
                    maxMessageLen,
                });
                return;
            }
            const runDirExists = await fileExists(runDirAbs);
            if (!runDirExists) {
                await jobCp.completeJob({
                    workspaceId: session.workspaceId,
                    jobId,
                    workerId: session.workerId,
                    ...(job.runId ? { runId: normalizeConvexId(job.runId) ?? String(job.runId) } : {}),
                    outcome: "blocked",
                    outcomeReason: outcomeReasonV1({
                        category: "blocked",
                        code: "missing_run_dir",
                        retryable: true,
                        recommendedDelayMs: 30_000,
                        summary: "Run directory not found in local repo",
                        details: { runRef },
                    }),
                    message: clip("run dir not found; retry after run artifacts exist", maxMessageLen),
                });
                return;
            }
            let validation;
            try {
                validation = await validateCheckpointsForRunDir(runDirAbs, {
                    blockOnHighImpact: optionalPromptBoolean(payload.blockOnHighImpact, true),
                });
            }
            catch (e) {
                await jobCp.completeJob({
                    workspaceId: session.workspaceId,
                    jobId,
                    workerId: session.workerId,
                    ...(job.runId ? { runId: normalizeConvexId(job.runId) ?? String(job.runId) } : {}),
                    outcome: "failed",
                    outcomeReason: outcomeReasonV1({
                        category: "failed",
                        code: "checkpoint_validation_failed",
                        retryable: false,
                        summary: "Failed to validate checkpoints",
                        details: { error: clipMiddle(e instanceof Error ? e.message : String(e), 400) },
                    }),
                    message: clip(`failed to validate checkpoints: ${e instanceof Error ? e.message : String(e)}`, maxMessageLen),
                });
                return;
            }
            const runStatePathForEvidence = normalizePorcelainPath(path.relative(repoRoot, path.join(runDirAbs, "run-state.md")));
            const evidence = {
                runRef,
                runStatePath: runStatePathForEvidence,
                assumptionsPath: normalizePorcelainPath(path.relative(repoRoot, validation.assumptionsPath)),
                pendingAssumptions: validation.pending,
                highImpactAssumptions: validation.highImpact,
                ...(validation.highImpactIds.length > 0 ? { highImpactAssumptionIds: validation.highImpactIds.slice(0, 20) } : {}),
                ...(validation.pendingIds.length > 0 ? { pendingAssumptionIds: validation.pendingIds.slice(0, 50) } : {}),
            };
            if (!validation.valid) {
                const completedAt = Date.now();
                await jobCp.completeJob({
                    workspaceId: session.workspaceId,
                    jobId,
                    workerId: session.workerId,
                    ...(job.runId ? { runId: normalizeConvexId(job.runId) ?? String(job.runId) } : {}),
                    outcome: "blocked",
                    outcomeReason: outcomeReasonV1({
                        category: "blocked",
                        code: "high_impact_assumptions_pending",
                        retryable: true,
                        summary: validation.message,
                        details: { runRef, pending: validation.pending, highImpact: validation.highImpact },
                    }),
                    message: clip(validation.message, maxMessageLen),
                    evidence: {
                        ...evidence,
                        validatorPlan: [{
                                validatorId: "checkpoint_assumptions",
                                kind: "repairable",
                                required: true,
                                blocking: true,
                                plannedAt: completedAt,
                            }],
                        validatorResults: [
                            legacyCheckpointAssumptionFailureResult({
                                runRef,
                                message: validation.message,
                                highImpactIds: validation.highImpactIds.slice(0, 20),
                                now: completedAt,
                            }),
                        ],
                    },
                });
                console.log(`[agent] completed job: ${jobId} (blocked: checkpoints)`);
                return;
            }
            const runtimeDecision = await evaluateValidateCheckpointRuntime({
                repoRoot,
                runRef,
                runStatePath: runStatePathForEvidence,
                job: job && typeof job === "object" ? job : null,
                jobKind: "validate_checkpoints",
                sessionId: session.workerId,
                runId: job.runId ? normalizeConvexId(job.runId) ?? String(job.runId) : null,
                baseEvidence: evidence,
            });
            const doneCode = validation.pending > 0 && runtimeDecision.outcome === "done"
                ? "assumptions_pending"
                : runtimeDecision.outcomeReason.code;
            const doneSummary = validation.pending > 0 && runtimeDecision.outcome === "done"
                ? validation.message
                : runtimeDecision.outcomeReason.summary;
            const doneMessage = validation.pending > 0 && runtimeDecision.outcome === "done"
                ? validation.message
                : runtimeDecision.message;
            await jobCp.completeJob({
                workspaceId: session.workspaceId,
                jobId,
                workerId: session.workerId,
                ...(job.runId ? { runId: normalizeConvexId(job.runId) ?? String(job.runId) } : {}),
                outcome: runtimeDecision.outcome,
                outcomeReason: outcomeReasonV1({
                    category: runtimeDecision.outcome,
                    code: doneCode,
                    retryable: runtimeDecision.outcomeReason.retryable,
                    ...(runtimeDecision.outcomeReason.recommendedDelayMs === undefined ? {} : {
                        recommendedDelayMs: runtimeDecision.outcomeReason.recommendedDelayMs,
                    }),
                    summary: doneSummary,
                    details: {
                        runRef,
                        pending: validation.pending,
                        highImpact: validation.highImpact,
                        ...(runtimeDecision.outcomeReason.details ?? {}),
                    },
                }),
                message: clip(doneMessage, maxMessageLen),
                evidence: runtimeDecision.evidence,
            });
            if (runtimeDecision.outcome === "blocked") {
                console.log(`[agent] completed job: ${jobId} (blocked: validators)`);
                return;
            }
            console.log(`[agent] completed job: ${jobId} (done: checkpoints)`);
        },
    });
    workerHandlers.set("apply_decision", {
        requiredOperation: JOB_KIND_OPERATION_MAP.apply_decision,
        async handle(ctx) {
            const { jobCp, job, jobId, repoRoot } = ctx;
            console.log(`[agent] apply_decision: repoRoot=${repoRoot}`);
            const payload = parseApplyDecisionPrompt(job.prompt);
            if (!payload) {
                await completeInvalidPayload({
                    cp: jobCp,
                    workspaceId: session.workspaceId,
                    workerId: session.workerId,
                    jobId,
                    jobKind: "apply_decision",
                    message: "apply_decision prompt must be JSON payload (type=apply_decision, version=1)",
                    maxMessageLen,
                });
                console.log(`[agent] completed job: ${jobId} (failed: invalid payload)`);
                return;
            }
            const decisionsPathRaw = payload.decisionsPath ? String(payload.decisionsPath) : null;
            const runStatePathRaw = payload.runStatePath ? String(payload.runStatePath) : null;
            const runRefRaw = payload.runRef ? String(payload.runRef) : null;
            const decisionsPath = decisionsPathRaw ||
                (runStatePathRaw && runStatePathRaw.endsWith("/run-state.md") ? runStatePathRaw.replace(/\/run-state\.md$/, "/decisions.md") : null) ||
                (runRefRaw ? `docs/ias/runs/${runRefRaw}/decisions.md` : null);
            if (!decisionsPath) {
                await jobCp.completeJob({
                    workspaceId: session.workspaceId,
                    jobId,
                    workerId: session.workerId,
                    outcome: "failed",
                    outcomeReason: outcomeReasonV1({
                        category: "failed",
                        code: "missing_decisions_path",
                        retryable: false,
                        summary: "apply_decision missing decisionsPath",
                    }),
                    message: clip("apply_decision payload missing decisionsPath (or runStatePath/runRef)", maxMessageLen),
                });
                return;
            }
            const lockRes = await acquireRepoLock(repoRoot, { ttlMs: 10 * 60 * 1000 });
            if (!lockRes.ok) {
                await jobCp.completeJob({
                    workspaceId: session.workspaceId,
                    jobId,
                    workerId: session.workerId,
                    outcome: "blocked",
                    outcomeReason: outcomeReasonV1({
                        category: "blocked",
                        code: "repo_locked",
                        retryable: true,
                        recommendedDelayMs: 60_000,
                        summary: "Repo is locked by another process",
                        details: { repoRoot },
                    }),
                    message: clip(REPO_LOCKED_MESSAGE, maxMessageLen),
                });
                return;
            }
            try {
                const absolute = path.resolve(repoRoot, decisionsPath);
                await fs.mkdir(path.dirname(absolute), { recursive: true });
                const exists = await fileExists(absolute);
                if (!exists) {
                    await fs.writeFile(absolute, "# Decisions\n\n", "utf8");
                }
                const appliedAtIso = new Date().toISOString();
                await fs.appendFile(absolute, decisionEntryMarkdown(payload, { appliedAtIso }), "utf8");
                await git(repoRoot, ["add", "--", decisionsPath]);
                const staged = await git(repoRoot, ["diff", "--cached", "--name-only"]);
                if (!staged) {
                    await jobCp.completeJob({
                        workspaceId: session.workspaceId,
                        jobId,
                        workerId: session.workerId,
                        outcome: "failed",
                        outcomeReason: outcomeReasonV1({
                            category: "failed",
                            code: "no_staged_changes",
                            retryable: false,
                            summary: "apply_decision produced no staged changes",
                        }),
                        message: clip("apply_decision produced no staged changes", maxMessageLen),
                    });
                    return;
                }
                const shortId = String(payload.decisionRequestId).slice(0, 8);
                await git(repoRoot, ["commit", "-m", `IAS: apply decision ${shortId}`]);
                let commitSha = null;
                let changedPaths = null;
                try {
                    commitSha = await git(repoRoot, ["rev-parse", "HEAD"]);
                    const names = await git(repoRoot, ["show", "--name-only", "--pretty=", "HEAD"]);
                    changedPaths = names
                        .split("\n")
                        .map((s) => s.trim())
                        .filter(Boolean);
                }
                catch {
                    commitSha = null;
                    changedPaths = null;
                }
                if (!commitSha) {
                    await jobCp.completeJob({
                        workspaceId: session.workspaceId,
                        jobId,
                        workerId: session.workerId,
                        outcome: "failed",
                        outcomeReason: outcomeReasonV1({
                            category: "failed",
                            code: "missing_commit_sha",
                            retryable: true,
                            summary: "apply_decision committed but could not determine commitSha",
                        }),
                        message: clip("apply_decision committed but could not determine commitSha", maxMessageLen),
                    });
                    return;
                }
                await jobCp.completeJob({
                    workspaceId: session.workspaceId,
                    jobId,
                    workerId: session.workerId,
                    outcome: "done",
                    evidence: { commitSha: commitSha ?? undefined, changedPaths: changedPaths ?? undefined },
                });
            }
            finally {
                try {
                    await releaseRepoLock(repoRoot, { owner: lockRes.lock.owner });
                }
                catch (e) {
                    errorControlPlaneWorker({
                        event: "control_plane_worker.repo_lock_release_failed",
                        operation: "release_repo_lock",
                        error: e,
                    });
                }
            }
        },
    });
    // ---------------------------------------------------------------------------
    // Execution handlers: work + pr_review (LUC-57).
    // Dynamically imported from the runtime session module. Same cross-rootDir
    // pattern as redact-details and capability-states.
    // ---------------------------------------------------------------------------
    const executionHandlersModulePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../session-src/execution-handlers.mjs");
    const executionHandlersMod = await import(pathToFileURL(executionHandlersModulePath).href);
    const executionDeps = {
        session,
        configPath,
        leaseMs,
        maxMessageLen,
    };
    workerHandlers.set("work", executionHandlersMod.buildWorkHandler(executionDeps));
    workerHandlers.set("pr_review", executionHandlersMod.buildPrReviewHandler(executionDeps));
    // ---------------------------------------------------------------------------
    // Run the unified claim-dispatch loop (LUC-9).
    // ---------------------------------------------------------------------------
    const claimHeartbeatStatus = createCachedControlPlaneHeartbeatStatus({ configPath });
    try {
        await runClaimDispatchLoop({
            session,
            cfg,
            resolved,
            handlers: workerHandlers,
            intervalMs,
            leaseMs,
            maxMessageLen,
            once,
            shouldContinue: () => !shutdownRequested,
            shouldClaim: () => {
                if (claimHeartbeatStatus() !== "online")
                    return false;
                const onlineHeartbeatIsFresh = hasFreshOnlineHeartbeat({
                    lastAdvertisedStatus,
                    lastSuccessfulOnlineHeartbeatAt,
                    freshnessMs: claimHeartbeatFreshnessMs,
                });
                if (onlineHeartbeatIsFresh)
                    return true;
                void heartbeatTick();
                return false;
            },
            resolveCapabilityState: (repoId) => resolveCapabilityStateForRepo(repoId, resolved),
            resolveMissingRepoRoot: (ctx) => resolveInstallIasMissingRepoRootHttp({ ...ctx, configPath }),
            logPrefix: "[agent]",
        });
    }
    finally {
        clearInterval(workerHeartbeatTimer);
        for (const [signal, handler] of signalHandlers) {
            process.off(signal, handler);
        }
        await waitForQueuedHeartbeat(WORKER_LIFECYCLE_HEARTBEAT_TIMEOUT_MS);
        await bestEffortLifecycleHeartbeat("offline", WORKER_LIFECYCLE_HEARTBEAT_TIMEOUT_MS);
    }
}
//# sourceMappingURL=control-plane-worker-http.mjs.map
