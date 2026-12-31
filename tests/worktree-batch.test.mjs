import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { worktreeGit } from "../src/codex-runtime.mjs";
import { createJobStore, MAX_HISTORY_JOBS } from "../src/job-store.mjs";
import { createWorktreeBatch } from "../src/worktree-batch.mjs";
import { createWorktreeCleanup } from "../src/worktree-cleanup.mjs";

const context = { scope: "all", sessionId: "owner" };
const start = { ...context, requestId: "request-001" };
const batchTool = "app_cleanup_worktrees_batch";

async function fixture(t) {
  const dataDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "batch-")));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  const instanceId = `inst_${process.pid}_batch`;
  const store = createJobStore({ dataDir, instanceId });
  const cleanup = createWorktreeCleanup({ store, instanceId });
  const origin = path.join(dataDir, "repo");
  const git = (...args) => worktreeGit(origin, args);
  await worktreeGit(dataDir, ["init", "-q", "-b", "main", origin]);
  const tree = (await git("write-tree")).trim();
  const base = (await git("-c", "user.name=Test", "-c", "user.email=test@example.org",
    "commit-tree", tree, "-m", "base")).trim();
  await git("update-ref", "HEAD", base);

  function target(jobId, fields = {}) {
    const cwd = path.join(store.WORKTREES_DIR, jobId);
    return {
      jobId, title: "任务 " + jobId, sessionId: context.sessionId, status: "completed", whipCount: 0,
      cwd, worktreePath: cwd, originRepoRoot: origin, originGitCommonDir: path.join(origin, ".git"),
      worktreeBase: base, ...fields,
    };
  }
  async function checkout(jobId, fields) {
    const job = target(jobId, fields);
    await worktreeGit(job.originRepoRoot, ["worktree", "add", "--detach", "-q", job.worktreePath]);
    return job;
  }
  function save(...records) {
    store.updateJobs((jobs) => {
      jobs.push(...records);
      return [];
    });
  }
  const create = (options) => createWorktreeBatch({ store, cleanup, ...options });
  return { store, cleanup, create, git, target, checkout, save };
}

// 等待明确的状态边界，超时只防止回归时测试永久挂起。
async function settled(read) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const result = await read();
    if (result.phase !== "running") return result;
    assert.ok(Date.now() < deadline, JSON.stringify(result));
    await delay(10);
  }
}

function waitForSlice(batch, { batchId }) {
  return settled(() => batch.status({ ...context, batchId }));
}

test("mixed worktrees retain risks without leaking paths, confirmations or foreign jobs", async (t) => {
  const { store, create, checkout, target, save, git } = await fixture(t);
  const clean = await checkout("clean");
  const missing = await checkout("missing");
  await fs.rm(missing.cwd, { recursive: true });
  const dirty = await checkout("dirty");
  await fs.writeFile(path.join(dirty.cwd, "local"), "unsaved");
  const ignored = await checkout("ignored");
  await fs.appendFile(path.join(ignored.originGitCommonDir, "info", "exclude"), "\nsecret.env\n");
  await fs.writeFile(path.join(ignored.cwd, "secret.env"), "private");
  const staged = await checkout("staged");
  await fs.writeFile(path.join(staged.cwd, "local"), "staged");
  await worktreeGit(staged.cwd, ["add", "-f", "local"]);
  await fs.rm(staged.cwd, { recursive: true });
  const locked = await checkout("locked");
  await git("worktree", "lock", "--reason", "private", locked.cwd);
  const orphan = target("orphan", { originRepoRoot: path.join(store.DATA_DIR, "lost") });
  const foreign = target("foreign", { sessionId: "other", title: "private" });
  save(clean, missing, dirty, ignored, staged, locked, orphan, target("gone"), foreign,
    target("busy", { worktreeCleanupOwner: `inst_${process.pid}_peer` }), target("active", { status: "running" }));

  const batch = create({ budgetMs: 60_000 });
  const result = await waitForSlice(batch, batch.start(start));
  assert.equal(result.phase, "done");
  assert.deepEqual([result.total, result.processed, result.cleaned, result.detached, result.blocked,
    result.failed, result.historyEvicted, result.hasMore], [8, 8, 1, 2, 1, 0, 0, false]);
  assert.deepEqual(result.needsForce.map(({ jobId, code, risk }) => [jobId, code, risk]).sort(), [
    ["dirty", "DIRTY", "uncommitted"], ["ignored", "DIRTY", "ignored"],
    ["orphan", "ORPHAN", "missing"], ["staged", "DIRTY", "staged"],
  ]);
  assert.deepEqual(result.skipped.map(({ jobId, code }) => [jobId, code]), [["locked", "GIT_LOCKED"]]);
  for (const item of [...result.needsForce, ...result.skipped]) {
    assert.equal(item.title, "任务 " + item.jobId);
    assert.equal(item.classification, item.code);
    assert.ok(item.message);
  }
  assert.doesNotMatch(JSON.stringify(result), /foreign|private|secret\.env|confirmation|worktreePath|originRepoRoot/);
  assert.ok(!JSON.stringify(result).includes(JSON.stringify(store.DATA_DIR).slice(1, -1)));
  assert.equal(await fs.readFile(path.join(ignored.cwd, "secret.env"), "utf8"), "private");
  assert.equal(await fs.readFile(path.join(dirty.cwd, "local"), "utf8"), "unsaved");
  const registered = await git("worktree", "list", "--porcelain");
  assert.match(registered, /[/\\]staged\n/);
  assert.doesNotMatch(registered, /[/\\](clean|missing)\n/);
  assert.equal(store.loadJobs().find((job) => job.jobId === "foreign").worktreePath, foreign.cwd);
});

