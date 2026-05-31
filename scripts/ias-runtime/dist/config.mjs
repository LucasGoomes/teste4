import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { execFileSync } from "node:child_process";
function defaultConfig() {
    return {
        agent: {
            displayName: os.hostname(),
            machineFingerprint: null,
            scope: "global",
        },
        controlPlane: {
            // Convex deployment URL, e.g. https://<deployment>.convex.cloud
            convexDeploymentUrl: "TODO",
            // IAS Hub web app base URL (used for auth-login browser flow), e.g. http://localhost:3000
            hubAppUrl: "http://localhost:3000",
            workspaceSlug: "TODO",
            // Optional: control-plane HTTP token for automation/CI.
            // Use a workspace-scoped service principal token minted in Hub. The broad
            // IAS_CONTROL_PLANE_SERVICE_TOKEN fallback is local/admin-only and must be
            // explicitly enabled on the Hub deployment before it is accepted.
            // Sensitive context-pack and upload download reads still require the
            // per-developer device token from `ias auth login`.
            //
            // For local developer machines, prefer the browser-based device login:
            // `ias auth login`
            // This stores a per-developer token in `~/.ias/auth.json` (reused across projects),
            // so you usually do NOT need to set httpServiceToken here.
            httpServiceToken: null,
        },
        capabilities: {
            executionModes: ["cli", "hybrid"],
            models: ["gpt-5.2", "gpt-5.1"],
            canWrite: true,
            canUseNetwork: true,
            // Runtime compliance facts (used for claim-time policy gating).
            supportedEgressModes: ["open"],
            enforcedAllowlistHash: null,
            supportsRunTests: true,
            openaiAuthMode: "codex_cli_sso_supervised",
        },
        execution: {
            cli: {
                enabled: false,
                model: "gpt-5.2",
                sandbox: "workspace-write",
                dangerouslyBypass: false,
            },
        },
        polling: {
            intervalMs: 1500,
            leaseMs: 10 * 60_000,
        },
        // Optional git policy overrides for this worker machine. These override repo policy and Console settings.
        // (Leave as null/undefined to rely on repo-first policy + heuristics.)
        gitPolicy: null,
        repos: {
            // Map canonical Hub repo IDs to local paths.
            // Use `ias repo link <repoRoot>` or `ias repo repair <repoRoot>` to pin repoId.
            // Note: only linked repoId entries act as an allowlist for claiming jobs from Convex.
            //
            // Each mapping can carry a `capabilityState` override ("discovered" | "attached" | "managed").
            // If omitted, the daemon derives it at runtime from local repo inspection
            // (see ias-shared/capability-states.mts). The control plane may also provide
            // authoritative state that takes precedence over local inspection.
            mappings: [
            // { repoId: "<convex repo _id>", localPath: "/path/to/repo" }
            // { repoId: "repos/<convex repo _id>", localPath: "/path/to/repo" } // also accepted
            // { localPath: "/path/to/repo" } // degraded until `ias repo repair` pins repoId
            // Optional per-repo override (highest priority after job payload):
            // { repoId: "<convex repo _id>", localPath: "/path/to/repo", gitPolicy: { version: 1, baseBranch: "main", branchPrefix: "feature/ias/" } }
            // Optional capability state override:
            // { repoId: "<convex repo _id>", localPath: "/path/to/repo", capabilityState: "managed" }
            ],
        },
    };
}
/**
 * Set restrictive permissions on a file or directory (cross-platform).
 * - Unix: uses chmod with the specified mode
 * - Windows: uses icacls to remove inheritance and grant access only to current user
 */
