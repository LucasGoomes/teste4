import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { execFileSync } from "node:child_process";
function normalizeDeploymentUrlKey(value) {
    return String(value ?? "").trim().replace(/\/+$/, "");
}
function authPath() {
    return path.join(os.homedir(), ".ias", "auth.json");
}
/**
 * Set restrictive permissions on a file or directory (cross-platform).
 * - Unix: uses chmod with the specified mode
 * - Windows: uses icacls to remove inheritance and grant access only to current user
 */
async function setRestrictivePermissions(p, mode) {
    if (process.platform === "win32") {
        // On Windows, use icacls to set restrictive ACLs
        const username = String(process.env.USERNAME ?? "").trim();
        if (!username)
            return; // Can't determine user, skip silently
        try {
            // /inheritance:r - Remove all inherited ACEs
            // /grant:r - Replace existing ACEs (remove all, then add specified)
            // USERNAME:(F) - Grant Full control to current user only
            execFileSync("icacls", [p, "/inheritance:r", "/grant:r", `${username}:(F)`], {
                stdio: "ignore",
                windowsHide: true,
            });
        }
        catch {
            // ignore errors (permission issues, path issues, etc.)
        }
    }
    else {
        // On Unix, use chmod
        try {
            await fs.chmod(p, mode);
        }
        catch {
            // ignore (platform/FS may not support)
        }
    }
}
async function tightenAuthStorePermissions(p) {
    await setRestrictivePermissions(path.dirname(p), 0o700);
    await setRestrictivePermissions(p, 0o600);
}
async function fileExists(p) {
    try {
        await fs.access(p);
        return true;
    }
    catch {
        return false;
    }
}
export async function loadAuthStore() {
    const p = authPath();
    if (!(await fileExists(p)))
        return { version: 1, entries: [] };
    await tightenAuthStorePermissions(p);
    const text = await fs.readFile(p, "utf8");
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        return { version: 1, entries: [] };
    }
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    return { version: 1, entries };
}
export async function saveAuthStore(store) {
    const p = authPath();
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, JSON.stringify({ version: 1, entries: store.entries }, null, 2) + "\n", "utf8");
    await tightenAuthStorePermissions(p);
    return p;
}
export async function getAuthEntry({ convexDeploymentUrl, workspaceSlug }) {
    const store = await loadAuthStore();
    const now = Date.now();
    const dep = normalizeDeploymentUrlKey(convexDeploymentUrl);
    const slug = String(workspaceSlug ?? "").trim();
    let best = null;
    let bestCreatedAt = -Infinity;
    for (const e of store.entries) {
        if (!e || typeof e !== "object")
            continue;
        if (normalizeDeploymentUrlKey(e.convexDeploymentUrl) !== dep)
            continue;
        if (String(e.workspaceSlug ?? "").trim() !== slug)
            continue;
        const expiresAt = Number(e.expiresAt ?? NaN);
        if (!Number.isFinite(expiresAt) || expiresAt <= now)
            continue;
        const token = String(e.token ?? "").trim();
        if (!token)
            continue;
        const createdAt = Number(e.createdAt ?? NaN);
        const rank = Number.isFinite(createdAt) ? createdAt : -Infinity;
        if (!best || rank >= bestCreatedAt) {
            best = e;
            bestCreatedAt = rank;
        }
    }
    return best;
}
export async function upsertAuthEntry({ convexDeploymentUrl, workspaceSlug, workspaceId, token, expiresAt, machineName }) {
    const store = await loadAuthStore();
    const dep = normalizeDeploymentUrlKey(convexDeploymentUrl);
    const slug = String(workspaceSlug ?? "").trim();
    if (!dep)
        throw new Error("missing convexDeploymentUrl");
    if (!slug)
        throw new Error("missing workspaceSlug");
    const next = [];
    for (const e of store.entries) {
        if (!e || typeof e !== "object")
            continue;
        if (normalizeDeploymentUrlKey(e.convexDeploymentUrl) === dep && String(e.workspaceSlug ?? "").trim() === slug) {
            continue;
        }
        next.push(e);
    }
    next.push({
        convexDeploymentUrl: dep,
        workspaceSlug: slug,
        workspaceId: workspaceId ? String(workspaceId) : null,
        token: String(token),
        expiresAt: Number(expiresAt),
        machineName: machineName ? String(machineName) : null,
        createdAt: Date.now(),
    });
    const p = await saveAuthStore({ version: 1, entries: next });
    return { path: p };
}
export async function removeAuthEntry({ convexDeploymentUrl, workspaceSlug }) {
    const store = await loadAuthStore();
    const dep = normalizeDeploymentUrlKey(convexDeploymentUrl);
    const slug = String(workspaceSlug ?? "").trim();
    const next = store.entries.filter((e) => {
        if (!e || typeof e !== "object")
            return false;
        if (normalizeDeploymentUrlKey(e.convexDeploymentUrl) !== dep)
            return true;
        if (String(e.workspaceSlug ?? "").trim() !== slug)
            return true;
        return false;
    });
    const p = await saveAuthStore({ version: 1, entries: next });
    return { path: p };
}
export function authStorePath() {
    return authPath();
}
//# sourceMappingURL=auth-store.mjs.map
