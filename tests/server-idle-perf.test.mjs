import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CodexAppServerClient, worktreeGit } from "../src/codex-runtime.mjs";
import { createJobStore, RUNNER_HEARTBEAT_STALE_MS } from "../src/job-store.mjs";
import { normalizeRateLimitsPayload } from "../src/rate-limits.mjs";
import { createJobPoller, quotaRefreshAllowed } from "../src/server-polling.mjs";

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "server-idle-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  const store = createJobStore({ dataDir, instanceId: `inst_${process.pid}_server` });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  return { store, poll: createJobPoller(store), advance(ms) { now += ms; } };
}

test("idle timer and snapshot requests share one immutable jobs.json read and parse", (t) => {
  const { store, poll, advance } = fixture(t);
  const raw = JSON.stringify(Array.from({ length: 128 }, (_, i) => ({
    jobId: "done-" + i, status: "completed", events: [{ text: "ok" }],
    worktreePath: path.join(store.WORKTREES_DIR, "done-" + i), originRepoRoot: store.DATA_DIR,
  })));
  fs.writeFileSync(store.JOBS_FILE, raw);
  const read = t.mock.method(fs, "readFileSync");
  const parse = t.mock.method(JSON, "parse");
  const reconcile = t.mock.method(store, "reconcileStaleJobs");
  const jobs = poll();
  assert.throws(() => jobs.pop(), TypeError);
  assert.throws(() => { jobs[0].status = "running"; }, TypeError);
  assert.throws(() => { jobs[0].events[0].text = "changed"; }, TypeError);
  for (let i = 0; i < 12; i++) {
    advance(1_000);
    poll({ background: true });
    assert.equal(poll(), jobs);
  }
  assert.equal(read.mock.calls.filter(({ arguments: [file] }) => file === store.JOBS_FILE).length, 1);
  assert.equal(parse.mock.calls.filter(({ arguments: [input] }) => input === raw).length, 1);
  assert.equal(reconcile.mock.callCount(), 0);
});

test("Stdio snapshots stay idle with hundreds of worktrees before and after a batch", async (t) => {
  const client = new Client({ name: "idle-test", version: "1" });
  t.after(() => client.close());
  const { store } = fixture(t);
  const origin = path.join(fs.realpathSync(store.DATA_DIR), "repo");
  await worktreeGit(store.DATA_DIR, ["init", "-q", "-b", "main", origin]);
  const jobs = Array.from({ length: 256 }, (_, i) => ({
    jobId: "idle-" + i, sessionId: i ? "other" : "mine", status: "completed",
    originRepoRoot: origin, worktreePath: path.join(store.WORKTREES_DIR, "idle-" + i),
  }));
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify(jobs));
  store.saveCachedModels(store.loadCachedModels());
  store.recordRateLimitsFailure({ cooldownMs: 600_000 });
  const log = path.join(store.DATA_DIR, "idle.log");
  // 在真实服务进程中观察读写与子进程。异步钩子也能看到 unref 后的定时器。
  const script = `
    import { createHook } from "node:async_hooks";
    import { ChildProcess } from "node:child_process";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import path from "node:path";
    const jobs = ${JSON.stringify(store.JOBS_FILE)};
    const log = event => fs.appendFileSync(${JSON.stringify(log)}, event + "\\n");
    let serving = false;
    const watch = (obj, name, event, matches = () => true) => {
      const original = obj[name];
      obj[name] = function (...args) {
        if (serving && matches(...args)) log(event);
        return original.apply(this, args);
      };
    };
    watch(fs, "readFileSync", "read", file => file === jobs);
    watch(fs, "renameSync", "write", (_, file) => file === jobs);
    watch(JSON, "parse", "parse", text => typeof text === "string" && text.startsWith("[") && text.includes('"idle-0"'));
    watch(fs, "lstatSync", "lstat");
    watch(fs, "lstat", "lstat");
    watch(fs.promises, "lstat", "lstat");
    watch(ChildProcess.prototype, "spawn", "git", ({ file }) => ["git", "git.exe"].includes(path.basename(file)));
    syncBuiltinESMExports();
    const timers = new Set();
    createHook({
      init(id, type) {
        if (type === "Timeout") { timers.add(id); log("+" + id); }
      },
      destroy(id) { if (timers.delete(id)) log("-" + id); },
    }).enable();
    await import("./src/server.mjs");
    // 启动恢复会创建并移除 jobs.lock，待机计数从服务就绪后开始。
    serving = true;
  `;
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["--input-type=module", "-e", script], cwd: new URL("../", import.meta.url),
    env: { PLUGIN_DATA: store.DATA_DIR, CODEX_OVERSEER_DISABLE_UPDATE_CHECK: "1" },
  }));
  async function call(name, args = {}) {
    const response = await client.callTool({ name, arguments: { scope: "all", session_id: "mine", ...args } });
    assert.ok(!response.isError, response.content[0]?.text);
    return response.structuredContent;
  }
  function usage() {
    const timers = new Set();
    const counts = { read: 0, parse: 0, write: 0, git: 0, lstat: 0 };
    for (const event of fs.readFileSync(log, "utf8").trim().split("\n")) {
      if (event.startsWith("+")) timers.add(event.slice(1));
      else if (event.startsWith("-")) timers.delete(event.slice(1));
      else counts[event]++;
    }
    return { ...counts, timers };
  }
  async function checkIdle(candidates) {
    await call("app_get_snapshot");
    const before = usage();
    for (let i = 0; i < 12; i++) {
      const { history } = await call("app_get_snapshot", { session_id: i % 2 ? "mine" : "other" });
      assert.equal(history.cleanupCandidates, i % 2 ? candidates : jobs.length - 1);
      assert.equal(history.otherSessionWorktrees, i % 2 ? jobs.length - 1 : candidates);
    }
    assert.deepEqual(usage(), before);
    return before;
  }
  const initial = await checkIdle(1);
  assert.ok(initial.read && initial.parse);
  assert.equal(initial.git, 0);
  assert.equal(initial.lstat, 0);
  assert.equal(initial.write, 0);
  const tool = "app_cleanup_worktrees_batch";
  let { batch } = await call(tool, { action: "start", request_id: "idle-probe" });
  const deadline = performance.now() + 15_000;
  while (batch.phase === "running" && performance.now() < deadline) {
    await delay(5);
    ({ batch } = await call(tool, { action: "status", batch_id: batch.batchId }));
  }
  assert.equal(batch.phase, "done");
  assert.equal(batch.detached, 1);
  const final = await checkIdle(0);
  assert.deepEqual(final.timers, initial.timers);
  for (const event of ["read", "parse", "git", "lstat", "write"]) assert.ok(final[event] > initial[event], event);
});

