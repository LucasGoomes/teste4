import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
async function ensureDir(dirPath) {
    await fs.mkdir(dirPath, { recursive: true });
}
function resolveGitDirSync(repoRoot) {
    const gitPath = path.join(repoRoot, ".git");
    const stat = fsSync.lstatSync(gitPath);
    if (stat.isDirectory())
        return gitPath;
    if (!stat.isFile())
        throw new Error(`unsupported .git type at ${gitPath}`);
    const text = fsSync.readFileSync(gitPath, "utf8");
    const line = text
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find(Boolean);
    const m = line ? line.match(/^gitdir:\s*(.+)\s*$/i) : null;
    const p = m?.[1] ? String(m[1]).trim() : null;
    if (!p)
        throw new Error(`unable to parse gitdir from ${gitPath}`);
    return path.isAbsolute(p) ? p : path.resolve(repoRoot, p);
}
function jobsDir(repoRoot) {
    const gitDir = resolveGitDirSync(repoRoot);
    return path.join(gitDir, "ias", "jobs");
}
function safeJobKey(jobId) {
    const raw = String(jobId);
    const hash = crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
    return `job-${hash}`;
}
function nowIso() {
    return new Date().toISOString();
}
async function readJson(p) {
    const text = await fs.readFile(p, "utf8");
    return JSON.parse(text);
}
async function writeJson(p, value) {
    await ensureDir(path.dirname(p));
    await fs.writeFile(p, JSON.stringify(value, null, 2) + "\n", "utf8");
}
function normalizeEvidencePath(value) {
    return String(value).trim().replace(/\\/g, "/");
}
export function resolveJobPath(repoRoot, jobId) {
    const key = safeJobKey(jobId);
    return path.join(jobsDir(repoRoot), `${key}.json`);
}
export async function initJob(repoRoot, job) {
    const jobId = String(job.jobId);
    const p = resolveJobPath(repoRoot, jobId);
    const record = {
        schemaVersion: 1,
        jobId,
        role: String(job.role),
        runRef: job.runRef ? String(job.runRef) : null,
        prompt: String(job.prompt),
        status: "active",
        createdAt: nowIso(),
        completedAt: null,
        evidence: {
            commitSha: null,
            changedPaths: [],
        },
    };
    await writeJson(p, record);
    return { path: p, record };
}
export async function loadJob(repoRoot, jobId) {
    const p = resolveJobPath(repoRoot, jobId);
    const record = await readJson(p);
    return { path: p, record };
}
export async function completeJob(repoRoot, jobId, evidence) {
    const { path: p, record } = await loadJob(repoRoot, jobId);
    record.status = "done";
    record.completedAt = nowIso();
    record.evidence = {
        commitSha: String(evidence.commitSha),
        changedPaths: Array.isArray(evidence.changedPaths) ? evidence.changedPaths.map(normalizeEvidencePath).filter(Boolean) : [],
    };
    await writeJson(p, record);
    return { path: p, record };
}
//# sourceMappingURL=jobs.mjs.map
