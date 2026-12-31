import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { StoreCorruptError } from "./atomic-file.mjs";
import {
  boardClearFields, boardPinFields, boardPostFields, boardReadFields, clearBoard, listBoardSummaries,
  postBoardMessage, readBoard, removeBoardPin, upsertBoardPin,
} from "./board-store.mjs";
import {
  DRAGON_SPEAK_ENUM, createDragonSpeakTracker,
} from "./dragon-speak.mjs";
import {
  AGENT_NAME, DEFAULT_SETTINGS, EFFORT_SCHEMA, SERVICE_TIER_INPUT_SCHEMA, LAUNCH_CLAIM_DEADLINE_MS, MAX_MODEL_RESPONSE_CHARS,
  MAX_PROMPTS_PER_JOB, MAX_STORED_PROMPT_CHARS, REQUIRED_SESSION_ID, SANDBOX_ENUM, SESSION_ID_SCHEMA,
  addJobEvent, archiveResponseText, buildTurnResponse, createJobStore, defaultAgentName, effectiveJobServiceTier,
  finishJobRecord, formatServiceTierLabel, resolveModelReasoningEffort, resolveModelServiceTier,
  sliceResponseText, snapshotResponses, summarizeJob,
} from "./job-store.mjs";
import { CodexAppServerClient, collectGitInfo, readLocalConfigServiceTier } from "./codex-runtime.mjs";
import { buildQuotaView, normalizeRateLimitsPayload } from "./rate-limits.mjs";
import { createJobPoller, quotaRefreshAllowed } from "./server-polling.mjs";
import { createUpdateChecker, parseGithubRepoSlug } from "./update-check.mjs";
import { canAccessAppJob, createWorktreeCleanup } from "./worktree-cleanup.mjs";
import { createWorktreeBatch } from "./worktree-batch.mjs";
import { formatJobWorkspace } from "./workspace.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const dragonSpeakTracker = createDragonSpeakTracker({
  corpusPath: path.join(PLUGIN_ROOT, "skills", "codex-overseer", "references", "dragon-speak-corpus.md"),
});

function parseArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const prefix = `${flag}=`;
  const eq = process.argv.find((a) => a.startsWith(prefix));
  return eq ? eq.slice(prefix.length) : undefined;
}

const INSTANCE_ID = `inst_${process.pid}_${crypto.randomBytes(8).toString("hex")}`;
const store = createJobStore({
  dataDir: parseArg("--data-dir") ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", path.basename(PLUGIN_ROOT)),
  instanceId: INSTANCE_ID,
});
const { DATA_DIR } = store;
const cleanup = createWorktreeCleanup({ store, instanceId: INSTANCE_ID });
const { cleanupJobWorktree, isWorktreeCleanupBusy, isCleanupCwdBusy } = cleanup;
const worktreeBatch = createWorktreeBatch({ store, cleanup });
const APP_URI = "ui://codex-overseer/monitor.html";
const PKG_MANIFEST = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "package.json"), "utf8"));
const VERSION = PKG_MANIFEST.version;
const updateChecker = createUpdateChecker({
  dataDir: DATA_DIR,
  instanceId: INSTANCE_ID,
  currentVersion: VERSION,
  repoSlug: parseGithubRepoSlug(PKG_MANIFEST.repository?.url),
});
const QUOTA_REFRESH_INTERVAL_MS = 5 * 60_000;
const QUOTA_UNSUPPORTED_RECHECK_MS = 30 * 60_000;
const QUOTA_RETRY_COOLDOWN_MS = 15_000;
const MODEL_RETRY_COOLDOWN_MS = 10 * 60_000;

const reconcileIfNeeded = createJobPoller(store, { inspect: true });
let metadataProbeInFlight;
let modelRefreshPending = false;
let nextModelRetryAt = 0;
let lastEngineError;

function findScopedJob(jobs, jobId, sessionId) {
  return jobs.find((job) => job.jobId === jobId && (!sessionId || job.sessionId === sessionId));
}

function storeReadError(file, error) {
  if (error instanceof StoreCorruptError) return error;
  return new Error(`读取 ${file} 失败（${error.code || error.name}），请重试。`);
}

function checkedJobs({ jobs, error }) {
  if (error) throw storeReadError("jobs.json", error);
  return jobs;
}

function findJob(jobId, sessionId) {
  return findScopedJob(checkedJobs(store.inspectJobsSnapshot()), jobId, sessionId);
}

function jobNotFound(jobId) {
  return textResult(`未找到任务 job_id=${jobId}`, true);
}

function cleanupJobSidecar(cleanup) {
  try {
    cleanup();
  } catch (error) {
    process.emitWarning(`Job sidecar cleanup failed (${error.code || error.name}).`);
  }
}

function failRunnerLaunch(jobId, whipCount, launchNonce, error) {
  const message = `启动后台 Codex Runner 失败: ${error.message}`;
  let failed = false;
  store.updateJobs((jobs) => {
    const job = jobs.find((target) => target.jobId === jobId);
    if (job?.status !== "running" || job.whipCount !== whipCount || job.launchNonce !== launchNonce) return;
    delete job.launchNonce;
    delete job.launchDeadlineAt;
    failed = true;
    return [finishJobRecord(job, "failed", message, "error", message)];
  });
  if (failed) cleanupJobSidecar(() => store.removeTurnInput(jobId, whipCount, launchNonce));
  return failed;
}

function spawnDetachedRunner(jobId, whipCount, launchNonce) {
  const child = spawn(process.execPath, [
    path.join(PLUGIN_ROOT, "scripts", "job-runner.mjs"),
    "--detach-launch", "--data-dir", DATA_DIR, "--job", jobId, "--whip", String(whipCount), "--nonce", launchNonce,
  ], { detached: true, stdio: "ignore", windowsHide: true });
  child.once("error", (error) => {
    try {
      failRunnerLaunch(jobId, whipCount, launchNonce, error);
    } catch (failure) {
      process.emitWarning(`Could not record failed runner launch (${failure.code || failure.name}).`);
    }
  });
  child.unref();
}

function launchRunner(job) {
  const { jobId, whipCount, launchNonce } = job;
  try {
    spawnDetachedRunner(jobId, whipCount, launchNonce);
    return false;
  } catch (error) {
    return failRunnerLaunch(jobId, whipCount, launchNonce, error);
  }
}

function abortJob(jobId, sessionId, reason, expectedWhipCount) {
  let result;
  let cleanup;
  store.updateJobs((jobs) => {
    const job = findScopedJob(jobs, jobId, sessionId);
    if (!job) return;
    if (job.status !== "running") {
      result = { ok: true, message: `任务 ${jobId} 当前未在运行` };
      return;
    }
    const { whipCount, launchNonce } = job;
    if (expectedWhipCount !== undefined && whipCount !== expectedWhipCount) {
      result = { ok: false, message: `任务 ${jobId} 已进入第 ${whipCount} 鞭，请刷新后再操作` };
      return;
    }
    if (launchNonce) {
      delete job.launchNonce;
      delete job.launchDeadlineAt;
      cleanup = { whipCount, launchNonce };
      result = { ok: true, message: `已中止尚未启动的任务 (${jobId})` };
      return [finishJobRecord(job, "aborted", reason, "abort", reason)];
    }
    if (!store.isJobOwnerAlive(job)) {
      const message = `后台 Runner 已退出，已将任务 (${jobId}) 标记为中止`;
      cleanup = { whipCount };
      result = { ok: true, message };
      return [finishJobRecord(job, "aborted", message, "abort", message)];
    }

    const now = new Date().toISOString();
    store.writeAbortSignal(jobId, whipCount, {
      ownerInstanceId: job.ownerInstanceId, sessionId: job.sessionId, reason, requestedAt: now,
    });
    job.abortRequestedAt = now;
    addJobEvent(job, "abort", `已提交急停请求：${reason}`);
    result = { ok: true, message: `已提交急停请求 (${jobId})，等待后台 Runner 响应` };
    return [];
  });
  if (cleanup) {
    const { whipCount, launchNonce } = cleanup;
    if (launchNonce) cleanupJobSidecar(() => store.removeTurnInput(jobId, whipCount, launchNonce));
    cleanupJobSidecar(() => store.removeAbortSignal(jobId, whipCount));
    cleanupJobSidecar(() => store.removeHeartbeat(jobId, whipCount));
    cleanupJobSidecar(() => store.removeLaunchError(jobId, whipCount));
  }
  return result;
}

