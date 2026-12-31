import { randomUUID } from "node:crypto";
import path from "node:path";
import { canAccessAppJob, createWorktreePaths, worktreeIdentity } from "./worktree-cleanup.mjs";

const TTL_MS = 10 * 60_000;
const MAX_BATCHES = 32;
const MAX_REQUESTS_PER_BATCH = 32;
const FAILURES = new Set(["GIT_FAILED", "IO_FAILED", "STORE_FAILED", "STORE_CORRUPT"]);

// 边从子工作树指向父工作树。循环依赖也交给单项认领时的占用检查，明确报告 BUSY。
function childrenFirst(targets) {
  const { aliases } = createWorktreePaths();
  const roots = new Map();
  for (const target of targets) {
    for (const root of aliases(target.worktreePath)) {
      if (!roots.has(root)) roots.set(root, []);
      roots.get(root).push(target);
    }
  }
  const parents = new Map();
  const remaining = new Map(targets.map((target) => [target, 0]));
  for (const child of targets) {
    const dependencies = new Set();
    for (let dir of aliases(child.originRepoRoot)) {
      for (;;) {
        for (const parent of roots.get(dir) ?? []) {
          if (parent !== child) dependencies.add(parent);
        }
        const next = path.dirname(dir);
        if (next === dir) break;
        dir = next;
      }
    }
    parents.set(child, dependencies);
    for (const parent of dependencies) remaining.set(parent, remaining.get(parent) + 1);
  }
  const ordered = targets.filter((target) => !remaining.get(target));
  for (const child of ordered) {
    for (const parent of parents.get(child)) {
      const count = remaining.get(parent) - 1;
      remaining.set(parent, count);
      if (!count) ordered.push(parent);
    }
  }
  return ordered.concat(targets.filter((target) => remaining.get(target)));
}

function batchTitle(target) {
  let title = target.title;
  for (const dir of [target.worktreePath, target.originGitCommonDir, target.originRepoRoot]) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const prefix = path.parse(dir).root;
    if (dir === prefix) continue;
    title = title.replaceAll(dir, "…");
    // 标题由首行截断而来，末尾可能只保存了路径的一部分。
    for (let i = title.indexOf(prefix); i >= 0; i = title.indexOf(prefix, i + 1)) {
      if (i + prefix.length < title.length && dir.startsWith(title.slice(i))) title = title.slice(0, i) + "…";
    }
  }
  return title;
}

function record(result, target, outcome) {
  result.processed++;
  if (outcome.historyEvicted) result.historyEvicted++;
  const { code, classification = code, risk = "", message } = outcome;
  if (outcome.ok) {
    if (classification === "REGISTERED_MISSING" || code === "ALREADY_GONE") result.detached++;
    else result.cleaned++;
    return;
  }
  // 仅保留授权快照中的标题和固定诊断，不能透传 Git 输出、路径、确认码或替换任务的字段。
  const item = { jobId: target.jobId, title: batchTitle(target), classification, code, risk, message };
  if (outcome.requiresForce) {
    result.needsForce.push(item);
  } else {
    if (FAILURES.has(code)) result.failed++;
    else result.blocked++;
    result.skipped.push(item);
  }
}

function sameContext(batch, request) {
  return batch.scope === request.scope && batch.sessionId === request.sessionId;
}

function view({ result, stop }) {
  const { needsForce, skipped, phase, processed, total } = result;
  return {
    ...result, hasMore: !stop && (phase === "running" || phase === "paused") && processed < total,
    needsForce: needsForce.slice(), skipped: skipped.slice(),
  };
}