test("a shared repository is processed serially, descendants before ancestors", async (t) => {
  const { create, cleanup, checkout, save, git } = await fixture(t);
  const parent = await checkout("parent");
  const child = await checkout("child", { originRepoRoot: parent.cwd });
  const leaf = await checkout("leaf", { originRepoRoot: child.cwd });
  save(parent, child, leaf);
  const calls = [];
  let active = 0;
  let peak = 0;
  const run = cleanup.cleanupJobWorktree;
  t.mock.method(cleanup, "cleanupJobWorktree", async (request) => {
    calls.push(request.jobId);
    peak = Math.max(peak, ++active);
    try {
      return await run(request);
    } finally {
      active--;
    }
  });
  const batch = create();
  const result = await waitForSlice(batch, batch.start(start));
  assert.deepEqual(calls, ["leaf", "child", "parent"]);
  assert.equal(peak, 1);
  assert.equal(result.cleaned, 3);
  assert.equal((await git("worktree", "list", "--porcelain")).match(/^worktree /gm).length, 1);
});

for (const removed of [false, true]) {
  test(`new Git locks block removal even with a cached list (previous removal: ${removed})`, async (t) => {
    const { create, cleanup, checkout, save, git } = await fixture(t);
    const first = await checkout("first");
    const second = await checkout("second");
    if (!removed) await fs.writeFile(path.join(first.cwd, "local"), "keep");
    save(first, second);
    const run = cleanup.cleanupJobWorktree;
    t.mock.method(cleanup, "cleanupJobWorktree", async (request) => {
      if (request.jobId === second.jobId) await git("worktree", "lock", second.cwd);
      return run(request);
    });
    const batch = create();
    const result = await waitForSlice(batch, batch.start(start));
    assert.equal(result.cleaned, Number(removed));
    // 只读初筛可复用上次列表，删除之后必须立刻失效。终验始终应读到新锁。
    assert.deepEqual(result.skipped.map(({ jobId, classification, code }) => [jobId, classification, code]),
      [["second", removed ? "GIT_LOCKED" : "CLEAN", "GIT_LOCKED"]]);
    assert.ok((await fs.stat(second.cwd)).isDirectory());
  });
}

test("终验发现新忽略文件时保留初始分类，标题中的工作目录脱敏", async (t) => {
  const { create, checkout, save } = await fixture(t);
  const tree = await checkout("fresh");
  tree.title = "检查 " + tree.cwd;
  await fs.appendFile(path.join(tree.originGitCommonDir, "info", "exclude"), "\nlate.env\n");
  save(tree);
  const { readdir } = fs;
  t.mock.method(fs, "readdir", async (dir, options) => {
    if (dir === tree.cwd) await fs.writeFile(path.join(dir, "late.env"), "keep");
    return readdir(dir, options);
  });
  const batch = create();
  const result = await waitForSlice(batch, batch.start(start));
  assert.equal(result.cleaned, 0);
  assert.deepEqual(result.needsForce.map(({ classification, code, risk }) => [classification, code, risk]),
    [["CLEAN", "DIRTY", "ignored"]]);
  assert.equal(result.needsForce[0].title, "检查 …");
  assert.equal(await fs.readFile(path.join(tree.cwd, "late.env"), "utf8"), "keep");
});

