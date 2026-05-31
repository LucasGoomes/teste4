import process from "node:process";
import {
  openControlPlaneSessionHttp,
  repoLocalPathsFromConfig,
  reposAllowedFromConfig,
} from "./control-plane-http-ops.mjs";
import { withTimeout } from "../../ias-shared/dist/http.mjs";

const INFERENCE_TIMEOUT_MS = 120_000; // 2 minutes — guards against hung inference streams
const CONTEXT_PACK_TIMEOUT_MS = 30_000; // 30 seconds — context retrieval should be fast

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function safeErrorMessage(error) {
  if (error instanceof Error) return String(error.message || "error").slice(0, 800);
  return String(error ?? "error").slice(0, 800);
}

/**
 * @param {{
 *   cp?: { completeCloudAiJob?: (payload: Record<string, unknown>) => Promise<unknown> };
 *   payload?: Record<string, unknown>;
 *   attempts?: number;
 *   retryDelayMs?: number;
 *   sleepFn?: (ms: number) => Promise<unknown>;
 *   logger?: { warn?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void };
 * }} [opts]
 */
export async function completeCloudAiJobWithRetry(opts = {}) {
  const {
    cp,
    payload,
    attempts = 3,
    retryDelayMs = 1000,
    sleepFn = sleep,
    logger = console,
  } = opts;
  if (!cp || typeof cp.completeCloudAiJob !== "function") {
    throw new Error("completeCloudAiJobWithRetry requires cp.completeCloudAiJob");
  }
  const maxAttempts = Math.max(1, Math.min(5, Math.floor(attempts ?? 3)));
  const delayMs = Math.max(1, Math.min(30_000, Math.floor(retryDelayMs ?? 1000)));
  const jobId = String(payload?.jobId ?? "(unknown)");
  const outcome = String(payload?.outcome ?? "(unknown)");
  let lastError = "unknown error";

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await cp.completeCloudAiJob(payload);
      return { ok: true, attempts: attempt };
    } catch (error) {
      lastError = safeErrorMessage(error);
      logger?.warn?.(
        `[cloud-ai] completeCloudAiJob failed jobId=${jobId} outcome=${outcome} attempt ${attempt}/${maxAttempts}: ${lastError}`,
      );
      if (attempt < maxAttempts) await sleepFn(delayMs);
    }
  }

  logger?.error?.(
    `[cloud-ai] completeCloudAiJob exhausted retries jobId=${jobId} outcome=${outcome}: ${lastError}`,
  );
  return { ok: false, attempts: maxAttempts, error: lastError };
}

function buildCompletionReportFailure(code, payload, result) {
  const jobId = String(payload?.jobId ?? "(unknown)");
  const outcome = String(payload?.outcome ?? "(unknown)");
  const error = safeErrorMessage(result?.error ?? "unknown error");
  return new Error(`${code} jobId=${jobId} outcome=${outcome}: ${error}`);
}

function isCompletionReportFailure(error) {
  return error instanceof Error && error.message.startsWith("CLOUD_AI_COMPLETION_REPORT_FAILED ");
}

function isInferenceTimeoutError(error) {
  return error instanceof Error && error.message.startsWith("inference: timed out after ");
}

async function completeCloudAiJobOrThrow(opts = {}) {
  const result = await completeCloudAiJobWithRetry(opts);
  if (!result.ok) {
    throw buildCompletionReportFailure("CLOUD_AI_COMPLETION_REPORT_FAILED", opts.payload, result);
  }
  return result;
}

async function callOptionalThreadCancellation(thread, reason) {
  if (!thread || typeof thread !== "object") return;
  for (const methodName of ["abort", "cancel", "stop"]) {
    const method = thread?.[methodName];
    if (typeof method !== "function") continue;
    try {
      await method.call(thread, reason);
    } catch {
      // Best-effort. The AbortSignal remains the primary cancellation channel.
    }
    return;
  }
}