async function setRestrictivePermissions(p, mode) {
    if (process.platform === "win32") {
        // On Windows, use icacls to set restrictive ACLs
        const username = process.env.USERNAME;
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
export function shouldHardenConfigDir(configPath, options = {}) {
    const platform = options.platform ?? process.platform;
    const pathApi = platform === "win32" ? path.win32 : path;
    const dir = pathApi.resolve(pathApi.dirname(String(configPath)));
    const homeIasDir = pathApi.resolve(pathApi.join(options.homeDir ?? os.homedir(), ".ias"));
    const comparableDir = platform === "win32" ? dir.toLowerCase() : dir;
    const comparableHomeIasDir = platform === "win32" ? homeIasDir.toLowerCase() : homeIasDir;
    return comparableDir === comparableHomeIasDir || comparableDir.startsWith(`${comparableHomeIasDir}${pathApi.sep}`);
}
async function tightenWorkerConfigPermissions(configPath) {
    if (shouldHardenConfigDir(configPath)) {
        await setRestrictivePermissions(path.dirname(configPath), 0o700);
    }
    await setRestrictivePermissions(configPath, 0o600);
}
async function fileExists(filePath) {
    try {
        await fs.access(filePath);
        return true;
    }
    catch {
        return false;
    }
}
export async function initConfig(configPath) {
    const dir = path.dirname(configPath);
    await fs.mkdir(dir, { recursive: true });
    if (await fileExists(configPath)) {
        await tightenWorkerConfigPermissions(configPath);
        return;
    }
    await fs.writeFile(configPath, JSON.stringify(defaultConfig(), null, 2) + "\n", "utf8");
    await tightenWorkerConfigPermissions(configPath);
}
/**
 * In-memory override for controlPlane.workspaceSlug. Set by the CLI when the
 * user passes a positional argument to `ias start` (e.g. `ias start ias-demo`).
 *
 * Why an env var and not a function param:
 * - `loadConfig(configPath)` is called both at startup and again during
 *   hot-reload (`~/.ias/agent.json` mtime changes). The env var makes the
 *   override apply to every reload without threading an option through every
 *   call site.
 * - Because it's `process.env`, spawned worker subprocesses inherit it, so
 *   the CLI can set it once and every child (`run-control-plane`,
 *   `run-cloud-ai`) sees the same effective slug.
 *
 * The override is ephemeral and never written back to the config file.
 *
 * Note: the env var is also read by every `ias <cmd>` invocation (not just
 * `ias start`) because `loadConfig` is shared. To avoid silent behavior
 * changes when the user has `IAS_WORKSPACE_SLUG_OVERRIDE` exported in their
 * shell rc (or inherited from a parent process), we validate the value and
 * emit a one-time warning whenever the override is actually applied.
 */
const WORKSPACE_SLUG_OVERRIDE_ENV = "IAS_WORKSPACE_SLUG_OVERRIDE";
const WORKSPACE_SLUG_REGEX = /^[a-z0-9][a-z0-9-]*$/;
const CONFIG_LOG_SOURCE = "ias-agent-framework/config";
// Module-level flags so the warnings fire at most once per process.
let warnedAboutInvalidOverride = false;
let warnedAboutAppliedOverride = false;
function warnWorkspaceSlugDiagnostic(payload) {
    console.warn({
        ts: new Date().toISOString(),
        level: "warn",
        source: CONFIG_LOG_SOURCE,
        ...payload,
    });
}
export function getWorkspaceSlugOverride() {
    const raw = process.env[WORKSPACE_SLUG_OVERRIDE_ENV];
    if (raw === undefined || raw === null)
        return null;
    // Lowercase-normalize immediately so the override matches the same
    // convention as the `ias start <slug>` positional (auth-store keys and the
    // control-plane resolve endpoint are case-sensitive).
    const normalized = String(raw).trim().toLowerCase();
    if (!normalized)
        return null;
    if (!WORKSPACE_SLUG_REGEX.test(normalized)) {
        if (!warnedAboutInvalidOverride) {
            warnedAboutInvalidOverride = true;
            warnWorkspaceSlugDiagnostic({
                event: "ias_worker.config.workspace_slug_override_rejected",
                envVar: WORKSPACE_SLUG_OVERRIDE_ENV,
                overridePresent: true,
                overrideLength: String(raw).length,
                normalizedLength: normalized.length,
                reason: "invalid_workspace_slug",
            });
        }
        return null;
    }
    return normalized;
}
// Test-only helper: reset the one-time warning flags so individual tests can
// assert the warning behavior independently. Not part of the public surface.
export function __resetWorkspaceSlugOverrideWarnings() {
    warnedAboutInvalidOverride = false;
    warnedAboutAppliedOverride = false;
}
function parseAgentConfig(text, configPath) {
    try {
        return JSON.parse(text);
    }
    catch (err) {
        if (err instanceof SyntaxError) {
            throw new Error(`agent config at ${configPath} is not valid JSON; run \`ias setup\` to regenerate it`);
        }
        throw err;
    }
}
export async function loadConfig(configPath) {
    await tightenWorkerConfigPermissions(configPath);
    const text = await fs.readFile(configPath, "utf8");
    const raw = parseAgentConfig(text, configPath);
    // Normalize legacy worker-shaped configs into the current agent shape so older local installs keep working.
    if (raw && typeof raw === "object" && !raw.agent && raw.worker) {
        raw.agent = raw.worker;
    }
    // Apply the ephemeral workspace-slug override if set. This mutates only the
    // in-memory object; the on-disk config is untouched.
    const override = getWorkspaceSlugOverride();
    if (override && raw && typeof raw === "object") {
        const previousSlug = raw.controlPlane && typeof raw.controlPlane === "object" && typeof raw.controlPlane.workspaceSlug === "string"
            ? raw.controlPlane.workspaceSlug.trim()
            : "";
        if (!raw.controlPlane || typeof raw.controlPlane !== "object") {
            raw.controlPlane = {};
        }
        raw.controlPlane.workspaceSlug = override;
        // Make the override visible in every CLI command that reads config, not
        // just `ias start`. `ias start` continues to emit its own "Runtime bound
        // to workspace ..." line as the primary signal; this warning is the
        // fallback for commands like `ias doctor`, `ias print-config`, etc.
        if (!warnedAboutAppliedOverride) {
            warnedAboutAppliedOverride = true;
            warnWorkspaceSlugDiagnostic({
                event: "ias_worker.config.workspace_slug_override_applied",
                envVar: WORKSPACE_SLUG_OVERRIDE_ENV,
                overridePresent: true,
                overrideLength: override.length,
                configuredSlugPresent: Boolean(previousSlug),
                configuredSlugLength: previousSlug.length,
            });
        }
    }
    return raw;
}
export function printConfig(cfg) {
    process.stdout.write(JSON.stringify(cfg, null, 2) + "\n");
}
//# sourceMappingURL=config.mjs.map