test("an in-flight claim excludes single cleanup and other instances, cancellation commits only that item", async (t) => {
  const { store, cleanup, create, checkout, save } = await fixture(t);
  const first = await checkout("first");
  const second = await checkout("second");
  save(first, second);
  const instanceId = `inst_${process.pid}_peer`;
  const peerStore = createJobStore({ dataDir: store.DATA_DIR, instanceId });
  const peer = createWorktreeCleanup({ store: peerStore, instanceId });
  const batch = create();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { lstat } = fs;
  t.mock.method(fs, "lstat", async (file, options) => {
    if (file === first.cwd) await gate;
    return lstat(file, options);
  });
  const current = batch.start(start);
  const query = { ...context, batchId: current.batchId };
  const duplicate = { ...start, requestId: "request-002" };
  try {
    await settled(() => ({ phase: peerStore.loadJobs()[0].worktreeCleanupOwner ? "claimed" : "running" }));
    assert.equal(batch.start(start).batchId, current.batchId);
    assert.equal(batch.start(duplicate).batchId, current.batchId);
    assert.throws(() => batch.start({ ...duplicate, sessionId: "other" }));
    assert.equal(batch.status(query).processed, 0);
    for (const instance of [cleanup, peer]) {
      const single = await instance.cleanupJobWorktree({ ...context, source: "app", jobId: "first", whipCount: 0 });
      assert.equal(single.code, "BUSY");
    }
    assert.throws(() => batch.cancel({ ...query, sessionId: "other" }));
    batch.cancel(query);
  } finally {
    release();
  }
  const result = await waitForSlice(batch, current);
  assert.equal(result.phase, "cancelled");
  assert.deepEqual([result.processed, result.cleaned, result.hasMore], [1, 1, false]);
  assert.deepEqual(batch.start(duplicate), result);
  const jobs = peerStore.loadJobs();
  assert.equal(jobs[0].worktreeCleanupOwner, undefined);
  assert.equal(jobs[0].worktreePath, undefined);
  assert.equal(jobs[1].worktreePath, second.cwd);
  assert.ok((await fs.stat(second.cwd)).isDirectory());
});

test("finished batches are bounded, and status and request replays do not rescan jobs", async (t) => {
  const { store, create } = await fixture(t);
  const inspect = t.mock.method(store, "inspectJobsSnapshot");
  const batch = create();
  const first = batch.start(start);
  assert.equal(first.phase, "done");
  for (let i = 1; i < 32; i++) batch.start({ ...start, requestId: "empty-" + i });
  const query = { ...context, batchId: first.batchId };
  assert.deepEqual(batch.status(query), first);
  assert.deepEqual(batch.start(start), first);
  assert.equal(inspect.mock.callCount(), 32);
  const last = batch.start({ ...start, requestId: "overflow" });
  assert.throws(() => batch.status(query));
  assert.equal(batch.status({ ...context, batchId: last.batchId }).phase, "done");
  assert.equal(inspect.mock.callCount(), 33);
});

test("opaque continuations follow the frozen list through evictions and unrelated inserts", async (t) => {
  const { store, create, target, save } = await fixture(t);
  const history = Array.from({ length: MAX_HISTORY_JOBS }, (_, i) => ({
    jobId: "foreign-" + i, status: "completed", sessionId: "other",
  }));
  history[0].ownerInstanceId = `inst_${process.pid}_peer`;
  save(target("one"), target("two"), target("three"), ...history);
  let now = 0;
  const batch = create({ maxItems: 1, now: () => now });
  const initial = batch.start(start);
  const query = { ...context, batchId: initial.batchId };
  const first = await waitForSlice(batch, initial);
  assert.deepEqual([first.phase, first.processed, first.historyEvicted, first.hasMore], ["paused", 1, 1, true]);
  const duplicate = { ...start, requestId: "paused-replay" };
  assert.deepEqual(batch.start(duplicate), first);
  assert.ok(first.cursor && !/^\d+$/.test(first.cursor));
  assert.throws(() => batch.status({ ...query, scope: "session" }));
  assert.throws(() => batch.continue({ ...query, cursor: "1" }));
  assert.throws(() => batch.continue({ ...query, sessionId: "other", cursor: first.cursor }));
  store.updateJobs((jobs) => {
    jobs.unshift(target("late"));
    return [];
  });
  const next = await waitForSlice(batch, batch.continue({ ...query, cursor: first.cursor }));
  assert.notEqual(next.cursor, first.cursor);
  assert.throws(() => batch.continue({ ...query, cursor: first.cursor }));
  const done = await waitForSlice(batch, batch.continue({ ...query, cursor: next.cursor }));
  assert.deepEqual([done.phase, done.total, done.processed, done.detached, done.historyEvicted], ["done", 3, 3, 3, 3]);
  assert.equal(batch.start(start).batchId, initial.batchId);
  assert.deepEqual(batch.start(duplicate), done);
  const [late, ...retained] = store.loadJobs();
  assert.equal(late.worktreePath, target("late").cwd);
  assert.deepEqual(retained.map((job) => job.jobId), history.map((job) => job.jobId));
  assert.deepEqual(await fs.readdir(store.SIGNALS_DIR), []);
  now += 10 * 60_000 + 1;
  assert.throws(() => batch.status(query));
});

