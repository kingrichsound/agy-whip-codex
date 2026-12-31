import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { gitEnvironment } from "./codex-runtime.mjs";
import { addJobEvent, isPidAlive, ownerPid } from "./job-store.mjs";

const execFileAsync = promisify(execFile);
const JOB_ID = /^[a-zA-Z0-9_-]+$/;
const CONFIRMATION_TTL = 5 * 60_000;
const MAX_CONFIRMATIONS = 256;

const messages = {
  REMOVED: "已清理独立 Worktree",
  ORPHAN_REMOVED: "已清理孤儿 Worktree",
  ALREADY_GONE: "Worktree 目录已不存在，已解除任务关联",
  NO_WORKTREE: "该任务没有待清理的独立 Worktree",
  NOT_FOUND: "未找到任务",
  BUSY: "任务或 Worktree 正忙，请稍后重试",
  STALE_CONFIRMATION: "确认已失效或任务已变化，请重新检查 Worktree",
  INVALID_LOCATION: "任务记录中的 Worktree 位置无效",
  UNSAFE_PATH: "Worktree 路径不安全或已变化，已停止清理",
  UNVERIFIED_WORKTREE: "无法验证该目录属于此任务的独立 Worktree，请手动检查",
  DIRTY: "Worktree 有未提交的改动或未跟踪的文件，强制清理将永久丢弃这些内容",
  ORPHAN: "原仓库已不存在或不再是原 Git 工作区，强制清理将永久删除孤儿 Worktree 目录及其内容",
  GIT_LOCKED: "Git 已锁定该 Worktree，请检查锁定原因并手动解锁",
  STILL_REGISTERED: "目录已不存在，但 Git 仍保留该 Worktree 的注册信息",
  GIT_FAILED: "Git 检查或移除 Worktree 失败，请检查仓库后重试",
  ORIGIN_UNKNOWN: "无法确定原仓库状态，请检查 Git、仓库和访问权限",
  IO_FAILED: "无法检查或删除 Worktree，请检查文件占用和访问权限后重试",
  STORE_FAILED: "任务记录写入失败，Worktree 可能已移除，请重试清理以同步记录",
  OWNER_LOST: "清理期间任务归属已变化，未更新任务记录，请刷新后检查",
};

function result({ jobId, whipCount }, code, extra = {}) {
  return {
    ok: code === "REMOVED" || code === "ORPHAN_REMOVED" || code === "ALREADY_GONE",
    code, message: messages[code], requiresForce: code === "DIRTY" || code === "ORPHAN",
    jobId, ...(whipCount !== undefined ? { whipCount } : {}), ...extra,
  };
}

