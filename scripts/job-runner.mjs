import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CodexAppServerClient, prepareWorktree } from "../src/codex-runtime.mjs";
import { addJobEvent, createJobStore, finishJobRecord, loadJson, normalizeServiceTier, withFileLock } from "../src/job-store.mjs";
import { normalizeRateLimitsPayload } from "../src/rate-limits.mjs";

const RUNNER_INSTANCE_ID = `inst_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROGRESS_FIELDS = [
  "events", "lastResponse", "diffStat", "diffText", "changedFiles", "threadId", "cwd",
  "worktreePath", "worktreeBase", "worktreePreparing", "originRepoRoot", "originGitCommonDir", "sandbox",
  "serviceTier", "turnServiceTier", "resolvedServiceTier",
];
const TRANSIENT_SIGNAL_ERRORS = new Set(["ENOENT", "EBUSY", "EPERM", "EACCES", "EINTR", "EAGAIN"]);
const DEFAULT_ABORT_REASON = "任务已被中止";
const INLINE_HEARTBEAT_INTERVAL_MS = 30_000;
const LOST_OWNERSHIP_REASON = "任务记录已被回收，后台 Runner 已停止执行";

function readOptions() {
  const { values, tokens } = parseArgs({
    options: {
      "data-dir": { type: "string" },
      job: { type: "string" },
      whip: { type: "string" },
      nonce: { type: "string" },
      "detach-launch": { type: "boolean", default: false },
    },
    tokens: true,
  });
  const { "data-dir": dataDir, job: jobId, whip, nonce: launchNonce, "detach-launch": detachLaunch } = values;
  const whipCount = Number(whip);
  const expectedTokens = detachLaunch ? 5 : 4;
  if (tokens.length !== expectedTokens || !dataDir?.trim() || dataDir.includes("\0") ||
      !/^[a-zA-Z0-9_-]+$/.test(jobId ?? "") || !/^\d+$/.test(whip ?? "") ||
      !Number.isSafeInteger(whipCount) || !/^[a-zA-Z0-9_-]{1,64}$/.test(launchNonce ?? "")) {
    throw new Error("Expected --data-dir <dir> --job <jobId> --whip <count> --nonce <nonce> [--detach-launch].");
  }
  return { dataDir, jobId, whipCount, launchNonce, detachLaunch };
}

function copyProgress(target, source) {
  for (const field of PROGRESS_FIELDS) {
    if (source[field] === undefined) delete target[field];
    else target[field] = source[field];
  }
}

function warn(operation, error) {
  process.emitWarning(`Job runner ${operation} failed (${error.code || error.name}).`);
}

async function ensureCompletionSignal(store, job) {
  // updateJobs already attempts publication after committing the terminal record.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (store.readCompletionSignal(job.jobId, job.whipCount)) return;
      // A deletion may have won the lock since the terminal record was committed.
      withFileLock(store.JOBS_LOCK, RUNNER_INSTANCE_ID, () => {
        const current = store.loadJobsStrict().find((record) =>
          record.jobId === job.jobId && record.whipCount === job.whipCount && record.status === job.status);
        if (current) store.writeCompletionSignal(current, 50);
      });
      return;
    } catch (error) {
      const code = error.code ?? error.errors?.[0]?.code;
      if (attempt === 2 || !TRANSIENT_SIGNAL_ERRORS.has(code)) {
        warn("completion signal publication", error);
        return;
      }
      await delay(50 * (attempt + 1));
    }
  }
}

async function run({ dataDir, jobId, whipCount, launchNonce }) {
  const store = createJobStore({ dataDir, instanceId: RUNNER_INSTANCE_ID });
  const isRunningTurn = (job) => job.jobId === jobId && job.status === "running" && job.whipCount === whipCount;
  const ownsTurn = (job) => isRunningTurn(job) && job.ownerInstanceId === RUNNER_INSTANCE_ID;
  // A failed read must never look like a deleted turn.
  const monitor = store.createJobsMonitor(store.loadJobsStrict);
  let liveJob;
  for (let attempt = 0; ; attempt++) {
    try {
      let claimed;
      store.updateJobs((jobs) => {
        const target = jobs.find((job) => isRunningTurn(job) && job.launchNonce === launchNonce);
        if (!target) return;
        const now = new Date().toISOString();
        Object.assign(target, {
          ownerInstanceId: RUNNER_INSTANCE_ID,
          runnerPid: process.pid,
          heartbeatAt: now,
          updatedAt: now,
        });
        delete target.launchNonce;
        delete target.launchDeadlineAt;
        claimed = target;
        return [];
      }, { beforeRelease: monitor.markWritten });
      if (!claimed) return;
      liveJob = claimed;
      break;
    } catch (error) {
      if (attempt === 4) throw error;
      await delay(100 * 2 ** attempt);
    }
  }

  let client;
  let lastInlineHeartbeatAt = Date.parse(liveJob.heartbeatAt);
  let dirty = false;
  let finalized = false;
  let progressInterval;
  let abortInterval;
  let escalationTimer;
  let shutdown;
  let resolveStopped;
  let pendingRateLimits;
  const stopped = new Promise((resolve) => { resolveStopped = resolve; });

  function onRateLimits(raw) {
    const normalized = normalizeRateLimitsPayload(raw, { isPartial: true });
    if (normalized.status !== "ok") return;
    if (pendingRateLimits) {
      Object.assign(pendingRateLimits.bucket, normalized.bucket);
      return;
    }
    pendingRateLimits = normalized;
    queueMicrotask(() => {
      const observation = pendingRateLimits;
      pendingRateLimits = undefined;
      try {
        // Uncontended writes only, so quota telemetry cannot delay runner teardown on a lock.
        store.commitRateLimitsObservation({ normalized: observation }, { lockWaitMs: 0 });
      } catch {
        // Quota telemetry is best effort.
      }
    });
  }

  function flushProgress(heartbeatAt, refreshHeartbeat = false) {
    let owned;
    if (dirty || refreshHeartbeat) {
      store.updateJobs((jobs) => {
        const target = jobs.find(ownsTurn);
        if (!target) return;
        owned = true;
        if (dirty) {
          copyProgress(target, liveJob);
          target.updatedAt = heartbeatAt;
        }
        target.heartbeatAt = heartbeatAt;
        return [];
      }, { beforeRelease: monitor.markWritten });
      if (owned) lastInlineHeartbeatAt = Date.parse(heartbeatAt);
      dirty = false;
    } else {
      const jobs = monitor.readIfChanged();
      if (!jobs) return;
      owned = jobs.some(ownsTurn);
    }
    // The record was recovered (e.g. heartbeat judged stale after sleep), aborted, or deleted.
    // Stop the engine so a turn nobody owns cannot keep editing files.
    if (!owned && !finalized && !shutdown) stopAborted(LOST_OWNERSHIP_REASON, false);
  }

  function onEvent() {
    dirty = true;
  }

  function onProgress(_job, { immediate } = {}) {
    dirty = true;
    if (immediate) saveProgress();
  }

  async function finalize(job, status, error, eventType, eventText) {
    if (finalized) return;
    finalized = true;
    if (job.status === "running") finishJobRecord(job, status, error, eventType, eventText);

    let committed;
    let takenOver;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        committed = undefined;
        store.updateJobs((jobs) => {
          const target = jobs.find(ownsTurn);
          if (!target) {
            takenOver = jobs.some(isRunningTurn);
            return;
          }
          copyProgress(target, job);
          Object.assign(target, {
            status: job.status,
            error: job.error,
            finishedAt: job.finishedAt,
            updatedAt: job.finishedAt,
            heartbeatAt: job.finishedAt,
            responses: job.responses,
          });
          committed = target;
          return [target];
        });
        break;
      } catch (commitError) {
        if (attempt === 2) throw commitError;
        await delay(100 * (attempt + 1));
      }
    }
    // An external abort or deletion can race with our last heartbeat.
    if (takenOver) return;
    try {
      if (committed) await ensureCompletionSignal(store, committed);
    } finally {
      for (const remove of [store.removeHeartbeat, store.removeLaunchError, store.removeAbortSignal]) {
        try {
          remove(jobId, whipCount);
        } catch (error) {
          warn("turn signal cleanup", error);
        }
      }
    }
  }

  function stopAborted(reason, synchronous) {
    if (shutdown) return;
    if (finalized) {
      if (synchronous) client?.dispose(reason, true);
      return;
    }
    liveJob.cancelRequested = true;
    liveJob.cancelReason = reason;
    // The runtime can unwind and mutate its own job object while disposal is pending.
    const abortedJob = { ...liveJob, events: [...liveJob.events], responses: [...liveJob.responses] };
    shutdown = (async () => {
      if (synchronous) {
        try {
          await finalize(abortedJob, "aborted", reason, "abort", reason);
        } finally {
          client?.dispose(reason, true);
        }
      } else {
        try {
          await client?.dispose(reason, false);
        } finally {
          await finalize(abortedJob, "aborted", reason, "abort", reason);
        }
      }
    })().catch((error) => warn("shutdown", error)).finally(resolveStopped);
  }

  function readAbortSignal() {
    const signal = store.readAbortSignal(jobId, whipCount);
    if (signal) return signal;
    // Stage 1 only deserializes signals with an owner. The per-turn path also scopes ownerless signals.
    const ownerless = loadJson(store.abortSignalPath(jobId, whipCount));
    if (ownerless && typeof ownerless === "object" && !Array.isArray(ownerless) &&
        (ownerless.ownerInstanceId == null || ownerless.ownerInstanceId === "") &&
        (ownerless.jobId === undefined || ownerless.jobId === jobId) &&
        (ownerless.whipCount === undefined || ownerless.whipCount === whipCount) &&
        (ownerless.reason === undefined || typeof ownerless.reason === "string")) return ownerless;
  }

  function saveProgress() {
    if (finalized || shutdown) return;
    const heartbeatAt = new Date().toISOString();
    let refreshHeartbeat = false;
    try {
      store.writeHeartbeat(jobId, whipCount, RUNNER_INSTANCE_ID, heartbeatAt);
    } catch (error) {
      warn("heartbeat persistence", error);
      refreshHeartbeat = Date.now() - lastInlineHeartbeatAt >= INLINE_HEARTBEAT_INTERVAL_MS;
    }
    try {
      flushProgress(heartbeatAt, refreshHeartbeat);
    } catch (error) {
      warn("progress persistence", error);
    }
  }

  function pollAbort() {
    if (finalized || shutdown || liveJob.cancelRequested) return;
    let signal;
    try {
      signal = readAbortSignal();
    } catch (error) {
      warn("abort signal read", error);
      return;
    }
    if (!signal || (signal.ownerInstanceId && signal.ownerInstanceId !== RUNNER_INSTANCE_ID) ||
        (signal.sessionId != null && signal.sessionId !== liveJob.sessionId)) return;

    const reason = signal.reason || DEFAULT_ABORT_REASON;
    liveJob.cancelRequested = true;
    liveJob.cancelReason = reason;
    addJobEvent(liveJob, "abort", reason);
    dirty = true;
    escalationTimer = setTimeout(() => {
      if (!finalized) stopAborted(reason, false);
    }, 12_000);
    saveProgress();
    if (liveJob.activeTurnId) {
      void client.requestInterrupt(liveJob, reason).catch((error) => warn("interrupt", error));
    }
  }

  const handleInterrupt = () => stopAborted(liveJob.cancelReason || DEFAULT_ABORT_REASON, true);
  process.on("SIGINT", handleInterrupt);
  process.on("SIGTERM", handleInterrupt);

  async function execute() {
    let input;
    try {
      try {
        input = store.readTurnInput(jobId, whipCount, launchNonce);
      } finally {
        store.removeTurnInput(jobId, whipCount, launchNonce);
      }
    } catch {
      throw new Error("无法读取或删除后台任务输入");
    }
    if (input?.jobId !== jobId || input.whipCount !== whipCount || input.launchNonce !== launchNonce ||
        typeof input.prompt !== "string" || input.prompt.length === 0) {
      throw new Error("后台任务输入无效");
    }
    const turnOptions = {};
    if (typeof input.baseServiceTier === "string") {
      const baseTier = normalizeServiceTier(input.baseServiceTier);
      if (baseTier) liveJob.serviceTier = baseTier;
      else delete liveJob.serviceTier;
      dirty = true;
    }
    if (input.serviceTierMode === "override" || input.serviceTierMode === "inherit") {
      const turnTier = normalizeServiceTier(input.serviceTier);
      turnOptions.serviceTierMode = input.serviceTierMode;
      turnOptions.serviceTier = input.serviceTierMode === "override" ? turnTier : "";
      turnOptions.hasTurnServiceTierOverride = input.isWhip && input.hasTurnServiceTierOverride;
      if (input.isWhip) {
        if (input.hasTurnServiceTierOverride) liveJob.turnServiceTier = turnOptions.serviceTier;
        else delete liveJob.turnServiceTier;
      } else {
        delete liveJob.turnServiceTier;
      }
      dirty = true;
    }

    const { version } = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
    client = new CodexAppServerClient({
      version,
      pluginRoot: PLUGIN_ROOT,
      dataDir: store.DATA_DIR,
      onEvent,
      onProgress,
      onRateLimits,
      onModelsDiscovered(models, sourceKey) {
        try {
          store.saveCachedModels(models, sourceKey);
        } catch (error) {
          warn("model cache write", error);
        }
      },
      onFinalize(job, status, error, eventType, eventText) {
        if (!shutdown) return finalize(job, status, error, eventType, eventText);
      },
    });
    progressInterval = setInterval(saveProgress, 2_000);
    abortInterval = setInterval(pollAbort, 1_000);
    pollAbort();

    if (input.worktree && !input.isWhip && !liveJob.cancelRequested) {
      // The runtime rechecks the live ceiling before starting the thread and the turn.
      const { sandbox, downgraded } = store.enforceSandbox(liveJob.sandbox);
      if (downgraded) {
        liveJob.sandbox = sandbox;
        addJobEvent(liveJob, "sandbox", "侧边栏安全锁已降级为 " + sandbox);
        onProgress(liveJob, { immediate: true });
      }
      await prepareWorktree(liveJob, {
        worktreesDir: store.WORKTREES_DIR,
        onEvent,
        onPersist() {
          // Git must not create a checkout until its path is recorded.
          dirty = true;
          flushProgress(new Date().toISOString());
        },
        isCancelled: () => liveJob.cancelRequested || Boolean(shutdown),
      });
    }

    if (shutdown) return;
    if (liveJob.cancelRequested) {
      const reason = liveJob.cancelReason;
      await finalize(liveJob, "aborted", reason, "abort", reason);
      return;
    }
    await client.runSingleTurn(liveJob, input.prompt, turnOptions);
  }

  try {
    await Promise.race([execute(), stopped]);
  } catch (error) {
    if (finalized || shutdown) {
      warn("turn finalization", error);
    } else {
      const aborted = liveJob.cancelRequested;
      const reason = aborted ? liveJob.cancelReason : error.message;
      try {
        await finalize(liveJob, aborted ? "aborted" : "failed", reason, aborted ? "abort" : "error", reason);
      } catch (failure) {
        warn("turn finalization", failure);
      }
    }
  } finally {
    clearInterval(progressInterval);
    clearInterval(abortInterval);
    clearTimeout(escalationTimer);
    try {
      await shutdown;
      await client?.dispose("Runner completed", false);
    } catch (error) {
      warn("engine disposal", error);
    }
    process.exit(0);
  }
}

let options;
try {
  options = readOptions();
  if (options.detachLaunch) {
    // Double-fork detaches PPID so host process-tree kills on MCP reload cannot reach the runner.
    const child = spawn(process.execPath, [
      fileURLToPath(import.meta.url),
      "--data-dir", options.dataDir,
      "--job", options.jobId,
      "--whip", String(options.whipCount),
      "--nonce", options.launchNonce,
    ], { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", (error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
    child.unref();
  } else {
    await run(options);
  }
} catch (error) {
  if (options && !options.detachLaunch) {
    try {
      const store = createJobStore({ dataDir: options.dataDir, instanceId: RUNNER_INSTANCE_ID });
      store.writeLaunchError(options.jobId, options.whipCount, error.message);
    } catch (writeError) {
      warn("launch error persistence", writeError);
    }
  }
  console.error(error.message);
  process.exitCode = 1;
}