test("unchanged running jobs are reconciled every four seconds and expire with their sidecar", (t) => {
  const { store, poll, advance } = fixture(t);
  const owner = `inst_${process.pid}_runner`;
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify([{
    jobId: "live", status: "running", whipCount: 1, ownerInstanceId: owner,
  }]));
  const beat = new Date(Date.now() - RUNNER_HEARTBEAT_STALE_MS + 4_000).toISOString();
  store.writeHeartbeat("live", 1, owner, beat);
  const reconcile = t.mock.method(store, "reconcileStaleJobs");
  const initial = poll();
  assert.equal(initial[0].status, "running");
  advance(3_999);
  assert.equal(poll(), initial);
  assert.equal(reconcile.mock.callCount(), 1);
  advance(1);
  assert.equal(poll({ background: true }), initial);
  assert.equal(reconcile.mock.callCount(), 2);
  advance(4_000);
  const recovered = poll({ background: true });
  assert.equal(recovered[0].status, "aborted");
  assert.equal(store.readCompletionSignal("live", 1).status, "aborted");
  advance(4_000);
  assert.equal(poll(), recovered);
  assert.equal(reconcile.mock.callCount(), 3);
});

test("external commits are visible immediately and a dead runner is recovered on the next tick", (t) => {
  const { store, poll, advance } = fixture(t);
  const external = createJobStore({ dataDir: store.DATA_DIR, instanceId: "other" });
  assert.deepEqual(poll(), []);
  external.updateJobs((jobs) => {
    jobs.push({ jobId: "external", status: "completed", whipCount: 0 });
    return [];
  });
  assert.equal(poll()[0].status, "completed");
  external.updateJobs(([job]) => {
    job.status = "running";
    job.ownerInstanceId = "no-live-pid";
    return [];
  });
  assert.equal(poll()[0].status, "running");
  advance(4_000);
  poll({ background: true });
  assert.equal(poll()[0].status, "aborted");
});

test("a local commit invalidates the snapshot even with an identical file stamp", (t) => {
  const { store, poll } = fixture(t);
  fs.writeFileSync(store.JOBS_FILE, '[{"jobId":"same","status":"failed","title":"A"}]');
  const stat = fs.statSync;
  const fixed = stat(store.JOBS_FILE, { bigint: true });
  t.mock.method(fs, "statSync", (file, options) => file === store.JOBS_FILE ? fixed : stat(file, options));
  assert.equal(poll()[0].title, "A");
  store.updateJobs(([job]) => {
    job.title = "B";
    return [];
  });
  assert.equal(poll()[0].title, "B");
});

test("unknown stamps force fresh reads and transient ENOENT never caches a false empty result", (t) => {
  const { store, poll } = fixture(t);
  fs.writeFileSync(store.JOBS_FILE, '[{"jobId":"ok","status":"completed"}]');
  const initial = poll();
  const stat = fs.statSync;
  const failedStat = t.mock.method(fs, "statSync", (file, options) => {
    if (file === store.JOBS_FILE) throw new Error("unknown stamp");
    return stat(file, options);
  });
  const fresh = poll();
  assert.notEqual(fresh, initial);
  assert.equal(fresh[0].jobId, "ok");
  assert.notEqual(poll(), fresh);
  failedStat.mock.restore();
  const read = t.mock.method(fs, "readFileSync", () => {
    throw Object.assign(new Error("transient"), { code: "ENOENT" });
  });
  assert.deepEqual(poll(), []);
  read.mock.restore();
  assert.equal(poll()[0].jobId, "ok");
});

