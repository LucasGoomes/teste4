import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
function exists(p) {
    return fs.lstat(p).then(() => true, () => false);
}
export function commandForPlatform(command, platform = process.platform) {
    return platform === "win32" && !/\.(cmd|bat|exe)$/i.test(command) ? `${command}.cmd` : command;
}
function isWindowsCommandScript(value) {
    return /\.(?:cmd|bat)$/i.test(String(value ?? ""));
}
function windowsCommandShell(env) {
    return String(env.ComSpec || env.COMSPEC || "cmd.exe").trim() || "cmd.exe";
}
function quoteWindowsCmdArg(value) {
    return `"${String(value).replace(/%/g, "%%").replace(/"/g, '""')}"`;
}
function safeDiagnosticToken(value, fallback) {
    const token = String(value ?? "").trim();
    return /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(token) ? token : fallback;
}
function errorMessageLength(error) {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return Buffer.byteLength(message, "utf8");
}
function errorCode(error) {
    if (!error || typeof error !== "object" || !("code" in error))
        return null;
    const rawCode = error.code;
    const code = typeof rawCode === "number" && Number.isFinite(rawCode)
        ? String(rawCode)
        : safeDiagnosticToken(rawCode, "");
    return code || null;
}
export function summarizePlaywrightRuntimeError(error) {
    const kind = error instanceof Error ? "error" : typeof error;
    const name = error instanceof Error ? safeDiagnosticToken(error.name, "Error") : safeDiagnosticToken(kind, "unknown");
    const code = errorCode(error);
    const parts = [`kind=${kind}`, `name=${name}`];
    if (code)
        parts.push(`code=${code}`);
    parts.push(`messageLength=${errorMessageLength(error)}`);
    return parts.join(";");
}
export function summarizePlaywrightScreenshotCaptureFailure(label, error) {
    return { label, error: summarizePlaywrightRuntimeError(error) };
}
export function buildPlaywrightNpxInvocation(args, { platform = process.platform, env = process.env, } = {}) {
    const command = commandForPlatform("npx", platform);
    if (platform === "win32" && isWindowsCommandScript(command)) {
        const commandLine = ["call", quoteWindowsCmdArg(command), ...args.map(quoteWindowsCmdArg)].join(" ");
        return {
            command: windowsCommandShell(env),
            args: ["/d", "/s", "/c", commandLine],
            windowsVerbatimArguments: true,
        };
    }
    return {
        command,
        args,
    };
}
export function resolvePlaywrightBrowsersPath({ env = process.env, cwd = process.cwd(), platform = process.platform, homeDir = os.homedir(), } = {}) {
    const configured = String(env.PLAYWRIGHT_BROWSERS_PATH ?? "").trim();
    if (configured) {
        const pathApi = platform === "win32" ? path.win32 : path;
        return pathApi.isAbsolute(configured) ? configured : pathApi.resolve(cwd, configured);
    }
    if (platform === "darwin") {
        return path.join(homeDir, "Library", "Caches", "ms-playwright");
    }
    if (platform === "win32") {
        const localAppData = String(env.LOCALAPPDATA ?? "").trim();
        if (localAppData)
            return path.join(localAppData, "ms-playwright");
    }
    return path.join(homeDir, ".cache", "ms-playwright");
}
export async function ensureMacArm64HeadlessShellAlias({ browsersPath, platform = process.platform, arch = process.arch, }) {
    if (platform !== "darwin" || arch !== "arm64") {
        return { repaired: false, repairedPaths: [] };
    }
    const entries = await fs.readdir(browsersPath, { withFileTypes: true }).catch(() => []);
    const repairedPaths = [];
    for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith("chromium_headless_shell-"))
            continue;
        const versionDir = path.join(browsersPath, entry.name);
        const arm64Dir = path.join(versionDir, "chrome-headless-shell-mac-arm64");
        const x64Dir = path.join(versionDir, "chrome-headless-shell-mac-x64");
        const x64Binary = path.join(x64Dir, "chrome-headless-shell");
        if (await exists(arm64Dir))
            continue;
        if (!(await exists(x64Binary)))
            continue;
        await fs.symlink("chrome-headless-shell-mac-x64", arm64Dir);
        repairedPaths.push(arm64Dir);
    }
    return { repaired: repairedPaths.length > 0, repairedPaths };
}
export async function probePlaywrightScreenshotRuntime({ cwd, env = process.env, outputDir, timeoutMs = 30_000, execFileAsync, platform = process.platform, }) {
    const probePath = path.join(outputDir, "__ias-playwright-probe.png");
    const invocation = buildPlaywrightNpxInvocation([
        "-y",
        "playwright@latest",
        "screenshot",
        "data:text/html,<title>ias-playwright-probe</title>",
        probePath,
        "--viewport-size=1,1",
    ], { platform, env });
    try {
        await execFileAsync(invocation.command, invocation.args, {
            cwd,
            env,
            timeout: timeoutMs,
            windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        });
        return { ok: true };
    }
    catch (error) {
        return {
            ok: false,
            error: summarizePlaywrightRuntimeError(error),
        };
    }
    finally {
        await fs.rm(probePath, { force: true }).catch(() => { });
    }
}
//# sourceMappingURL=playwright-runtime.mjs.map