async function tryRunCodexSdkInference({ prompt, signal }) {
  let thread = null;
  let abortListener = null;
  try {
    const mod = await import("@openai/codex-sdk");
    const Codex = mod?.Codex;
    if (!Codex) throw new Error("MISSING_CODEX_SDK_EXPORT");

    const codex = new Codex();
    thread = codex.startThread({
      workingDirectory: process.cwd(),
      sandboxMode: "read-only",
      approvalPolicy: "never",
      networkAccessEnabled: false,
    });
    if (signal) {
      abortListener = () => {
        void callOptionalThreadCancellation(thread, signal.reason);
      };
      if (signal.aborted) {
        abortListener();
      } else {
        signal.addEventListener("abort", abortListener, { once: true });
      }
    }
    const turn = await thread.run(prompt, { signal });
    const text = String(turn?.finalResponse ?? "").trim();
    return { ok: true, text };
  } catch (error) {
    return { ok: false, error: safeErrorMessage(error) };
  } finally {
    if (signal && abortListener) {
      signal.removeEventListener("abort", abortListener);
    }
  }
}

async function runCodexSdkInferenceWithTimeout({
  prompt,
  timeoutMs,
  runCodexSdkInference,
  onTimedOutInferenceStop,
}) {
  const controller = new AbortController();
  const inferencePromise = Promise.resolve().then(() =>
    runCodexSdkInference({ prompt, signal: controller.signal }),
  );

  try {
    return await withTimeout(inferencePromise, timeoutMs, "inference");
  } catch (error) {
    if (isInferenceTimeoutError(error)) {
      if (!controller.signal.aborted) controller.abort(error);
      onTimedOutInferenceStop?.(inferencePromise.catch(() => null));
    }
    throw error;
  }
}

function buildCodexSdkInferenceFailure(out) {
  return new Error(`CODEX_SDK_INFERENCE_FAILED: ${safeErrorMessage(out?.error ?? "unknown error")}`);
}

function contextPackSummary(pack) {
  if (!pack || typeof pack !== "object") return null;
  const contexts = Array.isArray(pack.contexts) ? pack.contexts : [];
  const omitted = pack.omitted && typeof pack.omitted === "object" ? pack.omitted : null;
  return {
    version: pack.version ?? null,
    fetchedAt: pack.fetchedAt ?? null,
    truncated: pack.truncated ?? null,
    contextsCount: contexts.length,
    omitted,
  };
}

/**
 * @param {{
 *   configPath: string;
 *   once?: boolean;
 *   idleMs?: number;
 *   leaseMs?: number;
 *   openSession?: typeof openControlPlaneSessionHttp;
 *   sleepFn?: (ms: number) => Promise<unknown>;
 *   logger?: { error?: (...args: unknown[]) => void };
 *   shouldContinue?: () => boolean;
 *   completionAttempts?: number;
 *   completionRetryDelayMs?: number;
 *   completionSleepFn?: (ms: number) => Promise<unknown>;
 *   inferenceTimeoutMs?: number;
 *   runCodexSdkInference?: (args: { prompt: string; signal?: AbortSignal }) => Promise<{ ok: boolean; text?: string | null; error?: string | null }>;
 * }} opts
 */
