// LUC-756: Shared changed-path evidence cap.
//
// Mirrors `apps/ias-hub/convex/lib/evidenceLimits.ts`. Both ends MUST stay in
// sync — bumping the cap requires changing both files in the same PR and
// bumping `EVIDENCE_CHANGED_PATHS_CAP_VERSION` so older payloads can still be
// interpreted via the documented compatibility mapping.
//
// The cap governs how many paths land in `jobs.evidence.changedPaths`. The
// *full* count is preserved separately as `changedPathsTotal`, with
// `changedPathsCap` recording the cap that was applied and
// `changedPathsTruncated` the boolean the Hub UI consumes.
export const EVIDENCE_CHANGED_PATHS_CAP = 80;
export const EVIDENCE_CHANGED_PATH_MAX_LEN = 240;
export const EVIDENCE_CHANGED_PATHS_CAP_VERSION = 1;
function normalizeString(value) {
    if (value == null)
        return "";
    if (typeof value === "string")
        return value.trim();
    return String(value).trim();
}
/**
 * Cap `evidence.changedPaths` to avoid control-plane payload blowups.
 *
 * Returns the truncated list plus runtime-side truncation metadata so the
 * Hub can render an honest "showing N of M (cap N, truncated)" surface. The
 * caller is responsible for forwarding `total`, `cap`, and `truncated` into
 * the evidence payload sent to the control plane.
 *
 * @param {unknown} changedPaths
 * @param {{ maxPaths?: number }} [opts]
 * @returns {{ changedPaths: string[]; total: number; cap: number; truncated: boolean; message: string | null }}
 */
export function capChangedPathsForEvidence(changedPaths, opts = {}) {
    const maxPathsRaw = opts && typeof opts === "object" ? opts.maxPaths : undefined;
    const cap = typeof maxPathsRaw === "number" && Number.isFinite(maxPathsRaw) && maxPathsRaw > 0
        ? Math.floor(maxPathsRaw)
        : EVIDENCE_CHANGED_PATHS_CAP;
    const input = Array.isArray(changedPaths) ? changedPaths : [];
    const paths = input.map((p) => normalizeString(p)).filter(Boolean);
    const total = paths.length;
    if (total <= cap) {
        return { changedPaths: paths, total, cap, truncated: false, message: null };
    }
    const truncated = paths.slice(0, cap);
    return {
        changedPaths: truncated,
        total,
        cap,
        truncated: true,
        message: `evidence.changedPaths truncated: sent ${cap}/${total}`,
    };
}
//# sourceMappingURL=evidence.mjs.map
