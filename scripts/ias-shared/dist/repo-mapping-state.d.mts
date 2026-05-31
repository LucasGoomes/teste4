export type RepoMappingState = "linked" | "degraded" | "unlinked";
export type RepoMappingDegradedReason = "control_plane_upsert_failed" | "control_plane_unauthenticated" | "no_upsert_no_repo_id" | "missing_repo_id";
export interface RepoMappingDegradedDetail {
    readonly reason: RepoMappingDegradedReason;
    readonly summary: string;
    readonly attemptedAt?: string;
}
export interface RepoMappingRecord {
    repoId?: string | null;
    localPath: string;
    state?: RepoMappingState;
    degraded?: RepoMappingDegradedDetail | null;
    [extra: string]: unknown;
}
/**
 * Compute the effective state of a mapping, honoring the persisted `state`
 * field if present and falling back to a structural inference otherwise.
 */
export declare function inferMappingState(mapping: unknown): RepoMappingState;
/** Maximum length for a sanitized degraded summary to avoid leaking blobs. */
export declare const DEGRADED_SUMMARY_MAX_LENGTH = 200;
/**
 * Sanitize an upsert error string into a short, secret-free summary safe for
 * persistence in the on-disk mapping and for diagnostic output. We:
 *
 * - strip Bearer tokens, API key tokens, env-style SECRET assignments;
 * - strip `https://user:pass@host` style credentials in URLs;
 * - replace home-directory paths with `~`;
 * - collapse whitespace and truncate to a fixed budget.
 *
 * This intentionally mirrors the patterns in `redact-details.mts` but is
 * decoupled because that helper is field-restricted (only acts on a
 * specific allow-list of keys) whereas here we sanitize an arbitrary
 * single-line error blurb.
 */
export declare function sanitizeDegradedSummary(input: unknown): string;
/**
 * Returns the canonical `ias repo repair` command suggestion for a given
 * mapping. We pass the local path explicitly to support repairing a specific
 * mapping by-position (a future flag) and to keep the suggestion copy-pasteable.
 */
export declare function repairCommandFor(mapping: RepoMappingRecord | {
    localPath?: string | null;
} | null | undefined): string;
/**
 * Returns true if the mapping should count as runnable for runtime claim
 * allowlists / readiness gating. Only `linked` mappings with a non-empty
 * repoId qualify.
 */
export declare function isRunnableMapping(mapping: unknown): boolean;
//# sourceMappingURL=repo-mapping-state.d.mts.map