test("soft budget pauses after the current item and cancelling a pause starts no further work", async (t) => {
  const { cleanup, create, target, save } = await fixture(t);
  save(target("first"), target("next"));
  let now = 0;
  const run = cleanup.cleanupJobWorktree;
  const calls = t.mock.method(cleanup, "cleanupJobWorktree", async (request) => {
    const result = await run(request);
    now += 10;
    return result;
  });
  const batch = create({ budgetMs: 5, now: () => now });
  const paused = await waitForSlice(batch, batch.start(start));
  assert.deepEqual([paused.phase, paused.processed], ["paused", 1]);
  const query = { ...context, batchId: paused.batchId };
  assert.equal(batch.cancel(query).phase, "cancelled");
  assert.throws(() => batch.continue({ ...query, cursor: paused.cursor }));
  assert.equal(calls.mock.callCount(), 1);
});

test("continuation refuses a replacement job even if both owners are accessible in all history", async (t) => {
  const { create, store, target, save } = await fixture(t);
  save(target("one"), target("two"));
  const batch = create({ maxItems: 1 });
  const paused = await waitForSlice(batch, batch.start(start));
  store.updateJobs((jobs) => {
    const next = jobs.find((job) => job.worktreePath);
    delete next.sessionId;
    next.title = "replacement";
    return [];
  });
  const result = await waitForSlice(batch, batch.continue({ ...context, batchId: paused.batchId, cursor: paused.cursor }));
  assert.equal(result.detached, 1);
  assert.equal(result.skipped.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /replacement/);
  assert.equal(store.loadJobs().find((job) => job.title === "replacement").worktreePath, target("two").cwd);
});

async function withMcp(store, run) {
  // 隔离元数据探测，避免访问外部服务。
  store.saveCachedModels(store.loadCachedModels());
  store.recordRateLimitsFailure({ cooldownMs: 60_000 });
  const client = new Client({ name: "batch-test", version: "1" });
  const server = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [server, "--data-dir", store.DATA_DIR], cwd: store.DATA_DIR,
      env: { CODEX_OVERSEER_DISABLE_UPDATE_CHECK: "1", CODEX_BINARY_PATH: process.execPath },
    }));
    await run((name, args, _meta) => client.callTool({
      name, arguments: { session_id: context.sessionId, ...args }, _meta,
    }), client);
  } finally {
    await client.close();
  }
}