// 每个服务实例只有一个运行中的分片。暂停期间无计时器、文件监控或后台续跑。
export function createWorktreeBatch({ store, cleanup, maxItems = 8, budgetMs = 8_000, now = Date.now }) {
  const batches = new Map();
  let running;

  function prune() {
    const time = now();
    for (const [id, batch] of batches) {
      if (batch !== running && time - batch.updated >= TTL_MS) batches.delete(id);
    }
  }

  function lookup(request) {
    prune();
    const batch = batches.get(request.batchId);
    if (!batch || !sameContext(batch, request)) throw new Error("未找到当前会话和范围的清理批次，可能已过期。");
    return batch;
  }

  function finish(batch, phase, error) {
    batch.result.phase = phase;
    if (error) batch.result.error = error;
    if (phase === "paused") batch.result.cursor = randomUUID();
    else {
      delete batch.result.cursor;
      batch.targets = [];
    }
    batch.updated = now();
    if (batch === running) running = undefined;
  }

  function failed(batch, error) {
    const message = error?.code === "STORE_CORRUPT" ? error.message : "无法读取或清理任务，请刷新后重试。";
    finish(batch, "failed", message);
  }

  async function runSlice(batch) {
    if (batch.stop) return finish(batch, "cancelled");
    const { result, scope, sessionId } = batch;
    const cache = { origins: new Map(), registrations: new Map() };
    const deadline = now() + budgetMs;
    const limit = Math.min(result.total, result.processed + maxItems);
    if (!result.processed) batch.targets = childrenFirst(batch.targets);
    while (!batch.stop && result.processed < limit) {
      const target = batch.targets[result.processed];
      const outcome = await cleanup.cleanupJobWorktree({
        source: "app", batch: true, sessionId, scope, expected: target, cache,
        jobId: target.jobId, whipCount: target.whipCount,
      });
      record(result, target, outcome);
      if (outcome.storeCorrupt) return finish(batch, "failed", outcome.message);
      if (now() >= deadline) break;
    }
    finish(batch, batch.stop ? "cancelled" : result.processed === result.total ? "done" : "paused");
  }

  function launch(batch) {
    if (running) throw new Error("已有清理批次正在执行，请稍后重试。");
    if (batch.result.phase === "paused") {
      // 只验证存储可读，绝不依据最新列表重建或移动游标。
      try {
        const { error } = store.inspectJobsSnapshot();
        if (error) throw error;
      } catch (error) {
        failed(batch, error);
        return view(batch);
      }
    }
    running = batch;
    batch.result.phase = "running";
    delete batch.result.cursor;
    setImmediate(() => runSlice(batch).catch((error) => failed(batch, error)));
    return view(batch);
  }

  function start(request) {
    const { scope, sessionId, requestId } = request;
    if (!requestId || (scope !== "all" && (scope !== "session" || !sessionId))) throw new Error("清理请求或会话无效。");
    prune();
    let pending;
    for (const batch of batches.values()) {
      if (!sameContext(batch, request)) continue;
      if (batch.requests.has(requestId)) return view(batch);
      if (batch.result.phase === "running" || batch.result.phase === "paused") pending = batch;
    }
    if (running && running !== pending) throw new Error("已有清理批次正在执行，请稍后重试。");
    if (pending) {
      if (pending.requests.size >= MAX_REQUESTS_PER_BATCH) throw new Error("此批次已有多个请求，请稍后重试。");
      pending.requests.add(requestId);
      return view(pending);
    }
    if (batches.size >= MAX_BATCHES) {
      const oldest = [...batches.values()].sort((a, b) => a.updated - b.updated)[0];
      batches.delete(oldest.result.batchId);
    }
    const result = {
      batchId: randomUUID(), phase: "running", total: 0, processed: 0, cleaned: 0, detached: 0,
      blocked: 0, failed: 0, historyEvicted: 0, needsForce: [], skipped: [],
    };
    const batch = { scope, sessionId, requests: new Set([requestId]), result, stop: false, updated: now() };
    batches.set(result.batchId, batch);
    try {
      const { jobs, error } = store.inspectJobsSnapshot();
      if (error) throw error;
      batch.targets = jobs.filter((job) => job.status !== "running" && job.worktreePath &&
        canAccessAppJob(job, scope, sessionId) && !cleanup.isWorktreeCleanupBusy(job))
        .map((job) => ({ ...worktreeIdentity(job), title: job.title ?? job.jobId }));
      result.total = batch.targets.length;
      if (result.total) return launch(batch);
      finish(batch, "done");
    } catch (error) {
      failed(batch, error);
    }
    return view(batch);
  }

  return {
    start,
    status: (request) => view(lookup(request)),
    continue(request) {
      const batch = lookup(request);
      if (batch.result.phase !== "paused" || batch.result.cursor !== request.cursor) {
        throw new Error("清理进度已变化，请重新查询批次状态。");
      }
      return launch(batch);
    },
    cancel(request) {
      const batch = lookup(request);
      if (batch.result.phase === "running") batch.stop = true;
      if (batch.result.phase === "paused") finish(batch, "cancelled");
      return view(batch);
    },
  };
}
