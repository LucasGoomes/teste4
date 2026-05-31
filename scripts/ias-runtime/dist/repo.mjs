import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { remoteUrlHashFromRemoteUrl } from "./remote-url-hash.mjs";
import { sanitizedGitEnv } from "./git-env.mjs";
/**
 * Derive the capability state from local inspection signals.
 * Mirrors the canonical logic in `ias-shared/capability-states.mts`.
 * Inlined here to avoid cross-rootDir imports (ias-agent-worker has its own tsconfig).
 */
function deriveCapabilityState(signals) {
    if (!signals.iasPresent)
        return "discovered";
    if (!signals.iasVerified)
        return "attached";
    return "managed";
}
const execFileAsync = promisify(execFile);
async function fileExists(p) {
    try {
        await fs.access(p);
        return true;
    }
    catch {
        return false;
    }
}
async function readUtf8(p) {
    return await fs.readFile(p, "utf8");
}
function extractField(text, field) {
    // IAS uses list-style frontmatter lines like: "- production: false"
    const re = new RegExp(`^\\s*-\\s*${field}:\\s*(.+?)\\s*$`, "m");
    const m = String(text).match(re);
    return m ? String(m[1]).trim() : null;
}
export async function inspectRepo(repoRoot) {
    const iasRoot = path.join(repoRoot, "docs", "ias");
    const projectContext = path.join(iasRoot, "project-context.md");
    const baseGoal = path.join(iasRoot, "context", "base-goal.md");
    const gaps = path.join(iasRoot, "gaps.md");
    const originUrl = await (async () => {
        try {
            const res = await execFileAsync("git", ["-C", repoRoot, "config", "--get", "remote.origin.url"], {
                timeout: 5000,
                env: sanitizedGitEnv(),
            });
            const t = String(res.stdout ?? "").trim();
            return t || null;
        }
        catch {
            return null;
        }
    })();
    const remoteUrlHash = originUrl ? remoteUrlHashFromRemoteUrl(originUrl) : null;
    const ok = await fileExists(projectContext);
    if (!ok) {
        const capabilityState = deriveCapabilityState({ iasPresent: false, iasVerified: false });
        console.log(JSON.stringify({
            repoRoot,
            git: { originUrl, remoteUrlHash },
            iasPresent: false,
            capabilityState,
            missing: "docs/ias/project-context.md",
        }, null, 2));
        return;
    }
    const ctx = await readUtf8(projectContext);
    const production = extractField(ctx, "production");
    const engagementType = extractField(ctx, "engagement_type");
    const executionMode = extractField(ctx, "execution_mode");
    const deployedVersionRef = extractField(ctx, "deployed_version_ref");
    const sensitiveData = extractField(ctx, "sensitive_data");
    // Local inspection can confirm IAS is present but cannot confirm verification
    // (that requires control-plane data — e.g. iasVerifiedAt timestamp).
    // Default to attached (iasVerified: false); callers with control-plane access
    // can override to managed when verification data is available.
    const capabilityState = deriveCapabilityState({ iasPresent: true, iasVerified: false });
    const out = {
        repoRoot,
        git: { originUrl, remoteUrlHash },
        iasPresent: true,
        capabilityState,
        paths: {
            projectContext,
            baseGoal: (await fileExists(baseGoal)) ? baseGoal : null,
            gaps: (await fileExists(gaps)) ? gaps : null,
        },
        project: {
            production,
            engagementType,
            executionMode,
            deployedVersionRef,
            sensitiveData,
        },
    };
    console.log(JSON.stringify(out, null, 2));
}
//# sourceMappingURL=repo.mjs.map
