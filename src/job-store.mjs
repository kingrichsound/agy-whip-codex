import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { DEFAULT_DRAGON_SPEAK_LEVEL, normalizeDragonSpeakLevel } from "./dragon-speak.mjs";
import { sanitizeRateLimitsRecord } from "./rate-limits.mjs";
import { parseSemver } from "./update-check.mjs";

const MAX_HISTORY_JOBS = 50;
const MAX_EVENTS_PER_JOB = 200;
const MAX_PROMPTS_PER_JOB = 20;
const MAX_STORED_PROMPT_CHARS = 32_000;
const MAX_RESPONSES_PER_JOB = 20;
const MAX_STORED_TURN_RESPONSE_CHARS = 32_000;
const MAX_LATEST_RESPONSE_CHARS = 60_000;
const MAX_SNAPSHOT_RESPONSES_BYTES = 240_000;
const MAX_STORED_RESPONSE_CHARS = 120_000;
const MAX_MODEL_RESPONSE_CHARS = 16_000;
const MAX_DIFF_CHARS = 40_000;
const DIFF_TRUNCATION_MARKER = "\n\n... [diff 已截断，超过 40000 字符]";
const HISTORY_RESPONSE_TRUNCATION = "\n\n…（该轮历史回复已截断）";
const LATEST_RESPONSE_TRUNCATION = "\n\n…（该轮回复已截断）";
const SNAPSHOT_RESPONSE_TRUNCATION = "\n\n…（超出侧边栏快照体积上限，已截断）";
const MAX_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_SETTINGS = {
  model: "gpt-6.2-sol",
  reasoningEffort: "high",
  serviceTier: "",
  sandbox: "workspace-write",
  approvalPolicy: "never",
  maxWaitSeconds: 25,
  dragonSpeakLevel: DEFAULT_DRAGON_SPEAK_LEVEL,
  renderMarkdown: true,
  dismissedUpdateVersion: "",
  revision: 0,
};

const DEFAULT_SPEED_TIERS = [
  { id: "priority", name: "Fast", description: "2x speed, increased usage" },
  { id: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work." },
];

const DEFAULT_MODEL_PRESETS = [
  {
    id: "gpt-6.2-sol",
    displayName: "GPT-6.2-Sol",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    serviceTiers: DEFAULT_SPEED_TIERS,
  },
  {
    id: "gpt-6.2-astra",
    displayName: "GPT-6.2-Astra",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    serviceTiers: DEFAULT_SPEED_TIERS,
  },
  {
    id: "gpt-6.1-sol",
    displayName: "GPT-6.1-Sol",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    serviceTiers: DEFAULT_SPEED_TIERS,
  },
  {
    id: "gpt-5.6-sol",
    displayName: "GPT-5.6-Sol",
    efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
    serviceTiers: [{ id: "priority", name: "Fast", description: "1.5x speed, increased usage" }],
  },
];

const EFFORT_SCHEMA = z.string().trim().regex(/^[a-z0-9_-]{1,32}$/);
const SERVICE_TIER_SLUG_RE = /^[a-z0-9_-]{1,32}$/;
const SERVICE_TIER_SCHEMA = z.string().trim().toLowerCase().regex(SERVICE_TIER_SLUG_RE);
const SERVICE_TIER_INPUT_SCHEMA = z
  .string()
  .trim()
  .toLowerCase()
  .refine((value) => value === "" || SERVICE_TIER_SLUG_RE.test(value), "Invalid service_tier");
const MODEL_SERVICE_TIER_SCHEMA = z.object({
  id: SERVICE_TIER_SCHEMA,
  name: z.string().trim().min(1).max(64),
  description: z.string().trim().max(240).optional().default(""),
});

function normalizeServiceTier(value) {
  if (typeof value !== "string") return "";
  const cleaned = value.trim().toLowerCase();
  if (!cleaned || cleaned === "auto" || cleaned === "inherit") return "";
  return SERVICE_TIER_SLUG_RE.test(cleaned) ? cleaned : "";
}

function canonicalServiceTierAlias(tier) {
  return tier === "fast" ? "priority" : tier;
}

function dedupeModelServiceTiers(tiers) {
  const seen = new Set();
  const result = [];
  for (const item of tiers) {
    const normalized = normalizeServiceTier(item?.id);
    if (!normalized || normalized === "default") continue;
    const canonical = canonicalServiceTierAlias(normalized);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    result.push({
      id: normalized,
      name: item.name,
      description: item.description ?? "",
    });
  }
  return result;
}

function isSameServiceTier(a, b) {
  const normA = normalizeServiceTier(a);
  const normB = normalizeServiceTier(b);
  if (!normA || !normB) return normA === normB;
  return canonicalServiceTierAlias(normA) === canonicalServiceTierAlias(normB);
}

function resolveModelServiceTier(value, modelPreset) {
  const tier = normalizeServiceTier(value);
  if (!tier || tier === "default") return tier;
  const tiers = modelPreset?.serviceTiers;
  if (Array.isArray(tiers)) {
    const exact = tiers.find((item) => item.id === tier);
    if (exact) return exact.id;
    const alias = tiers.find((item) => isSameServiceTier(item.id, tier));
    if (alias) return alias.id;
  }
  return tier;
}

function formatServiceTierLabel(tier, modelPreset) {
  const norm = normalizeServiceTier(tier);
  if (!norm) return "跟随配置";
  if (norm === "default") return "标准";
  const matched = modelPreset?.serviceTiers?.find((item) => item.id === norm || isSameServiceTier(item.id, norm));
  if (matched?.name) return matched.name;
  if (norm === "priority" || norm === "fast") return "Fast";
  if (norm === "ultrafast") return "Ultrafast";
  if (norm === "flex") return "Flex";
  return norm;
}

function effectiveJobServiceTier(job) {
  if (!job) return "";
  if (job.resolvedServiceTier) return normalizeServiceTier(job.resolvedServiceTier);
  if (job.turnServiceTier !== undefined) return normalizeServiceTier(job.turnServiceTier);
  return normalizeServiceTier(job.serviceTier);
}
const REQUIRED_SESSION_ID = z.string().refine((value) => Boolean(value.trim()), "session_id is required");
const SESSION_ID_SCHEMA = REQUIRED_SESSION_ID.optional();
const AGENT_NAME = z.string().trim().min(1).max(64).regex(/^[^\u0000-\u001f\u007f]+$/);
const SANDBOX_ENUM = z.enum(["read-only", "workspace-write", "danger-full-access"]);
const VALID_STATUSES = new Set(["running", "completed", "failed", "aborted"]);
const SANDBOX_RANK = {
  "read-only": 0,
  "workspace-write": 1,
  "danger-full-access": 2,
};
const LAUNCH_CLAIM_DEADLINE_MS = 30_000;
const RUNNER_HEARTBEAT_STALE_MS = 120_000;
const JOB_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const NONCE_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const TURN_INPUT_PATTERN = /^[a-zA-Z0-9_-]+\.w\d+\.[a-zA-Z0-9_-]{1,64}\.json(?:\.[a-zA-Z0-9_-]+\.[a-f0-9]+\.tmp)?$/;
const TRANSIENT_SIGNAL_ERRORS = new Set(["ENOENT", "EBUSY", "EPERM", "EACCES"]);
const SIGNAL_WRITE_RETRY_ERRORS = new Set(["EBUSY", "EPERM", "EACCES", "EINTR", "EAGAIN", "EMFILE", "ENFILE"]);
const RATE_LIMITS_FIELDS = ["primary", "secondary", "credits"];
const RATE_LIMITS_LOCK_WAIT_MS = 500;

function loadJson(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch {
    // Ignore corrupt state file
  }
  return fallback;
}

function loadJsonStrict(filePath, fallbackOnEnoent) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" && arguments.length > 1) return fallbackOnEnoent;
    throw error;
  }
}

