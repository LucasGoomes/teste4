type ControlPlaneRecord = Record<string, unknown>;
type ClaimedJob = ControlPlaneRecord & {
    requirements: ControlPlaneRecord;
};
export declare function parseClaimNextJobResponse(value: unknown): {
    jobId: string | null;
    job: ClaimedJob | null;
    reason?: string | null;
    claimGeneration?: number;
};
export declare function parseCompleteJobResponse(value: unknown): {
    ok: boolean;
    result: Record<string, unknown>;
};
export declare function parseCompleteJobAndEnqueueChildrenResponse(value: unknown): {
    ok: boolean;
    idempotent: boolean;
    spawnedJobIds: string[];
};
export declare function parseResolveWorkspaceResponse(value: unknown): {
    workspaceId: string | null;
    workspace: ControlPlaneRecord | null;
};
export declare function parseGetAgentSettingsResponse(value: unknown): {
    settings: {
        workspaceDir: string | null;
    };
};
export declare function parseUpsertAgentHeartbeatResponse(value: unknown): {
    agentId: string;
};
export declare function parseUpsertRepoResponse(value: unknown): {
    repoId: string;
};
export declare function parseResolveRepoByRemoteUrlHashResponse(value: unknown): {
    repoId: string | null;
    repo: ControlPlaneRecord | null;
};
export declare function parseGetRepoResponse(value: unknown): {
    repo: ControlPlaneRecord | null;
};
export declare function parseUpsertRunResponse(value: unknown): {
    runId: string;
};
export declare function parseGetEffectivePolicyResponse(value: unknown): {
    policy: Record<string, unknown>;
};
export declare function parseRecordRunStartResponse(value: unknown): {
    ok: boolean;
    effectivePolicy: ControlPlaneRecord;
    contextPack: ControlPlaneRecord;
    validatorPlan: ControlPlaneRecord;
};
export declare function parseGetUploadDownloadUrlResponse(value: unknown): {
    downloadUrl: string;
    fileName?: string;
    contentType?: string | null;
    sizeBytes?: number;
};
export declare function parseListJobsResponse(value: unknown): {
    jobs: Record<string, unknown>[];
};
export declare function parseEnqueueJobResponse(value: unknown): {
    jobId: string;
};
export declare function parseAddUncertaintyResolutionResponse(value: unknown): {
    resolutionId: string;
};
export {};
//# sourceMappingURL=control-plane-responses.d.mts.map