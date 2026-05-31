import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sanitizedGitEnv } from "./git-env.mjs";
const execFileAsync = promisify(execFile);
async function execGitNoThrow(repoDir, args) {
    try {
        const res = await execFileAsync("git", ["-C", repoDir, ...args], { timeout: 60_000, env: sanitizedGitEnv() });
        return { exitCode: 0, stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
    }
    catch (err) {
        const e = err;
        const exitCode = typeof e.code === "number" ? e.code : 1;
        return {
            exitCode,
            stdout: String(e.stdout ?? ""),
            stderr: String(e.stderr ?? e.message ?? "git command failed"),
        };
    }
}
function isValidBranchName(branchName) {
    const name = branchName.trim();
    if (!name)
        return false;
    if (name.includes(".."))
        return false;
    if (/\s/.test(name))
        return false;
    if (name.includes("\\") || name.includes("^") || name.includes(":") || name.includes("~"))
        return false;
    if (name.startsWith("/") || name.endsWith("/") || name.endsWith("."))
        return false;
    return true;
}
export async function gitStartBranch(repoDir, branchName) {
    if (!isValidBranchName(branchName)) {
        throw new Error(`Invalid branch name: "${branchName}"`);
    }
    const refCheck = await execGitNoThrow(repoDir, ["check-ref-format", "--branch", branchName]);
    if (refCheck.exitCode !== 0) {
        throw new Error(`Invalid branch name: "${branchName}"`);
    }
    const result = await execGitNoThrow(repoDir, ["checkout", "-b", branchName]);
    if (result.exitCode !== 0) {
        const stderr = result.stderr.trim();
        if (/already exists/i.test(stderr)) {
            throw new Error(`Branch "${branchName}" already exists. Delete it or use a different name.`);
        }
        throw new Error(`git checkout -b failed (exit ${result.exitCode}): ${stderr || "unknown error"}`);
    }
}
//# sourceMappingURL=git-ops.mjs.map