function engineSnapshot(jobs, lastError = lastEngineError) {
  return {
    state: metadataProbeInFlight?.showModelStatus ? "starting" : lastError ? "error" : "idle",
    runningJobs: jobs.filter((job) => job.status === "running").length,
    lastError,
  };
}

function snapshotState(sessionId, { jobs, error }) {
  const warnings = [];
  if (error) warnings.push(storeReadError("jobs.json", error).message);
  const settings = store.refreshSettings((failure) => warnings.push(storeReadError("settings.json", failure).message));
  let board = null;
  try {
    if (sessionId) board = readBoard(DATA_DIR, sessionId);
  } catch (failure) {
    warnings.push(storeReadError("当前会话黑板", failure).message);
  }
  return { engine: engineSnapshot(jobs, warnings.join("\n") || undefined), settings, board };
}

function saveProbedRateLimits(res, order) {
  if (order === undefined) return "刷新 Codex 额度失败";
  const nowMs = Date.now();
  let unsupported = Boolean(res.rateLimitsUnsupported);
  try {
    if (res.rateLimitsRaw != null) {
      const normalized = normalizeRateLimitsPayload(res.rateLimitsRaw, { observedAtMs: nowMs, isPartial: false });
      if (normalized.status === "ok") {
        store.commitRateLimitsObservation({ order, normalized, nowMs });
        return;
      }
      unsupported ||= normalized.status === "unsupported";
    }
  } catch (error) {
    process.emitWarning(`Could not save Codex quota (${error.code || error.name}).`);
  }
  try {
    store.recordRateLimitsFailure({ order, nowMs, unsupported, cooldownMs: QUOTA_RETRY_COOLDOWN_MS });
  } catch (error) {
    process.emitWarning(`Could not record Codex quota failure (${error.code || error.name}).`);
  }
  return unsupported ? "Codex 额度不可用" : "刷新 Codex 额度失败";
}

function runMetadataProbe({ bypassCooldown = false, updateModels = true, silent = false } = {}) {
  if (metadataProbeInFlight) {
    if ((!updateModels || metadataProbeInFlight.includeModels) && (silent || metadataProbeInFlight.includeQuota)) {
      metadataProbeInFlight.showModelStatus ||= updateModels && !silent;
      metadataProbeInFlight.silent &&= silent;
      return metadataProbeInFlight.promise;
    }
    return metadataProbeInFlight.promise.then(() => runMetadataProbe({ bypassCooldown, updateModels, silent }));
  }
  if (!bypassCooldown && !quotaRefreshAllowed(store.loadRateLimits().refresh, Date.now())) {
    return Promise.resolve({ quotaError: "额度刷新暂缓，请稍后重试" });
  }
  const client = new CodexAppServerClient({
    clientVersion: VERSION, version: VERSION, dataDir: DATA_DIR, pluginRoot: PLUGIN_ROOT,
  });
  // An empty model/list falls back to client.models. Never replace a real cache with built-ins.
  if (silent) client.models = [];
  const startedUpdatedAt = updateModels ? (store.loadCachedModels({ withMetadata: true }).updatedAt ?? null) : undefined;
  const flight = {
    client,
    includeModels: updateModels,
    includeQuota: !silent || quotaRefreshAllowed(store.loadRateLimits().refresh, Date.now(), { automatic: true }),
    showModelStatus: updateModels && !silent,
    silent,
    startedUpdatedAt,
  };
  metadataProbeInFlight = flight;
  flight.promise = new Promise((resolve) => setImmediate(resolve)).then(async () => {
    const cancelled = { modelsError: "模型刷新已取消", quotaError: "额度刷新已取消" };
    try {
      if (metadataProbeInFlight !== flight) return cancelled;
      let order;
      try {
        if (flight.includeQuota) order = store.reserveRateLimitsOrder();
      } catch (error) {
        process.emitWarning(`Could not reserve Codex quota order (${error.code || error.name}).`);
      }
      let res;
      try {
        res = await client.probeMetadata({
          timeoutMs: 15_000, quotaTimeoutMs: 12_000, includeModels: flight.includeModels, includeQuota: flight.includeQuota,
        });
      } catch (error) {
        res = { modelsError: error };
      }
      if (metadataProbeInFlight !== flight) return cancelled;
      const quotaError = flight.silent && !res.rateLimitsRaw ? undefined : saveProbedRateLimits(res, order);

      let modelsError;
      if (flight.includeModels) {
        try {
          if (res.modelsError || !res.models?.length) throw res.modelsError || new Error("Codex 未返回可用模型");
          store.saveCachedModels(
            res.models,
            res.sourceKey,
            !flight.showModelStatus ? { expectedUpdatedAt: flight.startedUpdatedAt } : {}
          );
          lastEngineError = undefined;
        } catch (error) {
          modelsError = error?.message || String(error);
          if (flight.showModelStatus) lastEngineError = modelsError;
        }
      }
      return { modelsError, quotaError };
    } finally {
      if (metadataProbeInFlight === flight) metadataProbeInFlight = undefined;
    }
  });
  return flight.promise;
}

async function maybeRefreshStaleModels() {
  if (modelRefreshPending || metadataProbeInFlight?.includeModels || Date.now() < nextModelRetryAt) return;
  modelRefreshPending = true;
  try {
    if (!store.isModelCacheStale()) return;
    const { modelsError } = await runMetadataProbe({ bypassCooldown: true, silent: true });
    if (!modelsError) return;
  } catch {
    // Keep serving the cached catalog if the background probe fails.
  } finally {
    modelRefreshPending = false;
  }
  nextModelRetryAt = Date.now() + MODEL_RETRY_COOLDOWN_MS;
}

function maybeScheduleQuotaRefresh(allJobs, nowMs = Date.now()) {
  if (metadataProbeInFlight || allJobs.some((job) => job.status === "running")) return;
  const record = store.loadRateLimits();
  if (!quotaRefreshAllowed(record.refresh, nowMs, { automatic: true })) return;
  const quota = buildQuotaView(record, nowMs);
  const { lastAttemptAtMs, lastSuccessAtMs } = record.refresh;
  if (quota.status === "unsupported") {
    if (lastAttemptAtMs === null || nowMs - lastAttemptAtMs >= QUOTA_UNSUPPORTED_RECHECK_MS) {
      void runMetadataProbe({ updateModels: false }).catch((error) => {
        process.emitWarning(`Could not refresh Codex quota (${error.code || error.name}).`);
      });
    }
    return;
  }
  if ((!quota.primary && !quota.secondary && !quota.credits) ||
      lastSuccessAtMs === null || nowMs - lastSuccessAtMs > QUOTA_REFRESH_INTERVAL_MS ||
      quota.primary?.resetPassed || quota.secondary?.resetPassed) {
    void runMetadataProbe({ updateModels: false }).catch((error) => {
      process.emitWarning(`Could not refresh Codex quota (${error.code || error.name}).`);
    });
  }
}

function extractSessionId(explicitSessionId, extra) {
  if (typeof explicitSessionId === "string" && explicitSessionId.trim()) {
    return explicitSessionId;
  }
  const meta = extra?._meta;
  const candidate =
    meta?.conversationId ||
    meta?.sessionId ||
    meta?.["com.google.antigravity/conversationId"] ||
    extra?.sessionId;
  return typeof candidate === "string" && candidate.trim() ? candidate : undefined;
}

function appSessionId(args, extra) {
  const sessionId = args.session_id ?? extractSessionId(undefined, extra);
  assertConversationScope(sessionId, extra);
  return sessionId;
}

function assertConversationScope(sessionId, extra) {
  if (sessionId === undefined) return;
  const meta = extra?._meta;
  const conversationIds = [meta?.["com.google.antigravity/conversationId"], meta?.conversationId];
  if (conversationIds.some((id) => typeof id === "string" && id.trim() && id !== sessionId)) {
    throw new Error("session_id does not match the current conversation");
  }
}

// 清理或删除任务时只比对会话 ID。传输层 sessionId 仅在没有会话 ID 时兜底。
function jobMutationSessionId(explicit, extra) {
  const meta = extra?._meta;
  const ids = [explicit, meta?.["com.google.antigravity/conversationId"], meta?.conversationId]
    .filter((id) => typeof id === "string" && id.trim());
  if (new Set(ids).size > 1) return null;
  return ids[0] ?? extractSessionId(undefined, extra);
}

