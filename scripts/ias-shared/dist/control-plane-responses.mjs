function asRecord(value) {
    if (!value || typeof value !== "object")
        return null;
    if (Array.isArray(value))
        return null;
    return value;
}
function optionalFiniteNumber(value, field, responseName) {
    if (value === undefined)
        return undefined;
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`invalid ${responseName} response: ${field} must be finite`);
    }
    return value;
}
function optionalNonNegativeInteger(value, field, responseName) {
    if (value === undefined)
        return undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
        throw new Error(`invalid ${responseName} response: ${field} must be a non-negative integer`);
    }
    return value;
}
function requiredNonEmptyString(value, field, responseName) {
    if (value !== undefined && value !== null && typeof value !== "string") {
        throw new Error(`invalid ${responseName} response: ${field} must be a string`);
    }
    if (typeof value !== "string" || !value)
        throw new Error(`invalid ${responseName} response: missing ${field}`);
    return value;
}
function requiredRecord(value, field, responseName) {
    if (value === undefined)
        throw new Error(`invalid ${responseName} response: missing ${field}`);
    const rec = asRecord(value);
    if (!rec)
        throw new Error(`invalid ${responseName} response: ${field} must be object`);
    return rec;
}
function optionalStringOrNull(value, field, responseName) {
    if (value === undefined)
        return undefined;
    if (value === null)
        return null;
    if (typeof value !== "string")
        throw new Error(`invalid ${responseName} response: ${field} must be a string or null`);
    return value;
}
export function parseClaimNextJobResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid claim-next response: expected object");
    if (rec.ok !== true)
        throw new Error(`claim-next response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    const jobId = optionalStringOrNull(rec.jobId, "jobId", "claim-next");
    const job = rec.job === null ? null : rec.job !== undefined ? asRecord(rec.job) : undefined;
    const reason = optionalStringOrNull(rec.reason, "reason", "claim-next");
    if (jobId === undefined)
        throw new Error("invalid claim-next response: missing jobId");
    if (job === undefined)
        throw new Error("invalid claim-next response: missing job");
    if (jobId === null) {
        if (job !== null)
            throw new Error("invalid claim-next response: job must be null when jobId is null");
        return { jobId: null, job: null, ...(reason !== undefined ? { reason } : {}) };
    }
    if (!job)
        throw new Error("invalid claim-next response: job must be object when jobId is set");
    const requiredJobFields = ["_id", "kind", "role", "prompt", "requirements", "repoId"];
    for (const key of requiredJobFields) {
        if (!(key in job))
            throw new Error(`invalid claim-next response: job missing ${key}`);
    }
    const requirements = asRecord(job.requirements);
    if (!requirements)
        throw new Error("invalid claim-next response: job.requirements must be object");
    return {
        jobId,
        job: {
            ...job,
            requirements,
        },
        ...(rec.claimGeneration !== undefined ? { claimGeneration: optionalNonNegativeInteger(rec.claimGeneration, "claimGeneration", "claim-next") } : {}),
    };
}
export function parseCompleteJobResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid complete-job response: expected object");
    if (rec.ok !== true)
        throw new Error(`complete-job response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    const result = asRecord(rec.result);
    if (!result)
        throw new Error("invalid complete-job response: missing result object");
    return { ok: true, result };
}
export function parseCompleteJobAndEnqueueChildrenResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid complete-and-enqueue response: expected object");
    if (rec.ok !== true)
        throw new Error(`complete-and-enqueue response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    const result = asRecord(rec.result);
    if (!result)
        throw new Error("invalid complete-and-enqueue response: missing result object");
    if (typeof result.idempotent !== "boolean")
        throw new Error("invalid complete-and-enqueue response: result.idempotent must be boolean");
    if (!Array.isArray(result.spawnedJobIds))
        throw new Error("invalid complete-and-enqueue response: result.spawnedJobIds must be an array");
    if (result.spawnedJobIds.some((id) => typeof id !== "string")) {
        throw new Error("invalid complete-and-enqueue response: result.spawnedJobIds must contain only strings");
    }
    const idempotent = result.idempotent;
    const spawnedJobIds = result.spawnedJobIds;
    return { ok: true, idempotent, spawnedJobIds };
}
export function parseResolveWorkspaceResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid resolve-workspace response: expected object");
    if (rec.ok !== true)
        throw new Error(`resolve-workspace response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    const workspaceId = optionalStringOrNull(rec.workspaceId, "workspaceId", "resolve-workspace");
    const workspace = rec.workspace === null ? null : rec.workspace !== undefined ? asRecord(rec.workspace) : undefined;
    if (workspaceId === undefined)
        throw new Error("invalid resolve-workspace response: missing workspaceId");
    if (workspace === undefined)
        throw new Error("invalid resolve-workspace response: missing workspace");
    if (workspaceId === null && workspace !== null)
        throw new Error("invalid resolve-workspace response: workspace must be null when workspaceId is null");
    if (workspaceId !== null && workspace === null)
        throw new Error("invalid resolve-workspace response: workspace must be object when workspaceId is set");
    return { workspaceId, workspace };
}
export function parseGetAgentSettingsResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid get-agent-settings response: expected object");
    if (rec.ok !== true)
        throw new Error(`get-agent-settings response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    const settings = requiredRecord(rec.settings, "settings", "get-agent-settings");
    const workspaceDir = optionalStringOrNull(settings.workspaceDir, "settings.workspaceDir", "get-agent-settings");
    if (workspaceDir === undefined)
        throw new Error("invalid get-agent-settings response: missing settings.workspaceDir");
    return { settings: { workspaceDir } };
}
export function parseUpsertAgentHeartbeatResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid agent heartbeat response: expected object");
    if (rec.ok !== true)
        throw new Error(`agent heartbeat response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    const agentId = requiredNonEmptyString(rec.agentId ?? rec.workerId, "agentId", "agent heartbeat");
    return { agentId };
}
export function parseUpsertRepoResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid upsert repo response: expected object");
    if (rec.ok !== true)
        throw new Error(`upsert repo response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    const repoId = requiredNonEmptyString(rec.repoId, "repoId", "upsert repo");
    return { repoId };
}
export function parseResolveRepoByRemoteUrlHashResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid resolve repo response: expected object");
    if (rec.ok !== true)
        throw new Error(`resolve repo response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    const repoId = optionalStringOrNull(rec.repoId, "repoId", "resolve repo");
    const repo = rec.repo === null ? null : rec.repo !== undefined ? asRecord(rec.repo) : undefined;
    if (repoId === undefined)
        throw new Error("invalid resolve repo response: missing repoId");
    if (repo === undefined)
        throw new Error("invalid resolve repo response: missing repo");
    if (repoId === null && repo !== null)
        throw new Error("invalid resolve repo response: repo must be null when repoId is null");
    if (repoId !== null && repo === null)
        throw new Error("invalid resolve repo response: repo must be object when repoId is set");
    return { repoId, repo };
}
export function parseGetRepoResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid get repo response: expected object");
    if (rec.ok !== true)
        throw new Error(`get repo response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    if (!("repo" in rec))
        throw new Error("invalid get repo response: missing repo");
    if (rec.repo === undefined)
        throw new Error("invalid get repo response: missing repo");
    const repo = rec.repo === null ? null : asRecord(rec.repo);
    if (rec.repo !== null && !repo) {
        throw new Error("invalid get repo response: repo must be object");
    }
    return { repo };
}
export function parseUpsertRunResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid upsert run response: expected object");
    if (rec.ok !== true)
        throw new Error(`upsert run response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    const runId = requiredNonEmptyString(rec.runId, "runId", "upsert run");
    return { runId };
}
export function parseGetEffectivePolicyResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid effective-policy response: expected object");
    if (rec.ok !== true)
        throw new Error(`effective-policy response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    if (!("policy" in rec))
        throw new Error("invalid effective-policy response: missing policy");
    const policy = asRecord(rec.policy);
    if (!policy)
        throw new Error("invalid effective-policy response: policy must be object");
    return { policy };
}
export function parseRecordRunStartResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid record-run-start response: expected object");
    if (rec.ok !== true)
        throw new Error(`record-run-start response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    return {
        ok: true,
        effectivePolicy: requiredRecord(rec.effectivePolicy, "effectivePolicy", "record-run-start"),
        contextPack: requiredRecord(rec.contextPack, "contextPack", "record-run-start"),
        validatorPlan: requiredRecord(rec.validatorPlan, "validatorPlan", "record-run-start"),
    };
}
export function parseGetUploadDownloadUrlResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid get upload download url response: expected object");
    if (rec.ok !== true)
        throw new Error(`get upload download url response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    const downloadUrl = requiredNonEmptyString(rec.downloadUrl, "downloadUrl", "get upload download url");
    const result = {
        downloadUrl,
    };
    if (rec.fileName !== undefined)
        result.fileName = requiredNonEmptyString(rec.fileName, "fileName", "get upload download url");
    if (rec.contentType !== undefined)
        result.contentType = optionalStringOrNull(rec.contentType, "contentType", "get upload download url") ?? null;
    const sizeBytes = optionalNonNegativeInteger(rec.sizeBytes, "sizeBytes", "get upload download url");
    if (sizeBytes !== undefined)
        result.sizeBytes = sizeBytes;
    return result;
}
export function parseListJobsResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid list jobs response: expected object");
    if (rec.ok !== true)
        throw new Error(`list jobs response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    if (!Array.isArray(rec.jobs))
        throw new Error("invalid list jobs response: jobs must be an array");
    const jobs = rec.jobs.map((job) => asRecord(job));
    if (jobs.some((job) => !job))
        throw new Error("invalid list jobs response: jobs must contain only objects");
    return { jobs };
}
export function parseEnqueueJobResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid enqueue job response: expected object");
    if (rec.ok !== true)
        throw new Error(`enqueue job response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    const jobId = requiredNonEmptyString(rec.jobId, "jobId", "enqueue job");
    return { jobId };
}
export function parseAddUncertaintyResolutionResponse(value) {
    const rec = asRecord(value);
    if (!rec)
        throw new Error("invalid add uncertainty resolution response: expected object");
    if (rec.ok !== true)
        throw new Error(`add uncertainty resolution response not ok: ${rec.error ? String(rec.error) : "unknown error"}`);
    const resolutionId = requiredNonEmptyString(rec.resolutionId, "resolutionId", "add uncertainty resolution");
    return { resolutionId };
}
//# sourceMappingURL=control-plane-responses.mjs.map