import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { atomicWriteFileSync, StoreCorruptError } from "../src/atomic-file.mjs";
import { boardKey, clearBoard, postBoardMessage, readBoard } from "../src/board-store.mjs";
import { worktreeGit } from "../src/codex-runtime.mjs";
import { createJobStore } from "../src/job-store.mjs";
import { createJobPoller } from "../src/server-polling.mjs";
import { createWorktreeBatch } from "../src/worktree-batch.mjs";
import { createWorktreeCleanup } from "../src/worktree-cleanup.mjs";

const sid = "session";
const instanceId = "inst_" + process.pid + "_abcd";
const boardName = boardKey(sid) + ".json";
const message = { from: "agent", body: "hello" };
const zeros = Buffer.alloc(128);

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "atomic-store-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }));
  return createJobStore({ dataDir, instanceId });
}

test("atomic writes flush UTF-8 bytes before close and retry only the rename", (t) => {
  const { JOBS_FILE: file } = fixture(t);
  fs.writeFileSync(file, "old");
  const sync = t.mock.method(fs, "fsyncSync");
  const write = t.mock.method(fs, "writeFileSync");
  const close = t.mock.method(fs, "closeSync");
  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, "renameSync", (tmp, dest) => {
    assert.equal(close.mock.callCount(), 1);
    assert.equal(fs.readFileSync(dest, "utf8"), "old");
    if (++attempts === 1) throw Object.assign(new Error(), { code: "EBUSY" });
    rename(tmp, dest);
  });
  atomicWriteFileSync(file, "任务", { fsync: true });
  const [fd, bytes] = write.mock.calls[0].arguments;
  assert.deepEqual(bytes, Buffer.from("任务"));
  assert.equal(typeof fd, "number");
  assert.equal(sync.mock.callCount(), 1);
  assert.deepEqual(sync.mock.calls[0].arguments, [fd]);
  assert.deepEqual(close.mock.calls[0].arguments, [fd]);
  assert.equal(attempts, 2);
  assert.equal(fs.readFileSync(file, "utf8"), "任务");
  fs.renameSync.mock.restore();
  atomicWriteFileSync(file, "signal", { fsync: false });
  assert.equal(sync.mock.callCount(), 1);
});

test("exclusive open collision never removes the other writer's temporary file", (t) => {
  const { JOBS_FILE: file } = fixture(t);
  const open = fs.openSync;
  let other;
  t.mock.method(fs, "openSync", (tmp, flags, mode) => {
    assert.equal(flags, "wx");
    other = tmp;
    const fd = open(tmp, "wx");
    fs.writeFileSync(fd, "other");
    fs.closeSync(fd);
    return open(tmp, flags, mode);
  });
  assert.throws(() => atomicWriteFileSync(file, "mine"), { code: "EEXIST" });
  fs.openSync.mock.restore();
  assert.equal(fs.readFileSync(other, "utf8"), "other");
  assert.equal(fs.existsSync(file), false);
});

for (const method of ["writeFileSync", "fsyncSync"]) {
  test(method + " failure closes and removes only the temporary file", (t) => {
    const { JOBS_FILE: file, DATA_DIR: dir } = fixture(t);
    fs.writeFileSync(file, "old");
    const failure = new Error(method);
    const close = t.mock.method(fs, "closeSync");
    const fail = t.mock.method(fs, method, () => { throw failure; });
    assert.throws(() => atomicWriteFileSync(file, "new", { fsync: true }), (error) => error === failure);
    assert.deepEqual(close.mock.calls[0].arguments, [fail.mock.calls[0].arguments[0]]);
    assert.equal(fs.readFileSync(file, "utf8"), "old");
    assert.ok(!fs.readdirSync(dir).some((name) => name.endsWith(".tmp")));
  });
}

test("secondary close and cleanup failures preserve the primary error", (t) => {
  const { JOBS_FILE: file } = fixture(t);
  const errors = ["sync", "close", "cleanup"].map((name) => new Error(name));
  const close = fs.closeSync;
  t.mock.method(fs, "fsyncSync", () => { throw errors[0]; });
  t.mock.method(fs, "closeSync", (fd) => { close(fd); throw errors[1]; });
  const cleanup = t.mock.method(fs, "rmSync", () => { throw errors[2]; });
  assert.throws(() => atomicWriteFileSync(file, "new", { fsync: true }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, errors);
    return true;
  });
  cleanup.mock.restore();
  assert.equal(fs.existsSync(file), false);
});

