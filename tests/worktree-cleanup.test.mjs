import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { gitEnvironment, prepareWorktree } from "../src/codex-runtime.mjs";
import { createJobStore, MAX_HISTORY_JOBS, summarizeJob } from "../src/job-store.mjs";
import { createWorktreeCleanup } from "../src/worktree-cleanup.mjs";

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org",
    "-c", "commit.gpgSign=false", "-c", "core.autocrlf=false", ...args], {
    cwd, env: gitEnvironment(), encoding: "utf8", windowsHide: true,
  }).trim();
}

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "cleanup-")));
  const rm = fs.rm;
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const instanceId = `inst_${process.pid}_cleanup`;
  const store = createJobStore({ dataDir: root, instanceId });
  const { cleanupJobWorktree } = createWorktreeCleanup({ store, instanceId });
  const origin = path.join(root, "repo");
  const tree = path.join(store.WORKTREES_DIR, "job");
  git(root, "init", "-q", "-b", "main", origin);
  git(origin, "commit", "-q", "--allow-empty", "-m", "base");
  git(origin, "worktree", "add", "-q", "--detach", tree);
  const update = (change) => store.updateJobs((jobs) => {
    change(jobs);
    return [];
  });
  update((jobs) => jobs.push({
    jobId: "job", status: "completed", whipCount: 0, cwd: tree, worktreePath: tree,
    originRepoRoot: origin, worktreeBase: git(origin, "rev-parse", "HEAD"),
  }));
  const cleanup = (options) => cleanupJobWorktree({ source: "model", jobId: "job", ...options });
  async function saveFingerprint() {
    const stat = await fs.lstat(tree, { bigint: true });
    update(([job]) => { job.worktreeCleanupVerifiedFingerprint = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`; });
  }
  return { root, origin, tree, store, update, cleanup, saveFingerprint };
}

test("a detached commit needs confirmation until merged into the original branch", async (t) => {
  const { origin, tree, cleanup } = await fixture(t);
  git(tree, "commit", "-q", "--allow-empty", "-m", "detached");
  const result = await cleanup({ source: "app", scope: "all", whipCount: 0 });
  assert.equal(result.code, "DIRTY");
  assert.equal(result.requiresForce, true);
  assert.match(result.message, /未合并提交/);
  git(origin, "merge", "--ff-only", git(tree, "rev-parse", "HEAD"));
  assert.equal((await cleanup()).code, "REMOVED");
});

test("missing registered worktrees retain unmerged commits until confirmed", async (t) => {
  const { tree, cleanup } = await fixture(t);
  git(tree, "commit", "-q", "--allow-empty", "-m", "detached");
  await fs.rm(tree, { recursive: true });
  const app = { source: "app", scope: "all", whipCount: 0 };
  const check = await cleanup(app);
  assert.equal(check.code, "DIRTY");
  assert.equal((await cleanup({ ...app, force: true, confirmation: check.confirmation })).code, "REMOVED");
});

test("a new detached commit invalidates a dirty confirmation", async (t) => {
  const { tree, cleanup } = await fixture(t);
  const app = { source: "app", scope: "all", whipCount: 0 };
  git(tree, "commit", "-q", "--allow-empty", "-m", "first");
  const { confirmation } = await cleanup(app);
  assert.ok(confirmation);
  git(tree, "commit", "-q", "--allow-empty", "-m", "second");
  assert.equal((await cleanup({ ...app, force: true, confirmation })).code, "STALE_CONFIRMATION");
  assert.equal(git(tree, "log", "-1", "--format=%s"), "second");
});

test("new uncommitted files invalidate an unmerged-only confirmation", async (t) => {
  const { tree, cleanup } = await fixture(t);
  const app = { source: "app", scope: "all", whipCount: 0 };
  git(tree, "commit", "-q", "--allow-empty", "-m", "detached");
  const check = await cleanup(app);
  assert.match(check.message, /未合并提交/);
  assert.doesNotMatch(check.message, /未提交的改动/);
  const file = path.join(tree, "new");
  await fs.writeFile(file, "keep");
  assert.equal((await cleanup({ ...app, force: true, confirmation: check.confirmation })).code, "STALE_CONFIRMATION");
  assert.equal(await fs.readFile(file, "utf8"), "keep");
  const next = await cleanup(app);
  assert.match(next.message, /未合并提交.*未提交的改动/);
  assert.equal((await cleanup({ ...app, force: true, confirmation: next.confirmation })).code, "REMOVED");
});

test("an unborn worktree HEAD still checks for uncommitted files", async (t) => {
  const { tree, cleanup } = await fixture(t);
  git(tree, "switch", "-q", "--orphan", "empty");
  await fs.writeFile(path.join(tree, "new"), "data");
  const check = await cleanup();
  assert.equal(check.code, "DIRTY");
  assert.doesNotMatch(check.message, /未合并提交/);
  assert.equal((await cleanup({ force: true })).code, "REMOVED");
});

test("a clean unborn worktree needs no confirmation", async (t) => {
  const { tree, cleanup } = await fixture(t);
  git(tree, "switch", "-q", "--orphan", "empty");
  assert.equal((await cleanup()).code, "REMOVED");
});

test("an unborn origin HEAD leaves detached commits unmerged", async (t) => {
  const { origin, tree, cleanup } = await fixture(t);
  git(tree, "commit", "-q", "--allow-empty", "-m", "detached");
  git(origin, "switch", "-q", "--orphan", "empty");
  const check = await cleanup();
  assert.equal(check.code, "DIRTY");
  assert.match(check.message, /未合并提交/);
  assert.equal((await cleanup({ force: true })).code, "REMOVED");
});

test("failed removal of an intact submodule worktree clears verification before explicit force", async (t) => {
  const { origin, tree, store, cleanup } = await fixture(t);
  git(tree, "-c", "protocol.file.allow=always", "submodule", "add", "-q", origin, "module");
  git(tree, "commit", "-q", "-m", "add submodule");
  git(origin, "merge", "--ff-only", git(tree, "rev-parse", "HEAD"));
  assert.equal(git(tree, "status", "--porcelain"), "");
  assert.equal((await cleanup()).code, "GIT_FAILED");
  assert.ok((await fs.lstat(path.join(tree, ".git"))).isFile());
  assert.equal(store.loadJobs()[0].worktreeCleanupVerifiedFingerprint, undefined);
  assert.equal((await cleanup({ force: true })).code, "REMOVED");
});

test("worktree path comparison folds drive and directory case only on Windows", async (t) => {
  const { tree, update, cleanup } = await fixture(t);
  update(([job]) => { job.worktreePath = tree.toUpperCase().replace(/^[A-Z]:/, (drive) => drive.toLowerCase()); });
  assert.equal((await cleanup()).code, process.platform === "win32" ? "REMOVED" : "INVALID_LOCATION");
});

test("worktree administration names ignore case only on Windows", async (t) => {
  const { tree, cleanup } = await fixture(t);
  await fs.writeFile(path.join(tree, "new"), "dirty");
  const app = { source: "app", scope: "all", whipCount: 0 };
  const check = await cleanup(app);
  assert.equal(check.code, "DIRTY");
  const file = path.join(tree, ".git");
  const pointer = await fs.readFile(file, "utf8");
  await fs.unlink(file);
  await fs.writeFile(file, pointer.trimEnd().replace(/job$/, "JOB") + "\n");
  const result = await cleanup({ ...app, force: true, confirmation: check.confirmation });
  assert.equal(result.code, process.platform === "win32" ? "REMOVED" : "UNVERIFIED_WORKTREE");
});

test("cleanup recognizes an orphan after both the linked checkout and main repository move", async (t) => {
  const { origin, tree, store, update, cleanup } = await fixture(t);
  const child = { jobId: "child", cwd: tree, status: "running", events: [] };
  await prepareWorktree(child, { worktreesDir: store.WORKTREES_DIR });
  update((jobs) => jobs.push({ ...child, status: "completed" }));
  const saved = store.loadJobs().find((job) => job.jobId === child.jobId);
  assert.equal(saved.originRepoRoot, tree);
  assert.equal(saved.originGitCommonDir, path.join(origin, ".git"));
  assert.ok(!Object.hasOwn(summarizeJob(saved), "originGitCommonDir"));
  await fs.rename(tree, tree + "-moved");
  await fs.rename(origin, origin + "-moved");
  assert.equal((await cleanup({ jobId: child.jobId })).code, "ORPHAN");
  assert.equal((await cleanup({ jobId: child.jobId, force: true })).code, "ORPHAN_REMOVED");
  await assert.rejects(fs.lstat(child.worktreePath), { code: "ENOENT" });
});

test("file links and links to internal directories allow cleanup", async (t) => {
  const { tree, cleanup } = await fixture(t);
  const child = path.join(tree, "child");
  await fs.mkdir(child);
  await fs.writeFile(path.join(child, "file"), "data");
  await fs.symlink(child, path.join(tree, "internal"), process.platform === "win32" ? "junction" : "dir");
  try {
    await fs.symlink("child/file", path.join(tree, "file-link"), "file");
    await fs.symlink("missing", path.join(tree, "dangling"), "file");
  } catch (error) {
    if (process.platform !== "win32" || error.code !== "EPERM") throw error;
    // Without SeCreateSymbolicLinkPrivilege, simulate only the two file entries.
    const { readdir, readlink, stat } = fs;
    const links = new Map([[path.join(tree, "file-link"), "child/file"], [path.join(tree, "dangling"), "missing"]]);
    for (const link of links.keys()) await fs.writeFile(link, "");
    t.mock.method(fs, "readdir", async (dir, opts) => {
      const entries = await readdir(dir, opts);
      for (const entry of entries) {
        if (links.has(path.join(dir, entry.name))) entry.isSymbolicLink = () => true;
      }
      return entries;
    });
    t.mock.method(fs, "readlink", (file) => links.get(file) ?? readlink(file));
    t.mock.method(fs, "stat", (file) => stat(links.has(file) ? path.join(tree, links.get(file)) : file));
  }
  assert.equal((await cleanup({ force: true })).code, "REMOVED");
});

test("internal self and ancestor directory links are blocked only on Windows", async (t) => {
  const { tree, cleanup } = await fixture(t);
  const child = path.join(tree, "child");
  await fs.mkdir(child);
  const windows = process.platform === "win32";
  await fs.symlink(windows ? tree : ".", path.join(tree, "self"), windows ? "junction" : "dir");
  await fs.symlink(windows ? tree : "..", path.join(child, "parent"), windows ? "junction" : "dir");
  assert.equal((await cleanup({ force: true })).code, windows ? "UNSAFE_PATH" : "REMOVED");
});

test("nested directory links and junctions block both Git and orphan removal", async (t) => {
  const { root, tree, origin, cleanup } = await fixture(t);
  const outside = path.join(root, "outside");
  const nested = path.join(tree, "nested");
  await fs.mkdir(outside);
  await fs.mkdir(nested);
  await fs.writeFile(path.join(outside, "keep"), "untouched");
  await fs.symlink(outside, path.join(nested, "link"), process.platform === "win32" ? "junction" : "dir");
  if (process.platform === "win32") {
    await fs.rename(outside, outside + "-moved");
    assert.equal((await cleanup({ force: true })).code, "UNSAFE_PATH");
    await fs.rename(outside + "-moved", outside);
  }
  for (const orphan of [false, true]) {
    if (orphan) await fs.rename(origin, origin + "-moved");
    const result = await cleanup({ force: true });
    assert.equal(result.code, "UNSAFE_PATH");
    assert.match(result.message, /Junction/);
    assert.equal(await fs.readFile(path.join(outside, "keep"), "utf8"), "untouched");
  }
});

test("an orphan removal failure with its pointer intact clears verification", async (t) => {
  const { tree, origin, store, cleanup } = await fixture(t);
  await fs.rename(origin, origin + "-moved");
  t.mock.method(fs, "rm", async () => { throw Object.assign(new Error("failed"), { code: "EIO" }); });
  assert.equal((await cleanup({ force: true })).code, "IO_FAILED");
  assert.ok((await fs.lstat(path.join(tree, ".git"))).isFile());
  assert.equal(store.loadJobs()[0].worktreeCleanupVerifiedFingerprint, undefined);
});

test("a failed final check before removal drops a newly saved fingerprint", async (t) => {
  const { tree, store, cleanup } = await fixture(t);
  const { lstat } = fs;
  t.mock.method(fs, "lstat", async (file, options) => {
    if (file === tree && store.loadJobs()[0].worktreeCleanupVerifiedFingerprint) {
      throw Object.assign(new Error("transient"), { code: "EIO" });
    }
    return lstat(file, options);
  });
  assert.equal((await cleanup()).code, "IO_FAILED");
  assert.equal(store.loadJobs()[0].worktreeCleanupVerifiedFingerprint, undefined);
  assert.ok((await lstat(tree)).isDirectory());
});

test("orphan cleanup persists identity before losing .git and retries transient errors", async (t) => {
  const { tree, origin, store, cleanup } = await fixture(t);
  await fs.rename(origin, origin + "-moved");
  const rm = fs.rm;
  const errors = ["EBUSY", "EPERM", "EACCES", "ENOTEMPTY", "EIO"];
  const mock = t.mock.method(fs, "rm", async (dir, options) => {
    assert.equal(options.maxRetries, 0);
    assert.ok(store.loadJobs()[0].worktreeCleanupVerifiedFingerprint);
    await rm(path.join(dir, ".git"), { force: true });
    throw Object.assign(new Error("simulated failure"), { code: errors.shift() });
  });
  assert.equal((await cleanup({ force: true })).code, "IO_FAILED");
  assert.equal(mock.mock.callCount(), 5);
  mock.mock.restore();
  assert.equal((await cleanup()).requiresForce, true);
  assert.equal((await cleanup({ force: true })).code, "ORPHAN_REMOVED");
  assert.equal(store.loadJobs()[0].worktreeCleanupVerifiedFingerprint, undefined);
  await assert.rejects(fs.lstat(tree), { code: "ENOENT" });
});

for (const state of ["registered", "pruned", "orphaned"]) {
  test(`a verified directory cannot authorize a foreign .git (${state})`, async (t) => {
    const { root, tree, origin, saveFingerprint, cleanup } = await fixture(t);
    const dotGit = path.join(tree, ".git");
    await fs.unlink(dotGit);
    if (state === "pruned") git(origin, "worktree", "prune", "--expire=now");
    // A numeric suffix can pass the worktree name check, but the backlink must also match.
    const other = path.join(root, state === "registered" ? "job1" : "other");
    git(origin, "worktree", "add", "-q", "--detach", other);
    if (state === "orphaned") await fs.rename(origin, origin + "-moved");
    await saveFingerprint();
    git(tree, "init", "-q");
    await fs.writeFile(path.join(tree, "new"), "keep");
    assert.equal((await cleanup({ force: true })).code, "UNVERIFIED_WORKTREE");
    assert.equal(await fs.readFile(path.join(tree, "new"), "utf8"), "keep");
    await fs.rm(dotGit, { recursive: true });
    await fs.copyFile(path.join(other, ".git"), dotGit);
    await saveFingerprint();
    assert.equal((await cleanup({ force: true })).code, "UNVERIFIED_WORKTREE");
    const foreign = path.join(root, "foreign", ".git", "worktrees", "job");
    await fs.unlink(dotGit);
    await fs.writeFile(dotGit, `gitdir: ${foreign}\n`);
    await saveFingerprint();
    assert.equal((await cleanup({ force: true })).code, "UNVERIFIED_WORKTREE");
    assert.equal(await fs.readFile(path.join(tree, "new"), "utf8"), "keep");
  });
}

async function partialRemoval(t) {
  const setup = await fixture(t);
  const { tree, origin, saveFingerprint } = setup;
  await saveFingerprint();
  const pointer = await fs.readFile(path.join(tree, ".git"));
  await fs.unlink(path.join(tree, ".git"));
  git(origin, "worktree", "prune", "--expire=now");
  await fs.writeFile(path.join(tree, ".git"), pointer);
  return setup;
}

test("a verified orphan pointer survives transient checks and confirmation after losing registration", async (t) => {
  const { origin, tree, store, cleanup } = await partialRemoval(t);
  const fingerprint = store.loadJobs()[0].worktreeCleanupVerifiedFingerprint;
  assert.ok(fingerprint);
  for (const [target, code] of [[origin, "ORIGIN_UNKNOWN"], [tree, "IO_FAILED"]]) {
    const { lstat } = fs;
    const mock = t.mock.method(fs, "lstat", async (file, options) => {
      if (file === target) {
        mock.mock.restore();
        throw Object.assign(new Error("transient"), { code: "EIO" });
      }
      return lstat(file, options);
    });
    assert.equal((await cleanup()).code, code);
    assert.equal(store.loadJobs()[0].worktreeCleanupVerifiedFingerprint, fingerprint);
  }
  const app = { source: "app", scope: "all", whipCount: 0 };
  const check = await cleanup(app);
  assert.equal(check.code, "ORPHAN");
  assert.equal((await cleanup({ ...app, force: true, confirmation: check.confirmation })).code, "ORPHAN_REMOVED");
});

test("a different pruned worktree pointer invalidates an orphan confirmation", async (t) => {
  const { root, origin, tree, cleanup } = await partialRemoval(t);
  const other = path.join(root, "job1");
  git(origin, "worktree", "add", "-q", "--detach", other);
  const pointer = await fs.readFile(path.join(other, ".git"));
  git(origin, "worktree", "remove", other);
  const app = { source: "app", scope: "all", whipCount: 0 };
  const check = await cleanup(app);
  assert.equal(check.code, "ORPHAN");
  await fs.writeFile(path.join(tree, ".git"), pointer);
  assert.equal((await cleanup({ ...app, force: true, confirmation: check.confirmation })).code, "STALE_CONFIRMATION");
  assert.deepEqual(await fs.readFile(path.join(tree, ".git")), pointer);
});

for (const registered of [true, false]) {
  test(`partial removal resumes without .git (registered: ${registered})`, async (t) => {
    const { tree, origin, saveFingerprint, cleanup } = await fixture(t);
    await saveFingerprint();
    await fs.unlink(path.join(tree, ".git"));
    if (!registered) git(origin, "worktree", "prune", "--expire=now");
    assert.equal((await cleanup()).requiresForce, true);
    assert.equal((await cleanup({ force: true })).ok, true);
    await assert.rejects(fs.lstat(tree), { code: "ENOENT" });
    assert.equal(git(origin, "worktree", "list", "--porcelain").match(/^worktree /gm).length, 1);
  });
}

test("a replacement directory cannot inherit a failed removal's verification", async (t) => {
  const { tree, origin, cleanup } = await fixture(t);
  await fs.rename(origin, origin + "-moved");
  const mock = t.mock.method(fs, "rm", async () => {
    await fs.rename(tree, tree + "-old");
    await fs.mkdir(tree);
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  });
  assert.equal((await cleanup({ force: true })).code, "UNSAFE_PATH");
  assert.equal(mock.mock.callCount(), 1);
  mock.mock.restore();
  assert.equal((await cleanup({ force: true })).code, "UNVERIFIED_WORKTREE");
});

test("another running job blocks cleanup in the tree or a child, but not a sibling", async (t) => {
  const { tree, update, cleanup } = await fixture(t);
  update((jobs) => jobs.push({ jobId: "other", status: "running", cwd: tree }));
  assert.equal((await cleanup()).code, "BUSY");
  update((jobs) => { jobs[1].cwd = path.join(tree, "src"); });
  assert.equal((await cleanup({ force: true })).code, "BUSY");
  await fs.symlink(tree, tree + "-alias", process.platform === "win32" ? "junction" : "dir");
  update((jobs) => { jobs[1].cwd = tree + "-alias"; });
  assert.equal((await cleanup()).code, "BUSY");
  update((jobs) => { jobs[1].cwd = tree + "-other"; });
  assert.equal((await cleanup()).code, "REMOVED");
});

test("registered and orphaned jobs enforce the same session binding", async (t) => {
  const { origin, update, cleanup } = await fixture(t);
  update(([job]) => { job.sessionId = "owner"; });
  for (const orphan of [false, true]) {
    if (orphan) await fs.rename(origin, origin + "-moved");
    assert.equal((await cleanup({ force: true })).code, "NOT_FOUND");
    assert.equal((await cleanup({ sessionId: "other", force: true })).code, "NOT_FOUND");
  }
  assert.equal((await cleanup({ sessionId: "owner", force: true })).code, "ORPHAN_REMOVED");
});

async function withCleanupClient(store, run) {
  const client = new Client({ name: "cleanup-test", version: "1" });
  const server = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [server, "--data-dir", store.DATA_DIR], cwd: store.DATA_DIR,
      env: { CODEX_OVERSEER_DISABLE_UPDATE_CHECK: "1", CODEX_BINARY_PATH: process.execPath },
    }));
    await run(client);
  } finally {
    await client.close();
  }
}

test("unscoped app confirmations survive transport changes and model cleanup is idempotent", async (t) => {
  const { store, tree } = await fixture(t);
  await fs.writeFile(path.join(tree, "new"), "dirty");
  await withCleanupClient(store, async (client) => {
    const check = (sessionId, args) => client.callTool({
      name: "app_cleanup_worktree", _meta: { sessionId },
      arguments: { scope: "all", job_id: "job", whip_count: 0, ...args },
    });
    const first = await check("transport-a");
    assert.equal(first.structuredContent.activeSessionId, undefined);
    const { confirmation } = first.structuredContent.cleanup;
    assert.ok(confirmation);
    const second = await check("transport-b", { force: true, confirmation });
    assert.equal(second.structuredContent.cleanup.code, "REMOVED");
    const repeat = await client.callTool({ name: "codex_worktree_cleanup", arguments: { job_id: "job" } });
    assert.equal(repeat.isError, false);
    assert.match(repeat.content[0].text, /没有待清理/);
  });
});

test("同路径换仓后，公共目录不一致不能解除已消失的关联", async (t) => {
  const { origin, tree, store, update, cleanup } = await fixture(t);
  git(origin, "worktree", "remove", tree);
  update(([job]) => { job.originGitCommonDir = path.join(origin, ".git"); });
  await fs.rename(origin, origin + "-old");
  git(origin + "-old", "worktree", "add", "-q", "--detach", origin);
  const result = await cleanup({ force: true });
  assert.equal(result.code, "ORIGIN_UNKNOWN");
  assert.equal(store.loadJobsStrict()[0].worktreePath, tree);
});

test("ALREADY_GONE 初筛后注册恢复且目录仍缺失，必须保留注册和关联", async (t) => {
  const { origin, tree, store, cleanup } = await fixture(t);
  git(origin, "worktree", "remove", tree);
  const { lstat } = fs;
  let probes = 0;
  t.mock.method(fs, "lstat", async (file, options) => {
    if (file === tree && ++probes === 2) {
      git(origin, "worktree", "add", "-q", "--detach", tree);
      git(origin, "worktree", "lock", tree);
      await fs.rm(tree, { recursive: true });
    }
    return lstat(file, options);
  });
  const result = await cleanup();
  assert.equal(result.classification, "ALREADY_GONE");
  assert.equal(result.code, "GIT_LOCKED");
  assert.equal(store.loadJobsStrict()[0].worktreePath, tree);
  assert.match(git(origin, "worktree", "list", "--porcelain"), /^locked/m);
});

for (const unborn of [false, true]) {
  test(`目录消失后仍保护独立 index 暂存内容，unborn=${unborn}`, async (t) => {
    const { tree, origin, store, cleanup } = await fixture(t);
    if (unborn) git(tree, "switch", "-q", "--orphan", "unborn");
    await fs.writeFile(path.join(tree, "local"), "keep");
    git(tree, "add", "local");
    const index = path.join(origin, ".git", "worktrees", "job", "index");
    const bytes = await fs.readFile(index);
    await fs.rm(tree, { recursive: true });
    const app = { source: "app", scope: "all", whipCount: 0 };
    const result = await cleanup(app);
    assert.equal(result.code, "DIRTY");
    assert.equal(result.risk, "staged");
    assert.equal(result.requiresForce, true);
    assert.match(result.message, /管理目录.*暂存/);
    assert.deepEqual(await fs.readFile(index), bytes);
    assert.equal(store.loadJobsStrict()[0].worktreePath, tree);
    assert.ok(result.confirmation);
    const confirmed = await cleanup({ ...app, force: true, confirmation: result.confirmation });
    assert.equal(confirmed.code, "REMOVED");
    assert.equal(store.loadJobsStrict()[0].worktreePath, undefined);
  });
}

test("缺失目录的管理目录、锁定或损坏的独立 index 无法验证时禁止注销", async (t) => {
  const { tree, origin, store, cleanup } = await fixture(t);
  const dir = path.join(origin, ".git", "worktrees", "job");
  const index = path.join(dir, "index");
  await fs.rm(tree, { recursive: true });
  await fs.writeFile(index + ".lock", "");
  assert.equal((await cleanup()).code, "UNVERIFIED_WORKTREE");
  await fs.unlink(index + ".lock");
  const bytes = await fs.readFile(index);
  await fs.unlink(index);
  assert.equal((await cleanup({ force: true })).code, "UNVERIFIED_WORKTREE");
  await fs.writeFile(index, "broken");
  assert.equal((await cleanup()).code, "GIT_FAILED");
  await fs.writeFile(index, bytes);
  await fs.rename(dir, path.join(path.dirname(dir), "unexpected"));
  assert.equal((await cleanup()).code, "UNVERIFIED_WORKTREE");
  assert.equal(store.loadJobsStrict()[0].worktreePath, tree);
});

test("注册缺失目录在最后一次目录复验时出现 index.lock，不注销正在写入的暂存区", async (t) => {
  const { origin, tree, store, cleanup } = await fixture(t);
  await fs.rm(tree, { recursive: true });
  const lock = path.join(origin, ".git", "worktrees", "job", "index.lock");
  const { lstat } = fs;
  let probes = 0;
  t.mock.method(fs, "lstat", async (file, options) => {
    if (file === tree && ++probes === 3) await fs.writeFile(lock, "pending");
    return lstat(file, options);
  });
  const result = await cleanup();
  assert.equal(result.classification, "REGISTERED_MISSING");
  assert.equal(result.code, "UNVERIFIED_WORKTREE");
  assert.equal(await fs.readFile(lock, "utf8"), "pending");
  assert.equal(store.loadJobsStrict()[0].worktreePath, tree);
});

test("干净的 unborn 独立 index 可安全注销，修改 index 后旧确认失效", async (t) => {
  const { origin, tree, cleanup } = await fixture(t);
  git(tree, "switch", "-q", "--orphan", "unborn");
  const index = path.join(origin, ".git", "worktrees", "job", "index");
  const empty = await fs.readFile(index);
  await fs.writeFile(path.join(tree, "local"), "before");
  git(tree, "add", "local");
  const first = await fs.readFile(index);
  await fs.writeFile(path.join(tree, "local"), "after");
  git(tree, "add", "local");
  await fs.rm(tree, { recursive: true });
  const app = { source: "app", scope: "all", whipCount: 0 };
  const { confirmation } = await cleanup(app);
  assert.ok(confirmation);
  await fs.writeFile(index, first);
  assert.equal((await cleanup({ ...app, force: true, confirmation })).code, "STALE_CONFIRMATION");
  await fs.writeFile(index, empty);
  const result = await cleanup();
  assert.equal(result.classification, "REGISTERED_MISSING");
  assert.equal(result.code, "REMOVED");
});

test("子任务的原仓位于父 Worktree 内时跨会话阻断，强制清理也不能绕过", async (t) => {
  const { store, tree, update, cleanup } = await fixture(t);
  const child = { jobId: "child", sessionId: "other", cwd: tree, status: "running", events: [] };
  await prepareWorktree(child, { worktreesDir: store.WORKTREES_DIR });
  update((jobs) => jobs.push({ ...child, status: "completed" }));
  for (const originRepoRoot of [tree, path.join(tree, "subdir")]) {
    update((jobs) => { jobs[1].originRepoRoot = originRepoRoot; });
    const result = await cleanup({ force: true });
    assert.equal(result.code, "BUSY");
    assert.match(result.message, /依赖.*子 Worktree/);
    assert.doesNotMatch(result.message, /child|other/);
  }
  update((jobs) => { jobs[1].originRepoRoot = tree; });
  assert.equal((await cleanup({ jobId: "child", sessionId: "other" })).code, "REMOVED");
  assert.equal((await cleanup()).code, "REMOVED");
});

for (const registered of [true, false]) {
  test(`缺失目录在终验前出现新的运行占用，registered=${registered}`, async (t) => {
    const { tree, origin, store, update, cleanup } = await fixture(t);
    if (registered) await fs.rm(tree, { recursive: true });
    else git(origin, "worktree", "remove", tree);
    const inspect = store.inspectJobsSnapshot;
    t.mock.method(store, "inspectJobsSnapshot", () => {
      update((jobs) => jobs.push({ jobId: "new", status: "running", cwd: path.join(tree, "src") }));
      return inspect();
    }, { times: 1 });
    const result = await cleanup();
    assert.equal(result.code, "BUSY");
    assert.equal(result.classification, registered ? "REGISTERED_MISSING" : "ALREADY_GONE");
    assert.equal(store.loadJobsStrict()[0].worktreePath, tree);
    assert.equal(store.loadJobsStrict()[0].worktreeCleanupOwner, undefined);
    assert.equal(git(origin, "worktree", "list", "--porcelain").match(/^worktree /gm).length, registered ? 2 : 1);
  });
}

test("删除前复核任务身份，终提交持锁期间再检查归属和运行占用", async (t) => {
  const { store, tree, origin, update, cleanup } = await fixture(t);
  const inspect = store.inspectJobsSnapshot;
  const [original] = store.loadJobsStrict();
  for (const [field, value] of Object.entries({
    sessionId: "other", whipCount: 1, originRepoRoot: origin + "-other",
    worktreePath: tree + "-other", originGitCommonDir: path.join(origin, ".git"),
    worktreeCleanupOwner: "inst_0_another",
  })) {
    const mock = t.mock.method(store, "inspectJobsSnapshot", () => {
      update(([job]) => { job[field] = value; });
      return inspect();
    }, { times: 1 });
    assert.equal((await cleanup()).code, "OWNER_LOST", field);
    mock.mock.restore();
    assert.ok((await fs.stat(tree)).isDirectory());
    assert.ok(store.loadJobsStrict()[0].worktreePath);
    update((jobs) => { jobs[0] = { ...original }; });
  }
  const write = store.updateJobs;
  t.mock.method(store, "updateJobs", (change, options) => write((jobs) => {
    if (jobs[0].worktreeCleanupVerifiedFingerprint) {
      jobs.push({ jobId: "late", status: "running", cwd: tree });
    }
    return change(jobs);
  }, options));
  assert.equal((await cleanup()).code, "BUSY");
  await assert.rejects(fs.lstat(tree), { code: "ENOENT" });
  assert.equal(store.loadJobsStrict()[0].worktreePath, tree);
  assert.equal(store.loadJobsStrict()[0].worktreeCleanupOwner, undefined);
});

test("认领、指纹、失败释放和成功解除关联均保留既有历史，不写完成信号", async (t) => {
  const { store, tree, cleanup } = await fixture(t);
  const history = Array.from({ length: MAX_HISTORY_JOBS + 2 }, (_, index) => ({
    jobId: "history-" + index, status: "completed", sessionId: "other",
  }));
  await fs.writeFile(store.JOBS_FILE, JSON.stringify([...store.loadJobsStrict(), ...history]));
  const expected = history.map((job) => job.jobId);
  const write = store.updateJobs;
  const retained = [];
  t.mock.method(store, "updateJobs", (...args) => {
    const evictions = write(...args);
    retained.push(store.loadJobsStrict().filter((job) => job.sessionId === "other").map((job) => job.jobId));
    return evictions;
  });
  const file = path.join(tree, "local");
  await fs.writeFile(file, "dirty");
  assert.equal((await cleanup()).code, "DIRTY");
  await fs.unlink(file);
  const result = await cleanup();
  assert.equal(result.code, "REMOVED");
  assert.equal(result.historyEvicted, true);
  assert.equal(retained.length, 5);
  for (const ids of retained) assert.deepEqual(ids, expected);
  assert.deepEqual(store.loadJobsStrict().map((job) => job.jobId), expected);
  assert.deepEqual(await fs.readdir(store.SIGNALS_DIR), []);
});

test("批量清理拦截忽略文件，App 详情可逐条确认，模型单条行为兼容", async (t) => {
  const { origin, tree, cleanup } = await fixture(t);
  const file = path.join(tree, "secret.env");
  await fs.appendFile(path.join(origin, ".git", "info", "exclude"), "\nsecret.env\n");
  await fs.writeFile(file, "private");
  const app = { source: "app", scope: "all", whipCount: 0 };
  const batch = await cleanup({ ...app, batch: true });
  assert.equal(batch.code, "DIRTY");
  assert.equal(batch.risk, "ignored");
  assert.equal(batch.confirmation, undefined);
  assert.match(batch.message, /忽略文件.*逐条确认/);
  assert.equal(await fs.readFile(file, "utf8"), "private");
  const check = await cleanup(app);
  assert.equal(check.risk, "ignored");
  assert.ok(check.confirmation);
  assert.equal((await cleanup()).code, "REMOVED");
});

test("Stdio 派活和返工避让其他会话已认领的 Worktree、子目录与软链别名", async (t) => {
  const { store, tree, update } = await fixture(t);
  const alias = path.join(store.DATA_DIR, "alias");
  await fs.mkdir(path.join(tree, "src"));
  await fs.symlink(tree, alias, process.platform === "win32" ? "junction" : "dir");
  const direct = [tree, path.join(tree, "src"), path.join(alias, "src")].map((cwd, i) => ({
    jobId: "direct-" + i, sessionId: "owner", threadId: "thread", status: "completed", cwd,
  }));
  update((jobs) => {
    Object.assign(jobs[0], { sessionId: "private", worktreeCleanupOwner: `inst_${process.pid}_peer` });
    jobs.push(...direct);
  });
  await withCleanupClient(store, async (client) => {
    for (const { jobId, cwd } of direct) {
      for (const [name, args] of [["codex_dispatch", { cwd }], ["codex_whip", { job_id: jobId }]]) {
        const denied = await client.callTool({
          name, arguments: { session_id: "owner", prompt: "test", wait_seconds: 0, ...args },
        });
        assert.equal(denied.isError, true);
        assert.match(denied.content[0].text, /清理/);
        assert.doesNotMatch(denied.content[0].text, /private|peer/);
      }
    }
  });
  assert.deepEqual(store.loadJobsStrict().map((job) => job.whipCount), [0, 0, 0, 0]);
  assert.deepEqual(await fs.readdir(store.TURNS_DIR), []);
});
