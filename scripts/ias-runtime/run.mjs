#!/usr/bin/env node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { initConfig, loadConfig, printConfig } from "./src/config.mjs";
import { acquireRepoLock, releaseRepoLock } from "./src/locks.mjs";
import { completeJob, initJob, loadJob } from "./src/jobs.mjs";
import { inspectRepo } from "./src/repo.mjs";
import { remoteUrlHashFromRemoteUrl } from "./src/remote-url-hash.mjs";
import { authStorePath, getAuthEntry, loadAuthStore, removeAuthEntry, upsertAuthEntry } from "./src/auth-store.mjs";
import {
  DEVICE_AUTH_POLL_INTERVAL_MS,
  DEVICE_AUTH_RATE_LIMIT_BACKOFF_MS,
  isDeviceAuthPollRateLimitError,
} from "./src/device-auth-poll.mjs";
import { fetchJson, HttpTimeoutError } from "./src/http.mjs";
import { createUi, parseCommonCliOptions } from "../ias-shared/dist/cli-ui.mjs";
import { sanitizedGitEnv } from "./dist/git-env.mjs";

const execFileAsync = promisify(execFile);
let UI = null;

const SESSION_COMMANDS = new Set([
  "init",
  "check",
  "status",
  "stop",
  "print-prompt",
  "cp-run-once",
  "cp-run-loop",
  "resume",
  "review-assumptions",
]);

function normalizeDeploymentUrlKey(value) {
  return String(value ?? "").trim().replace(/\/+$/, "");
}

// LUC-616: one-line summary of the resolved control-plane URL and auth mode,
// emitted at startup so misconfiguration is visible immediately without digging
// into `ias print-config`. Prints no secret material — only presence flags.
function summarizeRuntimeEnv(cfg) {
  const cp = cfg?.controlPlane ?? {};
  const deployment = cp.convexDeploymentUrl ? String(cp.convexDeploymentUrl) : "(missing)";
  const slug = cp.workspaceSlug ? String(cp.workspaceSlug) : "(missing)";
  const hasServiceToken = Boolean(cp.httpServiceToken && String(cp.httpServiceToken).trim());
  const authMode = hasServiceToken ? "service-token" : "device-auth";
  return `deployment=${deployment} slug=${slug} auth=${authMode}`;
}

function normalizeEvidencePath(value) {
  return String(value ?? "").trim().replace(/\\/g, "/");
}

function parseChangedPathsFlag(value, emptyValue = undefined) {
  const raw = value ? String(value) : "";
  const paths = raw
    ? raw
        .split(",")
        .map(normalizeEvidencePath)
        .filter(Boolean)
    : [];
  return paths.length > 0 ? paths : emptyValue;
}

async function maybeRunSessionCommand(cmd) {
  if (!SESSION_COMMANDS.has(cmd)) return false;

  const sessionRunUrl = new URL("./session-run.mjs", import.meta.url);
  try {
    await fs.stat(sessionRunUrl);
  } catch {
    return false;
  }

  const mod = await import(sessionRunUrl.href);
  if (typeof mod.main !== "function") {
    throw new Error("local runtime session command dispatcher is missing main()");
  }
  await mod.main();
  return true;
}

async function bestEffortChmod(p, mode) {
  try {
    await fs.chmod(p, mode);
  } catch {
    // ignore (platform/FS may not support)
  }
}

async function setRestrictivePermissions(p, mode) {
  if (process.platform === "win32") {
    const username = String(process.env.USERNAME ?? "").trim();
    if (!username) return;
    try {
      await execFileAsync("icacls", [p, "/inheritance:r", "/grant:r", `${username}:(F)`], { timeout: 10_000, windowsHide: true });
    } catch {
      // ignore errors (permission issues, path issues, etc.)
    }
    return;
  }
  await bestEffortChmod(p, mode);
}

async function tightenWorkerConfigPermissions(configPath) {
  await setRestrictivePermissions(path.dirname(configPath), 0o700);
  await setRestrictivePermissions(configPath, 0o600);
}