test("only jobs, settings, turn inputs and main boards use fsync", (t) => {
  const store = fixture(t);
  const sync = t.mock.method(fs, "fsyncSync");
  store.updateJobs(() => []);
  assert.equal(sync.mock.callCount(), 1);
  store.updateSettingsLocked(() => {});
  assert.equal(sync.mock.callCount(), 2);
  store.writeTurnInput("j", 1, "nonce", { prompt: "test" });
  assert.equal(sync.mock.callCount(), 3);
  postBoardMessage(store.DATA_DIR, sid, message);
  assert.equal(sync.mock.callCount(), 4);
  const now = new Date().toISOString();
  store.writeHeartbeat("j", 1, "owner", now);
  store.writeCompletionSignal({ jobId: "j", whipCount: 1, status: "completed" });
  store.writeAbortSignal("j", 1, { ownerInstanceId: "owner", reason: "stop", requestedAt: now });
  store.writeLaunchError("j", 1, "error");
  store.reserveRateLimitsOrder();
  store.saveCachedModels(store.loadCachedModels());
  assert.equal(sync.mock.callCount(), 4);
});

test("corrupt jobs are classified from bytes, preserved, and never cached", (t) => {
  const store = fixture(t);
  const poll = createJobPoller(store, { inspect: true });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const [data, reason] of [
    [zeros, "ALL_ZERO"], ["", "EMPTY_FILE"], ['[{"prompt":"private"\0', "INVALID_JSON"], ["{}", "INVALID_SCHEMA"],
    ['[{"jobId":"ok","status":"completed"},{"status":"running"}]', "INVALID_SCHEMA"],
    ['[{"jobId":"  ","status":"running"}]', "INVALID_SCHEMA"],
    ['[{"jobId":"j","status":"completed"},{"jobId":"j","status":"running","sessionId":"other"}]', "INVALID_SCHEMA"],
    ['[{"jobId":"j","status":"sunning"}]', "INVALID_SCHEMA"],
    ['[{"jobId":"j","status":"running","changedFiles":{}}]', "INVALID_SCHEMA"],
    ['[{"jobId":"j","status":"running","changedFiles":[null]}]', "INVALID_SCHEMA"],
    ['[{"jobId":"j","status":"running","changedFiles":[{"path":0,"status":"M"}]}]', "INVALID_SCHEMA"],
    ['[{"jobId":"j","status":"running","changedFiles":[{"path":"a"}]}]', "INVALID_SCHEMA"],
    ['[{"jobId":"j","status":"running","changedFiles":[{"path":"a","status":"M","fileUri":0}]}]', "INVALID_SCHEMA"],
  ]) {
    fs.writeFileSync(store.JOBS_FILE, data);
    const { error } = store.inspectJobsSnapshot();
    assert.ok(error instanceof StoreCorruptError);
    assert.equal(error.code, "STORE_CORRUPT");
    assert.equal(error.reason, reason);
    assert.ok(error.message.includes("jobs.json（" + Buffer.byteLength(data) + " 字节）"));
    assert.match(error.message, /原文件已保留、未自动覆盖.*备份.*worktree/);
    assert.doesNotMatch(error.message, /\0|private|prompt|Unexpected token/);
    assert.ok(!error.message.includes(store.DATA_DIR));
    assert.deepEqual(store.loadJobsSnapshot(), []);
    now += 4_000;
    assert.equal(poll({ background: true }).error.reason, reason);
    assert.throws(() => store.updateJobs(() => []), { code: "STORE_CORRUPT", reason });
    assert.deepEqual(fs.readFileSync(store.JOBS_FILE), Buffer.from(data));
  }
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify([{
    jobId: "ok", status: "completed",
    changedFiles: [{ path: "a", status: "M" }, { path: "b", status: "A", fileUri: "file:///b" }],
  }]));
  const { jobs, error } = store.inspectJobsSnapshot();
  assert.equal(error, undefined);
  assert.equal(jobs[0].jobId, "ok");
  assert.equal(store.loadJobsSnapshot(), jobs);
  assert.equal(poll().jobs, jobs);
});

