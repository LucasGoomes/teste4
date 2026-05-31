/**
 * provision_repo job handler — creates a GitHub repo and clones it locally.
 *
 * Security: uses execFile (no shell interpolation) for all subprocess calls,
 * matching the safe pattern established in install-ias.mts.
 */
import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { sanitizedGitEnv } from "./git-env.mjs";
const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRAMEWORK_ROOT = resolveFrameworkRoot(__dirname);
const IAS_BIN_REL = path.join("bin", "ias.mjs");
const IAS_POSIX_SCRIPT_REL = path.join("scripts", "ias");
const IAS_WINDOWS_SCRIPT_REL = path.join("scripts", "ias.cmd");
const MAX_RUNTIME_LAYOUT_ANCESTOR_DEPTH = 8;
const WORKSPACE_DIR_SHAPE_ERROR = "Workspace directory must be an absolute path, Git Bash drive path, or start with ~/ or ~\\.";
const REPO_NAME_SHAPE_ERROR = "Repository name may use only letters, numbers, ., _, and -, with no spaces or path separators.";
const REPO_OWNER_SHAPE_ERROR = "Repository owner may use only letters, numbers, ., _, and -, with no spaces or path separators.";
const PROTECTED_ROOT_ERROR = "workspaceDir or clone target must not point at the IAS checkout/runtime root or a path inside it.";
const SAFE_REPO_NAME_PATTERN = /^(?![.-])(?!.*\.\.)(?!.*[\\/])(?!.*\s)[A-Za-z0-9._-]{1,100}$/;
const SAFE_REPO_OWNER_PATTERN = /^(?![.-])(?!.*\.\.)(?!.*[\\/])(?!.*\s)[A-Za-z0-9._-]{1,100}$/;
function resolveFrameworkRoot(startDir) {
    const candidates = [
        path.resolve(startDir, "..", ".."),
        path.resolve(startDir, "..", "..", ".."),
        path.resolve(startDir, "..", "..", "..", ".."),
    ];
    for (const candidate of candidates) {
        if (fsSync.existsSync(path.join(candidate, "bin", "ias.mjs")) &&
            fsSync.existsSync(path.join(candidate, "package.json"))) {
            return candidate;
        }
    }
    return path.resolve(startDir, "..", "..", "..");
}
function ancestorCandidates(startDir) {
    const candidates = [];
    let current = path.resolve(startDir);
    let depth = 0;
    while (true) {
        candidates.push(current);
        const parent = path.dirname(current);
        if (parent === current || depth >= MAX_RUNTIME_LAYOUT_ANCESTOR_DEPTH)
            break;
        current = parent;
        depth += 1;
    }
    return candidates;
}
function firstExistingFile(candidates) {
    for (const candidate of candidates) {
        try {
            if (fsSync.statSync(candidate).isFile())
                return candidate;
        }
        catch {
            // Keep looking through parent-layout candidates.
        }
    }
    return null;
}
function uniquePaths(candidates) {
    const seen = new Set();
    const out = [];
    for (const candidate of candidates) {
        const normalized = path.resolve(candidate);
        const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
        if (seen.has(key))
            continue;
        seen.add(key);
        out.push(normalized);
    }
    return out;
}
function existingFiles(candidates) {
    return candidates.filter((candidate) => {
        try {
            return fsSync.statSync(candidate).isFile();
        }
        catch {
            return false;
        }
    });
}
// ---------------------------------------------------------------------------
// Default exec helper (safe execFile, no shell)
// ---------------------------------------------------------------------------
const defaultExec = async (cmd, args, options) => {
    try {
        const out = await execFileAsync(cmd, args, {
            cwd: options.cwd,
            timeout: options.timeout ?? 5 * 60_000,
            windowsVerbatimArguments: options.windowsVerbatimArguments,
        });
        return {
            exitCode: 0,
            stdout: String(out.stdout ?? ""),
            stderr: String(out.stderr ?? ""),
        };
    }
    catch (err) {
        const e = err;
        // Distinguish spawn failures (binary not found, permission denied) from
        // execution failures (command ran but returned non-zero).
        if (typeof e.code === "string" && ["ENOENT", "EACCES", "ENOMEM"].includes(e.code)) {
            throw new Error(`Failed to spawn ${cmd}: ${e.code} — ${e.message}`);
        }
        return {
            exitCode: typeof e.code === "number" ? e.code : 1,
            stdout: String(e.stdout ?? ""),
            stderr: String(e.stderr ?? e.message ?? "command failed"),
        };
    }
};
/**
 * Resolve the command + args to invoke `ias repo link`.
 * Under `ias start --daemon`, launchd restricts the system PATH so a bare
 * `ias` binary may not be found.  The default fallback uses the current Node
 * binary to invoke the bundled CLI entrypoint directly, bypassing PATH entirely.
 */