// Compact snapshot for model-facing tools, bounded below Antigravity's 1 MiB limit.
function buildCompactSnapshot(selectedJobId, sessionId) {
  const snapshot = reconcileIfNeeded();
  const { jobs } = snapshot;
  const { engine, settings, board } = snapshotState(sessionId, snapshot);
  const sessionJobs = sessionId ? jobs.filter((job) => job.sessionId === sessionId) : [];
  const target = sessionJobs.find((job) => job.jobId === selectedJobId) ?? sessionJobs[0];
  return {
    engine,
    activeSessionId: sessionId,
    scope: "session",
    counts: {
      session: sessionJobs.length,
      all: jobs.length,
    },
    models: store.loadCachedModels(),
    settings,
    jobs: sessionJobs.slice(0, 20).map((job) => summarizeJob(job, false)),
    selectedJob: target ? { ...summarizeJob(target, false), events: [] } : null,
    board: board ? { seq: board.seq, pinCount: board.pins.length, messageCount: board.messages.length } : null,
  };
}

function compareActivity(a, b) {
  return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
}

function buildSessionDirectory(allJobs) {
  const sessions = new Map();
  const pending = new Set();
  for (const { sessionId, firstPinTitle, pinCount, messageCount, updatedAt } of
    listBoardSummaries(DATA_DIR, { includePinTitle: true })) {
    sessions.set(sessionId, { sessionId, label: firstPinTitle, jobCount: 0, runningCount: 0, pinCount, messageCount, updatedAt });
  }

  for (const job of [...allJobs].sort(compareActivity)) {
    const { sessionId } = job;
    if (!sessionId) continue;
    if (job.worktreePath || job.status === "running") pending.add(sessionId);
    let session = sessions.get(sessionId);
    if (!session) {
      session = { sessionId, label: "", jobCount: 0, runningCount: 0, pinCount: 0, messageCount: 0, updatedAt: job.updatedAt };
      sessions.set(sessionId, session);
    }
    if (!session.jobCount && job.title.trim()) session.label = job.title;
    session.jobCount += 1;
    if (job.status === "running") session.runningCount += 1;
    if (compareActivity(session, job) > 0) session.updatedAt = job.updatedAt;
  }

  return [...sessions.values()].sort(compareActivity)
    .filter((session, i) => i < 30 || pending.has(session.sessionId))
    .map((session) => ({ ...session, label: session.label || session.sessionId.slice(0, 12) }));
}

// Full snapshot for app-only sidebar polling with on-demand git and turn details.
async function buildAppSnapshot(selectedJobId, refreshGit, scope, sessionId,
  { includePrompts = false, includeResponses = false, snapshot = reconcileIfNeeded() } = {}) {
  const { jobs: allJobs } = snapshot;
  const sessionJobs = sessionId ? allJobs.filter((job) => job.sessionId === sessionId) : [];
  const effectiveScope = scope === "session" ? "session" : "all";
  const scopedJobs = effectiveScope === "session" ? sessionJobs : allJobs;
  const history = { clearable: 0, blockedByWorktree: 0, running: 0, cleanupCandidates: 0, otherSessionWorktrees: 0 };
  for (const job of scopedJobs) {
    const accessible = canAccessAppJob(job, effectiveScope, sessionId);
    if (job.status === "running") {
      history.running++;
    } else if (job.worktreePath) {
      history.blockedByWorktree++;
      if (!accessible) history.otherSessionWorktrees++;
      else if (!isWorktreeCleanupBusy(job)) history.cleanupCandidates++;
    } else if (accessible) {
      history.clearable++;
    }
  }
  // All History can list every job, but details for session jobs require that session's binding.
  const target =
    (selectedJobId ? scopedJobs.find((j) => j.jobId === selectedJobId && canAccessAppJob(j, effectiveScope, sessionId)) : null) ||
    sessionJobs[0] ||
    null;
  let selectedJob = null;

  if (target) {
    const targetWorkspace = formatJobWorkspace(target, { includePaths: true });
    let liveWorktreeDiff = null;
    if (refreshGit && (targetWorkspace.kind === "direct" || targetWorkspace.kind === "worktree")) {
      liveWorktreeDiff = await collectGitInfo(targetWorkspace.copyPath, target.worktreeBase);
    }
    const cleanupBusy = Boolean(target.worktreePath && isWorktreeCleanupBusy(target));
    selectedJob = {
      ...summarizeJob(target),
      canDelete: target.status !== "running" && !target.worktreePath,
      canCleanupWorktree: target.status !== "running" && Boolean(target.worktreePath) && !cleanupBusy,
      cleanupBusy,
      workspace: targetWorkspace,
      events: target.events.slice(-150),
      promptCount: target.prompts.length,
      ...(includePrompts ? { prompts: target.prompts } : {}),
      ...(includeResponses ? { responses: snapshotResponses(target) } : {}),
      diffStat: liveWorktreeDiff ? liveWorktreeDiff.diffStat : target.diffStat,
      diffText: liveWorktreeDiff ? liveWorktreeDiff.diffText : target.diffText,
      changedFiles: liveWorktreeDiff ? liveWorktreeDiff.changedFiles : target.changedFiles || [],
      isLiveWorktreeDiff: Boolean(liveWorktreeDiff),
      persistedDiffVersion: crypto.createHash("sha1")
        .update(JSON.stringify([target.diffText ?? "", target.diffStat ?? "", target.changedFiles || []]))
        .digest("hex").slice(0, 16),
    };
  }

  const { engine, settings, board } = snapshotState(sessionId, snapshot);
  return {
    version: VERSION,
    quota: buildQuotaView(store.loadRateLimits(), Date.now()),
    update: updateChecker.getUpdateView({ dismissedVersion: settings.dismissedUpdateVersion }),
    configServiceTier: readLocalConfigServiceTier(),
    engine,
    activeSessionId: sessionId,
    scope: effectiveScope,
    history,
    counts: {
      session: sessionJobs.length,
      all: allJobs.length,
    },
    sessions: buildSessionDirectory(allJobs),
    models: store.loadCachedModels(),
    settings,
    jobs: scopedJobs.slice(0, 40).map((job) => {
      const isCurrentSession = Boolean(sessionId && job.sessionId === sessionId);
      const includePaths = isCurrentSession || !job.sessionId;
      const workspace = formatJobWorkspace(job, { includePaths });
      const summary = summarizeJob(job, isCurrentSession);
      if (!isCurrentSession) delete summary.error;
      if (!includePaths) {
        delete summary.cwd;
        delete summary.worktreePath;
        delete summary.originRepoRoot;
      }
      const canDelete = job.status !== "running" && !job.worktreePath && canAccessAppJob(job, effectiveScope, sessionId);
      return { ...summary, workspace, canDelete };
    }),
    selectedJob,
    board,
    boardAgentNames: [...new Set(sessionJobs.map((j) => j.agentName))],
  };
}

function readMonitorHtml() {
  const custom = process.env.CODEX_OVERSEER_UI_HTML;
  const htmlPath = custom || path.join(PLUGIN_ROOT, "dist", "monitor.html");
  if (!fs.existsSync(htmlPath)) {
    return "<!doctype html><html><body><h3>Monitor UI not built yet. Run npm run build:ui</h3></body></html>";
  }
  return fs.readFileSync(htmlPath, "utf8");
}

function quoteWaitArg(value) {
  return process.platform === "win32"
    ? `'${String(value).replaceAll("'", "''")}'`
    : `'${String(value).replaceAll("'", "'\\''")}'`;
}