test("unreadable jobs keep their I/O error and are retried on the next snapshot", (t) => {
  const store = fixture(t);
  fs.writeFileSync(store.JOBS_FILE, "[]");
  const busy = Object.assign(new Error(), { code: "EBUSY" });
  const read = t.mock.method(fs, "readFileSync", () => { throw busy; });
  assert.equal(store.inspectJobsSnapshot().error, busy);
  read.mock.restore();
  assert.equal(store.inspectJobsSnapshot().error, undefined);
});

// 首项使用真实 Git 工作树，后两项用于发现损坏后仍启动下一项的错误。
async function batchFixture(t) {
  const store = fixture(t);
  const origin = path.join(fs.realpathSync(store.DATA_DIR), "repo");
  await worktreeGit(store.DATA_DIR, ["init", "-q", "-b", "main", origin]);
  const tree = (await worktreeGit(origin, ["write-tree"])).trim();
  const base = (await worktreeGit(origin, ["-c", "user.name=Test", "-c", "user.email=test@example.org",
    "-c", "commit.gpgSign=false", "commit-tree", tree, "-m", "base"])).trim();
  const jobs = ["first", "second", "third"].map((jobId) => ({
    jobId, status: "completed", sessionId: sid, whipCount: 0, originRepoRoot: origin,
    worktreeBase: base, worktreePath: path.join(store.WORKTREES_DIR, jobId),
  }));
  await worktreeGit(origin, ["worktree", "add", "-q", "--detach", jobs[0].worktreePath, base]);
  fs.writeFileSync(store.JOBS_FILE, JSON.stringify(jobs));
  const cleanup = createWorktreeCleanup({ store, instanceId });
  return { store, cleanup, tree: jobs[0].worktreePath };
}

for (const [stage, injectAt] of [
  ["initial snapshot", 0], ["claim", 1], ["fingerprint", 2], ["commit after removal", 3], ["resume", null],
]) {
  test("batch stops on corrupt jobs at " + stage, async (t) => {
    const { store, tree, cleanup } = await batchFixture(t);
    const bytes = Buffer.from('[{"prompt":"private","path":' + JSON.stringify(tree));
    const corrupt = () => fs.writeFileSync(store.JOBS_FILE, bytes);
    const diagnostic = new StoreCorruptError("jobs.json", bytes.length, "INVALID_JSON", "STORE_CORRUPT").message;
    const update = store.updateJobs;
    let writes = 0;
    let atFailure;
    t.mock.method(store, "updateJobs", (...args) => {
      if (++writes === injectAt) {
        atFailure = store.loadJobsStrict()[0];
        corrupt();
      }
      return update(...args);
    });
    const clean = t.mock.method(cleanup, "cleanupJobWorktree");
    const batch = createWorktreeBatch({ store, cleanup, maxItems: injectAt === null ? 1 : 8 });
    const context = { sessionId: sid, scope: "session" };
    async function settle(result) {
      const deadline = performance.now() + 15_000;
      while (result.phase === "running" && performance.now() < deadline) {
        await delay(5);
        result = batch.status({ ...context, batchId: result.batchId });
      }
      return result;
    }
    if (injectAt === 0) corrupt();
    let result = await settle(batch.start({ ...context, requestId: "corruption-test" }));
    if (injectAt === null) {
      assert.equal(result.phase, "paused");
      assert.equal(result.cleaned, 1);
      corrupt();
      result = await settle(batch.continue({ ...context, batchId: result.batchId, cursor: result.cursor }));
    }
    assert.equal(result.phase, "failed");
    assert.equal(result.error, diagnostic);
    assert.equal(result.hasMore, false);
    assert.deepEqual(fs.readFileSync(store.JOBS_FILE), bytes);
    assert.equal(fs.existsSync(tree), injectAt !== null && injectAt < 3);
    assert.equal(result.cleaned, injectAt === null ? 1 : 0);
    if (injectAt === null) {
      assert.ok(clean.mock.callCount() <= 2);
    } else if (injectAt === 0) {
      assert.equal(clean.mock.callCount(), 0);
      assert.equal(writes, 0);
    } else {
      assert.equal(clean.mock.callCount(), 1);
      assert.equal(writes, injectAt);
      assert.equal(atFailure.worktreeCleanupOwner, injectAt > 1 ? instanceId : undefined);
      assert.equal(Boolean(atFailure.worktreeCleanupVerifiedFingerprint), injectAt === 3);
      const outcome = await clean.mock.calls[0].result;
      assert.equal(outcome.code, "STORE_CORRUPT");
      assert.equal(outcome.storeCorrupt, true);
      assert.equal(outcome.message, diagnostic);
    }
  });
}