function foldCase(value) {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function samePath(a, b) {
  return foldCase(path.normalize(a)) === foldCase(path.normalize(b));
}

function samePointer(a, b) {
  return a && b ? samePath(a, b) : a === b;
}

function validLocation(job, worktreesDir) {
  return JOB_ID.test(job.jobId) && samePath(job.worktreePath, path.join(worktreesDir, job.jobId)) &&
    typeof job.originRepoRoot === "string" && Boolean(job.originRepoRoot.trim()) && path.isAbsolute(job.originRepoRoot);
}

function containsPath(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

// 路径可能尚未创建或已经删除。保留存在的父目录上的软链解析结果。
function canonicalPath(file) {
  try { return realpathSync.native(file); } catch (error) {
    const parent = path.dirname(file);
    if (error.code !== "ENOENT" || parent === file) return path.resolve(file);
    return path.join(canonicalPath(parent), path.basename(file));
  }
}

// 每次占用检查或拓扑排序单独解析，不跨越异步操作复用目录身份。
export function createWorktreePaths() {
  const paths = new Map();
  function aliases(file) {
    if (!file) return [];
    if (!paths.has(file)) {
      const raw = foldCase(path.resolve(file));
      const actual = foldCase(canonicalPath(file));
      paths.set(file, raw === actual ? [raw] : [raw, actual]);
    }
    return paths.get(file);
  }
  function contains(root, file) {
    return Boolean(root && file && (containsPath(root, file) ||
      containsPath(aliases(root).at(-1), aliases(file).at(-1))));
  }
  return { aliases, contains };
}

function occupancy(jobs, target) {
  if (target.status === "running") return result(target, "BUSY");
  const { contains } = createWorktreePaths();
  for (const job of jobs) {
    if (job === target) continue;
    if (job.status === "running" && contains(target.worktreePath, job.cwd)) {
      return result(target, "BUSY", { message: "有其他运行中任务正在使用该工作树目录" });
    }
    if (job.worktreePath && contains(target.worktreePath, job.originRepoRoot)) {
      return result(target, "BUSY", { message: "其他 Worktree 仍依赖此目录作为原仓库，请先清理子 Worktree" });
    }
  }
}

export function worktreeIdentity({ jobId, sessionId, whipCount, worktreePath, originRepoRoot, originGitCommonDir }) {
  return { jobId, sessionId, whipCount, worktreePath, originRepoRoot, originGitCommonDir };
}

function sameIdentity(target, expected) {
  return Object.entries(worktreeIdentity(expected)).every(([key, value]) => target[key] === value);
}

function storeFailure(job, error) {
  return error?.code === "STORE_CORRUPT"
    ? result(job, "STORE_CORRUPT", { message: error.message, storeCorrupt: true })
    : result(job, "STORE_FAILED");
}

async function lstatIfPresent(file) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

// 仅 ENOENT 表示缺失。悬空链接和 junction 也有自己的 lstat，不能按缺失处理。
async function inspectLocation(job, worktreesDir) {
  const parent = await lstatIfPresent(worktreesDir);
  if (parent && (!parent.isDirectory() || parent.isSymbolicLink())) return null;
  const root = parent ? await fs.realpath(worktreesDir)
    : path.join(await fs.realpath(path.dirname(worktreesDir)), path.basename(worktreesDir));
  const expected = path.join(root, job.jobId);
  const stat = await lstatIfPresent(job.worktreePath);
  if (!stat) return { path: expected, fingerprint: "MISSING", missing: true };
  if (!parent || !stat.isDirectory() || stat.isSymbolicLink()) return null;
  const actual = await fs.realpath(job.worktreePath);
  if (!samePath(actual, expected)) return null;
  return { path: actual, fingerprint: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`, missing: false };
}

// Git for Windows 可能递归进入 Junction。只检查链接目标，不沿链接遍历。
async function hasUnsafeLink(root, internal = new Set()) {
  const pending = [root];
  const seen = new Set();
  while (pending.length) {
    const dir = pending.pop();
    const stat = await fs.lstat(dir, { bigint: true });
    const id = `${stat.dev}:${stat.ino}`;
    if (stat.isSymbolicLink() || !stat.isDirectory() || seen.has(id)) return true;
    seen.add(id);
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) {
        const link = path.join(dir, entry.name);
        try {
          const target = await fs.readlink(link);
          const stat = await fs.stat(link).catch(async (error) => {
            if (error.code !== "ENOENT" || target.endsWith(path.sep) || target.endsWith("/")) throw error;
            // Windows 的 lstat 不区分悬空的文件链接和目录链接，按文件属性复核。
            if (process.platform === "win32") {
              const { stdout } = await execFileAsync(path.join(process.env.SystemRoot, "System32", "cmd.exe"),
                ["/d", "/u", "/c", "dir /b /a:-d"], { cwd: dir, encoding: "utf16le", windowsHide: true });
              if (!stdout.split("\r\n").includes(entry.name)) throw error;
            }
          });
          if (stat?.isDirectory()) {
            const actual = await fs.realpath(link);
            if (!containsPath(root, actual) || (process.platform === "win32" && containsPath(actual, dir))) return true;
            internal.add(link);
          }
        } catch { return true; }
      }
      if (entry.isDirectory()) pending.push(path.join(dir, entry.name));
    }
  }
  return false;
}

// 固定诊断语言，保留退出码、超时和权限错误。禁止环境中的 Git 路径覆盖待检查的仓库。
async function git(cwd, args, gitDir) {
  const { stdout } = await execFileAsync("git", ["-C", cwd, "-c", "core.fsmonitor=false", ...args], {
    env: { ...gitEnvironment(), LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", ...(gitDir && { GIT_DIR: gitDir }) },
    timeout: 60_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

export async function probeOrigin(origin) {
  let linked = false;
  try {
    // 末尾分隔符会让 lstat 跟随软链，仅去掉根路径以外的末尾分隔符。
    const { root: prefix } = path.parse(origin);
    const entry = prefix + origin.slice(prefix.length).replace(process.platform === "win32" ? /[\\/]+$/ : /\/+$/, "");
    const stat = await lstatIfPresent(entry);
    if (!stat) return "orphaned";
    // 原仓只读探测可以跟随软链，但目标失效或无法验证时不能据此判定孤儿。
    linked = stat.isSymbolicLink();
    const target = linked ? await fs.stat(origin) : stat;
    if (!target.isDirectory()) return linked ? "unknown" : "orphaned";
    const mayBeOrphaned = !linked && !(await lstatIfPresent(path.join(origin, ".git")));
    const root = await fs.realpath(origin);
    try {
      const top = (await git(root, ["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
      if (!path.isAbsolute(top)) return "unknown";
      if (samePath(top, root)) return "valid";
      // 失去 .git 后，Git 仍可能向上命中父仓库。
      return mayBeOrphaned ? "orphaned" : "unknown";
    } catch (error) {
      // 仍有 .git 时，即使 Git 说不是仓库，也可能是损坏或无权访问。
      if (mayBeOrphaned && error.code === 128 && !error.killed &&
          /^fatal: not a git repository \(or any of the parent directories\): \.git\s*$/.test(error.stderr)) {
        return "orphaned";
      }
      return "unknown";
    }
  } catch (error) {
    return !linked && error.code === "ENOTDIR" ? "orphaned" : "unknown";
  }
}

// 只缓存分片内的初筛。最终检查不传 cache，删除尝试前使关联注册列表失效。
async function inspectOrigin(job, cache) {
  const root = job.originRepoRoot;
  const key = cache && foldCase(canonicalPath(root));
  let inspected = cache?.origins.get(key);
  if (!inspected) {
    const origin = await probeOrigin(root);
    inspected = { origin };
    if (origin === "valid") {
      const common = (await git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).replace(/\r?\n$/, "");
      if (!path.isAbsolute(common)) return { origin: "unknown" };
      inspected.common = common;
    }
    cache?.origins.set(key, inspected);
  }
  if (inspected.origin === "valid" && job.originGitCommonDir && !samePath(job.originGitCommonDir, inspected.common)) {
    return { origin: "unknown" };
  }
  return inspected;
}

async function registration(job, location, cache) {
  const key = cache && foldCase(path.normalize(location.common));
  let list = cache?.registrations.get(key);
  if (list === undefined) {
    list = await git(job.originRepoRoot, ["worktree", "list", "--porcelain", "-z"]);
    cache?.registrations.set(key, list);
  }
  let entry = null;
  for (const record of list.split("\0\0")) {
    const [first, ...fields] = record.split("\0");
    if (!first.startsWith("worktree ")) continue;
    const registeredPath = first.slice("worktree ".length);
    if (samePath(registeredPath, location.path) || samePath(registeredPath, job.worktreePath)) {
      const head = fields.find((field) => field.startsWith("HEAD "))?.slice(5) ?? "";
      const locked = fields.some((field) => field === "locked" || field.startsWith("locked "));
      if (entry) throw new Error("Worktree 注册路径不唯一");
      entry = { path: registeredPath, head: /^0+$/.test(head) ? "" : head, locked };
    }
  }
  return entry;
}

// 缺失和存在但不合法的 .git 必须区分，指纹只能替代缺失的标记。
async function worktreePointer(location) {
  const file = path.join(location.path, ".git");
  const stat = await lstatIfPresent(file);
  if (!stat) return undefined;
  if (!stat.isFile() || stat.size > 65536n) return null;
  const pointer = /^gitdir: ([^\r\n\0]+)\r?\n?$/.exec(await fs.readFile(file, "utf8"));
  return pointer ? path.resolve(location.path, pointer[1]) : null;
}

function matchesAdminName(job, name) {
  // Git 在同名管理目录已占用时会给任务 ID 附加数字。
  const id = foldCase(name);
  return id.startsWith(foldCase(job.jobId)) && /^\d*$/.test(id.slice(job.jobId.length));
}

async function pointsToLocation(gitDir, location) {
  const backlink = path.join(gitDir, "gitdir");
  const stat = await lstatIfPresent(backlink);
  if (!stat?.isFile() || stat.size > 65536n) return false;
  const target = (await fs.readFile(backlink, "utf8")).replace(/\r?\n$/, "");
  return samePath(path.resolve(gitDir, target), path.join(location.path, ".git"));
}

async function verifiedPointer(job, location, entry) {
  const gitDir = location.gitDir;
  if (!gitDir) return false;
  const common = location.common || job.originGitCommonDir || path.join(job.originRepoRoot, ".git");
  if (!samePath(path.dirname(gitDir), path.join(common, "worktrees"))) return false;
  if (!matchesAdminName(job, path.basename(gitDir))) return false;
  if (entry) return pointsToLocation(gitDir, location);
  try {
    return !(await lstatIfPresent(gitDir));
  } catch (error) {
    if (error.code === "ENOTDIR") return true;
    throw error;
  }
}

async function resolveHead(cwd, gitDir) {
  try {
    return (await git(cwd, ["rev-parse", "--verify", "-q", "HEAD"], gitDir)).trim();
  } catch (error) {
    if (error.code === 1 && !error.killed && !error.stdout && !error.stderr) return "";
    throw error;
  }
}

async function hasUnmergedHead(job, head) {
  if (head === job.worktreeBase) return false;
  // 只查本地分支，排除 git branch 输出中的 detached HEAD 伪条目。
  if (await git(job.originRepoRoot, ["for-each-ref", "--count=1", "--contains", head, "refs/heads"])) return false;
  const originHead = await resolveHead(job.originRepoRoot);
  if (!originHead) return true;
  try {
    await git(job.originRepoRoot, ["merge-base", "--is-ancestor", head, originHead]);
    return false;
  } catch (error) {
    if (error.code === 1) return true;
    throw error;
  }
}

// 工作目录消失后，独立 index 仍可能是暂存内容的唯一引用。Git 会把缺失的 index
// 当作空索引，因此必须先验证管理目录、反向指针、HEAD 及索引文件本身。
async function indexStamp(gitDir) {
  const index = path.join(gitDir, "index");
  const stat = await lstatIfPresent(index);
  if (!stat?.isFile() || !stat.size || await lstatIfPresent(index + ".lock")) return;
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function missingIndex(job, location, entry) {
  const parent = path.join(location.common, "worktrees");
  if (!(await lstatIfPresent(parent))?.isDirectory()) return;
  let gitDir;
  for (const item of await fs.readdir(parent, { withFileTypes: true })) {
    if (!item.isDirectory() || !matchesAdminName(job, item.name)) continue;
    const dir = path.join(parent, item.name);
    if (!await pointsToLocation(dir, location)) continue;
    if (gitDir) return;
    gitDir = dir;
  }
  if (!gitDir) return;
  const before = await indexStamp(gitDir);
  if (!before || !(await lstatIfPresent(path.join(gitDir, "HEAD")))?.isFile() ||
      !(await lstatIfPresent(path.join(gitDir, "commondir")))?.isFile()) return;
  const cwd = job.originRepoRoot;
  const common = (await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], gitDir)).replace(/\r?\n$/, "");
  if (!samePath(common, location.common) || await resolveHead(cwd, gitDir) !== entry.head) return;

  let staged = false;
  if (entry.head) {
    try {
      await git(cwd, ["diff-index", "--cached", "--quiet", "HEAD"], gitDir);
    } catch (error) {
      if (error.code !== 1 || error.killed || error.stderr) throw error;
      staged = true;
    }
  } else {
    if (!(await git(cwd, ["symbolic-ref", "-q", "HEAD"], gitDir)).startsWith("refs/heads/")) return;
    staged = Boolean(await git(cwd, ["ls-files", "--stage"], gitDir));
  }
  if (before !== await indexStamp(gitDir)) return;
  location.gitDir = gitDir;
  location.indexStamp = before;
  return { staged };
}

async function checkWorktree(job, location, { cache, checkIgnored }) {
  const verified = !location.missing && location.fingerprint === job.worktreeCleanupVerifiedFingerprint;
  const { origin, common } = await inspectOrigin(job, cache);
  if (origin === "unknown") return { code: "ORIGIN_UNKNOWN" };
  location.common = common;
  const entry = origin === "valid" ? await registration(job, location, cache) : null;
  if (entry?.locked) return { code: "GIT_LOCKED" };
  if (!location.missing) {
    location.gitDir = await worktreePointer(location);
    const trusted = location.gitDir === undefined ? verified : await verifiedPointer(job, location, entry);
    if (!trusted) return { code: "UNVERIFIED_WORKTREE" };
    if (verified && (location.gitDir === undefined || (!entry && origin === "valid"))) {
      return { code: "ORPHAN", risk: "partial", entry, message: "上次清理未完成，强制清理将永久删除 Worktree 目录及其剩余内容" };
    }
  }
  if (origin === "orphaned") return { code: "ORPHAN", risk: location.missing ? "missing" : "orphan" };
  if (!entry) return { code: location.missing ? "ALREADY_GONE" : "UNVERIFIED_WORKTREE" };
  const statusArgs = ["status", "--porcelain=v1", "-z", "--untracked-files=normal"];
  if (checkIgnored) statusArgs.push("--ignored=matching");
  const status = location.missing ? "" : await git(location.path, [...statusArgs, "--ignore-submodules=none"]);
  if (!location.missing) entry.head = await resolveHead(location.path);
  const unmerged = entry.head && await hasUnmergedHead(job, entry.head);
  const missing = location.missing ? await missingIndex(job, location, entry) : null;
  if (location.missing && !missing) return { code: "UNVERIFIED_WORKTREE" };
  if (unmerged) {
    const changes = missing?.staged ? "，并丢弃管理目录中的暂存改动" : status.length ? "，并丢弃未提交的改动或未跟踪的文件" : "";
    return { code: "DIRTY", risk: changes ? "unmerged+uncommitted" : "unmerged",
      entry, message: `Worktree 存在未合并提交，强制清理将永久丢失这些提交${changes}` };
  }
  if (missing?.staged) return { code: "DIRTY", risk: "staged", entry,
    message: "Worktree 目录已消失，Git 管理目录仍有未提交的暂存改动，强制注销将丢弃这些内容" };
  if (location.missing) return { code: "REGISTERED_MISSING", entry };
  if (status && checkIgnored && status.split("\0").every((item) => !item || item.startsWith("!! "))) {
    return { code: "DIRTY", risk: "ignored", entry,
      message: "Worktree 有未入库的忽略文件，请在任务详情逐条确认，强制清理将永久删除这些文件" };
  }
  return status.length ? { code: "DIRTY", risk: "uncommitted", entry } : { code: "CLEAN", entry };
}

async function removeRegistered(job, location, entry, force, internal, unchanged) {
  // 只注销目标条目。既不 prune 其他任务，也不使用能绕过锁的双重 --force。
  try {
    await git(job.originRepoRoot, ["worktree", "remove", ...(force ? ["--force"] : []), entry.path]);
  } catch (error) {
    if (!location.missing) {
      // Git for Windows 可能先删除目标再留下内部 Junction，此时只移除已检查的链接和空目录。
      if (process.platform !== "win32" || !internal.size || await registration(job, location) || !await unchanged()) throw error;
      const dirs = new Set([location.path]);
      for (const link of internal) {
        const parent = path.dirname(link);
        if (!await lstatIfPresent(parent)) continue;
        if (!samePath(await fs.realpath(parent), parent)) throw error;
        if ((await lstatIfPresent(link))?.isSymbolicLink()) await fs.unlink(link);
        for (let dir = parent; !dirs.has(dir); dir = path.dirname(dir)) dirs.add(dir);
      }
      for (const dir of [...dirs].sort((a, b) => b.length - a.length)) await fs.rmdir(dir);
    }
    // 已缺失的目录以 Git 复查结果为准。
  }
  if (await registration(job, location)) return result(job, "STILL_REGISTERED");
  if (await lstatIfPresent(location.path)) return result(job, "GIT_FAILED");
  return result(job, "REMOVED");
}

async function clean(job, worktreesDir, request, approved, location, saveFingerprint, verifyClaim) {
  const { cache } = request;
  const force = !request.batch && request.force === true;
  const checkIgnored = request.batch || request.source === "app";
  const changed = () => result(job, approved ? "STALE_CONFIRMATION" : "UNSAFE_PATH");
  if (!location || (approved && approved.fingerprint !== location.fingerprint)) return changed();

  // 异步探测期间即使原先缺失的目录也可能重新出现，摘除关联前同样要复核。
  async function unchanged() {
    const current = await inspectLocation(job, worktreesDir);
    if (!current || current.fingerprint !== location.fingerprint || !samePath(current.path, location.path) ||
        (approved && approved.expires <= Date.now())) return false;
    if (current.missing) return true;
    const pointer = await worktreePointer(current);
    return samePointer(pointer, location.gitDir) || (location.removalStarted && pointer === undefined);
  }

  const { code, entry, risk, message = messages[code] } = await checkWorktree(job, location, { cache, checkIgnored });
  location.classification = code;
  if (!entry && code !== "ORPHAN" && code !== "ALREADY_GONE") return result(job, code);
  location.head = entry?.head ?? "";
  location.risk = risk;
  if (approved && (approved.code !== code || approved.head !== location.head || approved.risk !== risk ||
      approved.indexStamp !== location.indexStamp ||
      !samePointer(approved.gitDir, location.gitDir ?? ""))) return changed();
  const unsafeLink = () => result(job, "UNSAFE_PATH", {
    message: "Worktree 内包含指向外部目录的符号链接或 Junction，已停止清理以防误删外部文件",
  });
  const internal = new Set();
  if (!location.missing && await hasUnsafeLink(location.path, internal)) return unsafeLink();
  if (code === "DIRTY" && !force) return result(job, code, { message, risk });
  if (code === "ORPHAN" && !force) {
    return result(job, code, {
      risk,
      directoryMissing: location.missing,
      message: location.missing ? "原仓库与 Worktree 目录均已不存在，确认后仅解除任务关联" : message,
    });
  }
  if (!location.missing) {
    const failure = saveFingerprint(job, location.fingerprint);
    if (failure) return failure;
  }
  if (!await unchanged()) return changed();

  // 初筛和递归检查可能很慢。最终检查不使用分片缓存，同时复核原仓、注册、
  // HEAD、独立 index 与工作区。已消失的条目若恢复注册，本次绝不顺手注销。
  const fresh = { path: location.path, missing: location.missing, fingerprint: location.fingerprint };
  const current = await checkWorktree(job, fresh, { checkIgnored });
  if (!current.entry && !["ALREADY_GONE", "ORPHAN"].includes(current.code)) return result(job, current.code);
  if (code === "ALREADY_GONE" && current.entry) return result(job, "STILL_REGISTERED");
  if (!samePointer(fresh.common, location.common) || !samePointer(fresh.gitDir, location.gitDir) ||
      !await unchanged()) return changed();
  if (current.code === "DIRTY" && !force) {
    location.head = current.entry.head;
    location.risk = current.risk;
    location.indexStamp = fresh.indexStamp;
    return result(job, "DIRTY", { risk: current.risk, message: current.message ?? messages.DIRTY });
  }
  if (current.code !== code || current.risk !== risk || current.entry?.head !== entry?.head ||
      fresh.indexStamp !== location.indexStamp) return changed();
  if (fresh.indexStamp && fresh.indexStamp !== await indexStamp(fresh.gitDir)) {
    return result(job, approved ? "STALE_CONFIRMATION" : "UNVERIFIED_WORKTREE");
  }
  const failure = verifyClaim(job);
  if (failure) return failure;
  if (code === "ALREADY_GONE" || (code === "ORPHAN" && location.missing)) return result(job, "ALREADY_GONE");

  if (cache && location.common) cache.registrations.delete(foldCase(path.normalize(location.common)));
  location.removalStarted = !location.missing;
  if (code !== "ORPHAN") {
    return removeRegistered(job, location, current.entry, force, internal, unchanged);
  }

  // 只有已验证的孤儿目录能走递归删除。Windows 短暂占用时，每次重试都重新核对目录身份。
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) {
      if (!await unchanged()) return changed();
      if (await hasUnsafeLink(location.path)) return unsafeLink();
      if (!await unchanged()) return changed();
      const failure = verifyClaim(job);
      if (failure) return failure;
    }
    try {
      await fs.rm(location.path, { recursive: true, force: true, maxRetries: 0 });
      break;
    } catch (error) {
      if (attempt >= 5 || !["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(error.code)) throw error;
      await delay(100 * (attempt + 1));
    }
  }
  if (await lstatIfPresent(location.path)) return changed();
  if (entry) {
    const failure = verifyClaim(job);
    if (failure) return failure;
    return removeRegistered(job, { ...location, missing: true }, entry, true);
  }
  return result(job, "ORPHAN_REMOVED");
}

export function canAccessAppJob(job, scope, sessionId) {
  return job.sessionId ? job.sessionId === sessionId : scope === "all";
}

function allowed(job, { source, sessionId, scope }) {
  if (source === "app") return canAccessAppJob(job, scope, sessionId);
  return source === "model" && job.sessionId === sessionId;
}

// 集合和令牌只属于当前 MCP 实例，模块导入不会创建数据目录或启动服务。
export function createWorktreeCleanup({ store, instanceId }) {
  const activeWorktreeCleanups = new Set();
  const confirmations = new Map();

  function isWorktreeCleanupBusy(job) {
    const owner = job.worktreeCleanupOwner;
    return activeWorktreeCleanups.has(job.jobId) ||
      Boolean(job.worktreePreparing && store.isJobOwnerAlive(job)) ||
      (owner !== instanceId && isPidAlive(ownerPid(owner)));
  }

  function isCleanupCwdBusy(jobs, cwd) {
    const { contains } = createWorktreePaths();
    return jobs.some((job) => job.worktreeCleanupOwner && isWorktreeCleanupBusy(job) && contains(job.worktreePath, cwd));
  }

  function issue(job, request, code, { fingerprint, head, risk, gitDir, indexStamp }) {
    const now = Date.now();
    for (const [key, ticket] of confirmations) {
      if (ticket.expires > now && confirmations.size < MAX_CONFIRMATIONS) break;
      confirmations.delete(key);
    }
    const token = crypto.randomBytes(24).toString("hex");
    confirmations.set(token, {
      identity: worktreeIdentity(job), sessionId: job.sessionId ? request.sessionId : "", scope: request.scope,
      code, fingerprint, head, risk, indexStamp, gitDir: gitDir ?? "", expires: now + CONFIRMATION_TTL,
    });
    return token;
  }

  function consume(job, request) {
    const ticket = confirmations.get(request.confirmation);
    if (!ticket) return;
    confirmations.delete(request.confirmation);
    if (sameIdentity(job, ticket.identity) && ticket.sessionId === (job.sessionId ? request.sessionId : "") &&
        ticket.scope === request.scope &&
        ticket.expires > Date.now()) return ticket;
  }

  function claimFailure(jobs, job, target = jobs.find((j) => j.jobId === job.jobId)) {
    if (target?.worktreeCleanupOwner !== instanceId || !sameIdentity(target, job)) return result(job, "OWNER_LOST");
    return occupancy(jobs, target);
  }

  function verifyClaim(job) {
    try {
      const { jobs, error } = store.inspectJobsSnapshot();
      return error ? storeFailure(job, error) : claimFailure(jobs, job);
    } catch (error) {
      return storeFailure(job, error);
    }
  }

  // 删除可能先移除 .git 或 Git 注册条目，先持久化身份，供下次核对残留目录。
  function saveFingerprint(job, fingerprint) {
    let failure;
    try {
      store.updateJobs((jobs) => {
        const target = jobs.find((j) => j.jobId === job.jobId);
        failure = claimFailure(jobs, job, target);
        if (failure) return;
        target.worktreeCleanupVerifiedFingerprint = fingerprint;
        return [];
      }, { preserveHistory: true });
    } catch (error) {
      return storeFailure(job, error);
    }
    return failure;
  }

  async function keepFingerprint(job, location, hadFingerprint) {
    if (!location?.removalStarted) return hadFingerprint;
    try {
      const current = await inspectLocation(job, store.WORKTREES_DIR);
      if (!current || current.missing || current.fingerprint !== location.fingerprint) return false;
      const pointer = await worktreePointer(current);
      if (pointer === undefined) return true;
      // .git 仍在时，只有失去注册的残留需要指纹。完好的工作树和外来指针都不保留。
      if (!pointer || !samePointer(pointer, location.gitDir) || location.risk === "orphan") return false;
      return location.risk === "partial" || !await registration(job, current);
    } catch {
      return true; // 无法确认删除进度，下次仍需重新核对目录及 .git 身份。
    }
  }

  async function finish(job, outcome, location, hadFingerprint) {
    if (outcome.storeCorrupt) return outcome;
    const keep = !outcome.ok && await keepFingerprint(job, location, hadFingerprint);
    for (let attempt = 0; ; attempt++) {
      try {
        let failure;
        const evicted = store.updateJobs((jobs) => {
          const target = jobs.find((j) => j.jobId === job.jobId);
          failure = claimFailure(jobs, job, target);
          if (target?.worktreeCleanupOwner !== instanceId) return;
          delete target.worktreeCleanupOwner;
          if (!keep && sameIdentity(target, job)) delete target.worktreeCleanupVerifiedFingerprint;
          if (!failure && outcome.ok) {
            delete target.worktreePath;
            target.worktreePreparing = false;
            addJobEvent(target, "worktree", outcome.message);
          }
          return [];
        }, { preserveHistory: true });
        if (failure) return failure;
        if (evicted?.has(job.jobId)) outcome.historyEvicted = true;
        return outcome;
      } catch (error) {
        if (error?.code === "STORE_CORRUPT" || attempt >= 2) return storeFailure(job, error);
        await delay(50 * (attempt + 1));
      }
    }
  }

  async function cleanupJobWorktree(request) {
    const { jobId, source, force, whipCount } = request;
    if (typeof jobId !== "string" || !JOB_ID.test(jobId)) return result({ jobId }, "INVALID_LOCATION");
    let job;
    let approved;
    let rejection = result({ jobId }, "NOT_FOUND");
    try {
      // 只有当前调用成功认领后，finally 才有权移除进程内标记。
      try {
        store.updateJobs((jobs) => {
          const target = jobs.find((j) => j.jobId === jobId);
          if (!target || !allowed(target, request)) return;
          if (request.expected && !sameIdentity(target, request.expected)) {
            rejection = result(target, "OWNER_LOST");
            return;
          }
          if (source === "app") {
            if (force === true) approved = consume(target, request);
            if (whipCount !== target.whipCount || (force === true && !approved)) {
              rejection = result(target, "STALE_CONFIRMATION");
              return;
            }
          }
          if (target.status === "running" || isWorktreeCleanupBusy(target)) {
            rejection = result(target, "BUSY");
            return;
          }
          if (!target.worktreePath || !validLocation(target, store.WORKTREES_DIR)) {
            rejection = result(target, !target.worktreePath ? "NO_WORKTREE" : "INVALID_LOCATION");
            return;
          }
          const busy = occupancy(jobs, target);
          if (busy) {
            rejection = busy;
            return;
          }
          target.worktreeCleanupOwner = instanceId;
          job = target;
          activeWorktreeCleanups.add(jobId);
          return [];
        }, { preserveHistory: true });
      } catch (error) {
        return storeFailure({ jobId }, error);
      }
      if (!job) return rejection;

      const hadFingerprint = Boolean(job.worktreeCleanupVerifiedFingerprint);
      let outcome;
      let location;
      try {
        location = await inspectLocation(job, store.WORKTREES_DIR);
        outcome = await clean(job, store.WORKTREES_DIR, request, approved, location, saveFingerprint, verifyClaim);
      } catch (error) {
        outcome = result(job, error.cmd ? "GIT_FAILED" : "IO_FAILED");
      }
      const saved = await finish(job, outcome, location, hadFingerprint);
      saved.classification = location?.classification ?? saved.code;
      if (source === "app" && !request.batch && saved.requiresForce) {
        saved.confirmation = issue(job, request, saved.code, location);
      }
      return saved;
    } finally {
      if (job) activeWorktreeCleanups.delete(jobId);
    }
  }

  return { cleanupJobWorktree, isWorktreeCleanupBusy, isCleanupCwdBusy };
}