test("Stdio MCP enforces session access before the 40-job and 30-session display limits", async (t) => {
  const { store, checkout, target, save } = await fixture(t);
  const old = "2020-01-01T00:00:00Z";
  const foreign = target("foreign", {
    sessionId: "old-tree", updatedAt: old, error: "private-error",
    cwd: "private-cwd", worktreePath: "private-tree", originRepoRoot: "private-repo",
  });
  const history = Array.from({ length: 40 }, (_, i) => ({
    jobId: "h-" + i, status: "completed", sessionId: "other-" + i,
  }));
  const dirty = await checkout("ignored");
  await fs.appendFile(path.join(dirty.originGitCommonDir, "info", "exclude"), "\nlocal.env\n");
  await fs.writeFile(path.join(dirty.cwd, "local.env"), "keep");
  const clean = await checkout("clean");
  save(foreign, ...history,
    { jobId: "active", sessionId: "old-running", status: "running", updatedAt: old, ownerInstanceId: `inst_${process.pid}_runner` },
    { jobId: "local", sessionId: context.sessionId, status: "completed" },
    { jobId: "unscoped", status: "completed" },
    target("busy", { worktreeCleanupOwner: `inst_${process.pid}_peer` }),
    ...Array.from({ length: 8 }, (_, i) => target("gone-" + i)), clean, dirty, target("legacy", { sessionId: undefined }));

  await withMcp(store, async (call, client) => {
    const { tools } = await client.listTools();
    const batch = tools.find((tool) => tool.name === batchTool);
    assert.deepEqual(batch._meta.ui.visibility, ["app"]);
    assert.equal(batch.inputSchema.properties.force, undefined);
    assert.equal(batch.inputSchema.properties.confirmation, undefined);
    assert.deepEqual(tools.filter((tool) => tool.name.startsWith("codex_worktree")).map((tool) => tool.name),
      ["codex_worktree_cleanup"]);
    const all = { scope: "all" };
    const { structuredContent: snap } = await call("app_get_snapshot", all);
    assert.deepEqual(snap.history, {
      clearable: 2, blockedByWorktree: 13, running: 1, cleanupCandidates: 11, otherSessionWorktrees: 1,
    });
    assert.equal(snap.jobs.length, 40);
    assert.ok(!snap.jobs.some((job) => job.jobId === dirty.jobId));
    assert.doesNotMatch(JSON.stringify(snap), /private-/);
    for (const id of ["old-tree", "old-running"]) assert.ok(snap.sessions.some((session) => session.sessionId === id));
    const { structuredContent: own } = await call("app_get_snapshot", { scope: "session" });
    assert.deepEqual(own.history, {
      clearable: 1, blockedByWorktree: 11, running: 0, cleanupCandidates: 10, otherSessionWorktrees: 0,
    });
    const begin = { ...all, action: "start", request_id: "request-stdio", selected_job_id: dirty.jobId };
    for (const [tool, args] of [["app_clear_history", all], [batchTool, begin]]) {
      const denied = await call(tool, args, { conversationId: "conflict" });
      assert.equal(denied.isError, true);
      assert.equal(denied.structuredContent, undefined);
    }
    for (const extra of [{ force: true }, { confirm: true }, { confirmation: "token" }, { request_id: "" }]) {
      assert.equal((await call(batchTool, { ...begin, ...extra })).isError, true);
    }
    assert.equal(store.loadJobs().length, snap.counts.all);
    const { structuredContent: cleared } = await call("app_clear_history", all);
    assert.equal(cleared.history.clearable, 0);
    assert.equal(cleared.counts.all, snap.counts.all - 2);
    const retained = store.loadJobs().filter((job) => job.status !== "running" && !job.worktreePath);
    assert.deepEqual(retained.map((job) => job.jobId), history.map((job) => job.jobId));

    const { structuredContent: launched } = await call(batchTool, begin);
    assert.equal(launched.selectedJob.jobId, dirty.jobId);
    assert.equal(launched.batch.total, 11);
    const query = { ...all, action: "status", batch_id: launched.batch.batchId };
    const wrong = await call(batchTool, { ...query, session_id: "other" });
    assert.equal(wrong.isError, true);
    assert.equal(wrong.structuredContent, undefined);
    const status = async () => {
      const { structuredContent } = await call(batchTool, query);
      assert.deepEqual(Object.keys(structuredContent), ["batch"]);
      return structuredContent.batch;
    };
    const paused = await settled(status);
    assert.equal(paused.phase, "paused");
    assert.equal(paused.processed, 8);
    assert.ok(paused.hasMore && paused.cursor);
    const { structuredContent: resumed } = await call(batchTool, { ...query, action: "continue", cursor: paused.cursor });
    assert.ok(resumed.history);
    const done = await settled(status);
    assert.deepEqual([done.phase, done.processed, done.cleaned, done.detached], ["done", 11, 1, 9]);
    assert.deepEqual(done.needsForce.map((item) => item.jobId), [dirty.jobId]);
    assert.doesNotMatch(JSON.stringify(done), /foreign|old-tree|private-|busy|other-|confirmation/);
    const { structuredContent: detail } = await call("app_get_snapshot", { ...all, job_id: dirty.jobId });
    assert.equal(detail.selectedJob.jobId, dirty.jobId);
    assert.equal(detail.selectedJob.canCleanupWorktree, true);
    assert.equal(detail.history.cleanupCandidates, 1);
    assert.equal(detail.history.otherSessionWorktrees, 1);
    const check = await call("app_cleanup_worktree", { ...all, job_id: dirty.jobId, whip_count: 0 });
    assert.equal(check.structuredContent.cleanup.risk, "ignored");
    assert.ok(check.structuredContent.cleanup.confirmation);
    assert.equal(await fs.readFile(path.join(dirty.cwd, "local.env"), "utf8"), "keep");
    await assert.rejects(fs.stat(clean.cwd), { code: "ENOENT" });

    save(target("unbound", { sessionId: undefined }));
    const { structuredContent: unbound } = await call("app_cleanup_worktree", {
      ...all, session_id: context.sessionId, job_id: "unbound", whip_count: 0,
    });
    assert.equal(unbound.cleanup.code, "ALREADY_GONE");
    assert.equal(unbound.activeSessionId, context.sessionId);
    assert.equal(unbound.history.cleanupCandidates, 1);
  });
});