test("corrupt settings cannot weaken the sandbox or be overwritten", (t) => {
  const store = fixture(t);
  assert.equal(store.loadSettingsStrict().sandbox, "workspace-write");
  store.updateSettingsLocked((next) => { next.sandbox = "read-only"; });
  assert.equal(store.enforceSandbox("workspace-write").sandbox, "read-only");
  const invalidUtf8 = fs.readFileSync(store.SETTINGS_FILE);
  invalidUtf8[invalidUtf8.indexOf("sandbox")] = 0xff;
  for (const [data, reason] of [
    [zeros, "ALL_ZERO"], ["[]", "INVALID_SCHEMA"], ['{"sandbox":"invalid"}', "INVALID_SCHEMA"],
    ['{"sandbox":', "INVALID_JSON"], [invalidUtf8, "INVALID_JSON"], ['{"randbox":"read-only"}', "INVALID_SCHEMA"],
  ]) {
    fs.writeFileSync(store.SETTINGS_FILE, data);
    let warning;
    assert.equal(store.refreshSettings((error) => { warning = error; }).sandbox, "read-only");
    assert.equal(warning.code, "STORE_CORRUPT");
    assert.equal(warning.reason, reason);
    assert.throws(() => store.enforceSandbox("workspace-write"), { code: "STORE_CORRUPT", reason });
    assert.throws(() => store.updateSettingsLocked(() => {}), { code: "STORE_CORRUPT", reason });
    assert.deepEqual(fs.readFileSync(store.SETTINGS_FILE), Buffer.from(data));
  }
});

test("board signal failures warn after commit, corrupt boards reject reads and writes", (t) => {
  const { DATA_DIR: dir, SIGNALS_DIR: signals } = fixture(t);
  const warnings = t.mock.method(process, "emitWarning", () => {});
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (tmp, file) => {
    if (path.dirname(file) === signals) throw Object.assign(new Error(), { code: "EIO" });
    rename(tmp, file);
  });
  assert.equal(postBoardMessage(dir, sid, message).seq, 1);
  assert.equal(postBoardMessage(dir, sid, message).seq, 2);
  assert.equal(clearBoard(dir, sid, { message_seqs: [1] }).removedMessages, 1);
  assert.equal(warnings.mock.callCount(), 3);
  assert.equal(readBoard(dir, sid).messages[0].seq, 2);
  const file = path.join(dir, "boards", boardName);
  fs.writeFileSync(file, zeros);
  assert.throws(() => readBoard(dir, sid), { code: "BOARD_CORRUPT", reason: "ALL_ZERO" });
  assert.throws(() => clearBoard(dir, sid), { code: "BOARD_CORRUPT" });
  assert.deepEqual(fs.readFileSync(file), zeros);
});

test("invalid board entries reject reads and writes without replacing the board", (t) => {
  const { DATA_DIR: dir } = fixture(t);
  const storedMessage = postBoardMessage(dir, sid, message);
  const file = path.join(dir, "boards", boardName);
  const board = readBoard(dir, sid);
  for (const change of [
    { pins: [null] }, { pins: [{ key: "k", title: "t", updatedBy: "agent" }] },
    { pins: [{ key: "k", title: "t", content: "c" }] },
    { messages: [null] }, { messages: [{ ...storedMessage, seq: -1 }] },
    { messages: [{ ...storedMessage, body: undefined }] },
    { messages: [{ ...storedMessage, to: undefined }] },
    { messages: [{ ...storedMessage, ts: undefined }] },
  ]) {
    const data = JSON.stringify({ ...board, ...change });
    fs.writeFileSync(file, data);
    assert.throws(() => readBoard(dir, sid), { code: "BOARD_CORRUPT", reason: "INVALID_SCHEMA" });
    assert.throws(() => clearBoard(dir, sid), { code: "BOARD_CORRUPT", reason: "INVALID_SCHEMA" });
    assert.equal(fs.readFileSync(file, "utf8"), data);
  }
});

