// Repo mapping state model (LUC-751).
//
// Each entry under `cfg.repos.mappings` represents a local checkout known to the
// agent runtime. Historically the schema was `{ repoId?, localPath }` and any
// missing `repoId` was treated as "unknown but locally present" — this masked
// degraded mappings written when control-plane upsert had failed mid-link.
//
// We now persist an explicit `state` field with three values:
//
// - `linked`   — control-plane upsert succeeded and a canonical repoId is pinned.
//                Runtime treats the mapping as fully runnable.
// - `degraded` — local checkout is known but the canonical repoId is not pinned
//                (e.g. control-plane upsert failed or auth was missing). Runtime
//                must NOT claim jobs for this mapping. Repair via `ias repo repair`.
// - `unlinked` — explicitly opted-out of control-plane linking (reserved future
//                state; today `--no-upsert` without `--repo-id` lands here).
//
// Backward compatibility: legacy mappings without a `state` field are inferred:
// - `{ repoId: "...", localPath: "..." }`        -> "linked"
// - `{ localPath: "..." }` (no repoId)            -> "degraded"
// This keeps existing on-disk configs working without a manual migration.
/**
 * Compute the effective state of a mapping, honoring the persisted `state`
 * field if present and falling back to a structural inference otherwise.
 */
export function inferMappingState(mapping) {
    if (!mapping || typeof mapping !== "object")
        return "degraded";
    const m = mapping;
    const persisted = typeof m.state === "string" ? String(m.state).trim().toLowerCase() : "";
    if (persisted === "linked" || persisted === "degraded" || persisted === "unlinked") {
        return persisted;
    }
    const repoId = typeof m.repoId === "string" ? m.repoId.trim() : "";
    return repoId ? "linked" : "degraded";
}
/** Maximum length for a sanitized degraded summary to avoid leaking blobs. */
export const DEGRADED_SUMMARY_MAX_LENGTH = 200;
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
export function sanitizeDegradedSummary(input) {
    let value = String(input ?? "").trim();
    if (!value)
        return "";
    value = value.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
    value = value.replace(/\b[A-Z0-9_]*(KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*=[^\s;]+/g, "[REDACTED]");
    value = value.replace(/\b(sk-[A-Za-z0-9_-]+|convex_[A-Za-z0-9_-]+)\b/g, "[REDACTED]");
    value = value.replace(/(https?:\/\/)[^@\s]+@/gi, (_match, scheme) => `${scheme}***:***@`);
    value = value.replace(/[a-z]:[\\/]+users[\\/]+[^\\/]+/gi, "~");
    value = value.replace(/\/home\/[^/\s]+/g, "~");
    value = value.replace(/\/Users\/[^/\s]+/g, "~");
    value = value.replace(/\s+/g, " ").trim();
    if (value.length > DEGRADED_SUMMARY_MAX_LENGTH) {
        value = `${value.slice(0, DEGRADED_SUMMARY_MAX_LENGTH - 1).trimEnd()}…`;
    }
    return value;
}
/**
 * Returns the canonical `ias repo repair` command suggestion for a given
 * mapping. We pass the local path explicitly to support repairing a specific
 * mapping by-position (a future flag) and to keep the suggestion copy-pasteable.
 */
export function repairCommandFor(mapping) {
    const p = mapping?.localPath ? String(mapping.localPath).trim() : "";
    if (!p)
        return "ias repo repair";
    // Quote if the path contains whitespace or shell-significant chars.
    if (/[\s"'\\$`()]/.test(p)) {
        return `ias repo repair ${JSON.stringify(p)}`;
    }
    return `ias repo repair ${p}`;
}
/**
 * Returns true if the mapping should count as runnable for runtime claim
 * allowlists / readiness gating. Only `linked` mappings with a non-empty
 * repoId qualify.
 */
export function isRunnableMapping(mapping) {
    if (inferMappingState(mapping) !== "linked")
        return false;
    const m = mapping;
    const repoId = typeof m.repoId === "string" ? m.repoId.trim() : "";
    return repoId.length > 0;
}
//# sourceMappingURL=repo-mapping-state.mjs.map