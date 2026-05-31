import fs from "node:fs/promises";
import path from "node:path";
function parseMarkdownFrontmatter(content) {
    const lines = String(content ?? "").split(/\r?\n/);
    const frontmatter = {};
    let inFrontmatter = false;
    let bodyStartIndex = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line === "---") {
            if (!inFrontmatter) {
                inFrontmatter = true;
                continue;
            }
            bodyStartIndex = i + 1;
            break;
        }
        if (inFrontmatter) {
            const colonIndex = line.indexOf(":");
            if (colonIndex > 0) {
                const key = line.slice(0, colonIndex).trim();
                const value = line.slice(colonIndex + 1).trim();
                frontmatter[key] = value;
            }
        }
    }
    const body = lines.slice(bodyStartIndex).join("\n").trim();
    return { frontmatter, body };
}
function normalizeId(value) {
    return String(value ?? "").trim();
}
function normalizeStatus(value) {
    const s = String(value ?? "").trim().toLowerCase();
    return s || "pending";
}
function normalizeImpact(value) {
    const s = String(value ?? "").trim().toLowerCase();
    if (!s)
        return null;
    if (s === "low" || s === "medium" || s === "high" || s === "critical")
        return s;
    return s;
}
function parseAssumptionsMarkdown(content) {
    const text = String(content ?? "");
    if (!text.trim())
        return [];
    const out = [];
    const sections = text.split(/(?=# Assumption: )/);
    for (const section of sections) {
        if (!section.trim() || !section.startsWith("# Assumption:"))
            continue;
        const lines = section.split(/\r?\n/);
        const headerLine = lines[0];
        const idMatch = headerLine.match(/# Assumption: (.+)/);
        const id = idMatch ? String(idMatch[1]).trim() : "";
        if (!id)
            continue;
        const restContent = lines.slice(1).join("\n").trim();
        const { frontmatter } = parseMarkdownFrontmatter(restContent);
        const status = normalizeStatus(frontmatter["status"]);
        const impact = normalizeImpact(frontmatter["impact"]);
        out.push({ id: normalizeId(id), status, impact });
    }
    return out;
}
export async function validateCheckpointsForRunDir(runDir, options = {}) {
    const blockOnHighImpact = options.blockOnHighImpact === undefined ? true : Boolean(options.blockOnHighImpact);
    const assumptionsPath = path.join(runDir, "assumptions.md");
    try {
        await fs.access(assumptionsPath);
    }
    catch {
        return {
            valid: true,
            pending: 0,
            highImpact: 0,
            message: "No assumptions file found",
            assumptionsPath,
            pendingIds: [],
            highImpactIds: [],
        };
    }
    const content = await fs.readFile(assumptionsPath, "utf8");
    const assumptions = parseAssumptionsMarkdown(content);
    const pending = assumptions.filter((a) => a.status === "pending");
    const highImpact = pending.filter((a) => a.impact === "high" || a.impact === "critical");
    if (blockOnHighImpact && highImpact.length > 0) {
        return {
            valid: false,
            pending: pending.length,
            highImpact: highImpact.length,
            message: `${highImpact.length} high/critical impact assumption(s) require review before proceeding`,
            assumptionsPath,
            pendingIds: pending.map((a) => a.id),
            highImpactIds: highImpact.map((a) => a.id),
        };
    }
    if (pending.length > 0) {
        return {
            valid: true,
            pending: pending.length,
            highImpact: highImpact.length,
            message: `${pending.length} assumption(s) pending review`,
            assumptionsPath,
            pendingIds: pending.map((a) => a.id),
            highImpactIds: highImpact.map((a) => a.id),
        };
    }
    return {
        valid: true,
        pending: 0,
        highImpact: 0,
        message: "All assumptions reviewed",
        assumptionsPath,
        pendingIds: [],
        highImpactIds: [],
    };
}
//# sourceMappingURL=checkpoints.mjs.map