test("board lock release retries a transient EPERM without leaving a lock", (t) => {
  const { DATA_DIR: dir } = fixture(t);
  const lock = path.join(dir, "boards", boardName + ".lock");
  const remove = fs.rmSync;
  let attempts = 0;
  t.mock.method(fs, "rmSync", (file, options) => {
    if (file === lock && ++attempts === 1) throw Object.assign(new Error(), { code: "EPERM" });
    remove(file, options);
  });
  assert.equal(postBoardMessage(dir, sid, message).seq, 1);
  assert.equal(attempts, 2);
  assert.equal(fs.existsSync(lock), false);
});

test("board lock release still removes the lock on close failure and reports the first error", (t) => {
  const { DATA_DIR: dir } = fixture(t);
  const open = fs.openSync;
  const close = fs.closeSync;
  const remove = fs.rmSync;
  let lockFd;
  t.mock.method(fs, "openSync", (file, ...args) => {
    const fd = open(file, ...args);
    if (file.endsWith(".lock")) lockFd = fd;
    return fd;
  });
  t.mock.method(fs, "closeSync", (fd) => {
    close(fd);
    if (fd === lockFd) throw new Error("lock close");
  });
  t.mock.method(fs, "rmSync", (file, options) => {
    remove(file, options);
    if (file.endsWith(".lock")) throw new Error("lock removal");
  });
  assert.throws(() => postBoardMessage(dir, sid, message), /lock close/);
  assert.equal(fs.existsSync(path.join(dir, "boards", boardName + ".lock")), false);
});

async function withMcp(store, boardOnly, run) {
  const script = boardOnly ? "../scripts/board-mcp.mjs" : "../src/server.mjs";
  const args = [fileURLToPath(new URL(script, import.meta.url)), "--data-dir", store.DATA_DIR];
  if (boardOnly) args.push("--session-id", sid, "--agent-name", "agent");
  // Keep metadata and update probes offline throughout the test.
  store.saveCachedModels(store.loadCachedModels());
  store.recordRateLimitsFailure({ cooldownMs: 60_000 });
  const transport = new StdioClientTransport({
    command: process.execPath, args, stderr: "pipe", env: { CODEX_OVERSEER_DISABLE_UPDATE_CHECK: "1" },
  });
  const client = new Client({ name: "corruption-test", version: "1" });
  try {
    await client.connect(transport);
    await run((name, args = {}) => client.callTool({
      name, arguments: boardOnly ? args : { session_id: sid, ...args },
    }));
  } finally {
    await client.close();
  }
}

function checkDiagnostic(result, code, file) {
  const text = result.content[0].text;
  assert.equal(result.isError, true, text);
  assert.ok(text.startsWith("[" + code + "] " + file), text);
  assert.match(text, /128 字节.*0x00.*未自动覆盖/);
  assert.doesNotMatch(text, /\0|private|Unexpected token|未找到任务|没有 Codex 任务记录|可能已移除|\n\s+at /);
}