function installGracefulShutdown({ label }) {
  let installed = false;
  let exiting = false;
  return () => {
    if (installed) return;
    installed = true;

    const handler = (sig) => {
      if (exiting) return;
      exiting = true;
      process.stdout.write(`\n${label} received ${sig}; stopping...\n`);
      process.exit(0);
    };

    process.on("SIGINT", handler);
    process.on("SIGTERM", handler);
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function tryOpenUrl(url) {
  const u = String(url ?? "").trim();
  if (!u) return false;
  try {
    if (process.platform === "darwin") {
      await execFileAsync("open", [u], { timeout: 10_000 });
      return true;
    }
    if (process.platform === "win32") {
      await execFileAsync("cmd", ["/c", "start", "", u], { timeout: 10_000 });
      return true;
    }
    await execFileAsync("xdg-open", [u], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

function normalizeUrlBase(value) {
  const s = String(value ?? "").trim().replace(/\/+$/, "");
  return s || null;
}

async function postJson(url, body, headers = {}) {
  try {
    const res = await fetchJson({
      url,
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: body ?? {},
      timeoutMs: 15_000,
    });
    if (!res.ok) {
      const msg = res.json?.error ? String(res.json.error) : `HTTP ${res.status}`;
      throw new Error(msg);
    }
    return res.json;
  } catch (e) {
    if (e instanceof HttpTimeoutError) {
      throw new Error("TIMEOUT");
    }
    throw e;
  }
}

function usage() {
  console.log(`Usage:
  node scripts/ias-runtime/run.mjs init-config [--path <file>]
  node scripts/ias-runtime/run.mjs print-config [--path <file>]
  node scripts/ias-runtime/run.mjs inspect-repo <repoRoot>
  node scripts/ias-runtime/run.mjs acquire-lock <repoRoot> [--ttl-ms <ms>] [--owner <name>]
  node scripts/ias-runtime/run.mjs release-lock <repoRoot> --owner <name> [--force true|false]
  node scripts/ias-runtime/run.mjs print-job-prompt --role <role> --prompt "<text>" [--run <YYYYMMDD-slug>] [--repo <path>]
  node scripts/ias-runtime/run.mjs init-job --repo <path> --job-id <id> --role <role> --prompt "<text>" [--run <YYYYMMDD-slug>]
  node scripts/ias-runtime/run.mjs print-job --repo <path> --job-id <id>
  node scripts/ias-runtime/run.mjs complete-job --repo <path> --job-id <id> --commit-sha <sha> [--changed-paths "<comma-separated-paths>"]
  node scripts/ias-runtime/run.mjs run-control-plane [--path <file>] [--once true|false]
  ias auth login [--path <file>] [--app-url <url>] [--open true|false] [--timeout-ms <ms>]
  node scripts/ias-runtime/run.mjs auth-status [--path <file>]
  node scripts/ias-runtime/run.mjs auth-logout [--path <file>] [--revoke true|false]

  # Control plane helper commands:
  # - HTTP-only: requires a token via controlPlane.httpServiceToken or auth-login.
  node scripts/ias-runtime/run.mjs cp-validate [--path <file>]
  node scripts/ias-runtime/run.mjs cp-worker-heartbeat [--path <file>] [--status online|offline|draining]
  node scripts/ias-runtime/run.mjs cp-list-jobs [--path <file>] [--status pending|running|done|failed|blocked|canceled]
  node scripts/ias-runtime/run.mjs cp-enqueue-job --repo-id <id> --kind <kind> --role <role> (--prompt "<text>" | --prompt-file <file>) [--run-id <id>] [--path <file>] [--priority <n>] [--execution-mode cli|hybrid|either] [--model-policy prefer_latest|require_5_2|allow_5_1] [--write-required true|false] [--network-required true|false] [--openai-auth-mode-required codex_cli_sso_supervised|api_key]
  node scripts/ias-runtime/run.mjs cp-claim-next [--path <file>] [--lease-ms <ms>] [--init-local true|false]
  node scripts/ias-runtime/run.mjs cp-heartbeat-job --job-id <id> [--path <file>] [--lease-ms <ms>] [--message "<text>"]
  node scripts/ias-runtime/run.mjs cp-complete-job --job-id <id> --outcome done|failed|blocked|canceled [--path <file>] [--message "<text>"] [--commit-sha <sha>] [--pr-url <url>] [--changed-paths "<comma-separated-paths>"]
  node scripts/ias-runtime/run.mjs cp-openapi-url [--path <file>]
  node scripts/ias-runtime/run.mjs cp-upsert-repo [--path <file>] (--repo <path> | --remote-url-hash <64-hex>) [--label "<text>"] [--status active|archived]
  node scripts/ias-runtime/run.mjs cp-upsert-run --repo-id <id> --run-ref <YYYYMMDD-slug> --status idle|running|blocked|done|failed [--path <file>] [--current-milestone "<M#>"] [--run-state-path "<path>"]
  node scripts/ias-runtime/run.mjs cp-upsert-run-v2 --run-id <id> --status idle|running|blocked|done|failed [--path <file>] [--current-milestone "<M#>"] [--run-state-path "<path>"]
  node scripts/ias-runtime/run.mjs cp-claim-next-cloud-ai-job [--path <file>] [--lease-ms <ms>]
  node scripts/ias-runtime/run.mjs cp-heartbeat-cloud-ai-job --job-id <id> --lease-id <id> [--path <file>] [--extend-ms <ms>] [--message "<text>"]
  node scripts/ias-runtime/run.mjs cp-complete-cloud-ai-job --job-id <id> --lease-id <id> --outcome done|failed|blocked [--path <file>] [--result "<json>"] [--result-file <file>] [--error "<text>"]
  node scripts/ias-runtime/run.mjs cp-build-run-context-pack-v1 --run-id <id> [--path <file>]
  node scripts/ias-runtime/run.mjs cp-resolve-run-context-pack-v1 --run-id <id> [--path <file>] [--full true|false] [--include-cached-extracts true|false] [--fresh true|false] [--max-context-chars <n>]
  node scripts/ias-runtime/run.mjs cp-materialize-run-context-pack-v1 --run-id <id> --repo <repoRoot> [--path <file>] [--out <file>] [--include-cached-extracts true|false] [--fresh true|false] [--max-context-chars <n>]
  node scripts/ias-runtime/run.mjs cp-list-job-events --job-id <id> [--path <file>] [--limit <n>]
  node scripts/ias-runtime/run.mjs cp-add-uncertainty-resolution --uncertainty-id <id> --mode assumed|explicit|decided|invalidated (--value "<text>" | --value-file <file>) [--path <file>] [--commit-sha <sha>] [--confidence low|medium|high] [--created-by-job-id <id>]
  node scripts/ias-runtime/run.mjs cp-invalidate-uncertainty --uncertainty-id <id> (--reason "<text>" | --reason-file <file>) [--path <file>] [--commit-sha <sha>] [--confidence low|medium|high] [--created-by-job-id <id>]

  # Local cloud-AI inference loop (dev tooling; non-destructive)
  node scripts/ias-runtime/run.mjs run-cloud-ai [--path <file>] [--once true|false] [--idle-ms <ms>] [--lease-ms <ms>]
`);
}

// LUC-1623: keep these in sync with src/cli/supervision.ts. Exit code 78 is
// BSD sysexits EX_CONFIG ("configuration error") — the runtime supervisor
// recognizes it as "restarting won't help, run `ias setup`" and short-circuits
// to permanent stop instead of burning the restart budget.
const EXIT_SETUP_REQUIRED = 78;
const SETUP_REQUIRED_PATTERNS = [
  /missing agentId/i,
  /missing agent config/i,
  /agent config .* is not valid JSON/i,
  /legacy worker\.json detected/i,
  /workspace not found for slug/i,
  /missing (controlPlane\.)?workspaceSlug/i,
  /controlPlane\.workspaceSlug not configured/i,
  /missing (controlPlane\.)?convexDeploymentUrl/i,
  /HTTP-only control plane requires auth/i,
  /failed to upsert (worker|agent) heartbeat/i,
];
function isSetupRequiredErrorMessage(text) {
  if (!text) return false;
  return SETUP_REQUIRED_PATTERNS.some((re) => re.test(String(text)));
}

function die(message, exitCode = 1) {
  // LUC-1623: also classify die() paths so direct-exit setup-required messages
  // (e.g. requireHttpControlPlane, missing controlPlane.workspaceSlug /
  // convexDeploymentUrl) propagate EXIT_SETUP_REQUIRED to the supervisor
  // instead of code 1 — otherwise the supervisor restart-loop bypass that
  // this ticket adds does not fire for those misconfigurations.
  if (exitCode === 1 && isSetupRequiredErrorMessage(message)) {
    exitCode = EXIT_SETUP_REQUIRED;
  }
  if (UI?.format === "json") {
    UI.jsonError(String(message ?? "error"), { exitCode });
  } else if (UI) {
    UI.error(String(message ?? "error"));
  } else {
    console.error(`error: ${message}`);
  }
  process.exit(exitCode);
}

function defaultConfigPath() {
  return path.join(os.homedir(), ".ias", "agent.json");
}

function parseArgs(args) {
  const rest = args.slice();
  const cmd = rest.shift() || "";
  const flags = {};
  const positionals = [];

  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) {
      positionals.push(a);
      continue;
    }
    const key = a.slice(2);
    const v = rest[i + 1];
    if (!v || v.startsWith("--")) die(`missing value for --${key}`);
    flags[key.replaceAll("-", "_")] = v;
    i++;
  }

  return { cmd, flags, positionals };
}

function normalizeConvexId(value) {
  const s = String(value ?? "").trim();
  if (!s) return null;
  const m = s.match(/^[a-zA-Z_][a-zA-Z0-9_]*\/(?<id>.+)$/);
  return (m?.groups?.id ? String(m.groups.id) : s).trim();
}

function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function safeFileSegment(value, fallback = "value") {
  const s = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return s || fallback;
}

function formatResolvedRunContextPackMarkdown(pack, { repoRoot, runId }) {
  const run = isRecord(pack?.run) ? pack.run : null;
  const resolve = isRecord(pack?.resolve) ? pack.resolve : null;
  const contexts = Array.isArray(pack?.contexts) ? pack.contexts : [];

  const provenance = {
    generatedAt: Date.now(),
    repoRoot,
    runId,
    runRef: run && typeof run.runRef === "string" ? run.runRef : null,
    fetchedAt: typeof pack?.fetchedAt === "number" ? pack.fetchedAt : null,
    truncated: Boolean(pack?.truncated),
    resolve,
  };

  const lines = [];
  lines.push("# Run Context Pack (Resolved)");
  lines.push("");
  lines.push("```json");
  lines.push(JSON.stringify(provenance, null, 2));
  lines.push("```");
  lines.push("");
  lines.push(`Contexts: ${contexts.length}`);
  lines.push("");

  for (let i = 0; i < contexts.length; i++) {
    const c = contexts[i];
    const title = c && typeof c.title === "string" && c.title.trim() ? c.title.trim() : null;
    const label = title ? title : c && typeof c.type === "string" ? c.type : "context";
    lines.push(`## ${i + 1}. ${label}`);
    lines.push("");
    lines.push(`- contextItemId: \`${c?.contextItemId ?? ""}\``);
    lines.push(`- role: \`${c?.role ?? ""}\``);
    lines.push(`- type: \`${c?.type ?? ""}\``);

    const pointer = isRecord(c?.pointer) ? c.pointer : null;
    if (pointer) {
      lines.push(`- pointer.integrationId: \`${pointer.integrationId ?? ""}\``);
      lines.push(`- pointer.externalId: \`${pointer.externalId ?? ""}\``);
      lines.push(`- pointer.externalUrl: ${pointer.externalUrl ? String(pointer.externalUrl) : ""}`);
    }

    const content = isRecord(c?.content) ? c.content : null;
    if (!content) {
      lines.push("");
      lines.push("> [IAS] No resolved content.");
      lines.push("");
      continue;
    }

    lines.push(`- content.status: \`${content.status ?? ""}\``);
    lines.push(`- content.source: \`${content.source ?? ""}\``);
    if (content.provider) lines.push(`- content.provider: \`${content.provider}\``);
    if (content.error) lines.push(`- content.error: \`${content.error}\``);
    if (content.fetchedAt) lines.push(`- content.fetchedAt: \`${content.fetchedAt}\``);
    if (content.truncated !== undefined) lines.push(`- content.truncated: \`${Boolean(content.truncated)}\``);
    if (content.charCount !== undefined && content.charCount !== null) lines.push(`- content.charCount: \`${content.charCount}\``);
    if (content.contentType) lines.push(`- content.contentType: \`${content.contentType}\``);
    lines.push("");

    if (content.status === "ok" && typeof content.text === "string") {
      lines.push("```text");
      lines.push(content.text);
      lines.push("```");
      lines.push("");
      continue;
    }

    // Redaction / error markers (explicit; no ambiguous empty blocks).
    lines.push(`> [IAS] ${String(content.status ?? "unknown")} ${content.error ? `(${String(content.error)})` : ""}`.trim());
    lines.push("");
  }

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

async function gitOriginUrl(repoRoot) {
  try {
    const res = await execFileAsync("git", ["-C", repoRoot, "config", "--get", "remote.origin.url"], {
      timeout: 5000,
      env: sanitizedGitEnv(),
    });
    const t = String(res.stdout ?? "").trim();
    return t || null;
  } catch {
    return null;
  }
}

function convexSiteBaseUrlFromDeploymentUrl(convexDeploymentUrl) {
  const raw = String(convexDeploymentUrl ?? "").trim().replace(/\/+$/, "");
  if (!raw) return null;
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\b/i.test(raw)) return raw;
  if (raw.includes(".convex.site")) return raw;
  if (raw.includes(".convex.cloud")) return raw.replace(/\.convex\.cloud\b/, ".convex.site");
  return null;
}

async function hasHttpControlPlane(cfg) {
  const token = cfg?.controlPlane?.httpServiceToken ? String(cfg.controlPlane.httpServiceToken).trim() : "";
  if (token && token !== "TODO") return true;
  const dep = String(cfg?.controlPlane?.convexDeploymentUrl ?? "").trim();
  const slug = String(cfg?.controlPlane?.workspaceSlug ?? "").trim();
  if (!dep || dep === "TODO" || !slug || slug === "TODO") return false;
  const entry = await getAuthEntry({ convexDeploymentUrl: dep, workspaceSlug: slug });
  return Boolean(entry?.token);
}

async function requireHttpControlPlane(cfg, configPath) {
  if (await hasHttpControlPlane(cfg)) return;
  die(
    `HTTP-only control plane requires auth. Either:\n` +
      `- Set controlPlane.httpServiceToken in ${configPath}\n` +
      `- Or run: ias auth login (requires controlPlane.convexDeploymentUrl + controlPlane.workspaceSlug)`,
  );
}

function repoRootForJobFromConfig(cfg, job) {
  const repoId = normalizeConvexId(job?.repoId);
  if (!repoId) return null;
  const mappings = Array.isArray(cfg?.repos?.mappings) ? cfg.repos.mappings : [];
  for (const m of mappings) {
    if (!m || typeof m !== "object") continue;
    const mappedId = m.repoId ? normalizeConvexId(m.repoId) : null;
    if (mappedId && mappedId === repoId) return path.resolve(String(m.localPath));
  }
  return null;
}

async function resolveRepoRootFromMappings({ cfg, workspaceId, resolveRepoIdForRemoteUrlHash, repoId }) {
  const targetRepoId = normalizeConvexId(repoId);
  if (!targetRepoId) return null;

  const mappings = Array.isArray(cfg?.repos?.mappings) ? cfg.repos.mappings : [];
  for (const m of mappings) {
    if (!m || typeof m !== "object") continue;
    const localPath = m.localPath ? path.resolve(String(m.localPath)) : null;
    if (!localPath) continue;

    const mappedId = m.repoId ? normalizeConvexId(m.repoId) : null;
    if (mappedId && mappedId === targetRepoId) return localPath;

    if (!resolveRepoIdForRemoteUrlHash) continue;
    const origin = await gitOriginUrl(localPath);
    if (!origin) continue;
    const remoteUrlHash = remoteUrlHashFromRemoteUrl(origin);
    try {
      const resolvedRepoId = await resolveRepoIdForRemoteUrlHash({ workspaceId, remoteUrlHash });
      if (resolvedRepoId && normalizeConvexId(resolvedRepoId) === targetRepoId) return localPath;
    } catch {
      // Ignore mapping resolution errors; a direct repoId mapping may still exist.
    }
  }

  return null;
}

async function main() {
  const rawArgs = process.argv.slice(2);
  UI = createUi({
    argv: rawArgs,
    env: process.env,
    stdinIsTTY: Boolean(process.stdin.isTTY),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
  });
  const { argv } = parseCommonCliOptions(rawArgs, process.env);
  if (await maybeRunSessionCommand(argv[0] || "")) return;

  const { cmd, flags, positionals } = parseArgs(argv);
  const cfgPath = flags.path ? String(flags.path) : defaultConfigPath();

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    usage();
    return;
  }

  if (cmd === "init-config") {
    await initConfig(cfgPath);
    console.log(`OK: wrote ${cfgPath}`);
    return;
  }

  if (cmd === "print-config") {
    const cfg = await loadConfig(cfgPath);
    printConfig(cfg);
    return;
  }

  if (cmd === "auth-status") {
    const cfg = await loadConfig(cfgPath);
    const dep = String(cfg?.controlPlane?.convexDeploymentUrl ?? "").trim();
    const store = await loadAuthStore();
    const slug = String(cfg?.controlPlane?.workspaceSlug ?? "").trim();
    const wantsSlug = Boolean(slug && slug !== "TODO");
    const entry = wantsSlug ? await getAuthEntry({ convexDeploymentUrl: dep, workspaceSlug: slug }) : null;

    const inferred =
      !wantsSlug && dep
        ? store.entries
            .filter((e) => e && typeof e === "object")
            .filter((e) => normalizeDeploymentUrlKey(e.convexDeploymentUrl) === normalizeDeploymentUrlKey(dep))
            .filter((e) => String(e.token ?? "").trim())
            .filter((e) => {
              const expiresAt = Number(e.expiresAt ?? NaN);
              return !Number.isFinite(expiresAt) || expiresAt > Date.now();
            })
            .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0))[0] ?? null
        : null;

    const currentEntry = entry ?? inferred;
    console.log(
      JSON.stringify(
        {
          ok: true,
          authStorePath: authStorePath(),
          current: currentEntry
            ? {
                convexDeploymentUrl: dep,
                workspaceSlug: String(currentEntry.workspaceSlug ?? slug).trim() || null,
                workspaceId: currentEntry.workspaceId ?? null,
                expiresAt: currentEntry.expiresAt ?? null,
                machineName: currentEntry.machineName ?? null,
              }
            : null,
          config: {
            convexDeploymentUrl: dep || null,
            workspaceSlug: wantsSlug ? slug : null,
            inferredWorkspaceSlug: !wantsSlug && inferred ? String(inferred.workspaceSlug ?? "").trim() || null : null,
          },
          entries: Array.isArray(store.entries) ? store.entries.length : 0,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "auth-login") {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      die("auth-login requires a TTY (run on a developer machine)", 2);
    }
    const cfg = await loadConfig(cfgPath);
    const dep = String(cfg?.controlPlane?.convexDeploymentUrl ?? "").trim();
    if (!dep || dep === "TODO") die("missing controlPlane.convexDeploymentUrl");

    const slugRaw = String(cfg?.controlPlane?.workspaceSlug ?? "").trim();
    const workspaceSlug = slugRaw && slugRaw !== "TODO" ? slugRaw : null;

    const site = convexSiteBaseUrlFromDeploymentUrl(dep);
    if (!site) die("unable to derive Convex site URL from controlPlane.convexDeploymentUrl");

    const machineName = String(cfg?.agent?.displayName ?? cfg?.worker?.displayName ?? os.hostname());
    const startUrl = `${site}/control-plane/v1/auth/device/start`;
    const startBody = workspaceSlug ? { workspaceSlug, machineName } : { machineName };
    const start = await postJson(startUrl, startBody);
    const deviceId = String(start?.deviceId ?? "").trim();
    const deviceSecret = String(start?.deviceSecret ?? "").trim();
    const sessionExpiresAt = Number(start?.expiresAt ?? NaN);
    const workspaceId = start?.workspaceId ? String(start.workspaceId) : null;
    if (!deviceId || !deviceSecret) die("failed to create device auth session");

    const appUrl =
      normalizeUrlBase(flags.app_url) ??
      normalizeUrlBase(cfg?.controlPlane?.hubAppUrl) ??
      normalizeUrlBase(cfg?.controlPlane?.consoleAppUrl) ?? // legacy alias
      normalizeUrlBase(process.env.IAS_HUB_APP_URL) ??
      normalizeUrlBase(process.env.IAS_CONSOLE_APP_URL) ?? // legacy alias
      "http://localhost:3000";

    const verifyUrl = `${appUrl}/auth/device?deviceId=${encodeURIComponent(deviceId)}#deviceSecret=${encodeURIComponent(deviceSecret)}`;
    const shouldOpen = flags.open ? String(flags.open) !== "false" : true;
    if (shouldOpen) {
      const opened = await tryOpenUrl(verifyUrl);
      if (!opened) {
        console.log(`Open this URL to approve the worker:\n${verifyUrl}\n`);
      }
    } else {
      console.log(`Approve this worker in your browser:\n${verifyUrl}\n`);
    }

    const timeoutMsRaw = flags.timeout_ms ? Number(flags.timeout_ms) : undefined;
    const timeoutMs = Number.isFinite(timeoutMsRaw) ? timeoutMsRaw : 5 * 60_000;
    const deadline = Date.now() + Math.max(10_000, Math.min(timeoutMs, 30 * 60_000));

    const pollUrl = `${site}/control-plane/v1/auth/device/poll`;
    while (Date.now() < deadline) {
      let out;
      try {
        out = await postJson(pollUrl, { deviceId, deviceSecret });
      } catch (error) {
        if (isDeviceAuthPollRateLimitError(error)) {
          await sleep(DEVICE_AUTH_RATE_LIMIT_BACKOFF_MS);
          continue;
        }
        throw error;
      }
      const status = String(out?.status ?? "");
      if (status === "consumed" && out?.token) {
        const token = String(out.token);
        const tokenExpiresAt = Number(out?.tokenExpiresAt ?? NaN);
        const effectiveTokenExpiresAt = Number.isFinite(tokenExpiresAt) ? tokenExpiresAt : Date.now() + 30 * 24 * 60 * 60_000;
        const resolvedWorkspaceSlug = String(out?.workspaceSlug ?? workspaceSlug ?? "").trim();
        if (!resolvedWorkspaceSlug) die("device login succeeded but did not return workspaceSlug");
        await upsertAuthEntry({
          convexDeploymentUrl: dep,
          workspaceSlug: resolvedWorkspaceSlug,
          workspaceId: workspaceId ?? out?.workspaceId ?? null,
          token,
          expiresAt: effectiveTokenExpiresAt,
          machineName,
        });

        const overrideActive = Boolean(String(process.env.IAS_WORKSPACE_SLUG_OVERRIDE ?? "").trim());
        let updatedConfig = false;
        cfg.controlPlane = cfg.controlPlane ?? {};
        const prev = String(cfg.controlPlane.workspaceSlug ?? "").trim();
        if (overrideActive) {
          // Ephemeral override active: loadConfig() already mutated the
          // in-memory `cfg.controlPlane.workspaceSlug` to the override value,
          // so the on-disk comparison/write path above would either silently
          // leave the file wrong or leak the override to disk. Skip the
          // write entirely. The token is still stored under the resolved
          // (override) slug via `upsertAuthEntry` above, so subsequent
          // `ias start <slug>` commands continue to work.
          console.log(
            `[ias] Override active — not updating ${cfgPath}; token stored under workspaceSlug=${resolvedWorkspaceSlug}`,
          );
        } else if (!prev || prev === "TODO" || prev !== resolvedWorkspaceSlug) {
          cfg.controlPlane.workspaceSlug = resolvedWorkspaceSlug;
          await fs.writeFile(cfgPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
          await tightenWorkerConfigPermissions(cfgPath);
          updatedConfig = true;
        }

        // LUC-413 AC #3: workspace mismatch warning.
        // When the authenticated workspace differs from what was previously
        // configured, warn the user that a running `ias start` won't pick up
        // the change without a restart.
        if (!overrideActive && updatedConfig && prev && prev !== "TODO" && prev !== resolvedWorkspaceSlug) {
          console.warn(
            `\n[ias] Warning: workspace changed from '${prev}' to '${resolvedWorkspaceSlug}'.` +
            `\n[ias]   Config updated. If \`ias start\` is running, restart it to pick up the change:` +
            `\n[ias]     ias start ${resolvedWorkspaceSlug}\n`,
          );
        }

        // Always print which workspace was authenticated so the user has
        // visibility, especially when the configured slug was implicitly used.
        if (!overrideActive && !updatedConfig && resolvedWorkspaceSlug) {
          console.log(`[ias] Authenticated for workspace: ${resolvedWorkspaceSlug}`);
          console.log(`[ias] Tip: to authenticate for a different workspace, run: ias auth login <workspace-slug>`);
        }

        console.log(
          JSON.stringify(
            {
              ok: true,
              workspaceSlug: resolvedWorkspaceSlug,
              expiresAt: effectiveTokenExpiresAt,
              updatedConfig,
              configPath: cfgPath,
              authStorePath: authStorePath(),
            },
            null,
            2,
          ),
        );
        return;
      }
      if (status === "expired") {
        die("device session expired; re-run auth-login");
      }
      if (Number.isFinite(sessionExpiresAt) && Date.now() > sessionExpiresAt) {
        die("device session expired; re-run auth-login");
      }
      await sleep(DEVICE_AUTH_POLL_INTERVAL_MS);
    }

    die("timed out waiting for approval");
  }

  if (cmd === "auth-logout") {
    const cfg = await loadConfig(cfgPath);
    const dep = String(cfg?.controlPlane?.convexDeploymentUrl ?? "").trim();
    const slug = String(cfg?.controlPlane?.workspaceSlug ?? "").trim();
    const wantsSlug = Boolean(slug && slug !== "TODO");
    const store = await loadAuthStore();
    const inferred =
      !wantsSlug && dep
        ? store.entries
            .filter((e) => e && typeof e === "object")
            .filter((e) => normalizeDeploymentUrlKey(e.convexDeploymentUrl) === normalizeDeploymentUrlKey(dep))
            .filter((e) => String(e.token ?? "").trim())
            .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0))[0] ?? null
        : null;
    const effectiveSlug = wantsSlug ? slug : String(inferred?.workspaceSlug ?? "").trim();
    if (!effectiveSlug) die("missing controlPlane.workspaceSlug (or no stored login for this deployment)");

    const entry = await getAuthEntry({ convexDeploymentUrl: dep, workspaceSlug: effectiveSlug });
    const revoke = flags.revoke ? String(flags.revoke) !== "false" : true;

    if (revoke && entry?.token) {
      const site = convexSiteBaseUrlFromDeploymentUrl(dep);
      if (site) {
        try {
          await postJson(`${site}/control-plane/v1/auth/token/revoke`, {}, { authorization: `Bearer ${String(entry.token)}` });
        } catch {
          // ignore; local delete still proceeds
        }
      }
    }

    await removeAuthEntry({ convexDeploymentUrl: dep, workspaceSlug: effectiveSlug });
    console.log(JSON.stringify({ ok: true, authStorePath: authStorePath(), revoked: Boolean(revoke) }, null, 2));
    return;
  }

  if (cmd === "inspect-repo") {
    const repoRoot = positionals[0];
    if (!repoRoot) die("missing <repoRoot>");
    await inspectRepo(path.resolve(repoRoot));
    return;
  }

  if (cmd === "acquire-lock") {
    const repoRoot = positionals[0];
    if (!repoRoot) die("missing <repoRoot>");
    const ttlMs = flags.ttl_ms ? Number(flags.ttl_ms) : undefined;
    const res = await acquireRepoLock(path.resolve(repoRoot), { ttlMs, owner: flags.owner });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 2);
  }

  if (cmd === "release-lock") {
    const repoRoot = positionals[0];
    if (!repoRoot) die("missing <repoRoot>");
    const owner = flags.owner ? String(flags.owner) : null;
    const force = flags.force ? String(flags.force) === "true" : false;
    if (!owner && !force) die("missing --owner <name> (or pass --force true)");

    let res = await releaseRepoLock(path.resolve(repoRoot), owner ? { owner } : {});
    if (owner && force && !res.ok) {
      res = await releaseRepoLock(path.resolve(repoRoot), {});
    }

    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 2);
  }

  if (cmd === "print-job-prompt") {
    const role = flags.role ? String(flags.role) : null;
    const prompt = flags.prompt ? String(flags.prompt) : null;
    if (!role) die("missing --role <role>");
    if (!prompt) die('missing --prompt "<text>"');

    const repoRoot = flags.repo ? path.resolve(String(flags.repo)) : process.cwd();
    const runRef = flags.run ? String(flags.run) : null;
    const roleSkill = roleToSkill(role);

    const out = [
      `${roleSkill}`,
      "",
      `You are operating in repo root: ${repoRoot}`,
      runRef ? `Run reference: ${runRef}` : null,
      "",
      "Constraints:",
      "- Keep canonical state in-repo under `docs/ias/**`.",
      "- Keep IP/framework files uncommitted in client-safe mode.",
      "- Use GPT-5.2 and interactive CLI+Skills (no background runner) for this job.",
      "",
      "Task:",
      prompt,
      "",
      "When done:",
      "- Update relevant `docs/ias/**` artifacts (run-state, decisions/gaps) if applicable.",
      "- Provide the commit SHA(s) that contain the changes.",
    ]
      .filter(Boolean)
      .join("\n");

    console.log(out);
    console.log("");
    console.log("# Run interactively:");
    console.log(`cd ${shellEscape(repoRoot)}`);
    console.log("codex -m gpt-5.2");
    return;
  }

  if (cmd === "init-job") {
    const repoRoot = flags.repo ? path.resolve(String(flags.repo)) : null;
    const jobId = flags.job_id ? String(flags.job_id) : null;
    const role = flags.role ? String(flags.role) : null;
    const prompt = flags.prompt ? String(flags.prompt) : null;
    const runRef = flags.run ? String(flags.run) : null;
    if (!repoRoot) die("missing --repo <path>");
    if (!jobId) die("missing --job-id <id>");
    if (!role) die("missing --role <role>");
    if (!prompt) die('missing --prompt "<text>"');
    const res = await initJob(repoRoot, { jobId, role, prompt, runRef });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "print-job") {
    const repoRoot = flags.repo ? path.resolve(String(flags.repo)) : null;
    const jobId = flags.job_id ? String(flags.job_id) : null;
    if (!repoRoot) die("missing --repo <path>");
    if (!jobId) die("missing --job-id <id>");
    const res = await loadJob(repoRoot, jobId);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "complete-job") {
    const repoRoot = flags.repo ? path.resolve(String(flags.repo)) : null;
    const jobId = flags.job_id ? String(flags.job_id) : null;
    const commitSha = flags.commit_sha ? String(flags.commit_sha) : null;
    const changedPaths = parseChangedPathsFlag(flags.changed_paths, []);
    if (!repoRoot) die("missing --repo <path>");
    if (!jobId) die("missing --job-id <id>");
    if (!commitSha) die("missing --commit-sha <sha>");
    const res = await completeJob(repoRoot, jobId, { commitSha, changedPaths });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "run-control-plane") {
    const once = flags.once ? String(flags.once) === "true" : false;
    const cfg = await loadConfig(cfgPath);
    // LUC-616: log resolved runtime config before any auth/validation failure so
    // misconfig is visible even when requireHttpControlPlane aborts.
    console.log(`[runtime] starting control-plane loop (http mode)${once ? " (once)" : ""}...`);
    console.log(`[runtime] config: ${cfgPath}`);
    console.log(`[runtime] runtime: ${summarizeRuntimeEnv(cfg)}`);
    await requireHttpControlPlane(cfg, cfgPath);

    // runControlPlaneWorkerHttp installs startup signal handlers before opening
    // the control-plane session so it can publish offline after an early stop.
    const mod = await import("./src/control-plane-worker-http.mjs");
    await mod.runControlPlaneWorkerHttp({ configPath: cfgPath, once });
    return;
  }

  if (cmd === "run-cloud-ai") {
    const once = flags.once ? String(flags.once) === "true" : false;
    const idleMs = (() => {
      if (flags.idle_ms === undefined) return undefined;
      const parsed = Number(flags.idle_ms);
      if (!Number.isFinite(parsed)) die("invalid --idle-ms <ms>");
      return parsed;
    })();
    const leaseMs = (() => {
      if (flags.lease_ms === undefined) return undefined;
      const parsed = Number(flags.lease_ms);
      if (!Number.isFinite(parsed)) die("invalid --lease-ms <ms>");
      return parsed;
    })();

    const cfg = await loadConfig(cfgPath);
    // LUC-616: log resolved runtime config before any auth/validation failure so
    // misconfig is visible even when requireHttpControlPlane aborts.
    console.log(`[cloud-ai] starting local cloud-ai loop (http mode)${once ? " (once)" : ""}...`);
    console.log(`[cloud-ai] config: ${cfgPath}`);
    console.log(`[cloud-ai] runtime: ${summarizeRuntimeEnv(cfg)}`);
    await requireHttpControlPlane(cfg, cfgPath);

    installGracefulShutdown({ label: "[cloud-ai]" })();
    const mod = await import("./src/cloud-ai-worker-loop.mjs");
    await mod.runCloudAiWorkerLoop({ configPath: cfgPath, once, idleMs, leaseMs });
    return;
  }

  if (cmd === "cp-validate") {
    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.validateControlPlaneSessionHttp({ configPath: cfgPath });
    console.log(JSON.stringify({ ok: true, mode: "http", workspaceSlug: res.workspaceSlug, workspaceId: res.workspaceId }, null, 2));
    return;
  }

  if (cmd === "cp-worker-heartbeat") {
    const status = flags.status ? String(flags.status) : "online";
    if (!["online", "offline", "draining"].includes(status)) {
      die("invalid --status <online|offline|draining>");
    }
    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status });
    console.log(JSON.stringify({ ok: true, mode: "http", workspaceId: res.workspaceId, workerId: res.workerId }, null, 2));
    return;
  }

  if (cmd === "cp-list-jobs") {
    const status = flags.status ? String(flags.status) : undefined;
    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });
    const out = await res.cp.listJobs({ workspaceId: res.workspaceId, status });
    console.log(JSON.stringify({ ok: true, mode: "http", jobs: out?.jobs ?? [] }, null, 2));
    return;
  }

  if (cmd === "cp-enqueue-job") {
    const repoId = flags.repo_id ? normalizeConvexId(flags.repo_id) : null;
    const runId = flags.run_id ? normalizeConvexId(flags.run_id) : undefined;
    const kind = flags.kind ? String(flags.kind) : null;
    const role = flags.role ? String(flags.role) : null;
    const promptInline = flags.prompt ? String(flags.prompt) : null;
    const promptFile = flags.prompt_file ? String(flags.prompt_file) : null;

    const priorityRaw = flags.priority ? Number(flags.priority) : 50;
    const priority = Number.isFinite(priorityRaw) ? priorityRaw : die("invalid --priority <n>");

    const executionMode = flags.execution_mode ? String(flags.execution_mode) : "cli";
    const modelPolicy = flags.model_policy ? String(flags.model_policy) : "require_5_2";
    const writeRequired = flags.write_required ? String(flags.write_required) === "true" : true;
    const networkRequired = flags.network_required ? String(flags.network_required) === "true" : false;
    const openaiAuthModeRequired = flags.openai_auth_mode_required ? String(flags.openai_auth_mode_required) : undefined;

    if (!repoId) die("missing --repo-id <id>");
    if (!kind) die("missing --kind <kind>");
    if (!role) die("missing --role <role>");
    if (!promptInline && !promptFile) die('missing --prompt "<text>" or --prompt-file <file>');
    if (promptInline && promptFile) die("choose exactly one: --prompt or --prompt-file");

    const prompt = promptFile ? String(await fs.readFile(path.resolve(promptFile), "utf8")) : String(promptInline);

    const requirements = {
      executionMode,
      modelPolicy,
      writeRequired,
      networkRequired,
      ...(openaiAuthModeRequired ? { openaiAuthModeRequired } : {}),
    };

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });
    const out = await res.cp.enqueueJob({
      workspaceId: res.workspaceId,
      repoId,
      runId,
      kind,
      role,
      prompt,
      requirements,
      priority,
    });
    const jobId = normalizeConvexId(out?.jobId) ?? out?.jobId ?? null;
    console.log(JSON.stringify({ ok: true, mode: "http", jobId }, null, 2));
    return;
  }

  if (cmd === "cp-openapi-url") {
    const cfg = await loadConfig(cfgPath);
    const site = convexSiteBaseUrlFromDeploymentUrl(cfg?.controlPlane?.convexDeploymentUrl);
    if (!site) die("unable to derive Convex site URL; set controlPlane.convexDeploymentUrl to https://<deployment>.convex.cloud");
    console.log(
      JSON.stringify(
        {
          ok: true,
          convexSiteBaseUrl: site,
          healthUrl: `${site}/control-plane/health`,
          openapiUrl: `${site}/control-plane/openapi.json`,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "cp-upsert-repo") {
    const localRepo = flags.repo ? path.resolve(String(flags.repo)) : null;
    const remoteUrlHashArg = flags.remote_url_hash ? String(flags.remote_url_hash).trim().toLowerCase() : null;
    const status = flags.status ? String(flags.status) : "active";
    const label = flags.label ? String(flags.label) : null;

    if (!localRepo && !remoteUrlHashArg) die("missing one of: --repo <path> | --remote-url-hash <64-hex>");
    if (!["active", "archived"].includes(status)) die("invalid --status <active|archived>");

    const remoteUrlHash = await (async () => {
      if (remoteUrlHashArg) return remoteUrlHashArg;
      const origin = await gitOriginUrl(localRepo);
      if (!origin) return null;
      return remoteUrlHashFromRemoteUrl(origin);
    })();

    if (!remoteUrlHash) die("unable to compute remoteUrlHash (missing git remote.origin.url?)");

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });
    const repoId = await res.cp.upsertRepo({ workspaceId: res.workspaceId, remoteUrlHash, label, status });
      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: "http",
            workspaceId: res.workspaceId,
            repoId,
            remoteUrlHash,
            suggestedMapping: localRepo ? { repoId, localPath: localRepo } : null,
          },
          null,
          2,
        ),
      );
      return;
  }

  if (cmd === "cp-upsert-run") {
    const repoId = flags.repo_id ? normalizeConvexId(flags.repo_id) : null;
    const runRef = flags.run_ref ? String(flags.run_ref) : null;
    const status = flags.status ? String(flags.status) : null;
    const currentMilestone = flags.current_milestone ? String(flags.current_milestone) : undefined;
    const runStatePath = flags.run_state_path ? String(flags.run_state_path) : undefined;

    if (!repoId) die("missing --repo-id <id>");
    if (!runRef) die("missing --run-ref <YYYYMMDD-slug>");
    if (!status) die("missing --status <idle|running|blocked|done|failed>");
    if (!["idle", "running", "blocked", "done", "failed"].includes(status)) die("invalid --status <idle|running|blocked|done|failed>");

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });
    const out = await res.cp.upsertRun({
        workspaceId: res.workspaceId,
        repoId,
        runRef,
        status,
        currentMilestone,
        runStatePath,
      });
    const runId = normalizeConvexId(out?.runId) ?? out?.runId ?? null;
    console.log(JSON.stringify({ ok: true, mode: "http", runId }, null, 2));
    return;
  }

  if (cmd === "cp-upsert-run-v2") {
    const runId = flags.run_id ? normalizeConvexId(flags.run_id) : null;
    const status = flags.status ? String(flags.status) : null;
    const currentMilestone = flags.current_milestone ? String(flags.current_milestone) : undefined;
    const runStatePath = flags.run_state_path ? String(flags.run_state_path) : undefined;

    if (!runId) die("missing --run-id <id>");
    if (!status) die("missing --status <idle|running|blocked|done|failed>");
    if (!["idle", "running", "blocked", "done", "failed"].includes(status)) die("invalid --status <idle|running|blocked|done|failed>");

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });
    const out = await res.cp.upsertRunV2({
      workspaceId: res.workspaceId,
      runId,
      status,
      currentMilestone,
      runStatePath,
    });
    const updatedRunId = normalizeConvexId(out?.runId) ?? out?.runId ?? null;
    console.log(JSON.stringify({ ok: true, mode: "http", runId: updatedRunId }, null, 2));
    return;
  }

  if (cmd === "cp-list-job-events") {
    const jobId = flags.job_id ? normalizeConvexId(flags.job_id) : null;
    const limitRaw = flags.limit ? Number(flags.limit) : undefined;
    const limit = limitRaw === undefined ? undefined : Number.isFinite(limitRaw) ? limitRaw : die("invalid --limit <n>");
    if (!jobId) die("missing --job-id <id>");

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });
    const out = await res.cp.listJobEventsForJob({ workspaceId: res.workspaceId, jobId, limit });
    console.log(JSON.stringify({ ok: true, mode: "http", events: out?.events ?? [] }, null, 2));
    return;
  }

  if (cmd === "cp-add-uncertainty-resolution") {
    const uncertaintyId = flags.uncertainty_id ? normalizeConvexId(flags.uncertainty_id) : null;
    const mode = flags.mode ? String(flags.mode) : null;
    const valueInline = flags.value ? String(flags.value) : null;
    const valueFile = flags.value_file ? String(flags.value_file) : null;
    const commitSha = flags.commit_sha ? String(flags.commit_sha) : undefined;
    const confidence = flags.confidence ? String(flags.confidence) : undefined;
    const createdByJobId = flags.created_by_job_id ? normalizeConvexId(flags.created_by_job_id) : undefined;

    if (!uncertaintyId) die("missing --uncertainty-id <id>");
    if (!mode) die("missing --mode <assumed|explicit|decided|invalidated>");
    if (!["assumed", "explicit", "decided", "invalidated"].includes(mode)) die("invalid --mode <assumed|explicit|decided|invalidated>");
    if (!valueInline && !valueFile) die('missing --value "<text>" or --value-file <file>');
    if (valueInline && valueFile) die("choose exactly one: --value or --value-file");
    if (confidence && !["low", "medium", "high"].includes(confidence)) die("invalid --confidence <low|medium|high>");
    if (flags.created_by_job_id && !createdByJobId) die("invalid --created-by-job-id <id>");

    const value = valueFile ? String(await fs.readFile(path.resolve(valueFile), "utf8")) : String(valueInline);
    if (!String(value).trim()) die("value must be non-empty");

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });

    const out = await res.cp.addUncertaintyResolution({
      workspaceId: res.workspaceId,
      uncertaintyId,
      mode,
      value,
      ...(commitSha !== undefined ? { commitSha } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(createdByJobId !== undefined ? { createdByJobId } : {}),
    });

    const resolutionId = normalizeConvexId(out?.resolutionId) ?? out?.resolutionId ?? null;
    console.log(JSON.stringify({ ok: true, mode: "http", resolutionId }, null, 2));
    return;
  }

  if (cmd === "cp-invalidate-uncertainty") {
    const uncertaintyId = flags.uncertainty_id ? normalizeConvexId(flags.uncertainty_id) : null;
    const reasonInline = flags.reason ? String(flags.reason) : null;
    const reasonFile = flags.reason_file ? String(flags.reason_file) : null;
    const commitSha = flags.commit_sha ? String(flags.commit_sha) : undefined;
    const confidence = flags.confidence ? String(flags.confidence) : undefined;
    const createdByJobId = flags.created_by_job_id ? normalizeConvexId(flags.created_by_job_id) : undefined;

    if (!uncertaintyId) die("missing --uncertainty-id <id>");
    if (!reasonInline && !reasonFile) die('missing --reason "<text>" or --reason-file <file>');
    if (reasonInline && reasonFile) die("choose exactly one: --reason or --reason-file");
    if (confidence && !["low", "medium", "high"].includes(confidence)) die("invalid --confidence <low|medium|high>");
    if (flags.created_by_job_id && !createdByJobId) die("invalid --created-by-job-id <id>");

    const value = reasonFile ? String(await fs.readFile(path.resolve(reasonFile), "utf8")) : String(reasonInline);
    if (!String(value).trim()) die("reason must be non-empty");

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });

    const out = await res.cp.addUncertaintyResolution({
      workspaceId: res.workspaceId,
      uncertaintyId,
      mode: "invalidated",
      value,
      ...(commitSha !== undefined ? { commitSha } : {}),
      ...(confidence !== undefined ? { confidence } : {}),
      ...(createdByJobId !== undefined ? { createdByJobId } : {}),
    });

    const resolutionId = normalizeConvexId(out?.resolutionId) ?? out?.resolutionId ?? null;
    console.log(JSON.stringify({ ok: true, mode: "http", resolutionId }, null, 2));
    return;
  }

  if (cmd === "cp-claim-next") {
    const leaseMsRaw = flags.lease_ms ? Number(flags.lease_ms) : undefined;
    const leaseMs = leaseMsRaw === undefined ? undefined : Number.isFinite(leaseMsRaw) ? leaseMsRaw : die("invalid --lease-ms <ms>");
    const initLocal = flags.init_local ? String(flags.init_local) !== "false" : true;

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });

      const claim = await res.cp.claimNextJob({ workspaceId: res.workspaceId, workerId: res.workerId, leaseMs });
      if (!claim?.jobId || !claim?.job) {
        console.log(JSON.stringify({ ok: true, mode: "http", claimed: false, jobId: null, job: null }, null, 2));
        return;
      }

      const job = claim.job;
      const repoRoot = await resolveRepoRootFromMappings({
        cfg: res.cfg,
        workspaceId: res.workspaceId,
        repoId: job.repoId,
        resolveRepoIdForRemoteUrlHash: async ({ workspaceId, remoteUrlHash }) => {
          const out = await res.cp.resolveRepoByRemoteUrlHash({ workspaceId, remoteUrlHash });
          return normalizeConvexId(out?.repoId ?? out?.repo?._id ?? null);
        },
      });
      const runRef = job.runRef ? String(job.runRef) : null;
      const promptForCli = formatJobPrompt({ role: String(job.role), prompt: String(job.prompt), repoRoot, runRef });

      let local = null;
      if (initLocal && repoRoot) {
        local = await initJob(repoRoot, { jobId: String(claim.jobId), role: String(job.role), prompt: String(job.prompt), runRef });
      }

      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: "http",
            claimed: true,
            workspaceId: res.workspaceId,
            workerId: res.workerId,
            jobId: claim.jobId,
            job,
            repoRoot,
            localJobPath: local?.path ?? null,
            promptForCli,
          },
          null,
          2,
        ),
      );
      return;
  }

  if (cmd === "cp-claim-next-cloud-ai-job") {
    const leaseMsRaw = flags.lease_ms ? Number(flags.lease_ms) : undefined;
    const leaseMs = leaseMsRaw === undefined ? undefined : Number.isFinite(leaseMsRaw) ? leaseMsRaw : die("invalid --lease-ms <ms>");

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });

    const out = await res.cp.claimNextCloudAiJob({ workspaceId: res.workspaceId, leaseMs, executor: "local" });
    const leased = out?.leased ?? null;
    const job = out?.job ?? null;
    const claimed = Boolean(leased && job);
    console.log(JSON.stringify({ ok: true, mode: "http", claimed, leased, job }, null, 2));
    return;
  }

  if (cmd === "cp-heartbeat-cloud-ai-job") {
    const jobId = flags.job_id ? normalizeConvexId(flags.job_id) : null;
    const leaseId = flags.lease_id ? String(flags.lease_id) : null;
    const extendMsRaw = flags.extend_ms ? Number(flags.extend_ms) : undefined;
    const extendMs = extendMsRaw === undefined ? undefined : Number.isFinite(extendMsRaw) ? extendMsRaw : die("invalid --extend-ms <ms>");
    const message = flags.message ? String(flags.message) : undefined;
    if (!jobId) die("missing --job-id <id>");
    if (!leaseId) die("missing --lease-id <id>");

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });
    const out = await res.cp.heartbeatCloudAiJob({ workspaceId: res.workspaceId, jobId, leaseId, extendMs, message });
    console.log(JSON.stringify({ ok: true, mode: "http", result: out?.result ?? out }, null, 2));
    return;
  }

  if (cmd === "cp-complete-cloud-ai-job") {
    const jobId = flags.job_id ? normalizeConvexId(flags.job_id) : null;
    const leaseId = flags.lease_id ? String(flags.lease_id) : null;
    const outcome = flags.outcome ? String(flags.outcome) : null;
    const resultInline = flags.result ? String(flags.result) : null;
    const resultFile = flags.result_file ? String(flags.result_file) : null;
    const error = flags.error !== undefined ? String(flags.error) : undefined;

    if (!jobId) die("missing --job-id <id>");
    if (!leaseId) die("missing --lease-id <id>");
    if (!outcome) die("missing --outcome <done|failed|blocked>");
    if (!["done", "failed", "blocked"].includes(outcome)) die("invalid --outcome <done|failed|blocked>");
    if (resultInline && resultFile) die("choose exactly one: --result or --result-file");

    const resultText = resultFile ? String(await fs.readFile(path.resolve(resultFile), "utf8")) : resultInline;
    const result = resultText ? JSON.parse(resultText) : undefined;

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });
    await res.cp.completeCloudAiJob({
      workspaceId: res.workspaceId,
      jobId,
      leaseId,
      outcome,
      ...(result !== undefined ? { result } : {}),
      ...(error !== undefined ? { error } : {}),
    });
    console.log(JSON.stringify({ ok: true, mode: "http" }, null, 2));
    return;
  }

  if (cmd === "cp-build-run-context-pack-v1") {
    const runId = flags.run_id ? normalizeConvexId(flags.run_id) : null;
    const full = flags.full ? String(flags.full) === "true" : false;
    if (!runId) die("missing --run-id <id>");

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });
    const out = await res.cp.buildRunContextPackV1({ workspaceId: res.workspaceId, runId });
    const pack = out?.contextPack ?? null;

    if (full) {
      console.log(JSON.stringify({ ok: true, mode: "http", contextPack: pack }, null, 2));
      return;
    }

    const contexts = Array.isArray(pack?.contexts) ? pack.contexts : [];
    const summary = {
      version: pack?.version ?? null,
      fetchedAt: pack?.fetchedAt ?? null,
      truncated: pack?.truncated ?? null,
      contextsCount: contexts.length,
      omitted: pack?.omitted ?? null,
    };
    console.log(JSON.stringify({ ok: true, mode: "http", contextPack: summary }, null, 2));
    return;
  }

  if (cmd === "cp-resolve-run-context-pack-v1") {
    const runId = flags.run_id ? normalizeConvexId(flags.run_id) : null;
    const full = flags.full ? String(flags.full) === "true" : false;
    const includeCachedExtracts = flags.include_cached_extracts === undefined ? true : String(flags.include_cached_extracts) === "true";
    const fresh = flags.fresh === undefined ? false : String(flags.fresh) === "true";
    const maxContextCharsRaw = flags.max_context_chars ? Number(flags.max_context_chars) : undefined;
    const maxContextChars =
      maxContextCharsRaw === undefined ? 80_000 : Number.isFinite(maxContextCharsRaw) ? Math.floor(maxContextCharsRaw) : die("invalid --max-context-chars <n>");
    if (!runId) die("missing --run-id <id>");

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });

    const resolveHints = [
      {
        kind: "resolve_v1",
        includeCachedExtracts,
        fresh: fresh ? { kind: "fresh_v1", providers: ["gmail"] } : null,
        maxContextChars,
      },
    ];

    const out = await res.cp.resolveRunContextPackV1({ workspaceId: res.workspaceId, runId, resolveHints });
    const pack = out?.contextPack ?? null;

    if (full) {
      console.log(JSON.stringify({ ok: true, mode: "http", contextPack: pack }, null, 2));
      return;
    }

    const contexts = Array.isArray(pack?.contexts) ? pack.contexts : [];
    const byStatus = {};
    for (const c of contexts) {
      const status = c?.content?.status ? String(c.content.status) : "none";
      byStatus[status] = (byStatus[status] ?? 0) + 1;
    }

    const summary = {
      version: pack?.version ?? null,
      fetchedAt: pack?.fetchedAt ?? null,
      truncated: pack?.truncated ?? null,
      resolve: pack?.resolve ?? null,
      contextsCount: contexts.length,
      byStatus,
    };
    console.log(JSON.stringify({ ok: true, mode: "http", contextPack: summary }, null, 2));
    return;
  }

  if (cmd === "cp-materialize-run-context-pack-v1") {
    const runId = flags.run_id ? normalizeConvexId(flags.run_id) : null;
    const repoRootRaw = flags.repo ? String(flags.repo) : null;
    const outPathRaw = flags.out ? String(flags.out) : null;
    const includeCachedExtracts = flags.include_cached_extracts === undefined ? true : String(flags.include_cached_extracts) === "true";
    const fresh = flags.fresh === undefined ? false : String(flags.fresh) === "true";
    const maxContextCharsRaw = flags.max_context_chars ? Number(flags.max_context_chars) : undefined;
    const maxContextChars =
      maxContextCharsRaw === undefined ? 80_000 : Number.isFinite(maxContextCharsRaw) ? Math.floor(maxContextCharsRaw) : die("invalid --max-context-chars <n>");
    if (!runId) die("missing --run-id <id>");
    if (!repoRootRaw) die("missing --repo <repoRoot>");

    const repoRoot = path.resolve(repoRootRaw);

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });

    const resolveHints = [
      {
        kind: "resolve_v1",
        includeCachedExtracts,
        fresh: fresh ? { kind: "fresh_v1", providers: ["gmail"] } : null,
        maxContextChars,
      },
    ];

    const out = await res.cp.resolveRunContextPackV1({ workspaceId: res.workspaceId, runId, resolveHints });
    const pack = out?.contextPack ?? null;
    if (!pack) die("missing contextPack in response");

    const runRef = pack?.run?.runRef ? String(pack.run.runRef) : null;
    const baseName = runRef ? `run-${safeFileSegment(runRef, "run")}-context-pack.md` : `run-${safeFileSegment(runId, "run")}-context-pack.md`;
    const defaultOutPath = path.join(repoRoot, "docs", "ias", "context", "packs", baseName);
    const outPath = outPathRaw ? path.resolve(outPathRaw) : defaultOutPath;

    await fs.mkdir(path.dirname(outPath), { recursive: true });
    const markdown = formatResolvedRunContextPackMarkdown(pack, { repoRoot, runId });
    await fs.writeFile(outPath, markdown, "utf8");

    console.log(
      JSON.stringify(
        {
          ok: true,
          mode: "http",
          outPath,
          contextPack: {
            version: pack?.version ?? null,
            fetchedAt: pack?.fetchedAt ?? null,
            resolve: pack?.resolve ?? null,
            runRef,
            contextsCount: Array.isArray(pack?.contexts) ? pack.contexts.length : null,
          },
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "cp-heartbeat-job") {
    const jobId = flags.job_id ? normalizeConvexId(flags.job_id) : null;
    const leaseMsRaw = flags.lease_ms ? Number(flags.lease_ms) : undefined;
    const leaseMs = leaseMsRaw === undefined ? undefined : Number.isFinite(leaseMsRaw) ? leaseMsRaw : die("invalid --lease-ms <ms>");
    const message = flags.message ? String(flags.message) : undefined;
    if (!jobId) die("missing --job-id <id>");

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });
    const out = await res.cp.heartbeatJob({ workspaceId: res.workspaceId, jobId, workerId: res.workerId, leaseMs, message });
    console.log(JSON.stringify({ ok: true, mode: "http", result: out?.result ?? out }, null, 2));
    return;
  }

  if (cmd === "cp-complete-job") {
    const jobId = flags.job_id ? normalizeConvexId(flags.job_id) : null;
    const outcome = flags.outcome ? String(flags.outcome) : null;
    const message = flags.message ? String(flags.message) : undefined;
    const commitSha = flags.commit_sha ? String(flags.commit_sha) : undefined;
    const prUrl = flags.pr_url ? String(flags.pr_url) : undefined;
    const changedPaths = parseChangedPathsFlag(flags.changed_paths);

    if (!jobId) die("missing --job-id <id>");
    if (!outcome) die("missing --outcome <done|failed|blocked|canceled>");
    if (!["done", "failed", "blocked", "canceled"].includes(outcome)) {
      die("invalid --outcome <done|failed|blocked|canceled>");
    }

    const evidence =
      commitSha || prUrl || (changedPaths && changedPaths.length > 0)
        ? { commitSha, prUrl, changedPaths: changedPaths && changedPaths.length > 0 ? changedPaths : undefined }
        : undefined;

    const cfg = await loadConfig(cfgPath);
    await requireHttpControlPlane(cfg, cfgPath);
    const mod = await import("./src/control-plane-http-ops.mjs");
    const res = await mod.openControlPlaneSessionHttp({ configPath: cfgPath, status: "online" });
    const out = await res.cp.completeJob({
        workspaceId: res.workspaceId,
        jobId,
        workerId: res.workerId,
        outcome,
        message,
        evidence,
      });
    console.log(JSON.stringify({ ok: true, mode: "http", result: out?.result ?? out }, null, 2));
    return;
  }

  die(`unknown command: ${cmd}`);
}