export async function runCloudAiWorkerLoop(opts) {
  const {
    configPath,
    once = false,
    idleMs = 2000,
    leaseMs,
    openSession = openControlPlaneSessionHttp,
    sleepFn = sleep,
    logger = console,
    shouldContinue = () => true,
    completionAttempts,
    completionRetryDelayMs,
    completionSleepFn,
    inferenceTimeoutMs = INFERENCE_TIMEOUT_MS,
    runCodexSdkInference = tryRunCodexSdkInference,
  } = opts ?? {};
  const effectiveIdleMs = Math.max(250, Math.min(60_000, Math.floor(idleMs ?? 2000)));
  const effectiveInferenceTimeoutMs = Math.max(1, Math.floor(inferenceTimeoutMs ?? INFERENCE_TIMEOUT_MS));
  const mode = String(process.env.IAS_LOCAL_INFERENCE_MODE ?? "mock").trim() || "mock";
  let pendingTimedOutInferenceStop = null;

  // Heartbeat a worker record with a marker so cloud leasing can prefer local inference.
  const session = await openSession({ configPath, status: "online" });
  const cfg = session.cfg;
  const baseExecutionModes = Array.isArray(cfg?.capabilities?.executionModes) ? cfg.capabilities.executionModes : ["cli"];
  const executionModes = baseExecutionModes.includes("cloud_ai_local") ? baseExecutionModes : [...baseExecutionModes, "cloud_ai_local"];

  const supportedEgressModesRaw = cfg?.capabilities?.supportedEgressModes;
  const supportedEgressModes = Array.isArray(supportedEgressModesRaw) ? supportedEgressModesRaw.map((m) => String(m)) : ["open"];
  const workerReposAllowed = reposAllowedFromConfig(cfg);

  const workerHeartbeatPayload = {
    workspaceId: session.workspaceId,
    displayName: session.displayName,
    machineFingerprint: session.machineFingerprint,
    status: "online",
    capabilities: {
      executionModes,
      models: Array.isArray(cfg?.capabilities?.models) ? cfg.capabilities.models : ["gpt-5.2"],
      canWrite: Boolean(cfg?.capabilities?.canWrite),
      canUseNetwork: Boolean(cfg?.capabilities?.canUseNetwork),
      reposAllowed: workerReposAllowed,
      repoLocalPaths: repoLocalPathsFromConfig(cfg),
      supportedEgressModes,
      enforcedAllowlistHash: cfg?.capabilities?.enforcedAllowlistHash ?? null,
      supportsRunTests: cfg?.capabilities?.supportsRunTests === undefined ? true : Boolean(cfg?.capabilities?.supportsRunTests),
      openaiAuthMode: cfg?.capabilities?.openaiAuthMode ?? "codex_cli_sso_supervised",
    },
  };

  const WORKER_HEARTBEAT_INTERVAL_MS = 30_000;
  let lastWorkerHeartbeatAt = 0;
  const heartbeatInferenceWorker = async () => {
    const now = Date.now();
    if (now - lastWorkerHeartbeatAt < WORKER_HEARTBEAT_INTERVAL_MS) return;
    lastWorkerHeartbeatAt = now;
    try {
      await session.cp.upsertWorkerHeartbeat(workerHeartbeatPayload);
    } catch {
      // Best-effort; we still want the loop to run.
    }
  };

  await heartbeatInferenceWorker();

  while (true) {
    if (pendingTimedOutInferenceStop) {
      const waitForStop = pendingTimedOutInferenceStop;
      pendingTimedOutInferenceStop = null;
      await waitForStop;
    }
    if (!shouldContinue()) return;
    await heartbeatInferenceWorker();
    let claim;
    try {
      claim = await session.cp.claimNextCloudAiJob({
        workspaceId: session.workspaceId,
        leaseMs,
        executor: "local",
        workerReposAllowed,
      });
    } catch (error) {
      if (once) throw error;
      logger?.error?.(`[cloud-ai] claimNextCloudAiJob failed: ${safeErrorMessage(error)}`);
      await sleepFn(effectiveIdleMs);
      continue;
    }

    const leased = claim?.leased ?? null;
    const job = claim?.job ?? null;
    if (!leased || !job) {
      if (once) return;
      await sleepFn(effectiveIdleMs);
      continue;
    }

    const jobId = String(leased.jobId ?? job._id ?? "");
    const leaseId = String(leased.leaseId ?? "");
    const jobType = String(job.type ?? "");
    const runId = job.runId ? String(job.runId) : "";
    const startedAt = Date.now();
    let didTransitionRunStatus = false;
    const heartbeatLease = async (message) => {
      try {
        await session.cp.heartbeatCloudAiJob({
          workspaceId: session.workspaceId,
          jobId,
          leaseId,
          extendMs: 60_000,
          message,
        });
      } catch {
        // Best-effort; heartbeat failures should not kill the job.
      }
    };

    try {
      if (!jobId || !leaseId) throw new Error("INVALID_LEASE");
      if (!runId) throw new Error("RUN_REQUIRED");

      const packRes = await withTimeout(
        session.cp.buildRunContextPackV1({ workspaceId: session.workspaceId, runId }),
        CONTEXT_PACK_TIMEOUT_MS,
        "buildRunContextPackV1",
      );
      const pack = packRes?.contextPack ?? null;

      const prevRunStatus = pack?.run?.status ? String(pack.run.status) : "";
      const shouldTransitionRunStatus = prevRunStatus === "requested" || prevRunStatus === "idle";

      // Minimal orchestration stub: reflect run status transitions in v2 without overwriting terminal states.
      if (shouldTransitionRunStatus) {
        await session.cp.upsertRunV2({ workspaceId: session.workspaceId, runId, status: "running" });
        didTransitionRunStatus = true;
      }

      await heartbeatLease("processing");

      let inference = { provider: "mock", ok: true, text: null, error: null };
      if (mode === "codex-sdk") {
        await heartbeatLease("inference");
        const packText = JSON.stringify(pack);
        const cappedPack = packText.length > 200_000 ? `${packText.slice(0, 200_000)}\n\n…[context pack truncated]` : packText;
        const prompt = [
          "You are the IAS local inference worker.",
          "Given this Context Pack JSON, respond with a concise JSON object with keys:",
          "- summary (string)",
          "- nextStep (string)",
          "",
          "Context Pack:",
          cappedPack,
        ].join("\n");
        const out = await runCodexSdkInferenceWithTimeout({
          prompt,
          timeoutMs: effectiveInferenceTimeoutMs,
          runCodexSdkInference,
          onTimedOutInferenceStop: (waitForStop) => {
            pendingTimedOutInferenceStop = waitForStop;
          },
        });
        if (!out?.ok) throw buildCodexSdkInferenceFailure(out);
        inference = { provider: "codex-sdk", ok: true, text: out.text, error: null };
      }

      if (didTransitionRunStatus) {
        await session.cp.upsertRunV2({ workspaceId: session.workspaceId, runId, status: "idle" });
      }

      const finishedAt = Date.now();
      await heartbeatLease("complete");
      await completeCloudAiJobOrThrow({
        cp: session.cp,
        attempts: completionAttempts,
        retryDelayMs: completionRetryDelayMs,
        sleepFn: completionSleepFn,
        payload: {
          workspaceId: session.workspaceId,
          jobId,
          leaseId,
          outcome: "done",
          result: {
            outcome: "done",
            kind: "local_inference",
            executor: "local",
            jobType,
            runId,
            inferenceMode: mode,
            inference,
            contextPack: contextPackSummary(pack),
            timings: { startedAt, finishedAt, durationMs: finishedAt - startedAt },
          },
        },
      });
    } catch (error) {
      const msg = safeErrorMessage(error);
      try {
        // Best-effort: avoid leaving a run stuck in "running" if we transitioned it.
        // This mirrors the cloud `orchestrate_run` safety behavior (only transitions from requested/idle).
        if (didTransitionRunStatus) {
          try {
            await session.cp.upsertRunV2({ workspaceId: session.workspaceId, runId, status: "idle" });
          } catch {
            // ignore
          }
        }
        await heartbeatLease("failed");
        const completionResult = await completeCloudAiJobWithRetry({
          cp: session.cp,
          attempts: completionAttempts,
          retryDelayMs: completionRetryDelayMs,
          sleepFn: completionSleepFn,
          payload: {
            workspaceId: session.workspaceId,
            jobId,
            leaseId,
            outcome: "failed",
            error: msg,
            result: {
              outcome: "failed",
              kind: "local_inference",
              executor: "local",
              jobType,
              runId: runId || null,
              inferenceMode: mode,
            },
          },
        });
        if (!completionResult.ok) {
          throw buildCompletionReportFailure("CLOUD_AI_FAILURE_REPORT_FAILED", {
            workspaceId: session.workspaceId,
            jobId,
            leaseId,
            outcome: "failed",
          }, completionResult);
        }
      } catch (completionError) {
        console.error("[cloud-ai] failed to report local inference job failure:", safeErrorMessage(completionError));
        throw completionError;
      }
      if (isCompletionReportFailure(error)) throw error;
    }

    if (once) return;
  }
}
