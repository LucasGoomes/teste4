import os from "node:os";
import path from "node:path";
export function isGitBashDriveAbsolutePath(value) {
    return /^\/[A-Za-z](?:[\\/]|$)/.test(String(value ?? "").trim());
}
export function gitBashDrivePathToWindowsPath(value) {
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
export function resolveUserPathForHost(value, options = {}) {
    const platform = options.platform ?? process.platform;
    const lib = platform === "win32" ? path.win32 : path;
    const homeDir = options.homeDir ?? os.homedir();
    const raw = String(value ?? "").trim();
    if (!raw)
        return lib.resolve("");
    if (raw === "~")
        return homeDir;
    if (raw.startsWith("~/") || raw.startsWith("~\\")) {
        const parts = raw
            .slice(2)
            .split(/[\\/]+/)
            .filter(Boolean);
        return lib.resolve(homeDir, ...parts);
    }
    if (platform === "win32") {
        const windowsPath = gitBashDrivePathToWindowsPath(raw);
        if (windowsPath)
            return path.win32.resolve(windowsPath);
    }
    return lib.resolve(raw);
}
//# sourceMappingURL=path-compat.mjs.map