test("MCP surfaces corrupt jobs and settings and recovers without a restart", async (t) => {
  const store = fixture(t);
  store.updateSettingsLocked((next) => { next.sandbox = "read-only"; });
  fs.writeFileSync(store.JOBS_FILE, zeros);
  await withMcp(store, false, async (call) => {
    const turn = { prompt: "private", wait_seconds: 0 };
    for (const [name, args] of [
      ["codex_status"], ["codex_trace", { job_id: "j" }],
      ["codex_dispatch", turn], ["codex_whip", { ...turn, job_id: "j" }],
      ["codex_worktree_cleanup", { job_id: "j" }], ["app_cleanup_worktree", { job_id: "j", whip_count: 0 }],
    ]) {
      checkDiagnostic(await call(name, args), "STORE_CORRUPT", "jobs.json");
    }
    const tool = "app_cleanup_worktrees_batch";
    const failed = await call(tool, { action: "start", request_id: "corruption-test" });
    checkDiagnostic(failed, "STORE_CORRUPT", "jobs.json");
    const { batch, engine } = failed.structuredContent;
    assert.equal(batch.phase, "failed");
    assert.equal(batch.error, failed.content[0].text);
    assert.equal(engine.lastError, batch.error);
    const status = await call(tool, { action: "status", batch_id: batch.batchId });
    checkDiagnostic(status, "STORE_CORRUPT", "jobs.json");
    assert.deepEqual(status.structuredContent, { batch });
    assert.deepEqual(fs.readFileSync(store.JOBS_FILE), zeros);
    assert.deepEqual(fs.readdirSync(store.TURNS_DIR), []);
    for (const tool of ["app_get_snapshot", "open_codex_monitor"]) {
      const { structuredContent: snap } = await call(tool);
      assert.match(snap.engine.lastError, /\[STORE_CORRUPT\] jobs\.json/);
      assert.equal(snap.settings.sandbox, "read-only");
    }
    fs.writeFileSync(store.JOBS_FILE, JSON.stringify([{
      jobId: "j", sessionId: sid, threadId: "thread", status: "completed",
    }]));
    assert.match((await call("codex_status")).content[0].text, /j \[completed\]/);
    assert.equal((await call("app_get_snapshot")).structuredContent.engine.lastError, undefined);
    const recovered = await call(tool, { action: "start", request_id: "repaired" });
    assert.equal(recovered.structuredContent.batch.phase, "done");
    fs.writeFileSync(store.SETTINGS_FILE, '{"randbox":"read-only"}');
    const { structuredContent: snap } = await call("app_get_snapshot");
    assert.match(snap.engine.lastError, /\[STORE_CORRUPT\] settings\.json/);
    assert.equal(snap.settings.sandbox, "read-only");
    fs.writeFileSync(store.SETTINGS_FILE, zeros);
    checkDiagnostic(await call("codex_dispatch", turn), "STORE_CORRUPT", "settings.json");
    checkDiagnostic(await call("codex_whip", { ...turn, job_id: "j" }), "STORE_CORRUPT", "settings.json");
    assert.deepEqual(fs.readFileSync(store.SETTINGS_FILE), zeros);
  });
});

test("MCP isolates a corrupt session board in both snapshots and both servers", async (t) => {
  const store = fixture(t);
  postBoardMessage(store.DATA_DIR, "other", message);
  postBoardMessage(store.DATA_DIR, sid, message);
  const file = path.join(store.DATA_DIR, "boards", boardName);
  const original = fs.readFileSync(file);
  fs.writeFileSync(file, zeros);
  const pin = { key: "k", title: "title", content: "private" };
  for (const boardOnly of [true, false]) {
    await withMcp(store, boardOnly, async (call) => {
      const tools = [["board_read"], ["board_post", { body: "private" }], ["board_pin", pin]];
      if (!boardOnly) tools.push(["board_clear"], ["app_board_post", { body: "private" }],
        ["app_board_pin", pin], ["app_board_unpin", { key: "k" }], ["app_board_clear"]);
      for (const [name, args] of tools) {
        checkDiagnostic(await call(name, args), "BOARD_CORRUPT", "boards/" + boardName);
      }
      assert.deepEqual(fs.readFileSync(file), zeros);
      if (boardOnly) return;
      for (const tool of ["app_get_snapshot", "open_codex_monitor"]) {
        const { structuredContent: snap } = await call(tool);
        assert.match(snap.engine.lastError, /\[BOARD_CORRUPT\] boards\//);
        assert.equal(snap.board, null);
        assert.ok(snap.settings);
      }
      const other = (await call("app_get_snapshot", { session_id: "other" })).structuredContent;
      assert.equal(other.engine.lastError, undefined);
      assert.equal(other.board.seq, 1);
      fs.writeFileSync(file, original);
      const repaired = (await call("app_get_snapshot")).structuredContent;
      assert.equal(repaired.board.seq, 1);
      assert.equal(repaired.engine.lastError, undefined);
    });
  }
});