test("only automatic quota retries back off, capped at 30 minutes, until a newer observation", (t) => {
  const { store } = fixture(t);
  const automatic = { automatic: true };
  const nowMs = Date.now();
  for (const seconds of [60, 120, 240, 480, 960, 1800, 1800]) {
    store.recordRateLimitsFailure({ nowMs, cooldownMs: 15_000 });
    const { refresh } = store.loadRateLimits();
    assert.equal(quotaRefreshAllowed(refresh, nowMs + 14_999), false);
    assert.equal(quotaRefreshAllowed(refresh, nowMs + 15_000), true);
    assert.equal(quotaRefreshAllowed(refresh, nowMs + seconds * 1000 - 1, automatic), false);
    assert.equal(quotaRefreshAllowed(refresh, nowMs + seconds * 1000, automatic), true);
  }
  const older = store.reserveRateLimitsOrder();
  const normalized = normalizeRateLimitsPayload({ rateLimits: { primary: { usedPercent: 10 } } }, { isPartial: true });
  store.commitRateLimitsObservation({ normalized, nowMs });
  store.recordRateLimitsFailure({ order: older, nowMs });
  const { refresh, samples } = store.loadRateLimits();
  assert.equal(samples.primary.remainingPercent, 90);
  assert.equal(refresh.failureCount, 0);
  assert.equal(refresh.nextAttemptAtMs, null);
  assert.equal(quotaRefreshAllowed(refresh, nowMs + 59_999, automatic), false);
  assert.equal(quotaRefreshAllowed(refresh, nowMs + 60_000, automatic), true);
});

test("silent stale-model refresh skips quota RPCs during automatic backoff but manual refresh still works", async (t) => {
  const { store } = fixture(t);
  const before = store.recordRateLimitsFailure({ nowMs: Date.now() - 20_000, cooldownMs: 15_000 });
  const log = path.join(store.DATA_DIR, "rpc.log");
  // Exercise the server's scheduling and probe code, replacing only the connection and RPC transport.
  const script = `
    import fs from "node:fs";
    import { CodexAppServerClient } from "./src/codex-runtime.mjs";
    Date.now = () => ${Date.now()};
    CodexAppServerClient.prototype.ensureConnected = async () => ({});
    CodexAppServerClient.prototype.sendRequestOn = async (_, method) => {
      fs.appendFileSync(${JSON.stringify(log)}, method + "\\n");
      return method === "model/list" ? [{ id: "updated" }] : { rateLimits: { primary: { usedPercent: 10 } } };
    };
    await import("./src/server.mjs");
  `;
  const client = new Client({ name: "quota-test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["--input-type=module", "-e", script], cwd: new URL("../", import.meta.url),
    env: { PLUGIN_DATA: store.DATA_DIR, CODEX_OVERSEER_DISABLE_UPDATE_CHECK: "1" },
  }));
  async function refreshStaleModels() {
    await client.callTool({ name: "open_codex_monitor", arguments: {} });
    for (let i = 0; i < 100 && store.isModelCacheStale(); i++) await delay(20);
    assert.equal(store.loadCachedModels()[0].id, "updated");
  }
  await refreshStaleModels();
  assert.equal(fs.readFileSync(log, "utf8"), "model/list\n");
  assert.deepEqual(store.loadRateLimits(), before);
  await client.callTool({ name: "app_refresh_quota", arguments: {} });
  assert.equal(fs.readFileSync(log, "utf8"), "model/list\naccount/rateLimits/read\n");
  assert.equal(store.loadRateLimits().refresh.failureCount, 0);

  fs.unlinkSync(store.MODELS_FILE);
  store.recordRateLimitsFailure({ nowMs: Date.now() - 60_000, cooldownMs: 15_000 });
  await refreshStaleModels();
  assert.equal(fs.readFileSync(log, "utf8"), "model/list\naccount/rateLimits/read\n".repeat(2));
});

test("quota-only probes default to 12 seconds and respect shorter explicit budgets", async (t) => {
  const client = new CodexAppServerClient();
  t.mock.method(client, "ensureConnected", async () => ({}));
  const request = t.mock.method(client, "sendRequestOn", async () => ({}));
  await client.probeMetadata({ includeModels: false });
  await client.probeMetadata({ includeModels: false, timeoutMs: 8_000 });
  assert.deepEqual(request.mock.calls.map(({ arguments: [, method, , timeout] }) => [method, timeout]), [
    ["account/rateLimits/read", 12_000],
    ["account/rateLimits/read", 8_000],
  ]);
});