function formatJobReplyForModel(job, extraNote = "") {
  const effectiveTier = effectiveJobServiceTier(job);
  const lines = [
    `job_id: ${job.jobId}`,
    `agent_name: ${job.agentName}`,
    `status: ${job.status}`,
    `model: ${job.model} (reasoning_effort=${job.reasoningEffort}${effectiveTier ? `, service_tier=${effectiveTier}` : ""})`,
    `sandbox: ${job.sandbox}`,
    `whip_count: ${job.whipCount}`,
  ];
  if (job.threadId) lines.push(`thread_id: ${job.threadId}`);
  if (job.cwd) lines.push(`cwd: ${job.cwd}`);
  if (job.worktreePath) lines.push(`worktree: ${job.worktreePath}`);
  if (extraNote) lines.push(`note: ${extraNote}`);
  const response = job.lastResponse.length > MAX_MODEL_RESPONSE_CHARS
    ? `${sliceResponseText(job.lastResponse, MAX_MODEL_RESPONSE_CHARS)}\n（回复已截断，可在侧边栏查看更多）`
    : job.lastResponse;

  if (job.status === "running") {
    const script = path.join(PLUGIN_ROOT, "scripts", "wait-job.mjs");
    let keepaliveUntil = null;
    if (store.refreshSettings().cacheKeepAlive) {
      const turnStartedMs = Date.parse(job.prompts?.at(-1)?.ts || job.startedAt);
      const baseSec = Number.isFinite(turnStartedMs) ? Math.floor(turnStartedMs / 1000) : Math.floor(Date.now() / 1000);
      const deadlineSec = baseSec + 9 * 240 + 60;
      if (deadlineSec - Math.floor(Date.now() / 1000) >= 240) {
        keepaliveUntil = deadlineSec;
      }
    }
    lines.push(
      "\n任务仍在后台执行。请用 run_command 异步运行以下命令，收到完成通知后调用一次 codex_status。",
      `node ${quoteWaitArg(script)} --data-dir ${quoteWaitArg(DATA_DIR)} --job ${quoteWaitArg(job.jobId)} --whip ${job.whipCount}` +
        (keepaliveUntil ? ` --keepalive-until ${keepaliveUntil}` : "")
    );
    if (keepaliveUntil) lines.push('若返回 {"keepalive":1}，严禁输出正文或调用 codex_status，立即原样重跑同一条 wait-job.mjs 命令。');
  } else if (job.status === "completed") {
    if (job.diffStat) lines.push(`\ngit diff --stat:\n${job.diffStat.slice(0, 4000)}`);
    lines.push(`\n=== Codex 回复 ===\n${response || "(无文本输出)"}`);
  } else {
    lines.push(`\nerror: ${job.error?.slice(0, 1200) || "任务未完成"}`);
    if (response) lines.push(`\n部分输出:\n${response}`);
  }
  return lines.join("\n");
}

const server = new McpServer({
  name: "codex-overseer",
  version: VERSION,
});

server.registerResource(
  "codex-monitor-ui",
  APP_URI,
  {
    title: "Codex 监工控制台",
    description: "Minimalist light sidebar monitor and settings panel for official Codex app-server",
    mimeType: "text/html;profile=mcp-app",
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: "text/html;profile=mcp-app",
        text: readMonitorHtml(),
      },
    ],
  })
);

server.registerTool(
  "open_codex_monitor",
  {
    title: "Codex 监工",
    description:
      "Open or refresh the Codex Overseer monitor panel in the Antigravity side pane or sidebar, scoped to the current Antigravity conversation when session_id is provided.",
    inputSchema: {
      session_id: SESSION_ID_SCHEMA
        .describe("Current Antigravity Conversation ID so the side pane displays only this session's jobs by default."),
      job_id: z.string().optional().describe("Optional job_id to focus in the monitor UI"),
      dragon_speak_level: DRAGON_SPEAK_ENUM.optional().describe("Optional one-way Overseer Dragon-Speak level (L0-L3) to persist to settings.json and sync to the sidebar monitor."),
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "Codex 监工" },
          { type: "global", title: "Codex 监工" },
        ],
      },
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    if (args.dragon_speak_level !== undefined) {
      try {
        store.updateSettingsLocked((next) => {
          next.dragonSpeakLevel = args.dragon_speak_level;
        });
      } catch (error) {
        return textResult(`保存设置失败: ${error.message}`, true);
      }
    }
    const snap = buildCompactSnapshot(args.job_id, sid);
    setImmediate(maybeRefreshStaleModels);
    const activeModelPreset = snap.models.find((m) => m.id === snap.settings.model);
    const configTier = snap.settings.serviceTier ? null : readLocalConfigServiceTier();
    const tierPart = snap.settings.serviceTier
      ? `, ${formatServiceTierLabel(snap.settings.serviceTier, activeModelPreset)}`
      : configTier !== null
        ? `, 跟随配置(${configTier ? formatServiceTierLabel(configTier, activeModelPreset) : "标准"})`
        : "";
    const dragonSummary = args.dragon_speak_level !== undefined ? ` | 龙语: ${snap.settings.dragonSpeakLevel}` : "";
    const summary = `Codex 监工面板已刷新 | 默认配置: ${snap.settings.model} (${snap.settings.reasoningEffort}${tierPart}, ${snap.settings.sandbox}) | 引擎状态: ${snap.engine.state} | 本会话任务: ${snap.counts.session} / 全部: ${snap.counts.all} (施工中: ${snap.engine.runningJobs})${dragonSummary}`;
    return {
      content: [{ type: "text", text: appendDragonSpeakNote(summary, sid) }],
      structuredContent: snap,
    };
  }
);

