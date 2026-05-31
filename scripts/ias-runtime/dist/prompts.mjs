import { isSafeGitBranchName } from "./git-policy.mjs";
import { validateRepoNameForProvisioning, validateRepoOwnerForProvisioning } from "./provision-repo.mjs";
export function parseJobPromptJson(prompt) {
    const text = String(prompt ?? "");
    try {
        const obj = JSON.parse(text);
        return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null;
    }
    catch {
        return null;
    }
}
export function parseApplyDecisionPrompt(prompt) {
    const payload = parseJobPromptJson(prompt);
    if (!payload)
        return null;
    if (payload.type !== "apply_decision")
        return null;
    if (payload.version !== 1)
        return null;
    if (!payload.decisionRequestId)
        return null;
    const hasRunRef = payload.runRef !== undefined && payload.runRef !== null && String(payload.runRef).trim() !== "";
    const hasRunStatePath = payload.runStatePath !== undefined && payload.runStatePath !== null && String(payload.runStatePath).trim() !== "";
    const hasDecisionsPath = payload.decisionsPath !== undefined && payload.decisionsPath !== null && String(payload.decisionsPath).trim() !== "";
    const runRef = hasRunRef ? normalizeSafeRunRef(payload.runRef) : "";
    const runStatePath = hasRunStatePath ? normalizeApplyDecisionRunStatePath(payload.runStatePath) : "";
    const decisionsPath = hasDecisionsPath ? normalizeApplyDecisionDecisionsPath(payload.decisionsPath) : "";
    if (hasRunRef && !runRef)
        return null;
    if (hasRunStatePath && !runStatePath)
        return null;
    if (hasDecisionsPath && !decisionsPath)
        return null;
    return {
        ...payload,
        ...(runRef ? { runRef } : {}),
        ...(runStatePath ? { runStatePath } : {}),
        ...(decisionsPath ? { decisionsPath } : {}),
    };
}
export function parseInstallIasPrompt(prompt) {
    const payload = parseJobPromptJson(prompt);
    if (!payload)
        return null;
    if (payload.type !== "install_ias")
        return null;
    if (payload.version !== 1 && payload.version !== 2 && payload.version !== 3)
        return null;
    const hasInstallBranch = payload.installBranch !== undefined && payload.installBranch !== null && String(payload.installBranch).trim() !== "";
    const installBranch = hasInstallBranch ? String(payload.installBranch).trim() : "";
    if (hasInstallBranch && !isSafeGitBranchName(installBranch))
        return null;
    return {
        ...payload,
        ...(installBranch ? { installBranch } : {}),
    };
}
export function parseCreateRunPrompt(prompt) {
    const payload = parseJobPromptJson(prompt);
    if (!payload)
        return null;
    if (payload.type !== "create_run")
        return null;
    if (payload.version !== 1)
        return null;
    return payload;
}
export function parseInitRepoContextPrompt(prompt) {
    const payload = parseJobPromptJson(prompt);
    if (!payload)
        return null;
    if (payload.type !== "init_repo_context")
        return null;
    if (payload.version !== 1 && payload.version !== 2)
        return null;
    return payload;
}
export function parseContextArchitectPrompt(prompt) {
    const payload = parseJobPromptJson(prompt);
    if (!payload)
        return null;
    if (payload.type !== "context_architect")
        return null;
    if (payload.version !== 1)
        return null;
    return payload;
}
export function parseUpdateGitPolicyPrompt(prompt) {
    const payload = parseJobPromptJson(prompt);
    if (!payload)
        return null;
    if (payload.type !== "update_git_policy")
        return null;
    if (payload.version !== 1)
        return null;
    return payload;
}
export function parseGitRepairPrompt(prompt) {
    const payload = parseJobPromptJson(prompt);
    if (!payload)
        return null;
    if (payload.type !== "git_repair")
        return null;
    if (payload.version !== 1)
        return null;
    return payload;
}
const SAFE_RUN_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
function normalizeSafeRunRef(value) {
    const runRef = String(value ?? "").trim();
    if (!runRef)
        return "";
    if (runRef.includes("..") || runRef.includes("/") || runRef.includes("\\"))
        return "";
    return SAFE_RUN_REF_PATTERN.test(runRef) ? runRef : "";
}
function normalizeValidateCheckpointsRunStatePath(value) {
    const runStatePath = String(value ?? "").trim().replace(/^\.\//, "").replace(/\\/g, "/");
    if (!runStatePath)
        return "";
    const match = runStatePath.match(/^docs\/ias\/runs\/([^/]+)\/run-state\.md$/);
    if (!match)
        return "";
    return normalizeSafeRunRef(match[1]) ? runStatePath : "";
}
function normalizeApplyDecisionRunStatePath(value) {
    const runStatePath = String(value ?? "").trim().replace(/^\.\//, "").replace(/\\/g, "/");
    if (!runStatePath)
        return "";
    const match = runStatePath.match(/^docs\/ias\/runs\/([^/]+)\/run-state\.(md|json)$/);
    if (!match)
        return "";
    return normalizeSafeRunRef(match[1]) ? runStatePath : "";
}
function normalizeApplyDecisionDecisionsPath(value) {
    const decisionsPath = String(value ?? "").trim().replace(/^\.\//, "").replace(/\\/g, "/");
    if (!decisionsPath)
        return "";
    const match = decisionsPath.match(/^docs\/ias\/runs\/([^/]+)\/decisions\.md$/);
    if (!match)
        return "";
    return normalizeSafeRunRef(match[1]) ? decisionsPath : "";
}
export function parseValidateCheckpointsPrompt(prompt) {
    const payload = parseJobPromptJson(prompt);
    if (!payload)
        return null;
    if (payload.type !== "validate_checkpoints")
        return null;
    if (payload.version !== 1)
        return null;
    const hasRunRef = payload.runRef !== undefined && payload.runRef !== null && String(payload.runRef).trim() !== "";
    const hasRunStatePath = payload.runStatePath !== undefined && payload.runStatePath !== null && String(payload.runStatePath).trim() !== "";
    const runRef = hasRunRef ? normalizeSafeRunRef(payload.runRef) : "";
    const runStatePath = hasRunStatePath ? normalizeValidateCheckpointsRunStatePath(payload.runStatePath) : "";
    if (hasRunRef && !runRef)
        return null;
    if (hasRunStatePath && !runStatePath)
        return null;
    if (!runRef && !runStatePath)
        return null;
    return {
        ...payload,
        ...(runRef ? { runRef } : {}),
        ...(runStatePath ? { runStatePath } : {}),
    };
}
export function parseLocalJobRescueInspectPrompt(prompt) {
    const payload = parseJobPromptJson(prompt);
    if (!payload)
        return null;
    if (payload.type !== "local_job_rescue_inspect")
        return null;
    if (payload.version !== 1)
        return null;
    const localJobId = payload.localJobId ? String(payload.localJobId).trim() : "";
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(localJobId))
        return null;
    return { ...payload, localJobId };
}
function normalizeScreenshotViewports(value) {
    if (!Array.isArray(value))
        return undefined;
    const out = value
        .map((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item))
            return null;
        if (typeof item.width !== "number" || typeof item.height !== "number")
            return null;
        const width = item.width;
        const height = item.height;
        if (!Number.isFinite(width) || !Number.isFinite(height))
            return null;
        if (!Number.isInteger(width) || !Number.isInteger(height))
            return null;
        if (width <= 0 || height <= 0)
            return null;
        return {
            ...item,
            width,
            height,
        };
    })
        .filter(Boolean);
    return out.length > 0 ? out : undefined;
}
function normalizeScreenshotWaitTimeoutMs(value) {
    if (value === undefined)
        return undefined;
    if (typeof value !== "number")
        return undefined;
    if (!Number.isFinite(value))
        return undefined;
    if (!Number.isInteger(value))
        return undefined;
    return value > 0 ? value : undefined;
}
function normalizeScreenshotWaitForSelector(value) {
    if (value === undefined)
        return undefined;
    if (typeof value !== "string")
        return undefined;
    const selector = value.trim();
    return selector ? selector : undefined;
}
function normalizeScreenshotOutputDir(value) {
    if (value === undefined)
        return undefined;
    if (typeof value !== "string")
        return undefined;
    const outputDir = value.trim().replace(/^\.\//, "").replace(/\\/g, "/");
    if (!outputDir)
        return undefined;
    if (outputDir === "docs/ias/screenshots")
        return outputDir;
    const match = outputDir.match(/^docs\/ias\/runs\/([^/]+)\/screenshots$/);
    if (!match)
        return undefined;
    return normalizeSafeRunRef(match[1]) ? outputDir : undefined;
}
function isScreenshotUrl(value) {
    try {
        const url = new URL(value);
        return url.protocol === "http:" || url.protocol === "https:";
    }
    catch {
        return false;
    }
}
export function parseScreenshotPrompt(prompt) {
    const payload = parseJobPromptJson(prompt);
    if (!payload)
        return null;
    if (payload.type !== "screenshot")
        return null;
    if (payload.version !== 1)
        return null;
    const url = payload.url ? String(payload.url).trim() : "";
    if (!url || !isScreenshotUrl(url))
        return null;
    const viewports = normalizeScreenshotViewports(payload.viewports);
    const waitTimeoutMs = normalizeScreenshotWaitTimeoutMs(payload.waitTimeoutMs);
    const waitForSelector = normalizeScreenshotWaitForSelector(payload.waitForSelector);
    const hasRunRef = payload.runRef !== undefined && payload.runRef !== null && String(payload.runRef).trim() !== "";
    const hasOutputDir = payload.outputDir !== undefined && payload.outputDir !== null && String(payload.outputDir).trim() !== "";
    const runRef = hasRunRef ? normalizeSafeRunRef(payload.runRef) : "";
    const outputDir = hasOutputDir ? normalizeScreenshotOutputDir(payload.outputDir) : undefined;
    if (hasRunRef && !runRef)
        return null;
    if (hasOutputDir && !outputDir)
        return null;
    return {
        ...payload,
        url,
        ...(runRef ? { runRef } : {}),
        ...(outputDir ? { outputDir } : {}),
        ...(payload.viewports === undefined ? {} : { viewports }),
        ...(payload.waitTimeoutMs === undefined ? {} : { waitTimeoutMs }),
        ...(payload.waitForSelector === undefined ? {} : { waitForSelector }),
        ...(payload.fullPage === undefined ? {} : { fullPage: payload.fullPage === true }),
    };
}
export function parseProvisionRepoPrompt(prompt) {
    const payload = parseJobPromptJson(prompt);
    if (!payload)
        return null;
    if (payload.type !== "provision_repo")
        return null;
    if (payload.version !== 1)
        return null;
    if (!payload.repoId || typeof payload.repoId !== "string")
        return null;
    if (!payload.repoOwner || typeof payload.repoOwner !== "string")
        return null;
    if (!payload.repoName || typeof payload.repoName !== "string")
        return null;
    if (payload.visibility !== "private" && payload.visibility !== "public" && payload.visibility !== "internal")
        return null;
    if (!payload.workspaceDir || typeof payload.workspaceDir !== "string")
        return null;
    try {
        const repoOwner = validateRepoOwnerForProvisioning(payload.repoOwner);
        const repoName = validateRepoNameForProvisioning(payload.repoName);
        const workspaceDir = String(payload.workspaceDir).trim();
        if (!repoOwner || !workspaceDir)
            return null;
        return {
            ...payload,
            repoOwner,
            repoName,
            workspaceDir,
        };
    }
    catch {
        return null;
    }
}
const JOB_PROMPT_MAX = 8_000;
export function normalizePrReviewPromptV1(prompt) {
    const text = String(prompt ?? "").trim();
    if (!text)
        return null;
    if (text.length > JOB_PROMPT_MAX)
        return null;
    return text;
}
/**
 * Unified prompt parser — routes to the correct per-kind parser.
 * Returns the parsed payload or null if the kind is unknown / parsing fails.
 */
export function parseJobPrompt(kind, prompt) {
    switch (kind) {
        case "install_ias": return parseInstallIasPrompt(prompt);
        case "create_run": return parseCreateRunPrompt(prompt);
        case "init_repo_context": return parseInitRepoContextPrompt(prompt);
        case "context_architect": return parseContextArchitectPrompt(prompt);
        case "update_git_policy": return parseUpdateGitPolicyPrompt(prompt);
        case "git_repair": return parseGitRepairPrompt(prompt);
        case "validate_checkpoints": return parseValidateCheckpointsPrompt(prompt);
        case "local_job_rescue_inspect": return parseLocalJobRescueInspectPrompt(prompt);
        case "screenshot": return parseScreenshotPrompt(prompt);
        case "provision_repo": return parseProvisionRepoPrompt(prompt);
        case "apply_decision": return parseApplyDecisionPrompt(prompt);
        case "pr_review": return normalizePrReviewPromptV1(prompt);
        case "work": return prompt ?? null; // work jobs use raw text prompt
        default: return null;
    }
}
export function decisionEntryMarkdown(payload, { appliedAtIso }) {
    const id = String(payload.decisionRequestId);
    const shortId = id.slice(0, 8);
    const originUncertaintyId = payload.originUncertaintyId === null || payload.originUncertaintyId === undefined ? null : String(payload.originUncertaintyId);
    const prompt = String(payload.decisionRequestPrompt ?? "").trim();
    const answer = String(payload.answerText ?? "").trim();
    const selectedOptionId = payload.selectedOptionId === null || payload.selectedOptionId === undefined ? null : String(payload.selectedOptionId);
    const runRef = payload.runRef ? String(payload.runRef) : null;
    const lines = [];
    lines.push(`## DecisionRequest ${shortId}`);
    lines.push("");
    lines.push(`- decisionRequestId: \`${id}\``);
    if (originUncertaintyId)
        lines.push(`- originUncertaintyId: \`${originUncertaintyId}\``);
    if (runRef)
        lines.push(`- runRef: \`${runRef}\``);
    lines.push(`- appliedAt: \`${appliedAtIso}\``);
    if (selectedOptionId)
        lines.push(`- selectedOptionId: \`${selectedOptionId}\``);
    lines.push("");
    if (prompt) {
        lines.push("### Prompt");
        lines.push("");
        lines.push(prompt);
        lines.push("");
    }
    if (answer) {
        lines.push("### Answer");
        lines.push("");
        lines.push(answer);
        lines.push("");
    }
    lines.push("---");
    lines.push("");
    return lines.join("\n");
}
//# sourceMappingURL=prompts.mjs.map
