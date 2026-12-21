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
import { createJobStore, summarizeJob } from "../src/job-store.mjs";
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

test("unscoped app confirmations survive transport changes and model cleanup is idempotent", async (t) => {
  const { root, tree } = await fixture(t);
  await fs.writeFile(path.join(tree, "new"), "dirty");
  const client = new Client({ name: "cleanup-test", version: "1" });
  const server = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [server, "--data-dir", root], env: process.env,
    }));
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
  } finally {
    await client.close();
  }
});