export function resolveIasRepoLinkCommand(options = {}) {
    const hostPlatform = options.hostPlatform ?? process.platform;
    const explicitIasBin = String(options.iasBin ?? "").trim();
    if (explicitIasBin) {
        if (hostPlatform === "win32" && isWindowsCommandScript(explicitIasBin)) {
            return windowsCmdScriptCommand(explicitIasBin, "explicit", [explicitIasBin]);
        }
        return { cmd: explicitIasBin, argsPrefix: [], source: "explicit", candidatePaths: [explicitIasBin] };
    }
    const roots = ancestorCandidates(__dirname);
    const frameworkRootBinCandidates = uniquePaths([path.join(FRAMEWORK_ROOT, IAS_BIN_REL)]);
    const ancestorFrameworkBinCandidates = uniquePaths(roots.map((root) => path.join(root, IAS_BIN_REL)));
    const preferredScriptRel = hostPlatform === "win32" ? IAS_WINDOWS_SCRIPT_REL : IAS_POSIX_SCRIPT_REL;
    const installedScriptCandidates = uniquePaths(roots.map((root) => path.join(root, preferredScriptRel)));
    const candidatePaths = uniquePaths([
        ...frameworkRootBinCandidates,
        ...installedScriptCandidates,
        ...ancestorFrameworkBinCandidates,
    ]);
    const frameworkBin = firstExistingFile(frameworkRootBinCandidates);
    if (frameworkBin) {
        return { cmd: process.execPath, argsPrefix: [frameworkBin], source: "framework-bin", candidatePaths };
    }
    const installedScript = firstExistingFile(installedScriptCandidates);
    if (installedScript) {
        if (hostPlatform === "win32" && isWindowsCommandScript(installedScript)) {
            return windowsCmdScriptCommand(installedScript, "installed-script", candidatePaths);
        }
        return { cmd: installedScript, argsPrefix: [], source: "installed-script", candidatePaths };
    }
    const ancestorFrameworkBin = firstExistingFile(ancestorFrameworkBinCandidates);
    if (ancestorFrameworkBin) {
        return { cmd: process.execPath, argsPrefix: [ancestorFrameworkBin], source: "framework-bin", candidatePaths };
    }
    // Keep the missing bundled path in the command so the preflight error can name it.
    return { cmd: process.execPath, argsPrefix: [path.join(FRAMEWORK_ROOT, IAS_BIN_REL)], source: "framework-bin", candidatePaths };
}
function isWindowsCommandScript(value) {
    return /\.(?:cmd|bat)$/i.test(String(value ?? ""));
}
function windowsCmdScriptCommand(scriptPath, source, candidatePaths = [scriptPath]) {
    return {
        cmd: process.env.ComSpec || "cmd.exe",
        argsPrefix: ["/d", "/s", "/c"],
        source,
        windowsCmdScript: scriptPath,
        candidatePaths,
    };
}
function quoteWindowsCmdArg(value) {
    return `"${String(value).replace(/%/g, "%%").replace(/"/g, '""')}"`;
}
function buildIasRepoLinkInvocation(command, repoLinkArgs) {
    if (command.windowsCmdScript) {
        const commandLine = [
            "call",
            quoteWindowsCmdArg(command.windowsCmdScript),
            ...repoLinkArgs.map(quoteWindowsCmdArg),
        ].join(" ");
        return {
            cmd: command.cmd,
            args: [...command.argsPrefix, commandLine],
            windowsVerbatimArguments: true,
        };
    }
    return { cmd: command.cmd, args: [...command.argsPrefix, ...repoLinkArgs] };
}
function repoLinkPreflightPath(command) {
    if (command.windowsCmdScript)
        return command.windowsCmdScript;
    if (command.argsPrefix.length > 0)
        return command.argsPrefix[0] ?? null;
    if (command.source === "installed-script" && path.isAbsolute(command.cmd))
        return command.cmd;
    return null;
}
function formatRepoLinkCandidateSummary(command) {
    const candidates = command.candidatePaths ?? [];
    if (candidates.length === 0) {
        return "available fallback candidates: none; checked candidates: none";
    }
    const available = existingFiles(candidates);
    const availableText = available.length > 0 ? available.join(", ") : "none";
    return `available fallback candidates: ${availableText}; checked candidates: ${candidates.join(", ")}`;
}
// ---------------------------------------------------------------------------
// Core implementation
// ---------------------------------------------------------------------------
async function linkLocalCloneToIas({ repoId, cloneDir, exec, options, reportProgress, }) {
    // Run `ias repo link <cloneDir>` to pin the local mapping.
    // Resolve the IAS binary: prefer explicit path, then use the bundled CLI entrypoint.
    await reportProgress("Linking local checkout");
    const iasRepoLink = resolveIasRepoLinkCommand({
        ...options,
        hostPlatform: options.repoLinkHostPlatform ?? options.hostPlatform,
    });
    // Pre-flight: verify the bundled entrypoint exists before invocation to surface
    // an actionable error instead of a raw MODULE_NOT_FOUND stack trace.
    const iasRepoLinkPreflightPath = repoLinkPreflightPath(iasRepoLink);
    if (iasRepoLinkPreflightPath) {
        try {
            await fs.access(iasRepoLinkPreflightPath);
        }
        catch {
            throw new Error(`Bundled IAS CLI entrypoint not found at ${iasRepoLinkPreflightPath}. ` +
                `${formatRepoLinkCandidateSummary(iasRepoLink)}. ` +
                `FRAMEWORK_ROOT resolved to ${FRAMEWORK_ROOT}; command source=${iasRepoLink.source}. ` +
                `Verify the framework installation is intact or that the installed runtime includes scripts/ias.`);
        }
    }
    const repoLinkArgs = [
        "repo",
        "link",
        cloneDir,
        "--repo-id",
        repoId,
        "--install",
        "false",
    ];
    if (options.configPath)
        repoLinkArgs.push("--path", options.configPath);
    const repoLinkInvocation = buildIasRepoLinkInvocation(iasRepoLink, repoLinkArgs);
    const linkRes = await exec(repoLinkInvocation.cmd, repoLinkInvocation.args, {
        cwd: cloneDir,
        timeout: 60_000,
        windowsVerbatimArguments: repoLinkInvocation.windowsVerbatimArguments,
    });
    if (linkRes.exitCode !== 0) {
        throw new Error(`ias repo link failed: ${linkRes.stderr.trim() || linkRes.stdout.trim() || `exit ${linkRes.exitCode}`}`);
    }
}
export async function provisionRepo(payload, options = {}) {
    const exec = options.exec ?? defaultExec;
    const reportProgress = async (message) => {
        await options.onProgress?.(message);
    };
    const { repoOwner, repoName, visibility, workspaceDir } = payload;
    await reportProgress("Checking workspace directory");
    const safeRepoOwner = validateRepoOwnerForProvisioning(repoOwner);
    const safeRepoName = validateRepoNameForProvisioning(repoName);
    const fullName = `${safeRepoOwner}/${safeRepoName}`;
    const hostPlatform = options.hostPlatform ?? process.platform;
    const resolvedWorkspaceDir = resolveLocalPath(workspaceDir, hostPlatform);
    const preferredCloneDir = path.join(resolvedWorkspaceDir, safeRepoName);
    const protectedRoot = options.resolveProtectedRoot
        ? await options.resolveProtectedRoot()
        : await resolveProtectedIasRoot();
    const canonicalProtectedRoot = await canonicalizeForContainment(protectedRoot);
    const canonicalWorkspaceDir = await canonicalizeForContainment(resolvedWorkspaceDir);
    const canonicalCloneDir = await canonicalizeForContainment(preferredCloneDir);
    if (isPathInsideProtectedRootForHost(canonicalWorkspaceDir, canonicalProtectedRoot, hostPlatform) ||
        isPathInsideProtectedRootForHost(canonicalCloneDir, canonicalProtectedRoot, hostPlatform)) {
        throw new Error(PROTECTED_ROOT_ERROR);
    }
    // 1. Ensure workspace directory exists (mkdir -p equivalent)
    await fs.mkdir(resolvedWorkspaceDir, { recursive: true });
    // 2. Verify GitHub CLI auth
    const authRes = await exec("gh", ["auth", "status"], {
        cwd: resolvedWorkspaceDir,
        timeout: 30_000,
    });
    if (authRes.exitCode !== 0) {
        throw new Error(`GitHub CLI not authenticated: ${authRes.stderr.trim() || authRes.stdout.trim() || "gh auth status failed"}`);
    }
    // 3. Create repo + clone, handling "already exists" gracefully
    let alreadyExisted = false;
    await reportProgress("Cloning repository");
    const createRes = await exec("gh", ["repo", "create", fullName, `--${visibility}`, "--add-readme", "--clone"], { cwd: resolvedWorkspaceDir, timeout: 2 * 60_000 });
    if (createRes.exitCode !== 0) {
        const combined = `${createRes.stderr} ${createRes.stdout}`.toLowerCase();
        const isAlreadyExists = combined.includes("already exists") ||
            combined.includes("name already exists") ||
            combined.includes("repository creation failed");
        if (!isAlreadyExists) {
            throw new Error(`gh repo create failed: ${createRes.stderr.trim() || createRes.stdout.trim() || "unknown error"}`);
        }
        // Repo already exists — attempt clone instead
        alreadyExisted = true;
        // Check if clone dir already exists (maybe from a previous attempt)
        let cloneDirExists = false;
        try {
            await fs.stat(path.join(preferredCloneDir, ".git"));
            cloneDirExists = true;
        }
        catch {
            // not cloned yet
        }
        if (!cloneDirExists) {
            const cloneRes = await exec("gh", ["repo", "clone", fullName, preferredCloneDir], { cwd: resolvedWorkspaceDir, timeout: 2 * 60_000 });
            if (cloneRes.exitCode !== 0) {
                throw new Error(`gh repo clone failed (repo already existed): ${cloneRes.stderr.trim() || cloneRes.stdout.trim() || "unknown error"}`);
            }
        }
    }
    const cloneDir = await resolveCloneDir(resolvedWorkspaceDir, safeRepoName, preferredCloneDir);
    await linkLocalCloneToIas({ repoId: payload.repoId, cloneDir, exec, options, reportProgress });
    // 5. Detect the default branch from the clone
    await reportProgress("Detecting default branch");
    const repoDefaultBranch = await detectDefaultBranch(cloneDir, exec);
    return { cloneDir, repoDefaultBranch, alreadyExisted };
}
export async function cloneExistingRepo(payload, options = {}) {
    const exec = options.exec ?? defaultExec;
    const reportProgress = async (message) => {
        await options.onProgress?.(message);
    };
    const { repoOwner, repoName, workspaceDir } = payload;
    await reportProgress("Checking workspace directory");
    const safeRepoOwner = validateRepoOwnerForProvisioning(repoOwner);
    const safeRepoName = validateRepoNameForProvisioning(repoName);
    const fullName = `${safeRepoOwner}/${safeRepoName}`;
    const hostPlatform = options.hostPlatform ?? process.platform;
    const resolvedWorkspaceDir = resolveLocalPath(workspaceDir, hostPlatform);
    const preferredCloneDir = path.join(resolvedWorkspaceDir, safeRepoName);
    const protectedRoot = options.resolveProtectedRoot
        ? await options.resolveProtectedRoot()
        : await resolveProtectedIasRoot();
    const canonicalProtectedRoot = await canonicalizeForContainment(protectedRoot);
    const canonicalWorkspaceDir = await canonicalizeForContainment(resolvedWorkspaceDir);
    const canonicalCloneDir = await canonicalizeForContainment(preferredCloneDir);
    if (isPathInsideProtectedRootForHost(canonicalWorkspaceDir, canonicalProtectedRoot, hostPlatform) ||
        isPathInsideProtectedRootForHost(canonicalCloneDir, canonicalProtectedRoot, hostPlatform)) {
        throw new Error(PROTECTED_ROOT_ERROR);
    }
    await fs.mkdir(resolvedWorkspaceDir, { recursive: true });
    await reportProgress("Checking GitHub CLI authentication");
    const authRes = await exec("gh", ["auth", "status"], {
        cwd: resolvedWorkspaceDir,
        timeout: 30_000,
    });
    if (authRes.exitCode !== 0) {
        throw new Error(`GitHub CLI not authenticated: ${authRes.stderr.trim() || authRes.stdout.trim() || "gh auth status failed"}`);
    }
    let cloneDir = null;
    let alreadyExisted = false;
    try {
        cloneDir = await resolveCloneDir(resolvedWorkspaceDir, safeRepoName, preferredCloneDir);
        alreadyExisted = true;
    }
    catch {
        cloneDir = null;
    }
    if (!cloneDir) {
        await reportProgress("Cloning repository");
        const cloneRes = await exec("gh", ["repo", "clone", fullName, preferredCloneDir], { cwd: resolvedWorkspaceDir, timeout: 2 * 60_000 });
        if (cloneRes.exitCode !== 0) {
            throw new Error(`gh repo clone failed: ${cloneRes.stderr.trim() || cloneRes.stdout.trim() || "unknown error"}`);
        }
        cloneDir = await resolveCloneDir(resolvedWorkspaceDir, safeRepoName, preferredCloneDir);
    }
    else if (alreadyExisted) {
        await assertOriginMatchesRepo(cloneDir, fullName, exec);
    }
    await linkLocalCloneToIas({ repoId: payload.repoId, cloneDir, exec, options, reportProgress });
    await reportProgress("Detecting default branch");
    const repoDefaultBranch = await detectDefaultBranch(cloneDir, exec);
    return { cloneDir, repoDefaultBranch, alreadyExisted };
}
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function detectDefaultBranch(repoDir, exec) {
    // Try reading .git/HEAD first (fastest, no subprocess)
    try {
        const headContent = await fs.readFile(path.join(repoDir, ".git", "HEAD"), "utf8");
        const match = headContent.trim().match(/^ref:\s+refs\/heads\/(.+)$/);
        if (match?.[1])
            return match[1];
    }
    catch {
        // fall through to git command
    }
    // Fallback: use git symbolic-ref
    const res = await exec("git", ["symbolic-ref", "--short", "HEAD"], {
        cwd: repoDir,
        timeout: 10_000,
    });
    if (res.exitCode === 0 && res.stdout.trim()) {
        return res.stdout.trim();
    }
    // Last resort default
    return "main";
}
async function ensureGitCloneExists(cloneDir) {
    try {
        await fs.stat(cloneDir);
        await fs.stat(path.join(cloneDir, ".git"));
    }
    catch {
        throw new Error(`Local clone missing after gh repo create/clone: ${cloneDir}`);
    }
}
async function resolveCloneDir(workspaceDir, repoName, preferredCloneDir) {
    if (await isGitCloneDir(preferredCloneDir))
        return preferredCloneDir;
    const sluggedCloneDir = path.join(workspaceDir, slugifyRepoDirName(repoName));
    if (sluggedCloneDir !== preferredCloneDir && (await isGitCloneDir(sluggedCloneDir))) {
        return sluggedCloneDir;
    }
    const dirEntries = await fs.readdir(workspaceDir, { withFileTypes: true });
    for (const entry of dirEntries) {
        if (!entry.isDirectory())
            continue;
        if (slugifyRepoDirName(entry.name) !== slugifyRepoDirName(repoName))
            continue;
        const candidate = path.join(workspaceDir, entry.name);
        if (await isGitCloneDir(candidate))
            return candidate;
    }
    throw new Error(`Local clone missing after gh repo create/clone: ${preferredCloneDir}`);
}
async function assertOriginMatchesRepo(cloneDir, expectedFullName, exec) {
    const remoteRes = await exec("git", ["remote", "get-url", "origin"], {
        cwd: cloneDir,
        timeout: 10_000,
    });
    const originUrl = remoteRes.stdout.trim();
    if (remoteRes.exitCode !== 0 || !originUrl) {
        throw new Error(`directory ${cloneDir} exists but its origin remote could not be read: ${remoteRes.stderr.trim() || remoteRes.stdout.trim() || "git remote get-url origin failed"}`);
    }
    if (!remoteUrlMatchesRepo(originUrl, expectedFullName)) {
        throw new Error(`directory ${cloneDir} exists but its origin (${originUrl}) does not match expected repo ${expectedFullName}`);
    }
}
function remoteUrlMatchesRepo(remoteUrl, expectedFullName) {
    const expected = normalizeRepoFullName(expectedFullName);
    const remote = String(remoteUrl ?? "").trim();
    const sshMatch = remote.match(/^[^@/\s]+@github\.com:(.+)$/i);
    if (sshMatch?.[1]) {
        return normalizeRepoFullName(sshMatch[1]) === expected;
    }
    try {
        const parsed = new URL(remote);
        if (!parsed.hostname.toLowerCase().endsWith("github.com"))
            return false;
        return normalizeRepoFullName(parsed.pathname) === expected;
    }
    catch {
        const githubPath = remote.match(/github\.com[/:](.+)$/i)?.[1];
        return githubPath ? normalizeRepoFullName(githubPath) === expected : false;
    }
}
function normalizeRepoFullName(value) {
    return String(value ?? "")
        .trim()
        .replace(/^\/+/, "")
        .replace(/\.git$/i, "")
        .toLowerCase();
}
async function isGitCloneDir(value) {
    try {
        await fs.stat(value);
        await fs.stat(path.join(value, ".git"));
        return true;
    }
    catch {
        return false;
    }
}
function slugifyRepoDirName(value) {
    return String(value ?? "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
}
export function validateRepoNameForProvisioning(value) {
    const raw = String(value ?? "").trim();
    if (!SAFE_REPO_NAME_PATTERN.test(raw)) {
        throw new Error(REPO_NAME_SHAPE_ERROR);
    }
    return raw;
}
export function validateRepoOwnerForProvisioning(value) {
    const raw = String(value ?? "").trim();
    if (!SAFE_REPO_OWNER_PATTERN.test(raw)) {
        throw new Error(REPO_OWNER_SHAPE_ERROR);
    }
    return raw;
}
function isWindowsDriveAbsolutePath(value) {
    return /^[A-Za-z]:[\\/]/.test(value);
}
function isWindowsUncPath(value) {
    return /^\\\\[^\\]+\\[^\\]+/.test(value);
}
function isGitBashDriveAbsolutePath(value) {
    return /^\/[A-Za-z](?:[\\/]|$)/.test(String(value ?? "").trim());
}
function gitBashDrivePathToWindowsPath(value) {
    const raw = String(value ?? "").trim();
    const match = raw.match(/^\/([A-Za-z])(?:[\\/](.*))?$/);
    if (!match?.[1])
        return null;
    const drive = match[1].toUpperCase();
    const rest = String(match[2] ?? "")
        .split(/[\\/]+/)
        .filter(Boolean)
        .join("\\");
    return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
}
export function validateWorkspaceDirForHost(value, hostPlatform = process.platform) {
    const raw = String(value ?? "").trim();
    if (!raw)
        throw new Error(WORKSPACE_DIR_SHAPE_ERROR);
    if (raw === "~")
        throw new Error(WORKSPACE_DIR_SHAPE_ERROR);
    if (raw.startsWith("~/") || raw.startsWith("~\\"))
        return raw;
    if (hostPlatform === "win32") {
        if (isWindowsDriveAbsolutePath(raw) || isWindowsUncPath(raw) || isGitBashDriveAbsolutePath(raw))
            return raw;
        throw new Error(WORKSPACE_DIR_SHAPE_ERROR);
    }
    if (raw.startsWith("/"))
        return raw;
    if (isWindowsDriveAbsolutePath(raw) || isWindowsUncPath(raw)) {
        throw new Error(WORKSPACE_DIR_SHAPE_ERROR);
    }
    throw new Error(WORKSPACE_DIR_SHAPE_ERROR);
}
function resolveLocalPath(value, hostPlatform = process.platform) {
    const raw = validateWorkspaceDirForHost(value, hostPlatform);
    if (raw.startsWith("~/") || raw.startsWith("~\\")) {
        const parts = raw
            .slice(2)
            .split(/[\\/]+/)
            .filter(Boolean);
        const lib = hostPlatform === "win32" ? path.win32 : path;
        return lib.resolve(os.homedir(), ...parts);
    }
    if (hostPlatform === "win32") {
        const windowsPath = gitBashDrivePathToWindowsPath(raw);
        if (windowsPath)
            return path.win32.resolve(windowsPath);
    }
    return path.resolve(raw);
}
async function defaultFindGitTopLevel(cwd) {
    try {
        const out = await execFileAsync("git", ["rev-parse", "--show-toplevel"], {
            cwd,
            timeout: 10_000,
            env: sanitizedGitEnv(),
        });
        const value = String(out.stdout ?? "").trim();
        return value || null;
    }
    catch {
        return null;
    }
}
export async function resolveProtectedIasRoot(options = {}) {
    const frameworkRoot = options.frameworkRoot ?? FRAMEWORK_ROOT;
    const findGitTopLevel = options.findGitTopLevel ?? defaultFindGitTopLevel;
    const gitTopLevel = await findGitTopLevel(frameworkRoot);
    return gitTopLevel || frameworkRoot;
}
async function canonicalizeForContainment(value) {
    const absolute = path.resolve(value);
    const suffix = [];
    let current = absolute;
    while (true) {
        try {
            const real = await fs.realpath(current);
            return path.resolve(real, ...suffix);
        }
        catch {
            const parent = path.dirname(current);
            if (parent === current) {
                return path.resolve(current, ...suffix);
            }
            suffix.unshift(path.basename(current));
            current = parent;
        }
    }
}
function normalizeForHostPath(value, hostPlatform) {
    const lib = hostPlatform === "win32" ? path.win32 : path.posix;
    const normalized = lib.normalize(value);
    return hostPlatform === "win32" ? normalized.toLowerCase() : normalized;
}
export function isPathInsideProtectedRootForHost(targetPath, protectedRootPath, hostPlatform = process.platform) {
    const lib = hostPlatform === "win32" ? path.win32 : path.posix;
    const normalizedTarget = normalizeForHostPath(targetPath, hostPlatform);
    const normalizedRoot = normalizeForHostPath(protectedRootPath, hostPlatform);
    if (normalizedTarget === normalizedRoot)
        return true;
    const rootWithSep = normalizedRoot.endsWith(lib.sep) ? normalizedRoot : `${normalizedRoot}${lib.sep}`;
    return normalizedTarget.startsWith(rootWithSep);
}
//# sourceMappingURL=provision-repo.mjs.map