function saveJson(filePath, value, instanceId, { mode } = {}) {
  const owner = JOB_ID_PATTERN.test(instanceId ?? "") ? instanceId : "tmp";
  const tmp = `${filePath}.${owner}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: "utf8", mode, flag: "wx" });
    fs.renameSync(tmp, filePath);
  } catch (error) {
    if (error.code !== "EEXIST" || error.syscall !== "open") {
      try {
        fs.rmSync(tmp, { force: true });
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `Could not write ${path.basename(filePath)} or remove its temporary file`);
      }
    }
    throw error;
  }
}

function sanitizeSettings(raw) {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const model = typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : DEFAULT_SETTINGS.model;
  const effortRes = EFFORT_SCHEMA.safeParse(obj.reasoningEffort);
  const sandboxRes = SANDBOX_ENUM.safeParse(obj.sandbox);
  const maxWait =
    typeof obj.maxWaitSeconds === "number" && obj.maxWaitSeconds >= 5 && obj.maxWaitSeconds <= 50
      ? obj.maxWaitSeconds
      : DEFAULT_SETTINGS.maxWaitSeconds;
  return {
    model,
    reasoningEffort: effortRes.success ? effortRes.data : DEFAULT_SETTINGS.reasoningEffort,
    serviceTier: normalizeServiceTier(obj.serviceTier),
    sandbox: sandboxRes.success ? sandboxRes.data : DEFAULT_SETTINGS.sandbox,
    approvalPolicy: "never", // Only non-interactive mode supported until approval UI exists
    maxWaitSeconds: maxWait,
    dragonSpeakLevel: normalizeDragonSpeakLevel(obj.dragonSpeakLevel),
    renderMarkdown: typeof obj.renderMarkdown === "boolean" ? obj.renderMarkdown : DEFAULT_SETTINGS.renderMarkdown,
    dismissedUpdateVersion: parseSemver(obj.dismissedUpdateVersion)?.canonical || "",
    revision: Number.isSafeInteger(obj.revision) && obj.revision >= 0 ? obj.revision : 0,
  };
}

function sliceResponseText(text, end) {
  // Keep a UTF-16 surrogate pair together when cutting text.
  const last = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (last >= 0xD800 && last <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end -= 1;
  return text.slice(0, end);
}

function sliceTailSurrogateSafe(text, maxChars) {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const previous = text.charCodeAt(start - 1);
  const first = text.charCodeAt(start);
  if (previous >= 0xD800 && previous <= 0xDBFF && first >= 0xDC00 && first <= 0xDFFF) start += 1;
  return text.slice(start);
}

function truncateDiffText(raw) {
  const text = raw.trim();
  return text.length > MAX_DIFF_CHARS ? sliceResponseText(text, MAX_DIFF_CHARS) + DIFF_TRUNCATION_MARKER : text;
}

function truncateResponseText(text, limit, marker) {
  return text.length > limit ? sliceResponseText(text, limit - marker.length) + marker : text;
}

function archiveResponseText(text) {
  return truncateResponseText(text, MAX_STORED_TURN_RESPONSE_CHARS, HISTORY_RESPONSE_TRUNCATION);
}

function validTimestamp(value) {
  if (typeof value !== "string" || value.length > 32 || !Number.isFinite(Date.parse(value))) return false;
  const match = /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(value);
  if (!match) return false;
  const [, year, month, day] = match.map(Number);
  const calendarDate = new Date(0);
  calendarDate.setUTCFullYear(year, month - 1, day);
  return calendarDate.getUTCDate() === day;
}

function defaultAgentName(jobId) {
  return `codex-${jobId.slice(-4)}`;
}

function sanitizeJob(raw) {
  if (!raw || typeof raw !== "object" || typeof raw.jobId !== "string") return null;
  const status = VALID_STATUSES.has(raw.status) ? raw.status : "failed";
  const events = Array.isArray(raw.events)
    ? raw.events
        .filter((e) => e && typeof e === "object")
        .slice(-MAX_EVENTS_PER_JOB)
        .map((e) => ({
          ts: typeof e.ts === "string" ? e.ts : new Date().toISOString(),
          type: typeof e.type === "string" ? e.type : "log",
          text: typeof e.text === "string" ? e.text.slice(0, 1200) : "",
        }))
    : [];
  const prompts = Array.isArray(raw.prompts)
    ? raw.prompts
        .filter((prompt) => prompt && Number.isSafeInteger(prompt.whipCount) && prompt.whipCount >= 0 &&
          typeof prompt.text === "string" && typeof prompt.ts === "string" && prompt.ts.length <= 32 &&
          Number.isFinite(Date.parse(prompt.ts)))
        .slice(-MAX_PROMPTS_PER_JOB)
        .map(({ whipCount, text, ts }) => ({ whipCount, text: text.slice(0, MAX_STORED_PROMPT_CHARS), ts }))
    : [];
  const responses = new Map();
  if (Array.isArray(raw.responses)) {
    for (const response of raw.responses) {
      if (!response || !Number.isSafeInteger(response.whipCount) || response.whipCount < 0 ||
          typeof response.text !== "string" || typeof response.ts !== "string" ||
          response.ts.length > 32 || !Number.isFinite(Date.parse(response.ts))) continue;
      const { whipCount, text, ts, status, error } = response;
      responses.delete(whipCount);
      responses.set(whipCount, {
        whipCount,
        text: archiveResponseText(text),
        ts,
        ...(VALID_STATUSES.has(status) && status !== "running" ? { status } : {}),
        ...(typeof error === "string" && error ? { error: error.slice(0, 1200) } : {}),
      });
      if (responses.size > MAX_RESPONSES_PER_JOB) responses.delete(responses.keys().next().value);
    }
  }
  return {
    jobId: raw.jobId,
    sessionId: typeof raw.sessionId === "string" && raw.sessionId.trim() ? raw.sessionId : undefined,
    agentName: AGENT_NAME.safeParse(raw.agentName).data ?? defaultAgentName(raw.jobId),
    enableBoard: raw.enableBoard === true && typeof raw.sessionId === "string" && Boolean(raw.sessionId.trim()),
    developerInstructions: typeof raw.developerInstructions === "string" ? raw.developerInstructions : undefined,
    worktreePath: typeof raw.worktreePath === "string" ? raw.worktreePath : undefined,
    originRepoRoot: typeof raw.originRepoRoot === "string" ? raw.originRepoRoot : undefined,
    worktreeBase: typeof raw.worktreeBase === "string" ? raw.worktreeBase : undefined,
    worktreePreparing: raw.worktreePreparing === true,
    worktreeCleanupOwner: typeof raw.worktreeCleanupOwner === "string" ? raw.worktreeCleanupOwner : undefined,
    ownerInstanceId: typeof raw.ownerInstanceId === "string" ? raw.ownerInstanceId : undefined,
    threadId: typeof raw.threadId === "string" ? raw.threadId : undefined,
    activeTurnId: undefined,
    ...(typeof raw.launchNonce === "string" && NONCE_PATTERN.test(raw.launchNonce) ? { launchNonce: raw.launchNonce } : {}),
    ...(validTimestamp(raw.launchDeadlineAt) ? { launchDeadlineAt: raw.launchDeadlineAt } : {}),
    ...(Number.isSafeInteger(raw.runnerPid) && raw.runnerPid > 0 ? { runnerPid: raw.runnerPid } : {}),
    ...(validTimestamp(raw.heartbeatAt) ? { heartbeatAt: raw.heartbeatAt } : {}),
    ...(validTimestamp(raw.abortRequestedAt) ? { abortRequestedAt: raw.abortRequestedAt } : {}),
    title: typeof raw.title === "string" ? raw.title.slice(0, 80) : "Codex 任务",
    cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
    status,
    whipCount: typeof raw.whipCount === "number" && raw.whipCount >= 0 ? raw.whipCount : 0,
    model: typeof raw.model === "string" ? raw.model : DEFAULT_SETTINGS.model,
    reasoningEffort: typeof raw.reasoningEffort === "string" ? raw.reasoningEffort : DEFAULT_SETTINGS.reasoningEffort,
    ...(normalizeServiceTier(raw.serviceTier) ? { serviceTier: normalizeServiceTier(raw.serviceTier) } : {}),
    ...(typeof raw.turnServiceTier === "string"
      ? { turnServiceTier: normalizeServiceTier(raw.turnServiceTier) }
      : {}),
    ...(normalizeServiceTier(raw.resolvedServiceTier)
      ? { resolvedServiceTier: normalizeServiceTier(raw.resolvedServiceTier) }
      : {}),
    sandbox: Object.hasOwn(SANDBOX_RANK, raw.sandbox) ? raw.sandbox : "workspace-write",
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : new Date().toISOString(),
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    finishedAt: typeof raw.finishedAt === "string" ? raw.finishedAt : undefined,
    events,
    prompts,
    responses: [...responses.values()],
    lastResponse: typeof raw.lastResponse === "string" ? raw.lastResponse.slice(0, MAX_STORED_RESPONSE_CHARS) : "",
    error: typeof raw.error === "string" ? raw.error : undefined,
    diffStat: typeof raw.diffStat === "string" ? raw.diffStat : "",
    diffText: typeof raw.diffText === "string" ? raw.diffText : "",
    changedFiles: Array.isArray(raw.changedFiles) ? raw.changedFiles.slice(0, 80) : [],
  };
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function ownerPid(instanceId) {
  return typeof instanceId === "string" ? Number(instanceId.match(/^inst_(\d+)_/)?.[1]) || 0 : 0;
}

function withFileLock(lockPath, instanceId, update, waitMs = 5000) {
  // Publish the owner and acquire the lock in one filesystem operation.
  const candidate = `${lockPath}.${instanceId}`;
  fs.writeFileSync(candidate, instanceId);
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + waitMs;
  try {
    while (true) {
      try {
        fs.linkSync(candidate, lockPath);
        break;
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
        const owner = loadLockOwner(lockPath);
        if (owner && !isPidAlive(ownerPid(owner))) {
          reclaimLock(lockPath, candidate, owner, `${lockPath}.${owner}.reclaim`, instanceId);
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) throw new Error(`Timed out acquiring ${path.basename(lockPath)}`);
        Atomics.wait(wait, 0, 0, Math.min(15, remainingMs));
      }
    }
    try {
      return update();
    } finally {
      fs.rmSync(lockPath);
    }
  } finally {
    fs.rmSync(candidate);
  }
}

function loadLockOwner(lockPath) {
  try {
    const owner = fs.readFileSync(lockPath, "utf8");
    return /^inst_\d+_[a-f0-9]+$/.test(owner) ? owner : undefined;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  }
}

function loadStaleReclaimOwner(reclaimPath) {
  let owner;
  try {
    owner = loadLockOwner(reclaimPath);
  } catch {
    // Use the age threshold for unreadable claims as well as legacy empty claims.
  }
  if (owner) return isPidAlive(ownerPid(owner)) ? undefined : owner;
  const stat = fs.statSync(reclaimPath, { throwIfNoEntry: false });
  if (stat && Date.now() - stat.mtimeMs >= 2000) {
    return `unreadable:${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}`;
  }
}

function reclaimLock(lockPath, candidate, owner, reclaimPath, instanceId, readOwner = loadLockOwner) {
  try {
    fs.linkSync(candidate, reclaimPath);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const staleOwner = loadStaleReclaimOwner(reclaimPath);
    if (staleOwner) {
      // Serialize removal of an abandoned claim too, so a contender cannot remove its replacement.
      const key = crypto.createHash("sha256")
        .update(path.basename(reclaimPath)).update("\0").update(staleOwner).digest("hex");
      const recoveryPath = path.join(path.dirname(reclaimPath), `${key}.reclaim`);
      reclaimLock(reclaimPath, candidate, staleOwner, recoveryPath, instanceId, loadStaleReclaimOwner);
    }
    return;
  }
  try {
    if (readOwner(lockPath) === owner) fs.rmSync(lockPath, { force: true });
  } finally {
    if (loadLockOwner(reclaimPath) === instanceId) fs.rmSync(reclaimPath, { force: true });
  }
}

function addJobEvent(job, type, text) {
  if (!job) return;
  const cleaned = String(text ?? "").trim();
  if (!cleaned) return;
  const now = new Date().toISOString();
  job.events ??= [];
  const prev = job.events[job.events.length - 1];
  if (prev && prev.type === type && (type === "delta" || type === "think") && prev.text.length < 500) {
    prev.text = (prev.text + (type === "delta" ? String(text) : cleaned)).slice(0, 1200);
    prev.ts = now;
  } else {
    job.events.push({ ts: now, type, text: cleaned.slice(0, 1200) });
    if (job.events.length > MAX_EVENTS_PER_JOB) {
      job.events = job.events.slice(-MAX_EVENTS_PER_JOB);
    }
  }
  job.updatedAt = now;
}

function buildTurnResponse(job, text) {
  return {
    whipCount: job.whipCount,
    text,
    ts: job.status === "running" ? job.updatedAt : job.finishedAt || job.updatedAt,
    status: job.status,
    ...(job.status !== "running" && job.error ? { error: String(job.error).slice(0, 1200) } : {}),
  };
}

function finishJobRecord(job, status, error, eventType, eventText) {
  job.status = status;
  job.error = error;
  job.finishedAt = new Date().toISOString();
  const response = buildTurnResponse(job, archiveResponseText(job.lastResponse || ""));
  job.responses ??= [];
  const index = job.responses.findIndex(({ whipCount }) => whipCount === job.whipCount);
  if (index >= 0) job.responses[index] = response;
  else job.responses.push(response);
  job.responses = job.responses.slice(-MAX_RESPONSES_PER_JOB);
  job.activeTurnId = undefined;
  job.cancelRequested = false;
  delete job._turnStreamText;
  delete job._finalAgentMessages;
  delete job._turnError;
  addJobEvent(job, eventType, eventText);
  return job;
}

function summarizeJob(j, includeProgress = true) {
  const lastEv = j.events[j.events.length - 1];
  return {
    jobId: j.jobId,
    sessionId: j.sessionId,
    agentName: j.agentName,
    worktreePath: j.worktreePath,
    originRepoRoot: j.originRepoRoot,
    threadId: j.threadId,
    title: j.title,
    cwd: j.cwd,
    status: j.status,
    whipCount: j.whipCount,
    model: j.model,
    reasoningEffort: j.reasoningEffort,
    ...(j.serviceTier ? { serviceTier: j.serviceTier } : {}),
    ...(j.turnServiceTier !== undefined ? { turnServiceTier: j.turnServiceTier } : {}),
    ...(j.resolvedServiceTier ? { resolvedServiceTier: j.resolvedServiceTier } : {}),
    sandbox: j.sandbox,
    startedAt: j.startedAt,
    updatedAt: j.updatedAt,
    finishedAt: j.finishedAt,
    error: j.error,
    eventCount: j.events.length,
    lastEventText: includeProgress && lastEv ? `[${lastEv.type}] ${lastEv.text.slice(0, 140)}` : undefined,
  };
}

function fitLatestSnapshotResponse(response, remainingBytes) {
  const marker = SNAPSHOT_RESPONSE_TRUNCATION;
  const entry = { ...response, text: marker };
  if (Buffer.byteLength(JSON.stringify(entry)) > remainingBytes) return;

  let low = 0;
  let high = Math.min(response.text.length, MAX_LATEST_RESPONSE_CHARS - marker.length);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    entry.text = sliceResponseText(response.text, mid) + marker;
    if (Buffer.byteLength(JSON.stringify(entry)) <= remainingBytes) low = mid;
    else high = mid - 1;
  }
  entry.text = sliceResponseText(response.text, low) + marker;
  return entry;
}

function snapshotResponses(job) {
  const responses = [...(job.responses || [])];
  const lastResponse = job.lastResponse || "";
  const currentIndex = responses.findIndex(({ whipCount }) => whipCount === job.whipCount);
  let current = currentIndex >= 0 ? responses.splice(currentIndex, 1)[0] : undefined;
  if (job.status === "running" || (!current && responses.length === 0 && (lastResponse || job.error))) {
    current = buildTurnResponse(job, lastResponse);
  } else if (current && lastResponse.length > current.text.length) {
    current = { ...current, text: lastResponse };
  }

  responses.sort((a, b) => b.whipCount - a.whipCount);
  if (current) responses.unshift(current);
  const snapshot = [];
  // Charge the serialized UTF-8 size, including JSON escapes, array brackets and commas.
  let remainingBytes = MAX_SNAPSHOT_RESPONSES_BYTES - 2;
  for (const response of responses) {
    const latest = response === current;
    const entry = latest
      ? { ...response, text: truncateResponseText(response.text, MAX_LATEST_RESPONSE_CHARS, LATEST_RESPONSE_TRUNCATION) }
      : response;
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + (snapshot.length ? 1 : 0);
    if (bytes > remainingBytes) {
      if (latest) {
        const trimmed = fitLatestSnapshotResponse(response, remainingBytes);
        if (trimmed) snapshot.push(trimmed);
      }
      break;
    }
    snapshot.push(entry);
    remainingBytes -= bytes;
  }
  return snapshot.sort((a, b) => a.whipCount - b.whipCount);
}


function signalName(jobId, whipCount) {
  return typeof jobId === "string" && JOB_ID_PATTERN.test(jobId) &&
    Number.isSafeInteger(whipCount) && whipCount >= 0
    ? jobId + ".w" + whipCount + ".json"
    : null;
}

function turnSignalStem(jobId, whipCount) {
  const name = signalName(jobId, whipCount);
  if (!name) throw new Error("Invalid job ID or whip count.");
  return name.slice(0, -5);
}

function isTerminalStatus(status) {
  return status !== "running" && VALID_STATUSES.has(status);
}

function completionSignal(job) {
  return {
    jobId: job.jobId,
    whipCount: job.whipCount,
    status: job.status,
    threadId: job.threadId ?? null,
    finishedAt: job.finishedAt,
    error: job.error?.slice(0, 1200) ?? null,
    diffStat: (job.diffStat ?? "").slice(0, 4000),
    eventCount: job.events?.length ?? 0,
  };
}

function readSignal(filePath) {
  try {
    if (fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return loadJsonStrict(filePath);
  } catch (error) {
    if (!(error instanceof SyntaxError) && !TRANSIENT_SIGNAL_ERRORS.has(error.code)) throw error;
  }
}

function sanitizeAbortSignal(raw) {
  if (!raw || typeof raw.ownerInstanceId !== "string" || !raw.ownerInstanceId.trim() ||
      (raw.sessionId != null && !REQUIRED_SESSION_ID.safeParse(raw.sessionId).success) ||
      typeof raw.reason !== "string" || !validTimestamp(raw.requestedAt)) return;
  const { ownerInstanceId, sessionId, reason, requestedAt } = raw;
  return { ownerInstanceId, ...(sessionId !== undefined ? { sessionId } : {}), reason, requestedAt };
}

const MODEL_PRESET_SCHEMA = z.object({
  id: z.string().trim().min(1),
  displayName: z.string().trim().min(1),
  efforts: z.array(EFFORT_SCHEMA),
  serviceTiers: z.array(MODEL_SERVICE_TIER_SCHEMA).transform(dedupeModelServiceTiers).optional(),
  defaultServiceTier: SERVICE_TIER_SCHEMA.nullable().optional(),
});
const MODEL_CATALOG_SCHEMA = z.array(MODEL_PRESET_SCHEMA).min(1);
const MODEL_SOURCE_KEY_SCHEMA = z.string().trim().min(1);

function createJobStore({ dataDir, instanceId }) {
  const DATA_DIR = path.resolve(dataDir);
  const SIGNALS_DIR = path.join(DATA_DIR, "signals");
  const TURNS_DIR = path.join(DATA_DIR, "turns");
  const WORKTREES_DIR = path.join(DATA_DIR, "worktrees");
  const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
  const SETTINGS_LOCK = path.join(DATA_DIR, "settings.lock");
  const JOBS_FILE = path.join(DATA_DIR, "jobs.json");
  const JOBS_LOCK = path.join(DATA_DIR, "jobs.lock");
  const MODELS_FILE = path.join(DATA_DIR, "models.json");
  const RATE_LIMITS_FILE = path.join(DATA_DIR, "rate-limits.json");
  const RATE_LIMITS_LOCK = path.join(DATA_DIR, "rate-limits.lock");
  fs.mkdirSync(SIGNALS_DIR, { recursive: true });

  let settings = sanitizeSettings(loadJson(SETTINGS_FILE, {}));

  function refreshSettings() {
    const next = sanitizeSettings(loadJson(SETTINGS_FILE, settings));
    settings = { ...next, revision: Math.max(next.revision, settings.revision) };
    return { ...settings };
  }

  function loadSettingsStrict() {
    return sanitizeSettings(loadJsonStrict(SETTINGS_FILE, {}));
  }

  function updateSettingsLocked(mutator) {
    return withFileLock(SETTINGS_LOCK, instanceId, () => {
      const current = loadSettingsStrict();
      const revision = Math.max(current.revision, settings.revision);
      if (revision === Number.MAX_SAFE_INTEGER) throw new Error("Settings revision limit reached");
      const next = { ...current };
      mutator(next);
      const persisted = sanitizeSettings({ ...next, revision: revision + 1 });
      saveJson(SETTINGS_FILE, persisted, instanceId);
      settings = persisted;
      return { ...settings };
    });
  }

  function enforceSandbox(requested) {
    return withFileLock(SETTINGS_LOCK, instanceId, () => {
      const current = loadSettingsStrict();
      settings = { ...current, revision: Math.max(current.revision, settings.revision) };
      const maxAllowed = current.sandbox;
      if (!requested || !Object.hasOwn(SANDBOX_RANK, requested)) {
        return { sandbox: maxAllowed, downgraded: false };
      }
      if (SANDBOX_RANK[requested] > SANDBOX_RANK[maxAllowed]) {
        return { sandbox: maxAllowed, downgraded: true };
      }
      return { sandbox: requested, downgraded: false };
    });
  }

  function loadCachedModels({ withMetadata = false } = {}) {
    const raw = loadJson(MODELS_FILE, null);
    const parsed = MODEL_CATALOG_SCHEMA.safeParse(Array.isArray(raw) ? raw : raw?.models);
    const models = parsed.success ? parsed.data : structuredClone(DEFAULT_MODEL_PRESETS);
    if (!withMetadata) return models;
    const sourceKey = MODEL_SOURCE_KEY_SCHEMA.safeParse(raw?.sourceKey).data;
    return {
      models,
      ...(parsed.success && validTimestamp(raw.updatedAt) ? { updatedAt: raw.updatedAt } : {}),
      ...(parsed.success && sourceKey ? { sourceKey } : {}),
    };
  }

  function saveCachedModels(models, sourceKey) {
    const entry = {
      models: MODEL_CATALOG_SCHEMA.parse(models),
      updatedAt: new Date().toISOString(),
      ...(sourceKey !== undefined ? { sourceKey: MODEL_SOURCE_KEY_SCHEMA.parse(sourceKey) } : {}),
    };
    saveJson(MODELS_FILE, entry, instanceId);
    return entry;
  }

  function loadRateLimitsState() {
    const raw = loadJson(RATE_LIMITS_FILE, null);
    const record = sanitizeRateLimitsRecord(raw);
    const clearedOrders = {};
    // Keep the order of explicit clears so an older response cannot restore a missing field.
    for (const field of RATE_LIMITS_FIELDS) {
      const clearedAtOrder = raw?.clearedOrders?.[field];
      if (record.samples[field] === null && Number.isSafeInteger(clearedAtOrder) && clearedAtOrder >= 0) {
        clearedOrders[field] = clearedAtOrder;
        record.nextOrder = Math.max(record.nextOrder, clearedAtOrder);
      }
    }
    return { record, clearedOrders };
  }

  function loadRateLimits() {
    return loadRateLimitsState().record;
  }

  function saveRateLimits(record, clearedOrders) {
    const sanitized = sanitizeRateLimitsRecord(record);
    saveJson(RATE_LIMITS_FILE, { ...sanitized, clearedOrders }, instanceId);
    return sanitized;
  }

  function withRateLimitsLock(update, waitMs = RATE_LIMITS_LOCK_WAIT_MS) {
    try {
      return withFileLock(RATE_LIMITS_LOCK, instanceId, update, waitMs);
    } catch {
      // Quota telemetry is best effort, including during lock contention or I/O failures.
      return undefined;
    }
  }

  function reserveRateLimitsOrder() {
    return withRateLimitsLock(() => {
      const { record, clearedOrders } = loadRateLimitsState();
      if (record.nextOrder === Number.MAX_SAFE_INTEGER) return undefined;
      record.nextOrder += 1;
      return saveRateLimits(record, clearedOrders).nextOrder;
    });
  }

  function clearRateLimitsSamples(samples, clearedOrders, order) {
    samples.status = "unsupported";
    for (const field of RATE_LIMITS_FIELDS) {
      samples[field] = null;
      clearedOrders[field] = order;
    }
  }

  function commitRateLimitsObservation({ order, normalized, nowMs = Date.now() }, { lockWaitMs } = {}) {
    if (normalized?.status !== "ok" && normalized?.status !== "unsupported") return loadRateLimits();
    return withRateLimitsLock(() => {
      const { record, clearedOrders } = loadRateLimitsState();
      const { samples, refresh } = record;
      if (!Number.isSafeInteger(order) && record.nextOrder === Number.MAX_SAFE_INTEGER) return record;
      const effectiveOrder = Number.isSafeInteger(order) ? order : record.nextOrder + 1;
      record.nextOrder = Math.max(record.nextOrder, effectiveOrder);
      const fieldOrder = (field) => samples[field]?.order ?? clearedOrders[field] ?? 0;

      if (normalized.status === "unsupported") {
        if (RATE_LIMITS_FIELDS.some((field) => fieldOrder(field) > effectiveOrder)) return record;
        clearRateLimitsSamples(samples, clearedOrders, effectiveOrder);
      } else {
        let accepted = false;
        for (const field of RATE_LIMITS_FIELDS) {
          const sample = normalized.bucket[field];
          if (fieldOrder(field) > effectiveOrder || (normalized.partial && sample === undefined)) continue;
          samples[field] = sample == null ? null : { ...sample, order: effectiveOrder };
          if (sample == null) clearedOrders[field] = effectiveOrder;
          else delete clearedOrders[field];
          accepted = true;
        }
        if (!accepted) return record;
        samples.status = "available";
      }

      if (effectiveOrder >= (refresh.order ?? 0)) {
        refresh.order = effectiveOrder;
        refresh.failureCount = 0;
        refresh.lastAttemptAtMs = nowMs;
        refresh.lastSuccessAtMs = nowMs;
        refresh.nextAttemptAtMs = null;
      }
      return saveRateLimits(record, clearedOrders);
    }, lockWaitMs) ?? loadRateLimits();
  }

  function recordRateLimitsFailure({ order, nowMs = Date.now(), unsupported = false, cooldownMs = 60_000 } = {}) {
    return withRateLimitsLock(() => {
      const { record, clearedOrders } = loadRateLimitsState();
      const effectiveOrder = Number.isSafeInteger(order)
        ? order
        : Math.min(Number.MAX_SAFE_INTEGER, record.nextOrder + 1);
      record.nextOrder = Math.max(record.nextOrder, effectiveOrder);
      const { refresh } = record;
      if (effectiveOrder < (refresh.order ?? 0)) return record;
      if (unsupported) {
        const fieldOrder = (field) => record.samples[field]?.order ?? clearedOrders[field] ?? 0;
        if (!RATE_LIMITS_FIELDS.some((field) => fieldOrder(field) > effectiveOrder)) {
          clearRateLimitsSamples(record.samples, clearedOrders, effectiveOrder);
        }
      }
      refresh.order = effectiveOrder;
      refresh.failureCount = Math.min(Number.MAX_SAFE_INTEGER, refresh.failureCount + 1);
      refresh.lastAttemptAtMs = nowMs;
      refresh.nextAttemptAtMs = nowMs + cooldownMs;
      return saveRateLimits(record, clearedOrders);
    }) ?? loadRateLimits();
  }

  function loadJobsStrict() {
    const records = loadJsonStrict(JOBS_FILE, []);
    if (!Array.isArray(records)) throw new Error("jobs.json must contain an array of job records.");
    return records.map(sanitizeJob).filter(Boolean);
  }

  function loadJobs() {
    const records = loadJson(JOBS_FILE, []);
    return Array.isArray(records) ? records.map(sanitizeJob).filter(Boolean) : [];
  }

  function isJobOwnerAlive(job, now = Date.now()) {
    if (job.ownerInstanceId === instanceId) return true;
    if (!isPidAlive(ownerPid(job.ownerInstanceId))) return false;
    return !isRunnerHeartbeatStale(job, now);
  }

  // A claimed runner refreshes heartbeatAt every two seconds. A long-stale heartbeat means the
  // recorded PID now belongs to an unrelated process (Windows reuses PIDs aggressively).
  function isRunnerHeartbeatStale(job, now = Date.now()) {
    if (job.status !== "running" || job.launchNonce || !job.heartbeatAt) return false;
    const beat = Date.parse(job.heartbeatAt);
    return Number.isFinite(beat) && now - beat > RUNNER_HEARTBEAT_STALE_MS;
  }

  function isLiveForeignJob(job) {
    return job.ownerInstanceId !== instanceId && isJobOwnerAlive(job);
  }

  function writeCompletionSignal(job) {
    const name = signalName(job.jobId, job.whipCount);
    if (!name || !isTerminalStatus(job.status)) return;
    const signal = completionSignal(job);
    saveJson(path.join(SIGNALS_DIR, name), signal, instanceId);
    return signal;
  }

  function writeCompletionSignalWithRetry(job, attempts = 3) {
    const wait = new Int32Array(new SharedArrayBuffer(4));
    for (let attempt = 1; ; attempt++) {
      try {
        return writeCompletionSignal(job);
      } catch (error) {
        const code = error.code ?? error.errors?.[0]?.code;
        if (attempt >= attempts || !SIGNAL_WRITE_RETRY_ERRORS.has(code)) throw error;
        Atomics.wait(wait, 0, 0, 50 * attempt);
      }
    }
  }

  function readCompletionSignal(jobId, whipCount) {
    const name = signalName(jobId, whipCount);
    if (!name) return;
    const signal = readSignal(path.join(SIGNALS_DIR, name));
    if (signal?.jobId === jobId && signal.whipCount === whipCount && isTerminalStatus(signal.status)) {
      return signal;
    }
  }

  async function waitForTurnCompletion(jobId, whipCount, waitSeconds) {
    const name = signalName(jobId, whipCount);
    if (!name) throw new Error("Invalid job ID or whip count.");
    const timeoutMs = Math.max(0, Math.min(50, Number(waitSeconds) || 0)) * 1000;
    const readResult = () => {
      const signal = readCompletionSignal(jobId, whipCount);
      if (signal) return signal;
      const job = loadJobs().find((record) =>
        record.jobId === jobId && record.whipCount === whipCount && isTerminalStatus(record.status));
      if (job) return completionSignal(job);
    };
    const existing = readResult();
    if (existing || !timeoutMs) return existing;

    let watcher;
    let fallback;
    let timeout;
    try {
      return await new Promise((resolve, reject) => {
        function check(deadline = false) {
          try {
            const result = readResult();
            if (result || deadline) resolve(result);
          } catch (error) {
            reject(error);
          }
        }

        try {
          watcher = fs.watch(SIGNALS_DIR, (_event, filename) => {
            if (!filename || filename === name) check();
          });
          watcher.on("error", () => watcher.close());
        } catch {
          // Periodic reads also cover unavailable filesystem notifications.
        }
        fallback = setInterval(check, 500);
        timeout = setTimeout(() => check(true), timeoutMs);
        check();
      });
    } finally {
      watcher?.close();
      clearInterval(fallback);
      clearTimeout(timeout);
    }
  }

  function turnInputPath(jobId, whipCount, nonce) {
    if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) throw new Error("Invalid launch nonce.");
    return path.join(TURNS_DIR, turnSignalStem(jobId, whipCount) + "." + nonce + ".json");
  }

  function writeTurnInput(jobId, whipCount, nonce, payload) {
    const filename = turnInputPath(jobId, whipCount, nonce);
    fs.mkdirSync(TURNS_DIR, { recursive: true, mode: 0o700 });
    saveJson(filename, payload, instanceId, { mode: 0o600 });
  }

  function readTurnInput(jobId, whipCount, nonce) {
    return loadJsonStrict(turnInputPath(jobId, whipCount, nonce), undefined);
  }

  function removeTurnInput(jobId, whipCount, nonce) {
    fs.rmSync(turnInputPath(jobId, whipCount, nonce), { force: true });
  }

  function sweepExpiredTurnInputs(maxAgeMs = 3_600_000) {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) throw new Error("Invalid maximum turn input age.");
    const cutoff = Date.now() - maxAgeMs;
    let entries;
    try {
      entries = fs.readdirSync(TURNS_DIR, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return 0;
      throw error;
    }
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !TURN_INPUT_PATTERN.test(entry.name)) continue;
      const file = path.join(TURNS_DIR, entry.name);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat?.mtimeMs <= cutoff) {
        fs.rmSync(file, { force: true });
        removed += 1;
      }
    }
    return removed;
  }

  function abortSignalPath(jobId, whipCount) {
    return path.join(SIGNALS_DIR, turnSignalStem(jobId, whipCount) + ".abort.json");
  }

  function writeAbortSignal(jobId, whipCount, payload) {
    const signal = sanitizeAbortSignal(payload);
    if (!signal) throw new Error("Invalid abort signal.");
    saveJson(abortSignalPath(jobId, whipCount), signal, instanceId);
    return signal;
  }

  function readAbortSignal(jobId, whipCount) {
    return sanitizeAbortSignal(readSignal(abortSignalPath(jobId, whipCount)));
  }

  function removeAbortSignal(jobId, whipCount) {
    fs.rmSync(abortSignalPath(jobId, whipCount), { force: true });
  }

  function afterJobsCommit(action, operation) {
    try {
      action();
    } catch (error) {
      // The disk record is authoritative even if a sidecar cannot be published or removed.
      process.emitWarning("jobs.json committed; " + operation + " failed (" + (error.code || error.name) + ").");
    }
  }

  function updateJobs(change) {
    return updateJobsLocked(change);
  }

  function updateJobsLocked(change, afterCommit) {
    return withFileLock(JOBS_LOCK, instanceId, () => {
      const jobs = loadJobsStrict();
      const previousIds = new Set(jobs.map((job) => job.jobId));
      const signals = change(jobs);
      if (signals === undefined) return;
      if (!Array.isArray(signals)) throw new TypeError("A jobs update must return an array of completion records.");
      const finishing = new Map(signals.map((job) => [job.jobId, job.whipCount]));
      let terminalCount = 0;
      const retained = jobs.filter((job) => job.status === "running" || job.worktreePath || isLiveForeignJob(job) ||
        terminalCount++ < MAX_HISTORY_JOBS || finishing.get(job.jobId) === job.whipCount);
      saveJson(JOBS_FILE, retained, instanceId);
      for (const job of retained) previousIds.delete(job.jobId);
      if (previousIds.size > 0) {
        afterJobsCommit(() => {
          for (const file of fs.readdirSync(SIGNALS_DIR)) {
            const match = /^([\w-]+)\.w\d+(?:\.abort)?\.json$/.exec(file);
            if (match && previousIds.has(match[1])) {
              afterJobsCommit(() => fs.rmSync(path.join(SIGNALS_DIR, file), { force: true }), "evicted signal cleanup");
            }
          }
        }, "signal directory read");
      }
      for (const job of signals) {
        afterJobsCommit(() => writeCompletionSignalWithRetry(job), "completion signal write");
      }
      afterCommit?.();
    });
  }

  function reconcileStaleJobs({ now = Date.now(), relaunchUnclaimed } = {}) {
    const unclaimed = [];
    const recovered = [];
    const sidecars = [];
    updateJobsLocked((jobs) => {
      for (const job of jobs) {
        if (job.status !== "running") continue;
        let error;
        if (job.launchNonce) {
          if (Date.parse(job.launchDeadlineAt) > now) {
            if (relaunchUnclaimed) unclaimed.push(job);
            continue;
          }
          error = "后台 Codex Runner 未能在期限内启动";
        } else if (!isJobOwnerAlive(job, now)) {
          error = isRunnerHeartbeatStale(job, now)
            ? "后台 Codex Runner 心跳超时，运行中的任务已标记为中断"
            : "后台 Codex Runner 进程已退出，运行中的任务已标记为中断";
        } else {
          continue;
        }
        sidecars.push({ jobId: job.jobId, whipCount: job.whipCount, nonce: job.launchNonce });
        delete job.launchNonce;
        delete job.launchDeadlineAt;
        recovered.push(finishJobRecord(job, "aborted", error, "abort", error));
      }
      return recovered.length ? recovered : undefined;
    }, () => {
      for (const { jobId, whipCount, nonce } of sidecars) {
        if (!signalName(jobId, whipCount)) continue;
        if (nonce) afterJobsCommit(() => removeTurnInput(jobId, whipCount, nonce), "abandoned turn input cleanup");
        afterJobsCommit(() => removeAbortSignal(jobId, whipCount), "stale abort signal cleanup");
      }
    });
    return { recoveredCount: recovered.length, unclaimed };
  }

  return {
    DATA_DIR, SIGNALS_DIR, TURNS_DIR, WORKTREES_DIR, SETTINGS_FILE, SETTINGS_LOCK, JOBS_FILE, JOBS_LOCK, MODELS_FILE,
    RATE_LIMITS_FILE, RATE_LIMITS_LOCK,
    refreshSettings, loadSettingsStrict, updateSettingsLocked, enforceSandbox,
    loadCachedModels, saveCachedModels,
    loadRateLimits, reserveRateLimitsOrder, commitRateLimitsObservation, recordRateLimitsFailure,
    loadJobsStrict, loadJobs, isLiveForeignJob, isJobOwnerAlive, updateJobs, reconcileStaleJobs,
    signalName, writeCompletionSignal, readCompletionSignal, waitForTurnCompletion,
    turnInputPath, writeTurnInput, readTurnInput, removeTurnInput, sweepExpiredTurnInputs,
    abortSignalPath, writeAbortSignal, readAbortSignal, removeAbortSignal,
  };
}

export {
  MAX_HISTORY_JOBS, MAX_EVENTS_PER_JOB, MAX_PROMPTS_PER_JOB, MAX_STORED_PROMPT_CHARS, MAX_RESPONSES_PER_JOB,
  MAX_STORED_TURN_RESPONSE_CHARS, MAX_LATEST_RESPONSE_CHARS, MAX_SNAPSHOT_RESPONSES_BYTES, MAX_STORED_RESPONSE_CHARS,
  MAX_MODEL_RESPONSE_CHARS, MAX_DIFF_CHARS, DIFF_TRUNCATION_MARKER, HISTORY_RESPONSE_TRUNCATION,
  LATEST_RESPONSE_TRUNCATION, SNAPSHOT_RESPONSE_TRUNCATION, MAX_LINE_BYTES, DEFAULT_SETTINGS, DEFAULT_MODEL_PRESETS,
  EFFORT_SCHEMA, SERVICE_TIER_SCHEMA, SERVICE_TIER_INPUT_SCHEMA, REQUIRED_SESSION_ID, SESSION_ID_SCHEMA, AGENT_NAME,
  SANDBOX_ENUM, VALID_STATUSES, SANDBOX_RANK, LAUNCH_CLAIM_DEADLINE_MS, RUNNER_HEARTBEAT_STALE_MS,
  normalizeServiceTier, canonicalServiceTierAlias, dedupeModelServiceTiers, isSameServiceTier, resolveModelServiceTier,
  formatServiceTierLabel, effectiveJobServiceTier,
  defaultAgentName, sliceResponseText, sliceTailSurrogateSafe, truncateDiffText, truncateResponseText, archiveResponseText,
  sanitizeSettings, sanitizeJob, isPidAlive, ownerPid, saveJson, loadJson, loadJsonStrict, withFileLock, addJobEvent,
  buildTurnResponse, finishJobRecord, snapshotResponses, summarizeJob, signalName, createJobStore,
};
