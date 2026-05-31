import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sanitizedGitEnv } from "./git-env.mjs";
const execFileAsync = promisify(execFile);
async function git(repoRoot, args, opts = {}) {
    const res = await execFileAsync("git", ["-C", repoRoot, ...args], { timeout: 60_000, ...opts, env: sanitizedGitEnv(opts.env) });
    return String(res.stdout ?? "").trim();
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
export function normalizeGitPolicyBranch(value) {
    if (typeof value !== "string")
        return "auto";
    const s = value.trim();
    if (!s)
        return "auto";
    if (!isSafeGitBranchName(s))
        return "auto";
    return s;
}
export function isSafeGitBranchName(value) {
    const name = String(value ?? "").trim();
    if (!name)
        return false;
    if (name === "auto")
        return true;
    if (name === "HEAD" || name === "@" || name.includes("@{"))
        return false;
    if (name.startsWith("-"))
        return false;
    if (name.includes(".."))
        return false;
    if (/\s/.test(name))
        return false;
    if (name.includes("\\") || name.includes("^") || name.includes(":") || name.includes("~"))
        return false;
    if (name.includes("?") || name.includes("[") || name.includes("*"))
        return false;
    if (name.startsWith("/") || name.endsWith("/") || name.endsWith("."))
        return false;
    if (name.split("/").some((part) => !part || part.startsWith("-") || part.endsWith(".") || part === "."))
        return false;
    return true;
}
export function normalizeGitPolicyPrefix(value) {
    if (typeof value !== "string")
        return "auto";
    const s = value.trim();
    if (!s)
        return "auto";
    if (s === "auto")
        return "auto";
    let p = s;
    if (!p.endsWith("/"))
        p = `${p}/`;
    if (p !== "ias/" && !p.endsWith("/ias/")) {
        p = `${p}ias/`;
    }
    if (!isSafeGitBranchName(`${p}x`))
        return "auto";
    return p;
}
function normalizeOptionalPolicyBoolean(value) {
    if (value === undefined)
        return undefined;
    return value === true;
}
export function normalizeGitPolicyPr(raw) {
    if (!raw || typeof raw !== "object")
        return null;
    if (Array.isArray(raw))
        return null;
    const obj = raw;
    const mergeMethodRaw = typeof obj.mergeMethod === "string" ? obj.mergeMethod : undefined;
    const mergeMethod = mergeMethodRaw === "merge" || mergeMethodRaw === "squash" || mergeMethodRaw === "rebase" ? mergeMethodRaw : undefined;
    return {
        openPr: normalizeOptionalPolicyBoolean(obj.openPr),
        draft: normalizeOptionalPolicyBoolean(obj.draft),
        autoMerge: normalizeOptionalPolicyBoolean(obj.autoMerge),
        mergeMethod,
        deleteBranchOnMerge: normalizeOptionalPolicyBoolean(obj.deleteBranchOnMerge),
    };
}
export function normalizeGitPolicy(raw) {
    if (!raw || typeof raw !== "object")
        return null;
    if (Array.isArray(raw))
        return null;
    if (raw.version !== 1)
        return null;
    return {
        version: 1,
        baseBranch: normalizeGitPolicyBranch(raw.baseBranch),
        branchPrefix: normalizeGitPolicyPrefix(raw.branchPrefix),
        pr: normalizeGitPolicyPr(raw.pr),
    };
}
export async function readIasGitPolicyFromRepo(repoRoot) {
    const p = path.join(repoRoot, "docs", "ias", "policy", "git.json");
    const json = await readJsonFileIfExists(p);
    return normalizeGitPolicy(json);
}
export async function listOriginRemoteRefs(repoRoot) {
    try {
        const out = await git(repoRoot, ["for-each-ref", "--format=%(refname:short)", "refs/remotes/origin"], { timeout: 60_000 });
        return out
            .split("\n")
            .map((s) => s.trim())
            .filter(Boolean)
            .filter((s) => s !== "origin/HEAD");
    }
    catch {
        return [];
    }
}
export async function detectDefaultBranch(repoRoot) {
    try {
        const out = await git(repoRoot, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
        const s = String(out ?? "").trim().replace(/^origin\//, "");
        if (s)
            return s;
    }
    catch {
        // ignore
    }
    for (const candidate of ["main", "master"]) {
        try {
            await execFileAsync("git", ["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${candidate}`], {
                timeout: 5000,
                env: sanitizedGitEnv(),
            });
            return candidate;
        }
        catch {
            // ignore
        }
    }
    try {
        const cur = await git(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
        const s = String(cur ?? "").trim();
        if (s && s !== "HEAD")
            return s;
    }
    catch {
        // ignore
    }
    return "main";
}
export async function detectGitFlowBaseBranch(repoRoot) {
    const refs = await listOriginRemoteRefs(repoRoot);
    const hasDevelop = refs.includes("origin/develop");
    const hasRelease = refs.some((r) => r.startsWith("origin/release/") || r.startsWith("origin/releases/"));
    const hasHotfix = refs.some((r) => r.startsWith("origin/hotfix/"));
    if (hasDevelop && (hasRelease || hasHotfix))
        return "develop";
    return null;
}
export async function detectBranchPrefix(repoRoot) {
    const refs = await listOriginRemoteRefs(repoRoot);
    const known = new Set(["feature", "feat", "bugfix", "fix", "hotfix", "chore", "task"]);
    const counts = new Map();
    for (const r of refs) {
        const name = r.replace(/^origin\//, "");
        const first = name.split("/")[0] ?? "";
        if (!known.has(first))
            continue;
        counts.set(first, (counts.get(first) ?? 0) + 1);
    }
    let best = null;
    let bestCount = 0;
    for (const [k, c] of counts.entries()) {
        if (c > bestCount) {
            best = k;
            bestCount = c;
        }
    }
    return best ? `${best}/ias/` : "ias/";
}
export async function resolveGitBaseAndPrefix({ repoRoot, payloadBase, payloadPrefix, workerPolicy, consolePolicy, repoPolicy }) {
    // Precedence: job payload > agent config > repo policy > console policy > heuristics
    const baseCandidates = [payloadBase, workerPolicy?.baseBranch, repoPolicy?.baseBranch, consolePolicy?.baseBranch];
    let base = null;
    for (const c of baseCandidates) {
        const s = normalizeGitPolicyBranch(c);
        if (s && s !== "auto") {
            base = s;
            break;
        }
    }
    if (!base)
        base = (await detectGitFlowBaseBranch(repoRoot)) ?? (await detectDefaultBranch(repoRoot));
    const prefixCandidates = [payloadPrefix, workerPolicy?.branchPrefix, repoPolicy?.branchPrefix, consolePolicy?.branchPrefix];
    let prefix = null;
    for (const c of prefixCandidates) {
        const s = normalizeGitPolicyPrefix(c);
        if (s && s !== "auto") {
            prefix = s;
            break;
        }
    }
    if (!prefix)
        prefix = await detectBranchPrefix(repoRoot);
    return { baseBranch: base, branchPrefix: prefix };
}
//# sourceMappingURL=git-policy.mjs.map