try {
  await main();
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error);
  // LUC-616: surface the response body from ControlPlaneHttpError so HTTP 500s
  // show the server's actual error payload instead of just "HTTP_500".
  const body = error && typeof error === "object" ? error.responseBody : null;
  let detail = "";
  if (body !== null && body !== undefined) {
    try {
      detail = typeof body === "string" ? body : JSON.stringify(body);
    } catch {
      detail = String(body);
    }
    if (detail.length > 1000) detail = detail.slice(0, 1000) + "… (truncated)";
  }
  const finalMsg = detail ? `${msg}\nresponse body: ${detail}` : msg;
  const exitCode = isSetupRequiredErrorMessage(msg) ? EXIT_SETUP_REQUIRED : 1;
  die(finalMsg, exitCode);
}

function roleToSkill(role) {
  const r = role.toLowerCase();
  if (r === "orchestrator") return "$ias-orchestrating";
  if (r === "implementer") return "$ias-implementing";
  if (r === "reviewer") return "$ias-reviewing";
  if (r === "researcher") return "$ias-researching";
  if (r === "ux") return "$ias-ux-clarifying";
  if (r === "test-runner") return "$ias-testing";
  if (r === "pm") return "$ias-valuing";
  return "$ias-orchestrating";
}

function formatJobPrompt({ role, prompt, repoRoot, runRef }) {
  const roleSkill = roleToSkill(role);
  const resolvedRepoRoot = repoRoot ? path.resolve(String(repoRoot)) : process.cwd();
  const out = [
    `${roleSkill}`,
    "",
    `You are operating in repo root: ${resolvedRepoRoot}`,
    runRef ? `Run reference: ${runRef}` : null,
    "",
    "Constraints:",
    "- Keep canonical state in-repo under `docs/ias/**`.",
    "- Keep IP/framework files uncommitted in client-safe mode.",
    "- Use GPT-5.2 and interactive CLI+Skills (no background runner) for this job.",
    "",
    "Task:",
    String(prompt ?? ""),
    "",
    "When done:",
    "- Update relevant `docs/ias/**` artifacts (run-state, decisions/gaps) if applicable.",
    "- Provide the commit SHA(s) that contain the changes.",
  ]
    .filter(Boolean)
    .join("\n");

  return out;
}

function shellEscape(p) {
  if (/^[A-Za-z0-9_./-]+$/.test(p)) return p;
  return `'${String(p).replaceAll("'", `'\"'\"'`)}'`;
}