server.registerTool(
  "codex_dispatch",
  {
    title: "派活给 Codex",
    description:
      "Dispatch a new task to the official native Codex runtime (`codex app-server`). Pass session_id (the current Antigravity Conversation ID) so the task stays scoped to this session in the sidebar monitor.",
    inputSchema: {
      prompt: z.string().min(1).describe("Detailed, structured task specification for Codex."),
      session_id: SESSION_ID_SCHEMA
        .describe("Current Antigravity Conversation ID to isolate this job to the active session."),
      title: z.string().optional().describe("Short human-readable title shown in the sidebar monitor."),
      agent_name: AGENT_NAME.optional().describe("Role name for this worker in the monitor and blackboard."),
      enable_board: z.boolean().optional().describe("Enable the conversation blackboard. Defaults to true with an explicit session_id."),
      worktree: z.boolean().optional().describe("Run writable jobs in a detached Git worktree created from HEAD."),
      cwd: z.string().optional().describe("Absolute working directory path for Codex."),
      sandbox: SANDBOX_ENUM.optional().describe(
        "Requested sandbox level (capped by the user's sidebar sandbox lock)."
      ),
      model: z
        .string()
        .optional()
        .describe("Optional one-off model override; omit to use the user's saved default model."),
      reasoning_effort: EFFORT_SCHEMA.optional().describe(
        "Optional one-off reasoning effort override; omit to use the user's saved default."
      ),
      service_tier: SERVICE_TIER_INPUT_SCHEMA.optional().describe(
        "Optional one-off speed tier override (e.g. standard/default, fast, priority, ultrafast, or auto/inherit to follow ~/.codex/config.toml); omit to use the user's saved default."
      ),
      developer_instructions: z
        .string()
        .optional()
        .describe("Optional developer role instructions passed to Codex."),
      wait_seconds: z
        .number()
        .min(0)
        .max(50)
        .optional()
        .describe("Max seconds to wait synchronously before returning an async running handle (default 25)."),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    const settings = store.refreshSettings();
    const drift = dragonSpeakTracker.interceptIfDrifted(sid, settings.dragonSpeakLevel);
    if (drift) return formatDispatchSyncGate(drift, "codex_dispatch");
    const { sandbox: effectiveSandbox, downgraded } = store.enforceSandbox(args.sandbox);

    const effectiveModel = (args.model || settings.model || DEFAULT_SETTINGS.model).trim();
    const modelPreset = store.loadCachedModels().find((m) => m.id === effectiveModel);
    const effectiveEffort = args.reasoning_effort
      ? args.reasoning_effort
      : resolveModelReasoningEffort(settings.reasoningEffort || DEFAULT_SETTINGS.reasoningEffort, modelPreset);
    const rawServiceTier = args.service_tier !== undefined ? args.service_tier : settings.serviceTier;
    const effectiveServiceTier = resolveModelServiceTier(rawServiceTier, modelPreset);
    const waitSec = args.wait_seconds ?? settings.maxWaitSeconds ?? 25;

    const jobId = `cx_${crypto.randomBytes(12).toString("hex")}`;
    const launchNonce = crypto.randomBytes(12).toString("hex");
    const now = new Date().toISOString();
    const job = {
      jobId,
      sessionId: sid,
      agentName: args.agent_name ?? defaultAgentName(jobId),
      enableBoard: Boolean(args.session_id) && args.enable_board !== false,
      developerInstructions: args.developer_instructions,
      ownerInstanceId: INSTANCE_ID,
      launchNonce,
      title: (args.title || args.prompt.split(/\r?\n/)[0] || "Codex 任务").slice(0, 60),
      cwd: path.resolve(args.cwd || process.cwd()),
      status: "running",
      whipCount: 0,
      model: effectiveModel,
      reasoningEffort: effectiveEffort,
      ...(effectiveServiceTier ? { serviceTier: effectiveServiceTier } : {}),
      sandbox: effectiveSandbox,
      startedAt: now,
      updatedAt: now,
      finishedAt: undefined,
      events: [],
      prompts: [{ whipCount: 0, text: args.prompt.slice(0, MAX_STORED_PROMPT_CHARS), ts: now }],
      responses: [],
      lastResponse: "",
      error: undefined,
      diffStat: "",
      diffText: "",
      changedFiles: [],
    };
    addJobEvent(
      job,
      "dispatch",
      `agent=${job.agentName} · model=${effectiveModel} · effort=${effectiveEffort}${
        effectiveServiceTier ? ` · tier=${formatServiceTierLabel(effectiveServiceTier, modelPreset)}` : ""
      } · sandbox=${effectiveSandbox}${
        downgraded ? " (已按安全锁降级)" : ""
      }`
    );
    store.writeTurnInput(jobId, 0, launchNonce, {
      version: 1, jobId, whipCount: 0, launchNonce, prompt: args.prompt,
      worktree: Boolean(args.worktree), isWhip: false,
      baseServiceTier: effectiveServiceTier,
      serviceTier: effectiveServiceTier,
      serviceTierMode: effectiveServiceTier ? "override" : "inherit",
      hasTurnServiceTierOverride: false,
    });
    try {
      store.updateJobs((jobs) => {
        if (isCleanupCwdBusy(jobs, job.cwd)) throw new Error("工作目录所在的 Worktree 正在清理，无法派发任务。");
        job.launchDeadlineAt = new Date(Date.now() + LAUNCH_CLAIM_DEADLINE_MS).toISOString();
        jobs.unshift(job);
        return [];
      });
    } catch (error) {
      cleanupJobSidecar(() => store.removeTurnInput(jobId, 0, launchNonce));
      throw error;
    }

    const launchFailed = launchRunner(job);
    if (!launchFailed && waitSec > 0) await store.waitForTurnCompletion(jobId, 0, waitSec);

    const extraNote = downgraded
      ? `注意：请求的 sandbox=${args.sandbox} 超出侧边栏安全锁上限，已强制降级为 ${effectiveSandbox}`
      : "";
    const latest = findJob(jobId, sid);
    return textResult(appendDragonSpeakNote(formatJobReplyForModel(latest || job, extraNote), sid), launchFailed);
  }
);

server.registerTool(
  "codex_whip",
  {
    title: "抽鞭子返工",
    description:
      "Send follow-up review feedback or rework instructions on an existing Codex thread. Reapplies the current sandbox ceiling, increments the whip counter, and supports async anti-timeout waiting.",
    inputSchema: {
      job_id: z.string().describe("The job_id previously returned by codex_dispatch."),
      session_id: SESSION_ID_SCHEMA.describe("Optional Antigravity Conversation ID to scope the job lookup."),
      prompt: z.string().min(1).describe("Specific bugs, failing tests, diff issues, and required fixes."),
      model: z.string().optional().describe("Optional model override for this rework turn."),
      reasoning_effort: EFFORT_SCHEMA.optional().describe("Optional effort override for this rework turn."),
      service_tier: SERVICE_TIER_INPUT_SCHEMA.optional().describe(
        "Optional one-off speed tier override for this rework turn only (e.g. standard/default, fast, priority, ultrafast, or auto/inherit to follow ~/.codex/config.toml). Does not change the job's baseline tier for later turns."
      ),
      wait_seconds: z.number().min(0).max(50).optional().describe("Max seconds to wait synchronously (default 25)."),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    const settings = store.refreshSettings();
    const drift = dragonSpeakTracker.interceptIfDrifted(sid, settings.dragonSpeakLevel);
    if (drift) return formatDispatchSyncGate(drift, "codex_whip");

    const launchNonce = crypto.randomBytes(12).toString("hex");
    let job;
    let nextWhip;
    let rejection = jobNotFound(args.job_id);
    let downgraded = false;
    try {
      store.updateJobs((jobs) => {
        const target = findScopedJob(jobs, args.job_id, sid);
        if (!target || (target.enableBoard && target.sessionId !== sid)) return;
        let message;
        if (!target.threadId) {
          message = `任务 ${args.job_id} 尚无 threadId，无法续接返工。`;
        } else if (target.status === "running") {
          message = `任务 ${args.job_id} 仍在运行中，请先等待完成或中止后再返工。`;
        } else if (isCleanupCwdBusy(jobs, target.cwd)) {
          message = "工作目录所在的 Worktree 正在清理，无法续接返工。";
        } else if (target.originRepoRoot && (!target.worktreePath || target.worktreeCleanupOwner ||
            target.cwd !== target.worktreePath || !fs.existsSync(target.worktreePath))) {
          message = `任务 ${args.job_id} 的独立 worktree 不可用，无法续接返工。`;
        }
        if (message) {
          rejection = textResult(message, true);
          return;
        }

        const policy = store.enforceSandbox(target.sandbox);
        target.sandbox = policy.sandbox;
        downgraded = policy.downgraded;
        const switchedModel = Boolean(args.model?.trim() && args.model.trim() !== target.model);
        if (args.model?.trim()) target.model = args.model.trim();
        const modelPreset = store.loadCachedModels().find((m) => m.id === target.model);
        if (args.reasoning_effort) {
          target.reasoningEffort = args.reasoning_effort;
        } else if (switchedModel) {
          target.reasoningEffort = resolveModelReasoningEffort(target.reasoningEffort, modelPreset);
        }
        if (args.model?.trim() && target.serviceTier) {
          target.serviceTier = resolveModelServiceTier(target.serviceTier, modelPreset);
        }
        const hasTurnServiceTierOverride = args.service_tier !== undefined;
        let effectiveTurnTier;
        if (hasTurnServiceTierOverride) {
          effectiveTurnTier = resolveModelServiceTier(args.service_tier, modelPreset);
          target.turnServiceTier = effectiveTurnTier;
        } else {
          delete target.turnServiceTier;
          effectiveTurnTier = target.serviceTier ? resolveModelServiceTier(target.serviceTier, modelPreset) : "";
        }
        delete target.resolvedServiceTier;
        // Archive the latest turn before clearing the per-turn fields.
        const previous = target.responses.find(({ whipCount }) => whipCount === target.whipCount);
        if (previous && target.lastResponse.length > previous.text.length) {
          previous.text = archiveResponseText(target.lastResponse);
        } else if (target.responses.length === 0 && (target.lastResponse || target.error)) {
          target.responses.push(buildTurnResponse(target, archiveResponseText(target.lastResponse)));
        }

        const { jobId } = target;
        nextWhip = target.whipCount + 1;
        // Stage the input while the old turn is still the committed record.
        store.writeTurnInput(jobId, nextWhip, launchNonce, {
          version: 1, jobId, whipCount: nextWhip, launchNonce, prompt: args.prompt,
          worktree: false, isWhip: true,
          baseServiceTier: target.serviceTier || "",
          serviceTier: effectiveTurnTier,
          serviceTierMode: effectiveTurnTier ? "override" : "inherit",
          hasTurnServiceTierOverride,
        });
        target.whipCount = nextWhip;
        target.status = "running";
        target.ownerInstanceId = INSTANCE_ID;
        target.launchNonce = launchNonce;
        target.launchDeadlineAt = new Date(Date.now() + LAUNCH_CLAIM_DEADLINE_MS).toISOString();
        delete target.runnerPid;
        delete target.heartbeatAt;
        delete target.abortRequestedAt;
        delete target.error;
        delete target.finishedAt;
        target.lastResponse = "";
        target.diffStat = "";
        target.diffText = "";
        target.changedFiles = [];
        const whipTierNote = hasTurnServiceTierOverride
          ? ` [tier=${formatServiceTierLabel(effectiveTurnTier, modelPreset)}]`
          : "";
        addJobEvent(target, "whip", `第 ${nextWhip} 鞭返工${whipTierNote}：${args.prompt.slice(0, 220)}`);
        target.prompts = [...target.prompts, {
          whipCount: nextWhip,
          text: args.prompt.slice(0, MAX_STORED_PROMPT_CHARS),
          ts: target.updatedAt,
        }].slice(-MAX_PROMPTS_PER_JOB);
        job = target;
        return [];
      });
    } catch (error) {
      if (nextWhip !== undefined) cleanupJobSidecar(() => store.removeTurnInput(args.job_id, nextWhip, launchNonce));
      throw error;
    }
    if (!job) {
      rejection.content[0].text = appendDragonSpeakNote(rejection.content[0].text, sid);
      return rejection;
    }

    const waitSec = args.wait_seconds ?? settings.maxWaitSeconds ?? 25;
    const launchFailed = launchRunner(job);
    if (!launchFailed && waitSec > 0) await store.waitForTurnCompletion(job.jobId, nextWhip, waitSec);

    const extraNote = downgraded ? `注意：该任务的沙箱上限已按侧边栏安全锁降级为 ${job.sandbox}` : "";
    const latest = findJob(job.jobId, sid);
    return textResult(appendDragonSpeakNote(formatJobReplyForModel(latest || job, extraNote), sid), launchFailed);
  }
);

server.registerTool(
  "codex_status",
  {
    title: "查询 Codex 任务状态",
    description:
      "Check job status and read the final response and git diff summary. Omit job_id to list recent jobs. Use codex_trace to inspect execution events.",
    inputSchema: {
      job_id: z.string().optional().describe("Specific job_id to inspect; omit to list recent jobs."),
      session_id: SESSION_ID_SCHEMA.describe("Optional Antigravity Conversation ID to scope the lookup or list."),
      wait_seconds: z
        .number()
        .min(0)
        .max(50)
        .optional()
        .describe("If the job is still running, wait up to this many seconds before returning."),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    const jobs = checkedJobs(reconcileIfNeeded());
    if (!args.job_id) {
      const list = sid ? jobs.filter((job) => job.sessionId === sid) : jobs;
      const cachedModels = list.length > 0 ? store.loadCachedModels() : [];
      const listText =
        list.length === 0
          ? sid
            ? "当前会话没有 Codex 任务记录。"
            : "当前没有 Codex 任务记录。"
          : list
              .slice(0, 15)
              .map(
                (j) => {
                  const tier = effectiveJobServiceTier(j);
                  const preset = cachedModels.find((m) => m.id === j.model);
                  const tierPart = tier && tier !== "default" ? `/${formatServiceTierLabel(tier, preset)}` : "";
                  return `- ${j.jobId} [${j.status}] ${j.agentName} · ${j.title} (${j.model}/${j.reasoningEffort}${tierPart}, whip=${j.whipCount})`;
                }
              )
              .join("\n");
      return textResult(appendDragonSpeakNote(listText, sid));
    }

    const job = findScopedJob(jobs, args.job_id, sid);
    if (!job) {
      const result = jobNotFound(args.job_id);
      result.content[0].text = appendDragonSpeakNote(result.content[0].text, sid);
      return result;
    }

    let latest = job;
    if (job.status === "running" && (args.wait_seconds ?? 0) > 0) {
      await store.waitForTurnCompletion(job.jobId, job.whipCount, args.wait_seconds);
      latest = findJob(job.jobId, sid) || job;
    }
    return textResult(appendDragonSpeakNote(formatJobReplyForModel(latest), sid));
  }
);

server.registerTool(
  "codex_trace",
  {
    title: "查看 Codex 执行轨迹",
    description: "Read retained execution events for a job in chronological order. Filter by event types and paginate with next_offset.",
    inputSchema: {
      job_id: z.string().trim().min(1).describe("The job_id to inspect."),
      session_id: SESSION_ID_SCHEMA.describe("Optional Antigravity Conversation ID to scope the lookup."),
      types: z.array(z.string().trim().min(1)).optional()
        .describe("Include only these types, e.g. cmd, patch, tool, search, think, error, agent, delta, dispatch, whip, done, abort."),
      offset: z.number().int().min(0).optional().describe("Number of matching events to skip (default 0)."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum events to return (default 30)."),
    },
  },
  async (args, extra) => {
    const { job_id, types, offset = 0, limit = 30 } = args;
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    const job = findJob(job_id, sid);
    if (!job) return jobNotFound(job_id);
    const typeFilter = types ? new Set(types) : null;
    const matches = typeFilter ? job.events.filter((event) => typeFilter.has(event.type)) : job.events;
    const page = matches.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const lines = [
      `job_id: ${job_id} | total_matching: ${matches.length} | offset: ${offset} | returned: ${page.length}`,
      ...page.map((event) => `${event.ts} [${event.type}] ${event.text}`),
      nextOffset < matches.length ? `next_offset: ${nextOffset}` : "next_offset: none",
    ];
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);

server.registerTool(
  "codex_abort",
  {
    title: "中止 Codex 任务",
    description: "Request a running Codex task to stop via its detached runner.",
    inputSchema: {
      job_id: z.string().describe("Running job_id to abort."),
      session_id: SESSION_ID_SCHEMA.describe("Optional Antigravity Conversation ID to scope the lookup."),
      reason: z.string().optional().describe("Reason for aborting."),
      whip_count: z.number().int().min(0).optional(),
    },
  },
  async (args, extra) => {
    const sid = extractSessionId(args.session_id, extra);
    assertConversationScope(sid, extra);
    const result = abortJob(args.job_id, sid, args.reason || "Cancelled by overseer", args.whip_count);
    return result ? textResult(result.message, !result.ok) : jobNotFound(args.job_id);
  }
);

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError } : {}) };
}

function formatDispatchSyncGate(drift, toolName) {
  return textResult(
    `${drift.code}: The sidebar Dragon-Speak level changed from ${drift.previousLevel} to ${drift.level}. ` +
    `${toolName} was NOT executed. No job or turn was created. ` +
    `Rewrite the prompt using the directive below and retry once in the same turn.\n\n${drift.note}`
  );
}

function formatBoardSyncGate(drift) {
  const result = textResult(JSON.stringify({
    code: drift.code,
    previous_level: drift.previousLevel,
    level: drift.level,
    posted: false,
  }));
  result.content.push({
    type: "text",
    text: `The sidebar Dragon-Speak level changed from ${drift.previousLevel} to ${drift.level}. ` +
      `The message was NOT posted. Rewrite body using the directive below and retry once in the same turn.\n\n${drift.note}`,
  });
  return result;
}

function appendDragonSpeakNote(text, sessionId) {
  const note = dragonSpeakTracker.formatNote(sessionId, store.refreshSettings().dragonSpeakLevel);
  return note ? `${text}\n\n${note}` : text;
}

function withDragonSpeakContent(text, sessionId) {
  const result = textResult(text);
  const note = dragonSpeakTracker.formatNote(sessionId, store.refreshSettings().dragonSpeakLevel);
  if (note) result.content.push({ type: "text", text: note });
  return result;
}

server.registerTool("codex_worktree_cleanup", {
  description: "Remove a terminal job's detached Git worktree after integration. Use force only with explicit user authorization to discard changes, lose unmerged commits or remove an orphaned worktree.",
  inputSchema: {
    job_id: z.string().min(1),
    session_id: SESSION_ID_SCHEMA,
    force: z.boolean().optional().describe("Requires explicit user authorization to discard changes or remove an orphaned worktree."),
  },
}, async ({ job_id, session_id, force }, extra) => {
  const sid = jobMutationSessionId(session_id, extra);
  if (sid === null) return jobNotFound(job_id);
  const res = await cleanupJobWorktree({ source: "model", jobId: job_id, sessionId: sid, force });
  if (res.code === "NO_WORKTREE") return { ...textResult(res.message), isError: false };
  return res.code === "NOT_FOUND" ? jobNotFound(job_id) : textResult(res.message, !res.ok);
});

server.registerTool("board_read", {
  description: "Read the explicit conversation's pinned contracts and messages. For incremental reads, advance since_seq using the last returned message.",
  inputSchema: { session_id: REQUIRED_SESSION_ID, ...boardReadFields },
}, ({ session_id, since_seq, limit = 30 }, extra) => {
  assertConversationScope(session_id, extra);
  return withDragonSpeakContent(JSON.stringify(readBoard(DATA_DIR, session_id, { sinceSeq: since_seq, limit })), session_id);
});

server.registerTool("board_post", {
  description: "Post a message to the explicit conversation's blackboard.",
  inputSchema: {
    session_id: REQUIRED_SESSION_ID,
    ...boardPostFields,
    from: z.string().trim().min(1).max(80).optional(),
  },
}, ({ session_id, from = "overseer", ...message }, extra) => {
  assertConversationScope(session_id, extra);
  const { dragonSpeakLevel } = store.refreshSettings();
  const drift = dragonSpeakTracker.interceptIfDrifted(session_id, dragonSpeakLevel);
  if (drift) return formatBoardSyncGate(drift);

  const { seq } = postBoardMessage(DATA_DIR, session_id, { ...message, from });
  return withDragonSpeakContent(JSON.stringify({ seq }), session_id);
});

server.registerTool("board_pin", {
  description: "Pin or update a contract or decision for the explicit conversation.",
  inputSchema: { session_id: REQUIRED_SESSION_ID, ...boardPinFields },
}, ({ session_id, ...pin }, extra) => {
  assertConversationScope(session_id, extra);
  const { key } = upsertBoardPin(DATA_DIR, session_id, { ...pin, updatedBy: "overseer" });
  return textResult(JSON.stringify({ key }));
});

server.registerTool("board_clear", {
  description:
    "Clear or selectively prune pins and messages for the explicit conversation. Omit optional filters to clear everything, pass target ('pins' | 'messages' | 'all') to clear one section, or pass pin_keys / message_seqs / before_seq to remove specific entries.",
  inputSchema: z.object({ session_id: REQUIRED_SESSION_ID, ...boardClearFields }).strict(),
}, ({ session_id, ...options }, extra) => {
  assertConversationScope(session_id, extra);
  try {
    const summary = clearBoard(DATA_DIR, session_id, options);
    return textResult(JSON.stringify(summary));
  } catch (error) {
    if (error instanceof StoreCorruptError) return textResult(error.message, true);
    return textResult(`清理黑板失败: ${error?.message || String(error)}`, true);
  }
});

// ================= App-only hidden tools =================
const APP_ONLY_META = { ui: { visibility: ["app"] } };
const SCOPE_ENUM = z.enum(["session", "all"]);
const APP_SNAPSHOT_SELECTION = {
  selected_job_id: z.string().optional(),
  scope: SCOPE_ENUM.optional(),
  session_id: SESSION_ID_SCHEMA,
};

server.registerTool("app_board_post", {
  description: "Post a user message to the bound conversation.",
  inputSchema: { session_id: REQUIRED_SESSION_ID, ...boardPostFields },
  _meta: APP_ONLY_META,
}, ({ session_id, ...message }, extra) => {
  assertConversationScope(session_id, extra);
  postBoardMessage(DATA_DIR, session_id, { ...message, from: "user" });
  return textResult("Posted.");
});

server.registerTool("app_board_pin", {
  description: "Pin a user decision to the bound conversation.",
  inputSchema: { session_id: REQUIRED_SESSION_ID, ...boardPinFields },
  _meta: APP_ONLY_META,
}, ({ session_id, ...pin }, extra) => {
  assertConversationScope(session_id, extra);
  upsertBoardPin(DATA_DIR, session_id, { ...pin, updatedBy: "user" });
  return textResult("Pinned.");
});

server.registerTool("app_board_unpin", {
  description: "Unpin a card from the bound conversation.",
  inputSchema: { session_id: REQUIRED_SESSION_ID, key: boardPinFields.key },
  _meta: APP_ONLY_META,
}, ({ session_id, key }, extra) => {
  assertConversationScope(session_id, extra);
  removeBoardPin(DATA_DIR, session_id, key);
  return textResult("Unpinned.");
});

server.registerTool("app_board_clear", {
  description: "Clear pins and messages from the bound conversation.",
  inputSchema: { session_id: REQUIRED_SESSION_ID },
  _meta: APP_ONLY_META,
}, ({ session_id }, extra) => {
  assertConversationScope(session_id, extra);
  clearBoard(DATA_DIR, session_id);
  return textResult("Board cleared.");
});

server.registerTool(
  "app_get_snapshot",
  {
    title: "App Snapshot",
    description: "Internal UI polling endpoint.",
    inputSchema: {
      job_id: z.string().optional(),
      refresh_git: z.boolean().optional(),
      include_prompts: z.boolean().optional(),
      include_responses: z.boolean().optional(),
      scope: SCOPE_ENUM.optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    const snapshot = reconcileIfNeeded();
    const snap = await buildAppSnapshot(
      args?.job_id,
      Boolean(args?.refresh_git),
      args.scope ?? "session",
      sid,
      { snapshot, includePrompts: args.include_prompts, includeResponses: args.include_responses }
    );
    setImmediate(() => {
      void maybeRefreshStaleModels();
      if (!snapshot.error) maybeScheduleQuotaRefresh(snapshot.jobs);
    });
    updateChecker.maybeScheduleCheck();
    return { content: [{ type: "text", text: "ok" }], structuredContent: snap };
  }
);

server.registerTool("app_refresh_quota", {
  title: "App Refresh Quota",
  description: "Refresh Codex account quota for the sidebar.",
  inputSchema: APP_SNAPSHOT_SELECTION,
  _meta: APP_ONLY_META,
}, async (args, extra) => {
  const sid = appSessionId(args, extra);
  const { quotaError } = await runMetadataProbe({ updateModels: false });
  const snap = await buildAppSnapshot(args.selected_job_id, false, args.scope ?? (sid ? "session" : "all"), sid);
  return { ...textResult(quotaError || "ok", Boolean(quotaError)), structuredContent: snap };
});

server.registerTool("app_dismiss_update", {
  title: "App Dismiss Update",
  description: "Dismiss the indicated release if it is still available.",
  inputSchema: { version: z.string().min(1), ...APP_SNAPSHOT_SELECTION },
  _meta: APP_ONLY_META,
}, async (args, extra) => {
  const sid = appSessionId(args, extra);
  const matchesAvailableUpdate = ({ dismissedUpdateVersion }) =>
    updateChecker.getUpdateView({ dismissedVersion: dismissedUpdateVersion }).availableUpdate?.version === args.version;
  if (matchesAvailableUpdate(store.refreshSettings())) {
    try {
      store.updateSettingsLocked((next) => {
        if (matchesAvailableUpdate(next)) next.dismissedUpdateVersion = args.version;
      });
    } catch (error) {
      return textResult(`保存更新设置失败: ${error.message}`, true);
    }
  }
  const snap = await buildAppSnapshot(args.selected_job_id, false, args.scope ?? (sid ? "session" : "all"), sid);
  return { ...textResult("ok"), structuredContent: snap };
});

server.registerTool(
  "app_update_settings",
  {
    title: "App Update Settings",
    description: "Persist Codex defaults, Dragon-Speak level, Markdown display and cache keepalive preferences.",
    inputSchema: {
      model: z.string().min(1).optional(),
      reasoning_effort: EFFORT_SCHEMA.optional(),
      service_tier: SERVICE_TIER_INPUT_SCHEMA.optional(),
      sandbox: SANDBOX_ENUM.optional(),
      dragon_speak_level: DRAGON_SPEAK_ENUM.optional(),
      render_markdown: z.boolean().optional(),
      cache_keep_alive: z.boolean().optional(),
      max_wait_seconds: z.number().min(5).max(50).optional(),
      selected_job_id: z.string().optional(),
      scope: SCOPE_ENUM.optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    try {
      store.updateSettingsLocked((next) => {
        const prevModel = next.model;
        if (args.model) next.model = args.model.trim();
        if (args.reasoning_effort) {
          next.reasoningEffort = args.reasoning_effort;
        } else if (args.model && next.model !== prevModel) {
          const modelPreset = store.loadCachedModels().find((m) => m.id === next.model);
          next.reasoningEffort = resolveModelReasoningEffort(next.reasoningEffort, modelPreset);
        }
        if (args.service_tier !== undefined || (args.model && next.serviceTier)) {
          const modelPreset = store.loadCachedModels().find((m) => m.id === next.model);
          next.serviceTier = resolveModelServiceTier(args.service_tier ?? next.serviceTier, modelPreset);
        }
        if (args.sandbox) next.sandbox = args.sandbox;
        if (args.dragon_speak_level !== undefined) next.dragonSpeakLevel = args.dragon_speak_level;
        if (args.render_markdown !== undefined) next.renderMarkdown = args.render_markdown;
        if (args.cache_keep_alive !== undefined) next.cacheKeepAlive = args.cache_keep_alive;
        if (args.max_wait_seconds !== undefined) next.maxWaitSeconds = args.max_wait_seconds;
      });
    } catch (error) {
      return textResult(`保存设置失败: ${error.message}`, true);
    }
    const snap = await buildAppSnapshot(args.selected_job_id, false, args.scope || (sid ? "session" : "all"), sid);
    if (args.dragon_speak_level !== undefined) {
      snap.dragonSpeakContextText = dragonSpeakTracker.getContextText(snap.settings.dragonSpeakLevel);
    }
    return { content: [{ type: "text", text: "saved" }], structuredContent: snap };
  }
);

server.registerTool("app_ack_dragon_context", {
  description: "Acknowledge Dragon-Speak context attached by the app.",
  inputSchema: { session_id: SESSION_ID_SCHEMA, level: DRAGON_SPEAK_ENUM, revision: z.number().int().min(0).optional() },
  _meta: APP_ONLY_META,
}, (args, extra) => {
  const hostSid = extractSessionId(undefined, extra);
  assertConversationScope(args.session_id, extra);
  const targetSid = hostSid ?? args.session_id;
  const current = store.refreshSettings();
  const isFresh = current.dragonSpeakLevel === args.level &&
    (args.revision === undefined || current.revision === args.revision);
  if (isFresh && targetSid) {
    dragonSpeakTracker.markSynced(targetSid, args.level);
  }
  return {
    content: [{ type: "text", text: isFresh ? "ok" : "stale" }],
    structuredContent: {
      synced: Boolean(isFresh && targetSid),
      stale: !isFresh,
      level: current.dragonSpeakLevel,
      revision: current.revision,
      contextText: !isFresh ? dragonSpeakTracker.getContextText(current.dragonSpeakLevel) : undefined,
    },
  };
});

server.registerTool(
  "app_control_engine",
  {
    title: "App Control Engine",
    description: "Refresh the model catalog and account quota with a one-shot Codex app-server. Legacy start and restart refresh the catalog. Stop cancels an active refresh.",
    inputSchema: {
      action: z.enum(["refresh_models", "start", "stop", "restart"]),
      ...APP_SNAPSHOT_SELECTION,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    let error;
    if (args.action === "stop") {
      metadataProbeInFlight?.client.dispose("已在侧边栏取消刷新", true);
      metadataProbeInFlight = undefined;
      lastEngineError = undefined;
    } else {
      ({ modelsError: error } = await runMetadataProbe({ bypassCooldown: true, updateModels: true }));
    }
    const snap = await buildAppSnapshot(args.selected_job_id, false, args.scope || (sid ? "session" : "all"), sid);
    return { ...textResult(error || "ok", Boolean(error)), structuredContent: snap };
  }
);

server.registerTool(
  "app_abort_job",
  {
    title: "App Abort Job",
    description: "Abort a running job from the sidebar UI.",
    inputSchema: {
      job_id: z.string(),
      whip_count: z.number().int().min(0).optional(),
      scope: SCOPE_ENUM.optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = appSessionId(args, extra);
    const scope = args.scope || (sid ? "session" : "all");
    if (scope === "session" && !sid) return jobNotFound(args.job_id);
    const result = abortJob(args.job_id, sid, "用户在侧边栏一键急停", args.whip_count);
    if (!result) return jobNotFound(args.job_id);
    const snap = await buildAppSnapshot(args.job_id, false, scope, sid);
    return { ...textResult(result.message, !result.ok), structuredContent: snap };
  }
);

server.registerTool("app_cleanup_worktrees_batch", {
  title: "App Cleanup Worktrees",
  description: "Run or inspect a safe cleanup slice for terminal worktrees in the bound sidebar context.",
  inputSchema: z.object({
    ...APP_SNAPSHOT_SELECTION,
    action: z.enum(["start", "status", "continue", "cancel"]),
    request_id: z.string().trim().min(1).max(128).optional(),
    batch_id: z.string().uuid().optional(),
    cursor: z.string().uuid().optional(),
  }).strict(),
  _meta: APP_ONLY_META,
}, async (args, extra) => {
  const sid = jobMutationSessionId(args.session_id, extra);
  const scope = args.scope ?? (sid ? "session" : "all");
  if (sid === null || (scope === "session" && !sid)) return textResult("会话冲突或未绑定，无法操作清理批次。", true);
  const start = args.action === "start";
  if (Boolean(args.request_id) !== start || Boolean(args.batch_id) === start ||
      Boolean(args.cursor) !== (args.action === "continue")) {
    return textResult("清理动作与请求标识、批次标识或续跑凭据不匹配。", true);
  }
  const batch = worktreeBatch[args.action]({
    sessionId: sid, scope, batchId: args.batch_id, requestId: args.request_id, cursor: args.cursor,
  });
  const snapshot = args.action === "status" ? {} : await buildAppSnapshot(args.selected_job_id, false, scope, sid);
  return {
    ...textResult(batch.error ?? batch.phase, batch.phase === "failed"),
    structuredContent: { ...snapshot, batch },
  };
});

server.registerTool("app_cleanup_worktree", {
  title: "App Cleanup Worktree",
  description: "Check or clean a terminal job's worktree using the current sidebar selection and confirmation.",
  inputSchema: {
    job_id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    scope: SCOPE_ENUM.optional(),
    session_id: SESSION_ID_SCHEMA,
    force: z.boolean().optional(),
    whip_count: z.number().int().min(0),
    confirmation: z.string().optional(),
  },
  _meta: APP_ONLY_META,
}, async (args, extra) => {
  const sid = jobMutationSessionId(args.session_id, extra);
  if (sid === null) return jobNotFound(args.job_id);
  const scope = args.scope ?? (sid ? "session" : "all");
  const res = await cleanupJobWorktree({
    source: "app", jobId: args.job_id, sessionId: sid, scope,
    whipCount: args.whip_count, force: args.force, confirmation: args.confirmation,
  });
  if (res.code === "NOT_FOUND") return jobNotFound(args.job_id);
  // 无归属历史任务不应让传输层 sessionId 改变侧栏当前绑定的会话。
  const snapshot = reconcileIfNeeded();
  const snapshotSid = scope === "all" && !args.session_id &&
    !snapshot.jobs.find((job) => job.jobId === args.job_id)?.sessionId ? undefined : sid;
  return {
    ...textResult(res.message, !res.ok),
    structuredContent: { ...await buildAppSnapshot(args.job_id, false, scope, snapshotSid, { snapshot }), cleanup: res },
  };
});

server.registerTool(
  "app_delete_job",
  {
    title: "App Delete Job",
    description: "Delete a terminal job record from history.",
    inputSchema: {
      job_id: z.string(),
      scope: SCOPE_ENUM.optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = jobMutationSessionId(args.session_id, extra);
    if (sid === null) return jobNotFound(args.job_id);
    const scope = args.scope || (sid ? "session" : "all");
    let job;
    store.updateJobs((jobs) => {
      job = jobs.find((j) => j.jobId === args.job_id && canAccessAppJob(j, scope, sid));
      if (!job || job.status === "running" || job.worktreePath) return;
      jobs.splice(jobs.indexOf(job), 1);
      return [];
    }, { preserveHistory: true });
    if (!job) return jobNotFound(args.job_id);
    if (job.status === "running" || job.worktreePath) {
      const snap = await buildAppSnapshot(args.job_id, false, scope, sid);
      return {
        isError: true,
        content: [{ type: "text", text: job.status === "running"
          ? "请先中止运行中的任务，再删除记录"
          : "请先合并改动并清理独立 worktree，再删除记录" }],
        structuredContent: snap,
      };
    }
    const snap = await buildAppSnapshot(undefined, false, scope, sid);
    return { content: [{ type: "text", text: "deleted" }], structuredContent: snap };
  }
);

server.registerTool(
  "app_clear_history",
  {
    title: "App Clear History",
    description: "Clear terminal history for the bound session, or unscoped history in the All History view.",
    inputSchema: {
      scope: SCOPE_ENUM.optional(),
      session_id: SESSION_ID_SCHEMA,
    },
    _meta: APP_ONLY_META,
  },
  async (args, extra) => {
    const sid = jobMutationSessionId(args.session_id, extra);
    if (sid === null) return textResult("会话冲突，无法清空历史。", true);
    const scope = args.scope || (sid ? "session" : "all");
    if (scope === "all" || sid) {
      store.updateJobs((jobs) => {
        const retained = jobs.filter((job) => job.status === "running" || job.worktreePath ||
          !canAccessAppJob(job, scope, sid));
        if (retained.length === jobs.length) return;
        jobs.splice(0, jobs.length, ...retained);
        return [];
      }, { preserveHistory: true });
    }
    const snap = await buildAppSnapshot(undefined, false, scope, sid);
    return { content: [{ type: "text", text: "cleared" }], structuredContent: snap };
  }
);

const shutdown = (reason) => {
  try {
    metadataProbeInFlight?.client.dispose(reason, true);
  } finally {
    process.exit(0);
  }
};
process.on("SIGINT", () => shutdown("Proxy SIGINT"));
process.on("SIGTERM", () => shutdown("Proxy SIGTERM"));
process.stdin.on("end", () => shutdown("MCP stdin EOF"));
process.stdin.on("close", () => shutdown("MCP stdin closed"));

try {
  const { unclaimed } = store.reconcileStaleJobs({ relaunchUnclaimed: true });
  for (const job of unclaimed) launchRunner(job);
} catch (error) {
  // Keep the MCP server available even if jobs.json is corrupt; writes will surface the error.
  process.emitWarning(`Startup job recovery failed (${error.code || error.name}): ${error.message}`);
}
try {
  store.sweepExpiredTurnInputs();
} catch (error) {
  process.emitWarning(`Startup turn input sweep failed (${error.code || error.name}).`);
}

setInterval(() => reconcileIfNeeded({ background: true }), 1_000).unref();

const transport = new StdioServerTransport();
await server.connect(transport);
