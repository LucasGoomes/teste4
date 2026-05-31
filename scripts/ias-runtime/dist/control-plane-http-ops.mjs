import crypto from "node:crypto";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
const _require = createRequire(import.meta.url);
const AGENT_VERSION = (() => {
    try {
        const pkg = _require("../../package.json");
        return String(pkg.version ?? "0.0.0");
    }
    catch {
        return "0.0.0";
    }
})();
import { loadConfig } from "./config.mjs";
import { getAuthEntry } from "./auth-store.mjs";
import { makeClaimNextJobRequest, makeCompleteJobAndEnqueueChildrenRequest, makeCompleteJobRequest, makeHeartbeatJobRequest, makeListJobEventsForJobRequest, makeGetAgentSettingsRequest, makeResolveWorkspaceRequest, makeUpsertAgentHeartbeatRequest, makeUpsertRepoRequest, makeResolveRepoByRemoteUrlHashRequest, makeGetRepoRequest, makeUpsertRunRequest, makeGetEffectivePolicyRequest, makeRecordRunStartRequest, makeGetUploadDownloadUrlRequest, makeListJobsRequest, makeEnqueueJobRequest, makeAddUncertaintyResolutionRequest, } from "../../ias-shared/dist/control-plane-requests.mjs";
import { parseClaimNextJobResponse, parseCompleteJobAndEnqueueChildrenResponse, parseCompleteJobResponse, parseGetAgentSettingsResponse, parseResolveWorkspaceResponse, parseUpsertAgentHeartbeatResponse, parseUpsertRepoResponse, parseResolveRepoByRemoteUrlHashResponse, parseGetRepoResponse, parseUpsertRunResponse, parseGetEffectivePolicyResponse, parseRecordRunStartResponse, parseGetUploadDownloadUrlResponse, parseListJobsResponse, parseEnqueueJobResponse, parseAddUncertaintyResolutionResponse, } from "./control-plane-responses.mjs";
import { capabilityBoolean } from "../../ias-shared/dist/control-plane-capabilities.mjs";
import { assertOkControlPlaneResponse, ControlPlaneHttpError } from "./control-plane-errors.mjs";
import { fetchJson, HttpNetworkError, HttpResponseTooLargeError, HttpTimeoutError } from "./http.mjs";
function convexSiteBaseUrlFromDeploymentUrl(convexDeploymentUrl) {
    const raw = String(convexDeploymentUrl ?? "").trim().replace(/\/+$/, "");
    if (!raw)
        return null;
    if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\b/i.test(raw))
        return raw;
    if (raw.includes(".convex.site"))
        return raw;
    if (raw.includes(".convex.cloud"))
        return raw.replace(/\.convex\.cloud\b/, ".convex.site");
    return null;
}
function isTodoLike(value) {
    const s = String(value ?? "").trim();
    return !s || /^todo(?:$|[\s:._-])/i.test(s);
}
function normalizeConvexId(value) {
    const s = String(value ?? "").trim();
    if (!s)
        return null;
    const m = s.match(/^[a-zA-Z_][a-zA-Z0-9_]*\/(?<id>.+)$/);
    return (m?.groups?.id ? String(m.groups.id) : s).trim();
}
function machineFingerprint(cfg, suffix = "") {
    const configured = cfg?.agent?.machineFingerprint
        ? String(cfg.agent.machineFingerprint).trim()
        : cfg?.worker?.machineFingerprint
            ? String(cfg.worker.machineFingerprint).trim()
            : "";
    const basis = configured || `${os.hostname()}|${process.env.USER || "unknown"}`;
    const fingerprint = crypto.createHash("sha256").update(basis).digest("hex").slice(0, 16);
    const normalizedSuffix = String(suffix ?? "").trim();
    return normalizedSuffix ? `${fingerprint}:${normalizedSuffix}` : fingerprint;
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
// LUC-751: only `linked` mappings (state explicit OR legacy implicit-by-repoId)
// count for runtime claim allowlists / readiness gating. Degraded mappings are
// skipped so the runtime cannot accidentally claim work for a repo whose Hub
// linkage failed.
function isLinkedMapping(m) {
    if (!m || typeof m !== "object")
        return false;
    const persisted = typeof m.state === "string" ? String(m.state).trim().toLowerCase() : "";
    if (persisted === "degraded" || persisted === "unlinked")
        return false;
    const repoId = typeof m.repoId === "string" ? m.repoId.trim() : "";
    return repoId.length > 0;
}
export function reposAllowedFromConfig(cfg) {
    // Global scope: return null to signal "all repos allowed" to the control plane.
    const scope = cfg?.agent?.scope ?? cfg?.worker?.scope ?? "global";
    if (scope === "global")
        return null;
    const mappings = Array.isArray(cfg?.repos?.mappings) ? cfg.repos.mappings : [];
    return mappings
        .filter(isLinkedMapping)
        .map((m) => normalizeConvexId(m.repoId))
        .filter(Boolean);
}
export function repoLocalPathsFromConfig(cfg) {
    const mappings = Array.isArray(cfg?.repos?.mappings) ? cfg.repos.mappings : [];
    return mappings
        .filter(isLinkedMapping)
        .map((m) => {
        const repoId = normalizeConvexId(m.repoId);
        const localPath = m.localPath ? path.resolve(String(m.localPath)) : "";
        return repoId && localPath ? { repoId, localPath } : null;
    })
        .filter(Boolean);
}
export function repoRootForJob(cfg, job) {
    const repoId = normalizeConvexId(job?.repoId);
    if (!repoId)
        return null;
    const mappings = Array.isArray(cfg?.repos?.mappings) ? cfg.repos.mappings : [];
    for (const m of mappings) {
        if (!isLinkedMapping(m))
            continue;
        const mappedId = m.repoId ? normalizeConvexId(m.repoId) : null;
        if (mappedId && mappedId === repoId)
            return path.resolve(String(m.localPath));
    }
    return null;
}
async function resolveStoredHttpBearerToken(cfg, message) {
    const dep = String(cfg?.controlPlane?.convexDeploymentUrl ?? "").trim();
    const slug = String(cfg?.controlPlane?.workspaceSlug ?? "").trim();
    if (isTodoLike(dep) || isTodoLike(slug)) {
        throw new Error("missing controlPlane.convexDeploymentUrl and/or controlPlane.workspaceSlug");
    }
    const entry = await getAuthEntry({ convexDeploymentUrl: dep, workspaceSlug: slug });
    const stored = entry?.token ? String(entry.token).trim() : "";
    if (!stored) {
        throw new Error(message);
    }
    return stored;
}
async function resolveHttpBearerToken(cfg, { requireUserToken = false } = {}) {
    if (!requireUserToken) {
        const token = cfg?.controlPlane?.httpServiceToken ? String(cfg.controlPlane.httpServiceToken).trim() : "";
        if (!isTodoLike(token))
            return token;
    }
    return await resolveStoredHttpBearerToken(cfg, requireUserToken
        ? "sensitive control-plane reads require per-developer auth. Run: ias auth login"
        : "missing control-plane auth token. Run: ias auth login (or set controlPlane.httpServiceToken)");
}
async function resolveWorkspaceIdForConfig(cfg, workspaceSlug, options = {}) {
    const bearerToken = cfg?.controlPlane?.httpServiceToken ? String(cfg.controlPlane.httpServiceToken).trim() : "";
    if (!isTodoLike(bearerToken)) {
        const out = await postJson(cfg, "/control-plane/v1/workspaces/resolve", makeResolveWorkspaceRequest({ slug: workspaceSlug }), options);
        const parsed = parseResolveWorkspaceResponse(out);
        const workspaceId = parsed.workspaceId ? normalizeConvexId(parsed.workspaceId) : null;
        if (!workspaceId)
            throw new Error(`workspace not found for slug: ${workspaceSlug}`);
        return workspaceId;
    }
    const dep = String(cfg?.controlPlane?.convexDeploymentUrl ?? "").trim();
    const entry = await getAuthEntry({ convexDeploymentUrl: dep, workspaceSlug });
    const workspaceId = entry?.workspaceId ? normalizeConvexId(entry.workspaceId) : null;
    if (!workspaceId) {
        throw new Error("missing stored workspaceId for this login. Re-run: ias auth login (or set controlPlane.httpServiceToken)");
    }
    return workspaceId;
}
function requireWorkspaceSlug(cfg) {
    const slug = String(cfg?.controlPlane?.workspaceSlug ?? "").trim();
    if (isTodoLike(slug))
        throw new Error("missing controlPlane.workspaceSlug");
    return slug;
}
function requireSiteBaseUrl(cfg) {
    const site = convexSiteBaseUrlFromDeploymentUrl(cfg?.controlPlane?.convexDeploymentUrl);
    if (!site)
        throw new Error("missing/invalid controlPlane.convexDeploymentUrl (expected https://<deployment>.convex.cloud)");
    return site;
}
async function postJson(cfg, routePath, payload, { timeoutMs = 30_000, requireUserToken = false } = {}) {
    const site = requireSiteBaseUrl(cfg);
    const token = await resolveHttpBearerToken(cfg, { requireUserToken });
    const url = `${site}${routePath.startsWith("/") ? "" : "/"}${routePath}`;
    try {
        const res = await fetchJson({
            url,
            method: "POST",
            headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
            },
            body: payload ?? {},
            timeoutMs,
        });
        if (!res.ok) {
            const errCode = res.json?.error ? String(res.json.error) : `HTTP_${res.status}`;
            throw new ControlPlaneHttpError({
                status: res.status,
                code: errCode,
                message: `control-plane HTTP ${res.status}: ${errCode}`,
                responseBody: res.json,
            });
        }
        assertOkControlPlaneResponse({ status: res.status, body: res.json });
        return res.json;
    }
    catch (e) {
        if (e instanceof HttpTimeoutError) {
            throw new ControlPlaneHttpError({ status: 0, code: "TIMEOUT", message: "control-plane HTTP request timed out", responseBody: null });
        }
        if (e instanceof HttpNetworkError) {
            throw new ControlPlaneHttpError({ status: 0, code: "NETWORK_ERROR", message: "control-plane HTTP network error", responseBody: null });
        }
        if (e instanceof HttpResponseTooLargeError) {
            throw new ControlPlaneHttpError({
                status: e.status,
                code: "RESPONSE_TOO_LARGE",
                message: `control-plane HTTP response exceeded ${e.maxBytes} bytes`,
                responseBody: null,
            });
        }
        throw e;
    }
}
function createHttpControlPlaneClient(cfg) {
    return {
        async resolveWorkspaceIdBySlug(slug) {
            const out = await postJson(cfg, "/control-plane/v1/workspaces/resolve", makeResolveWorkspaceRequest({ slug }));
            const parsed = parseResolveWorkspaceResponse(out);
            const workspaceId = parsed.workspaceId ? normalizeConvexId(parsed.workspaceId) : null;
            if (!workspaceId)
                throw new Error(`workspace not found for slug: ${slug}`);
            return workspaceId;
        },
        async upsertWorkerHeartbeat(payload, options = {}) {
            const out = await postJson(cfg, "/control-plane/v2/agents/heartbeat", makeUpsertAgentHeartbeatRequest(payload), options);
            const parsed = parseUpsertAgentHeartbeatResponse(out);
            return normalizeConvexId(parsed.agentId) ?? parsed.agentId ?? null;
        },
        async upsertRepo(payload) {
            const out = await postJson(cfg, "/control-plane/v1/repos/upsert", makeUpsertRepoRequest(payload));
            const parsed = parseUpsertRepoResponse(out);
            return normalizeConvexId(parsed.repoId) ?? parsed.repoId ?? null;
        },
        async resolveRepoByRemoteUrlHash(payload) {
            const out = await postJson(cfg, "/control-plane/v1/repos/resolve", makeResolveRepoByRemoteUrlHashRequest(payload));
            return parseResolveRepoByRemoteUrlHashResponse(out);
        },
        async getRepo(payload) {
            const out = await postJson(cfg, "/control-plane/v1/repos/get", makeGetRepoRequest(payload));
            return parseGetRepoResponse(out);
        },
        async getAgentSettings(payload) {
            const out = await postJson(cfg, "/control-plane/v1/workspaces/get-agent-settings", makeGetAgentSettingsRequest(payload));
            return parseGetAgentSettingsResponse(out);
        },
        async listJobs(payload) {
            const out = await postJson(cfg, "/control-plane/v1/jobs/list", makeListJobsRequest(payload));
            return parseListJobsResponse(out);
        },
        async enqueueJob(payload) {
            const out = await postJson(cfg, "/control-plane/v1/jobs/enqueue", makeEnqueueJobRequest(payload));
            return parseEnqueueJobResponse(out);
        },
        async claimNextJob(payload) {
            const out = await postJson(cfg, "/control-plane/v1/jobs/claim-next", makeClaimNextJobRequest(payload));
            return parseClaimNextJobResponse(out);
        },
        async heartbeatJob(payload) {
            return await postJson(cfg, "/control-plane/v1/jobs/heartbeat", makeHeartbeatJobRequest(payload));
        },
        async completeJob(payload) {
            const out = await postJson(cfg, "/control-plane/v1/jobs/complete", makeCompleteJobRequest(payload));
            return parseCompleteJobResponse(out);
        },
        async validateAgentSession(payload) {
            return await postJson(cfg, "/control-plane/v1/jobs/validate-agent-session", payload ?? {});
        },
        async completeJobAndEnqueueChildren(payload) {
            const out = await postJson(cfg, "/control-plane/v1/jobs/complete-and-enqueue-children", makeCompleteJobAndEnqueueChildrenRequest(payload));
            const parsed = parseCompleteJobAndEnqueueChildrenResponse(out);
            return {
                ok: true,
                result: { idempotent: parsed.idempotent, spawnedJobIds: parsed.spawnedJobIds },
                childJobIds: parsed.spawnedJobIds.map((id) => normalizeConvexId(id)).filter(Boolean),
            };
        },
        async listJobEventsForJob(payload) {
            return await postJson(cfg, "/control-plane/v1/job-events/list-for-job", makeListJobEventsForJobRequest(payload));
        },
        async addUncertaintyResolution(payload) {
            const out = await postJson(cfg, "/control-plane/v1/uncertainties/add-resolution", makeAddUncertaintyResolutionRequest(payload));
            return parseAddUncertaintyResolutionResponse(out);
        },
        async upsertRun(payload) {
            const out = await postJson(cfg, "/control-plane/v1/runs/upsert", makeUpsertRunRequest(payload));
            return parseUpsertRunResponse(out);
        },
        async getEffectivePolicy(payload) {
            const out = await postJson(cfg, "/control-plane/v1/policy/effective", makeGetEffectivePolicyRequest(payload));
            return parseGetEffectivePolicyResponse(out);
        },
        async recordRunStart(payload) {
            const out = await postJson(cfg, "/control-plane/v1/runs/record-start", makeRecordRunStartRequest(payload));
            return parseRecordRunStartResponse(out);
        },
        async getUploadDownloadUrl(payload) {
            const out = await postJson(cfg, "/control-plane/v1/uploads/get-download-url", makeGetUploadDownloadUrlRequest(payload), { requireUserToken: true });
            return parseGetUploadDownloadUrlResponse(out);
        },
        // Context packs
        async buildRunContextPackV1(payload) {
            return await postJson(cfg, "/control-plane/v1/context-packs/build-run-v1", payload ?? {}, { requireUserToken: true });
        },
        async resolveRunContextPackV1(payload) {
            return await postJson(cfg, "/control-plane/v1/context-packs/resolve-run-v1", payload ?? {}, { requireUserToken: true });
        },
        // Cloud AI job endpoints
        async claimNextCloudAiJob(payload) {
            return await postJson(cfg, "/control-plane/v1/cloud-ai-jobs/claim-next", payload ?? {});
        },
        async heartbeatCloudAiJob(payload) {
            return await postJson(cfg, "/control-plane/v1/cloud-ai-jobs/heartbeat", payload ?? {});
        },
        async completeCloudAiJob(payload) {
            return await postJson(cfg, "/control-plane/v1/cloud-ai-jobs/complete", payload ?? {});
        },
    };
}
export async function openControlPlaneSessionHttp({ configPath, status = "online", timeoutMs = 30_000, machineFingerprintSuffix = "" }) {
    const cfg = await loadConfig(configPath);
    const cp = createHttpControlPlaneClient(cfg);
    const workspaceSlug = requireWorkspaceSlug(cfg);
    const workspaceId = await resolveWorkspaceIdForConfig(cfg, workspaceSlug, { timeoutMs });
    const displayName = String(cfg?.agent?.displayName ?? cfg?.worker?.displayName ?? os.hostname());
    const fingerprint = machineFingerprint(cfg, machineFingerprintSuffix);
    const cfgCapabilities = cfg?.capabilities && typeof cfg.capabilities === "object"
        ? cfg.capabilities
        : {};
    const executionModes = parseNonEmptyCapabilityStringArray(cfgCapabilities.executionModes, "capabilities.executionModes", ["cli", "hybrid"]);
    const models = parseNonEmptyCapabilityStringArray(cfgCapabilities.models, "capabilities.models", ["gpt-5.2"]);
    const supportedEgressModes = optionalSupportedEgressModes(cfgCapabilities) ?? ["open"];
    const enforcedAllowlistHash = optionalCapabilityStringOrNull(cfgCapabilities, "enforcedAllowlistHash") ?? null;
    const openaiAuthMode = optionalOpenAiAuthMode(cfgCapabilities) ?? "codex_cli_sso_supervised";
    const workerId = await cp.upsertWorkerHeartbeat({
        workspaceId,
        displayName,
        machineFingerprint: fingerprint,
        status,
        capabilities: {
            executionModes,
            models,
            canWrite: capabilityBoolean(cfgCapabilities, "canWrite", false),
            canUseNetwork: capabilityBoolean(cfgCapabilities, "canUseNetwork", false),
            reposAllowed: reposAllowedFromConfig(cfg),
            repoLocalPaths: repoLocalPathsFromConfig(cfg),
            supportedEgressModes,
            enforcedAllowlistHash,
            supportsRunTests: capabilityBoolean(cfgCapabilities, "supportsRunTests", true),
            openaiAuthMode,
            agentVersion: AGENT_VERSION,
        },
    }, { timeoutMs });
    if (!workerId)
        throw new Error("failed to upsert worker heartbeat");
    return { cfg, cp, workspaceId, workerId, displayName, machineFingerprint: fingerprint };
}
export async function validateControlPlaneSessionHttp({ configPath }) {
    const cfg = await loadConfig(configPath);
    const cp = createHttpControlPlaneClient(cfg);
    const workspaceSlug = requireWorkspaceSlug(cfg);
    const workspaceId = await resolveWorkspaceIdForConfig(cfg, workspaceSlug);
    // Read-only authenticated call to validate the token and workspace access.
    await cp.listJobs({ workspaceId, status: "pending" });
    return { cfg, workspaceSlug, workspaceId };
}
//# sourceMappingURL=control-plane-http-ops.mjs.map
