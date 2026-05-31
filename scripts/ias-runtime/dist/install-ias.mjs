import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
function isWindowsCommandScript(value) {
    return /\.(cmd|bat)$/i.test(value);
}
function windowsCommandShell(env = process.env) {
    return String(env.ComSpec || env.COMSPEC || "cmd.exe").trim() || "cmd.exe";
}
function quoteWindowsCmdArg(value) {
    return `"${String(value).replace(/%/g, "%%").replace(/"/g, '""')}"`;
}
export function buildNpmCiInvocation(platform = process.platform, env = process.env) {
    const npmBin = platform === "win32" ? "npm.cmd" : "npm";
    if (platform === "win32" && isWindowsCommandScript(npmBin)) {
        return {
            cmd: windowsCommandShell(env),
            args: ["/d", "/s", "/c", ["call", quoteWindowsCmdArg(npmBin), quoteWindowsCmdArg("ci")].join(" ")],
            windowsVerbatimArguments: true,
        };
    }
    return { cmd: npmBin, args: ["ci"] };
}
const defaultExec = async (cmd, args, options) => {
    try {
        const out = await execFileAsync(cmd, args, {
            cwd: options.cwd,
            timeout: options.timeout ?? 5 * 60_000,
            windowsVerbatimArguments: options.windowsVerbatimArguments,
        });
        return { exitCode: 0, stdout: String(out.stdout ?? ""), stderr: String(out.stderr ?? "") };
    }
    catch (err) {
        const e = err;
        return {
            exitCode: typeof e.code === "number" ? e.code : 1,
            stdout: String(e.stdout ?? ""),
            stderr: String(e.stderr ?? e.message ?? "command failed"),
        };
    }
};
async function exists(targetPath) {
    try {
        await fs.stat(targetPath);
        return true;
    }
    catch {
        return false;
    }
}
async function firstExistingDir(candidates) {
    for (const candidate of candidates) {
        if (await exists(candidate))
            return candidate;
    }
    return null;
}
export async function installIas(frameworkDir, targetRepoDir, options = {}) {
    const exec = options.exec ?? defaultExec;
    const repoGit = path.join(targetRepoDir, ".git");
    if (!(await exists(repoGit))) {
        throw new Error(`Target is not a git repository: ${targetRepoDir}`);
    }
    const sourceRunnerDir = await firstExistingDir([
        path.join(frameworkDir, "scripts", "ias-runtime"),
        path.join(frameworkDir, "internal", "scaffold", "local-agent"),
    ]);
    const targetRunnerDir = path.join(targetRepoDir, "scripts", "ias-runtime");
    if (!sourceRunnerDir || !(await exists(path.join(sourceRunnerDir, "package.json")))) {
        throw new Error(`Local runtime scaffold is missing in framework dir: ${frameworkDir}`);
    }
    const targetHasRunner = await exists(path.join(targetRunnerDir, "package.json"));
    if (!targetHasRunner) {
        await fs.mkdir(path.dirname(targetRunnerDir), { recursive: true });
        await fs.cp(sourceRunnerDir, targetRunnerDir, {
            recursive: true,
            force: true,
            filter: (src) => !src.includes(`${path.sep}node_modules${path.sep}`),
        });
    }
    const npmInvocation = buildNpmCiInvocation();
    const npmRes = await exec(npmInvocation.cmd, npmInvocation.args, {
        cwd: targetRunnerDir,
        timeout: 10 * 60_000,
        windowsVerbatimArguments: npmInvocation.windowsVerbatimArguments,
    });
    if (npmRes.exitCode !== 0) {
        const detail = npmRes.stderr.trim() || npmRes.stdout.trim() || "npm ci failed";
        throw new Error(`Failed to install local runtime dependencies: ${detail}`);
    }
    const codexSdkDir = path.join(targetRunnerDir, "node_modules", "@openai", "codex-sdk");
    if (!(await exists(codexSdkDir))) {
        throw new Error("Runner dependency check failed: @openai/codex-sdk was not installed");
    }
}
//# sourceMappingURL=install-ias.mjs.map
