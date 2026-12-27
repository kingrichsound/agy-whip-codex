import { spawn, execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  DEFAULT_MODEL_PRESETS, EFFORT_SCHEMA, SERVICE_TIER_SCHEMA, MAX_EVENTS_PER_JOB, MAX_LINE_BYTES, MAX_STORED_RESPONSE_CHARS,
  addJobEvent, canonicalServiceTierAlias, createJobStore, finishJobRecord, formatServiceTierLabel, isSameServiceTier,
  normalizeServiceTier, sliceTailSurrogateSafe, truncateDiffText,
} from "./job-store.mjs";

const DEFAULT_PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url));

function gitEnvironment() {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[key];
  return env;
}

function runGit(cwd, args) {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-c", "core.fsmonitor=false", "-c", "diff.external=", ...args],
      {
        cwd,
        timeout: 5000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: { ...gitEnvironment(), GIT_OPTIONAL_LOCKS: "0" },
      },
      (err, stdout) => {
        if (err) resolve(null);
        else resolve(String(stdout ?? ""));
      }
    );
  });
}

const execFileAsync = promisify(execFile);

async function worktreeGit(repoRoot, args) {
  const { stdout } = await execFileAsync("git", ["-C", repoRoot, ...args], {
    env: gitEnvironment(),
    timeout: 60_000,
    windowsHide: true,
  });
  return stdout;
}

async function prepareWorktree(job, { worktreesDir, onEvent, onPersist, isCancelled = () => job.cancelRequested }) {
  const cancelled = () => job.status !== "running" || isCancelled();
  const report = async (text) => {
    addJobEvent(job, "worktree", text);
    await onEvent?.(job, "worktree", text);
  };
  const skip = async (reason) => {
    await report(reason);
    await onPersist?.(job);
  };

  if (cancelled()) return;
  if (job.sandbox === "read-only") return skip("已跳过独立 worktree（只读沙箱）");
  const top = await runGit(job.cwd, ["rev-parse", "--show-toplevel"]);
  if (cancelled()) return;
  if (!top) return skip("已跳过独立 worktree（当前目录不是 Git 工作区）");
  if (typeof job.jobId !== "string" || !/^[a-zA-Z0-9_-]+$/.test(job.jobId)) throw new Error("Invalid job ID.");

  const originRepoRoot = path.resolve(top.trim());
  const common = await runGit(originRepoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (cancelled()) return;
  fs.mkdirSync(worktreesDir, { recursive: true });
  const previous = {
    originRepoRoot: job.originRepoRoot, originGitCommonDir: job.originGitCommonDir, worktreePath: job.worktreePath,
  };
  job.originRepoRoot = originRepoRoot;
  job.originGitCommonDir = common ? path.resolve(common.trim()) : undefined;
  job.worktreePath = path.join(worktreesDir, job.jobId);
  job.worktreePreparing = true;
  // Record the path before Git runs so a partial checkout can be cleaned up.
  try {
    await onPersist?.(job);
  } catch (error) {
    Object.assign(job, previous, { worktreePreparing: false });
    throw error;
  }
  try {
    if (cancelled()) {
      Object.assign(job, previous);
      return;
    }
    await worktreeGit(job.originRepoRoot, ["worktree", "add", "--detach", job.worktreePath, "HEAD"]);
    job.cwd = job.worktreePath;
    if (!cancelled()) job.worktreeBase = (await runGit(job.cwd, ["rev-parse", "HEAD"]))?.trim();
    await report("已创建独立 worktree · " + job.worktreePath);
  } finally {
    // Retain a checkout created during cancellation so the normal cleanup path can remove it.
    job.worktreePreparing = false;
    await onPersist?.(job);
  }
}

function parsePorcelainZ(raw, repoRoot) {
  const files = [];
  if (!raw) return files;
  const tokens = raw.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2).trim() || "M";
    const relPath = entry.slice(3);
    // In porcelain=v1 -z, renames/copies include a second NUL-terminated original path token
    if (status.includes("R") || status.includes("C")) {
      i += 1;
    }
    const absPath = path.resolve(repoRoot, relPath);
    files.push({
      status,
      path: relPath,
      fileUri: pathToFileURL(absPath).href,
    });
  }
  return files.slice(0, 80);
}

async function collectGitInfo(cwd, base) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const top = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!top) return null;
  const repoRoot = top.trim();

  // Check whether HEAD exists so diff includes both staged & unstaged changes cleanly
  const hasHead = Boolean(await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]));
  const diffBase = hasHead ? [base || "HEAD"] : [];

  const [statusOut, statOut, diffOut] = await Promise.all([
    runGit(repoRoot, ["status", "--porcelain=v1", "-z"]),
    runGit(repoRoot, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--stat", ...diffBase]),
    runGit(repoRoot, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", ...diffBase]),
  ]);

  if (statusOut === null && statOut === null && diffOut === null) return null;

  const changedFiles = parsePorcelainZ(statusOut || "", repoRoot);
  return {
    diffStat: (statOut || "").trim(),
    diffText: truncateDiffText(diffOut || ""),
    changedFiles,
  };
}

const WINDOWS_APP_CACHE_TTL_MS = 60_000;
let windowsAppCodexCache = { checkedAt: 0, value: null, hasValue: false };
let windowsAppCodexInFlight = null;

function parseAppxVersion(dir) {
  const match = path.basename(dir).match(/^OpenAI\.Codex_(\d+(?:\.\d+){0,3})_/i);
  if (!match) return null;
  const parts = match[1].split(".").map((n) => Number(n));
  return parts.every((n) => Number.isSafeInteger(n)) ? parts : null;
}

function compareAppxVersions(a, b) {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function isRegularFile(filePath) {
  try {
    return (await fs.promises.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function pickNewestCodexBinary(packageDirs) {
  const candidates = [];
  for (const dir of packageDirs) {
    if (!dir) continue;
    const bin = path.join(dir, "app", "resources", "codex.exe");
    try {
      const stat = await fs.promises.stat(bin);
      if (!stat.isFile()) continue;
      candidates.push({ p: bin, version: parseAppxVersion(dir), mtime: stat.mtimeMs });
    } catch {
      // Skip vanished or inaccessible package directories individually.
    }
  }
  candidates.sort((a, b) => compareAppxVersions(b.version, a.version) || b.mtime - a.mtime);
  return candidates[0]?.p || null;
}

async function queryRegisteredWindowsAppCodex() {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !path.isAbsolute(systemRoot)) return null;
  const psExe = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!(await isRegularFile(psExe))) return null;
  try {
    const { stdout } = await execFileAsync(
      psExe,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; (Get-AppxPackage -Name 'OpenAI.Codex').InstallLocation",
      ],
      { windowsHide: true, encoding: "utf8", timeout: 5000 }
    );
    const locations = String(stdout ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return await pickNewestCodexBinary(locations);
  } catch {
    return null;
  }
}

async function scanWindowsAppsDirectoryCodex() {
  const programFiles = process.env.ProgramW6432 || process.env.ProgramFiles;
  if (!programFiles) return null;
  const base = path.join(programFiles, "WindowsApps");
  try {
    const entries = await fs.promises.readdir(base);
    const dirs = entries
      .filter((d) => d.startsWith("OpenAI.Codex_"))
      .map((d) => path.join(base, d));
    return await pickNewestCodexBinary(dirs);
  } catch {
    // Standard Windows users typically lack ListDirectory permission on WindowsApps (EPERM).
    return null;
  }
}

async function findLatestWindowsAppCodex() {
  if (process.platform !== "win32") return null;
  const now = Date.now();
  if (windowsAppCodexCache.hasValue && now - windowsAppCodexCache.checkedAt < WINDOWS_APP_CACHE_TTL_MS) {
    if (!windowsAppCodexCache.value || (await isRegularFile(windowsAppCodexCache.value))) {
      return windowsAppCodexCache.value;
    }
  }
  if (windowsAppCodexInFlight) return windowsAppCodexInFlight;
  const probe = (async () => {
    const found = (await queryRegisteredWindowsAppCodex()) || (await scanWindowsAppsDirectoryCodex());
    windowsAppCodexCache = { checkedAt: Date.now(), value: found, hasValue: true };
    return found;
  })();
  windowsAppCodexInFlight = probe;
  try {
    return await probe;
  } finally {
    if (windowsAppCodexInFlight === probe) windowsAppCodexInFlight = null;
  }
}


async function findPathCodex() {
  const windows = process.platform === "win32";
  const searchPath = process.env.PATH ?? "";
  const dirs = searchPath.split(path.delimiter);
  if (windows) dirs.unshift(process.cwd());
  const extensions = windows ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  for (const dir of dirs) {
    for (const extension of extensions) {
      const candidate = path.resolve(dir.replace(/^"(.*)"$/, "$1"), "codex" + extension);
      if (!(await isRegularFile(candidate))) continue;
      if (!windows) {
        try {
          await fs.promises.access(candidate, fs.constants.X_OK);
        } catch {
          continue;
        }
      }
      return candidate;
    }
  }
}

async function launchSpec(command, args, executable) {
  let identity;
  if (executable) {
    try {
      const actualPath = await fs.promises.realpath(executable);
      const stat = await fs.promises.stat(actualPath);
      identity = [actualPath, stat.size, stat.mtimeMs];
    } catch {
      identity = [path.resolve(executable)];
    }
  } else {
    identity = [process.env.PATH, process.env.PATHEXT];
  }
  const sourceKey = crypto.createHash("sha256").update(JSON.stringify([command, args, identity])).digest("hex");
  return { command, args, sourceKey };
}

async function resolveCodexLaunchSpec() {
  const args = ["app-server", "--stdio"];
  const override = process.env.CODEX_BINARY_PATH;
  if (override && (await isRegularFile(override))) {
    const executable = path.resolve(override);
    return launchSpec(executable, args, executable);
  }
  const winApp = await findLatestWindowsAppCodex();
  if (winApp) return launchSpec(winApp, args, winApp);
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    const codexJs = appData && path.join(appData, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
    if (codexJs && (await isRegularFile(codexJs))) {
      return launchSpec(process.execPath, [codexJs, ...args], codexJs);
    }
    return launchSpec("cmd.exe", ["/d", "/s", "/c", "codex app-server --stdio"], await findPathCodex());
  }
  return launchSpec("codex", args, await findPathCodex());
}

const KILL_GRACE_MS = 250;
const TASKKILL_TIMEOUT_MS = 5000;

function signalProcessGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    // The whole group has already exited.
    return error.code === "ESRCH" ? false : undefined;
  }
}

function signalChild(child, signal) {
  try {
    child.kill(signal);
  } catch {
    // The child may already have exited.
  }
}

function killProcessTree(child, onDone = () => {}, { detachedGroup = false } = {}) {
  if (!child?.pid) {
    onDone();
    return;
  }
  if (process.platform === "win32") {
    try {
      execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true, timeout: TASKKILL_TIMEOUT_MS,
      }, (error) => {
        if (error) signalChild(child);
        onDone();
      });
    } catch {
      signalChild(child);
      onDone();
    }
    return;
  }
  if (!detachedGroup) {
    signalChild(child, "SIGTERM");
    onDone();
    return;
  }

  const pid = child.pid;
  const sent = signalProcessGroup(pid, "SIGTERM");
  if (sent !== true) signalChild(child, "SIGTERM");
  if (sent === false && (child.exitCode != null || child.signalCode != null)) {
    onDone();
    return;
  }
  const deadline = Date.now() + KILL_GRACE_MS;
  const timer = setInterval(() => {
    if (signalProcessGroup(pid, 0) === false && (child.exitCode != null || child.signalCode != null)) {
      finish();
    } else if (Date.now() >= deadline) {
      if (!signalProcessGroup(pid, "SIGKILL") && child.exitCode == null && child.signalCode == null) {
        signalChild(child, "SIGKILL");
      }
      finish();
    }
  }, 25);
  function finish() {
    clearInterval(timer);
    onDone();
  }
  return finish;
}

function killProcessTreeSync(child, { detachedGroup = false } = {}) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true, timeout: TASKKILL_TIMEOUT_MS, stdio: "ignore",
      });
    } catch {
      signalChild(child);
    }
    return;
  }
  if (!detachedGroup) {
    signalChild(child, "SIGTERM");
    return;
  }
  const pid = child.pid;
  const sent = signalProcessGroup(pid, "SIGTERM");
  if (sent !== true) signalChild(child, "SIGTERM");
  if (sent === false && (child.exitCode != null || child.signalCode != null)) return;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + KILL_GRACE_MS;
  while (Date.now() < deadline) {
    if (signalProcessGroup(pid, 0) === false && sent === true) return;
    Atomics.wait(wait, 0, 0, 25);
  }
  if (!signalProcessGroup(pid, "SIGKILL")) signalChild(child, "SIGKILL");
}

function waitForChildExit(child) {
  if (!child.pid || child.exitCode != null || child.signalCode != null) return;
  return new Promise((resolve) => {
    const timer = setTimeout(finish, 1000);
    function finish() {
      clearTimeout(timer);
      child.off("exit", finish);
      resolve();
    }
    child.once("exit", finish);
  });
}

function describeThreadItem(item, phase) {
  if (!item || typeof item !== "object") return null;
  const t = item.type || "item";
  if (t === "agentMessage") {
    const txt = item.text || "";
    return phase === "completed" && txt ? { type: "agent", text: txt.slice(0, 300) } : null;
  }
  if (t === "reasoning") {
    const summary = Array.isArray(item.summary) ? item.summary.join(" ") : item.summary || "";
    return summary ? { type: "think", text: summary.slice(0, 300) } : null;
  }
  if (t === "commandExecution") {
    const cmd = Array.isArray(item.command) ? item.command.join(" ") : item.command || "";
    if (phase === "started") return { type: "cmd", text: `$ ${cmd.slice(0, 950)}${item.cwd ? ` (cwd: ${item.cwd})` : ""}` };
    const code = item.exitCode ?? item.exit_code;
    const outcome = code == null ? item.status || phase : `exit=${code}`;
    return { type: "cmd", text: `[${outcome}] $ ${cmd}` };
  }
  if (t === "fileChange") {
    const changes = Array.isArray(item.changes)
      ? item.changes.map((c) => {
          const file = c.path || c.file;
          const kind = c.kind?.type;
          const movePath = c.kind?.movePath;
          return file && `${kind ? `${kind} ` : ""}${file}${movePath ? ` → ${movePath}` : ""}`;
        }).filter(Boolean).join(", ")
      : "";
    return { type: "patch", text: `${item.status || phase}: ${changes || "file changes"}` };
  }
  if (t === "mcpToolCall" || t === "dynamicToolCall" || t === "collabAgentToolCall") {
    const name = [item.server || item.namespace, item.tool].filter(Boolean).join("/") || t;
    const duration = Number.isFinite(item.durationMs) ? ` (${item.durationMs} ms)` : "";
    const keys = item.arguments && typeof item.arguments === "object" && !Array.isArray(item.arguments)
      ? Object.keys(item.arguments).slice(0, 12).join(", ")
      : "";
    const detail = item.error?.message || (item.success === false ? "failed" : "");
    return {
      type: "tool",
      text: `${item.status || phase}: ${name}${duration}${keys ? ` [args: ${keys}]` : ""}${detail ? ` — ${detail}` : ""}`,
    };
  }
  if (t === "webSearch") {
    return { type: "search", text: item.query || "web search" };
  }
  if (t === "plan") {
    return { type: "plan", text: item.text || "updating plan" };
  }
  if (t === "userMessage") return null;
  return { type: t, text: `${phase} ${t}` };
}

function threadConfig(job, { pluginRoot, dataDir }) {
  const board = job.enableBoard && job.sessionId
    ? {
        enabled: true,
        default_tools_approval_mode: "approve",
        tools: {
          board_read: { approval_mode: "approve" },
          board_post: { approval_mode: "approve" },
          board_pin: { approval_mode: "approve" },
        },
        command: process.execPath,
        args: [
          path.join(pluginRoot, "scripts", "board-mcp.mjs"),
          "--data-dir", dataDir, "--session-id", job.sessionId,
          "--agent-name", job.agentName, "--job-id", job.jobId,
        ],
      }
    : { enabled: false, command: process.execPath, args: [] };
  return { model_reasoning_effort: job.reasoningEffort, mcp_servers: { overseer_board: board } };
}

function threadDeveloperInstructions(job) {
  if (!job.enableBoard || !job.sessionId) return job.developerInstructions;
  const instructions = `Your role in this conversation is ${JSON.stringify(job.agentName)}. Use overseer_board MCP tools board_read, board_post, and board_pin to read shared contracts, pin decisions, and post contract, handoff, question, blocker, or review messages. Use role names as targets and address urgent requests to overseer.`;
  return [job.developerInstructions, instructions].filter(Boolean).join("\n\n");
}

function buildSandboxPolicy(job) {
  if (job.sandbox === "danger-full-access") return { type: "dangerFullAccess" };
  if (job.sandbox === "read-only") return { type: "readOnly", networkAccess: false };
  return { type: "workspaceWrite", writableRoots: [path.resolve(job.cwd || process.cwd())], networkAccess: false };
}


const TURN_EVENT_METHODS = new Set([
  "item/started", "item/completed", "item/agentMessage/delta", "item/reasoning/summaryTextDelta",
  "turn/diff/updated", "turn/completed", "error",
]);

function parseModelServiceTierEntries(entries, { allowObjects = true } = {}) {
  const seen = new Set();
  const tiers = [];
  for (const entry of entries) {
    const rawId = allowObjects && entry && typeof entry === "object" ? entry.id : entry;
    const parsedId = SERVICE_TIER_SCHEMA.safeParse(rawId);
    if (!parsedId.success) continue;
    const normalized = normalizeServiceTier(parsedId.data);
    if (!normalized || normalized === "default") continue;
    const canonical = canonicalServiceTierAlias(normalized);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const rawName = allowObjects && typeof entry?.name === "string" ? entry.name.trim() : "";
    const rawDescription = allowObjects && typeof entry?.description === "string" ? entry.description.trim() : "";
    tiers.push({
      id: normalized,
      name: (rawName || formatServiceTierLabel(normalized)).slice(0, 64),
      description: rawDescription.slice(0, 240),
    });
  }
  return tiers;
}

function parseModelServiceTiers(model) {
  const rawTiers = model.serviceTiers ?? model.service_tiers;
  const rawSpeedTiers = model.additionalSpeedTiers ?? model.additional_speed_tiers;
  const hasTiers = Array.isArray(rawTiers);
  const hasSpeedTiers = Array.isArray(rawSpeedTiers);
  if (!hasTiers && !hasSpeedTiers) return undefined;
  const primary = hasTiers ? parseModelServiceTierEntries(rawTiers, { allowObjects: true }) : [];
  if (primary.length > 0) return primary;
  if (hasSpeedTiers) {
    const fallback = parseModelServiceTierEntries(rawSpeedTiers, { allowObjects: false });
    if (fallback.length > 0) return fallback;
  }
  return [];
}

function parseListedModels(result) {
  const list = result?.data || result?.models || (Array.isArray(result) ? result : []);
  if (!Array.isArray(list)) return [];
  return list.flatMap((model) => {
    const id = model?.id || model?.slug || model?.model;
    if (typeof id !== "string" || !id.trim()) return [];
    const displayName = model.displayName || model.display_name || id;
    const efforts = model.supportedReasoningEfforts || model.supported_reasoning_levels;
    const serviceTiers = parseModelServiceTiers(model);
    const defaultServiceTier = normalizeServiceTier(model.defaultServiceTier ?? model.default_service_tier) || undefined;
    return [{
      id: id.trim(),
      displayName: (typeof displayName === "string" && displayName.trim()) || id.trim(),
      efforts: Array.isArray(efforts) ? efforts.flatMap((effort) => {
        const parsed = EFFORT_SCHEMA.safeParse(effort?.reasoningEffort ?? effort?.effort ?? effort);
        return parsed.success ? [parsed.data] : [];
      }) : [],
      ...(serviceTiers !== undefined ? { serviceTiers } : {}),
      ...(defaultServiceTier ? { defaultServiceTier } : {}),
    }];
  });
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function rateLimitsUnsupported(error) {
  if (error?.code === -32601) return true;
  const message = errorMessage(error);
  if (/\b(?:method not found|unknown method|unsupported method|unrecognized method|rate limits? (?:is |are )?(?:unsupported|not supported))\b/i.test(message)) return true;
  if (/\b(?:chatgpt auth(?:entication)? required|authentication required to read rate limits?)\b/i.test(message)) return true;
  const accountMode = /\b(?:plan|subscription|api[ -]?key|chatgpt)\b/i;
  const unsupported = /\b(?:unsupported|not supported|only (?:available|supported)|requires? chatgpt)\b/i;
  return accountMode.test(message) && unsupported.test(message);
}

// In Codex app-server protocol (Option<Option<ServiceTier>> across v0.128-v0.174+),
// omitting `serviceTier` inherits the config/thread default, while `serviceTier: null`
// explicitly selects standard speed without breaking older enum parsers that reject "default".
function encodeRpcServiceTier(tier) {
  if (!tier) return undefined;
  return tier === "default" ? null : tier;
}

function readRpcServiceTier(result) {
  if (result == null || !(Object.hasOwn(result, "serviceTier") || Object.hasOwn(result, "service_tier"))) {
    return "";
  }
  const tier = result.serviceTier ?? result.service_tier;
  return tier == null || (typeof tier === "string" && !tier.trim()) ? "default" : normalizeServiceTier(tier);
}

function stripTomlComment(line) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlStringValue(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed : null;
    } catch {
      return null;
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return null;
}

function parseTomlSectionKey(headerBody) {
  const parts = [];
  let i = 0;
  const s = headerBody.trim();
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    if (s[i] === '"' || s[i] === "'") {
      const q = s[i++];
      let token = "";
      let escaped = false;
      let closed = false;
      while (i < s.length) {
        const ch = s[i++];
        if (q === '"' && escaped) {
          token += ch;
          escaped = false;
        } else if (q === '"' && ch === "\\") {
          escaped = true;
        } else if (ch === q) {
          closed = true;
          break;
        } else {
          token += ch;
        }
      }
      if (!closed) return null;
      parts.push(token);
    } else {
      const start = i;
      while (i < s.length && s[i] !== "." && !/\s/.test(s[i])) i++;
      if (i === start) return null;
      parts.push(s.slice(start, i));
    }
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i < s.length) {
      if (s[i] !== ".") return null;
      i++;
    }
  }
  return parts;
}

function parseTomlConfigServiceTier(text) {
  let section = [];
  let topTier;
  let activeProfile = "";
  const profileTiers = new Map();
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      if (line.startsWith("[[") && line.endsWith("]]")) {
        section = parseTomlSectionKey(line.slice(2, -2)) ?? ["__invalid__"];
      } else if (line.endsWith("]")) {
        section = parseTomlSectionKey(line.slice(1, -1)) ?? ["__invalid__"];
      }
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = parseTomlStringValue(line.slice(eq + 1));
    if (value === null) continue;
    if (section.length === 0) {
      if (key === "service_tier") topTier = value;
      else if (key === "profile") activeProfile = value.trim();
    } else if (section.length === 2 && section[0] === "profiles" && key === "service_tier") {
      profileTiers.set(section[1], value);
    }
  }
  const effective = activeProfile && profileTiers.has(activeProfile) ? profileTiers.get(activeProfile) : topTier;
  return normalizeServiceTier(effective);
}

let localConfigServiceTierCache = null;

function readLocalConfigServiceTier({ codexHome, env = process.env } = {}) {
  const baseDir = codexHome || (typeof env.CODEX_HOME === "string" && env.CODEX_HOME.trim()) || path.join(os.homedir(), ".codex");
  const configPath = path.join(baseDir, "config.toml");
  try {
    const stat = fs.statSync(configPath);
    if (!stat.isFile() || stat.size > 1024 * 1024) return null;
    if (
      localConfigServiceTierCache &&
      localConfigServiceTierCache.configPath === configPath &&
      localConfigServiceTierCache.mtimeMs === stat.mtimeMs &&
      localConfigServiceTierCache.size === stat.size
    ) {
      return localConfigServiceTierCache.tier;
    }
    const tier = parseTomlConfigServiceTier(fs.readFileSync(configPath, "utf8"));
    localConfigServiceTierCache = { configPath, mtimeMs: stat.mtimeMs, size: stat.size, tier };
    return tier;
  } catch (error) {
    if (error?.code === "ENOENT") {
      localConfigServiceTierCache = null;
      return "";
    }
    return null;
  }
}

class CodexAppServerClient {
  constructor({
    version = "0.0.0", pluginRoot = DEFAULT_PLUGIN_ROOT, dataDir,
    onEvent, onProgress, onModelsDiscovered, onRateLimits = null, onFinalize,
  } = {}) {
    this.version = version;
    this.pluginRoot = pluginRoot;
    this.dataDir = path.resolve(dataDir || process.env.PLUGIN_DATA ||
      path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", path.basename(path.resolve(pluginRoot))));
    this.onEvent = onEvent;
    this.onProgress = onProgress;
    this.onModelsDiscovered = onModelsDiscovered;
    this.onRateLimits = onRateLimits;
    this.onFinalize = onFinalize;
    this.conn = null;
    this.generation = 0;
    this.state = "idle";
    this.userAgent = undefined;
    this.sourceKey = undefined;
    this.lastError = undefined;
    this.connectPromise = null;
    this.terminatingChildren = new Map();
    this.activeJob = null;
    this.interrupt = null;
    this.models = structuredClone(DEFAULT_MODEL_PRESETS);
  }

  resolveLaunchSpec() {
    return resolveCodexLaunchSpec();
  }

  async ensureConnected({ discoverModels = true } = {}) {
    if (this.conn && !this.conn.closed && this.state === "ready") return this.conn;
    if (this.connectPromise) return this.connectPromise;

    const gen = ++this.generation;
    const promise = this.connect(gen, discoverModels);
    this.connectPromise = promise;
    try {
      return await promise;
    } catch (error) {
      if (this.connectPromise === promise && this.generation === gen) {
        if (this.conn?.gen === gen) this.failProcess(this.conn, error);
        this.state = "error";
        this.lastError = errorMessage(error);
      }
      throw error;
    } finally {
      if (this.connectPromise === promise) this.connectPromise = null;
    }
  }

  async connect(gen, discoverModels) {
    this.state = "starting";
    this.lastError = undefined;
    const spec = await this.resolveLaunchSpec();
    if (this.generation !== gen) throw new Error("连接在启动期间已被替换或停止");
    const child = spawn(spec.command, spec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const conn = {
      gen,
      child,
      sourceKey: spec.sourceKey,
      closed: false,
      nextId: 1,
      pending: new Map(),
      turnWaiters: new Map(),
      startingTurns: new Map(),
      resumedThreads: new Set(),
      stdoutBuf: "",
      stderrTail: [],
    };
    this.conn = conn;

    // Decode across chunk boundaries, including split CJK characters.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdin.on("error", (err) => {
      if (this.conn !== conn || conn.closed) return;
      this.failProcess(conn, new Error("codex app-server stdin 错误: " + err.message));
    });
    child.stdin.on("close", () => {
      if (this.conn !== conn || conn.closed || child.exitCode !== null || child.signalCode !== null) return;
      this.failProcess(conn, new Error("codex app-server stdin 已关闭"));
    });
    child.stdout.on("error", (err) => {
      if (this.conn === conn && !conn.closed) this.failProcess(conn, err);
    });
    child.stderr.on("error", (err) => {
      if (this.conn === conn && !conn.closed) this.failProcess(conn, err);
    });
    child.stdout.on("data", (chunk) => {
      if (this.conn === conn && !conn.closed) this.handleStdout(conn, chunk);
    });
    child.stderr.on("data", (chunk) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        conn.stderrTail.push(trimmed);
        if (conn.stderrTail.length > 40) conn.stderrTail.shift();
      }
    });
    child.on("error", (err) => {
      if (!conn.closed) this.failProcess(conn, new Error("启动 codex app-server 失败: " + err.message));
    });
    child.on("exit", (code, signal) => {
      if (conn.closed) return;
      const tail = conn.stderrTail.length ? " | " + conn.stderrTail.slice(-3).join(" ; ") : "";
      const error = new Error("codex app-server 已退出 (code=" + code + ", signal=" + signal + ")" + tail);
      // Wait for stdout to drain so a final turn/completed line sent before exit is still handled.
      const finish = () => {
        if (conn.closed) return;
        this.closeConnection(conn, error, code !== 0);
        void this.terminateChild(child);
      };
      const drainDeadline = setTimeout(finish, 250);
      child.once("close", () => {
        clearTimeout(drainDeadline);
        finish();
      });
    });

    const initRes = await this.sendRequestOn(conn, "initialize", {
      clientInfo: { name: "codex-overseer", version: this.version },
      capabilities: {},
    }, 15_000);
    if (this.conn !== conn || conn.closed) throw new Error("连接在初始化期间已被替换或停止");
    conn.userAgent = initRes?.userAgent;
    this.userAgent = conn.userAgent;
    this.sourceKey = conn.sourceKey;
    this.sendNotificationOn(conn, "initialized", {});
    this.state = "ready";

    if (discoverModels) this.refreshModelsOn(conn).catch(() => {});
    return conn;
  }

  async refreshModelsOn(conn, timeoutMs = 15_000) {
    const result = await this.sendRequestOn(conn, "model/list", {}, timeoutMs);
    const models = parseListedModels(result);
    if (!models.length) return this.models;
    if (this.conn === conn && !conn.closed) {
      this.models = models;
      await this.onModelsDiscovered?.(models, conn.sourceKey, conn.userAgent);
    }
    return models;
  }

  closeConnection(conn, error, isErrorState) {
    if (conn.closed) return;
    conn.closed = true;
    conn.resumedThreads.clear();
    conn.startingTurns.clear();
    for (const entry of conn.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    conn.pending.clear();
    for (const waiter of conn.turnWaiters.values()) waiter({ error });
    conn.turnWaiters.clear();

    if (this.conn === conn) {
      this.conn = null;
      this.state = isErrorState ? "error" : "idle";
      if (isErrorState) this.lastError = errorMessage(error);
    }
  }

  failProcess(conn, error) {
    this.closeConnection(conn, error, true);
    void this.terminateChild(conn.child);
  }

  terminateChild(child) {
    const existing = this.terminatingChildren.get(child);
    if (existing) return existing.promise;
    let done;
    const promise = new Promise((resolve) => { done = resolve; });
    const termination = { promise };
    this.terminatingChildren.set(child, termination);
    termination.cancelGrace = killProcessTree(child, async () => {
      await waitForChildExit(child);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      this.terminatingChildren.delete(child);
      done();
    }, { detachedGroup: process.platform !== "win32" });
    return promise;
  }

  dispose(reason = "Stopped by user", synchronous = false) {
    const conn = this.conn;
    this.conn = null;
    this.connectPromise = null;
    this.generation += 1;
    this.state = "idle";
    this.lastError = undefined;
    if (conn) this.closeConnection(conn, new Error(reason), false);

    if (synchronous) {
      const children = new Set(this.terminatingChildren.keys());
      if (conn) children.add(conn.child);
      for (const child of children) {
        this.terminatingChildren.get(child)?.cancelGrace?.();
        killProcessTreeSync(child, { detachedGroup: process.platform !== "win32" });
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }
      return;
    }
    if (conn) void this.terminateChild(conn.child);
    return Promise.all([...this.terminatingChildren.values()].map(({ promise }) => promise)).then(() => undefined);
  }

  async probeModels({ timeoutMs = 15_000 } = {}) {
    if (this.activeJob || this.conn || this.connectPromise) throw new Error("Model probing requires an idle client.");
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("Invalid model probe timeout.");
    const { models, modelsError, userAgent, sourceKey } = await this.probeMetadata({ timeoutMs });
    if (modelsError) throw modelsError;
    return { models, userAgent, sourceKey };
  }

  async probeMetadata({ timeoutMs = 15_000, quotaTimeoutMs = 12_000, includeModels = true, includeQuota = true } = {}) {
    if (this.activeJob || this.conn || this.connectPromise) throw new Error("Metadata probing requires an idle client.");
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(quotaTimeoutMs) || quotaTimeoutMs <= 0) {
      throw new RangeError("Invalid metadata probe timeout.");
    }
    let timer;
    try {
      let conn;
      try {
        const connectBudget = includeModels ? timeoutMs : Math.min(timeoutMs, quotaTimeoutMs);
        conn = await Promise.race([
          this.ensureConnected({ discoverModels: false }),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("codex app-server metadata connection timed out")), connectBudget);
          }),
        ]);
      } catch (error) {
        return {
          models: undefined, modelsError: error, rateLimitsRaw: undefined, rateLimitsError: error,
          rateLimitsUnsupported: false, userAgent: undefined, sourceKey: undefined,
        };
      } finally {
        clearTimeout(timer);
      }

      const [models, rateLimits] = await Promise.allSettled([
        includeModels ? this.refreshModelsOn(conn, timeoutMs) : undefined,
        includeQuota
          ? this.sendRequestOn(conn, "account/rateLimits/read", {}, Math.min(timeoutMs, quotaTimeoutMs))
          : undefined,
      ]);
      return {
        models: models.value,
        modelsError: models.reason,
        rateLimitsRaw: rateLimits.value,
        rateLimitsError: rateLimits.reason,
        rateLimitsUnsupported: rateLimits.status === "rejected" && rateLimitsUnsupported(rateLimits.reason),
        userAgent: conn.userAgent,
        sourceKey: conn.sourceKey,
      };
    } finally {
      await this.dispose();
    }
  }

  emitEvent(conn, job, type, text, immediate = false) {
    addJobEvent(job, type, text);
    // Progress writes may be throttled by the runner. Fail the live turn on an actual write error.
    const onFailure = (error) => {
      if (conn && !conn.closed) this.failProcess(conn, error);
    };
    try {
      Promise.resolve(this.onEvent?.(job, type, text)).catch(onFailure);
      Promise.resolve(this.onProgress?.(job, { immediate })).catch(onFailure);
    } catch (error) {
      onFailure(error);
    }
  }

  handleStdout(conn, chunk) {
    conn.stdoutBuf += chunk;
    const lines = conn.stdoutBuf.split(/\r?\n/);
    conn.stdoutBuf = lines.pop() ?? "";
    if (Buffer.byteLength(conn.stdoutBuf, "utf8") > MAX_LINE_BYTES ||
        lines.some((line) => Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES)) {
      this.failProcess(conn, new Error("codex app-server 输出单行超过 4 MiB 上限"));
      return;
    }
    for (const line of lines) {
      if (conn.closed) break;
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        continue;
      }

      if (!msg || typeof msg !== "object") continue;
      if (msg.id !== undefined && !msg.method) {
        const entry = conn.pending.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          conn.pending.delete(msg.id);
          if (msg.error) {
            const error = new Error(msg.error.message || JSON.stringify(msg.error));
            error.code = msg.error.code;
            entry.reject(error);
          } else {
            try {
              entry.resolve(entry.onResult ? entry.onResult(msg.result) : msg.result);
            } catch (err) {
              entry.reject(err);
            }
          }
        }
        continue;
      }

      if (msg.id !== undefined && msg.method) {
        this.handleServerRequest(conn, msg);
        continue;
      }

      if (typeof msg.method === "string") {
        try {
          this.handleNotification(conn, msg.method, msg.params || {}, Buffer.byteLength(line, "utf8"));
        } catch (error) {
          this.failProcess(conn, error);
        }
      }
    }
  }

  handleServerRequest(conn, msg) {
    try {
      if (msg.method === "item/permissions/requestApproval" || msg.method.toLowerCase().includes("permissions")) {
        this.sendRawOn(conn, { jsonrpc: "2.0", id: msg.id, result: { permissions: {} } });
      } else if (msg.method.toLowerCase().includes("approval")) {
        this.sendRawOn(conn, { jsonrpc: "2.0", id: msg.id, result: { decision: "decline" } });
      } else {
        this.sendRawOn(conn, {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
        });
      }
    } catch {
      // Ignore write failures
    }
  }

  handleNotification(conn, method, params, bytes = 0) {
    if (method === "account/rateLimits/updated") {
      try {
        Promise.resolve(this.onRateLimits?.(params)).catch(() => {});
      } catch {
        // Quota telemetry must not affect the connection or a turn.
      }
      return;
    }
    if (!TURN_EVENT_METHODS.has(method)) return;
    const threadId = params.threadId || params.thread?.id;
    const turnId = params.turnId || params.turn?.id;
    const job = this.activeJob;
    const matchesTurn = job?.activeTurnId && (!threadId || job.threadId === threadId) &&
      (turnId ? job.activeTurnId === turnId : Boolean(threadId));
    if (!matchesTurn) {
      const starting = conn.startingTurns.get(threadId);
      if (starting) {
        if (method === "turn/completed") {
          if (turnId && starting.completions.size < 4) starting.completions.set(turnId, params);
        } else if (starting.bytes + bytes <= MAX_LINE_BYTES && starting.events.length < MAX_EVENTS_PER_JOB) {
          starting.events.push({ method, params });
          starting.bytes += bytes;
        }
      }
      return;
    }
    if (job.status !== "running") return;
    const key = JSON.stringify([job.threadId, job.activeTurnId]);
    const waiter = conn.turnWaiters.get(key);
    if (!waiter) return;

    if (method === "item/agentMessage/delta") {
      const delta = params.delta;
      if (typeof delta === "string" && delta) {
        job._turnStreamText = sliceTailSurrogateSafe((job._turnStreamText || "") + delta, MAX_STORED_RESPONSE_CHARS);
        job.lastResponse = job._turnStreamText;
        this.emitEvent(conn, job, "delta", delta);
      }
      return;
    }
    if (method === "item/reasoning/summaryTextDelta") {
      if (params.delta) this.emitEvent(conn, job, "think", params.delta);
      return;
    }
    if (method === "item/started" || method === "item/completed") {
      const item = params.item;
      const completed = method === "item/completed";
      if (completed && item?.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
        const previous = job._finalAgentMessages;
        job._finalAgentMessages = sliceTailSurrogateSafe(
          previous ? previous + "\n\n" + item.text : item.text, MAX_STORED_RESPONSE_CHARS);
        job.lastResponse = job._finalAgentMessages;
      }
      const desc = describeThreadItem(item, completed ? "completed" : "started");
      if (desc) this.emitEvent(conn, job, desc.type, desc.text);
      return;
    }
    if (method === "turn/diff/updated") {
      if (typeof params.diff === "string") {
        job.diffText = truncateDiffText(params.diff);
        this.emitEvent(conn, job, "patch", "工作区 diff 已更新");
      }
      return;
    }
    if (method === "error") {
      const message = params.error?.message || JSON.stringify(params.error || params);
      if (params.willRetry) {
        this.emitEvent(conn, job, "retry", "重试中: " + message);
      } else {
        job._turnError = message;
        this.emitEvent(conn, job, "error", message);
      }
      return;
    }
    if (params.turn?.id === job.activeTurnId) {
      conn.turnWaiters.delete(key);
      waiter({ turn: params.turn });
    }
  }

  sendRawOn(conn, obj) {
    if (!conn || conn.closed || !conn.child || conn.child.killed || !conn.child.stdin.writable) {
      throw new Error("codex app-server 进程未运行");
    }
    conn.child.stdin.write(`${JSON.stringify(obj)}\n`, (err) => {
      if (err && this.conn === conn && !conn.closed) {
        this.failProcess(conn, new Error(`写入 codex app-server 失败: ${err.message}`));
      }
    });
  }

  sendNotificationOn(conn, method, params) {
    try {
      this.sendRawOn(conn, { jsonrpc: "2.0", method, params });
    } catch {
      // Ignore
    }
  }

  sendRequestOn(conn, method, params, timeoutMs = 30_000, onResult) {
    const id = conn.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (conn.pending.has(id)) {
          conn.pending.delete(id);
          reject(new Error(`RPC ${method} 超时 (${Math.round(timeoutMs / 1000)}s)`));
        }
      }, timeoutMs);

      conn.pending.set(id, { resolve, reject, timer, onResult });
      try {
        this.sendRawOn(conn, { jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        conn.pending.delete(id);
        reject(err);
      }
    });
  }

  async applySandboxCeiling(job) {
    this.store ??= createJobStore({
      dataDir: this.dataDir,
      instanceId: "inst_" + process.pid + "_" + crypto.randomBytes(8).toString("hex"),
    });
    const { sandbox } = this.store.enforceSandbox(job.sandbox);
    if (sandbox === job.sandbox) return;
    job.sandbox = sandbox;
    const text = "侧边栏安全锁已降级为 " + sandbox;
    addJobEvent(job, "sandbox", text);
    await this.onEvent?.(job, "sandbox", text);
    await this.onProgress?.(job, { immediate: true });
  }

  async readEffectiveConfigServiceTier(conn, cwd) {
    try {
      const res = await this.sendRequestOn(conn, "config/read", cwd ? { cwd } : {}, 5_000);
      const cfg = res?.config;
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return undefined;
      // An empty tier means config loaded without an explicit speed selection.
      return normalizeServiceTier(Object.hasOwn(cfg, "service_tier") ? cfg.service_tier : cfg.serviceTier);
    } catch {
      return undefined;
    }
  }

  recordResolvedServiceTier(conn, job, requestedTier, resolvedTier) {
    const previousTier = job.resolvedServiceTier;
    if (resolvedTier) {
      job.resolvedServiceTier = resolvedTier;
      if (requestedTier && !isSameServiceTier(requestedTier, resolvedTier)) {
        this.emitEvent(
          conn,
          job,
          "tier",
          `请求的 ${formatServiceTierLabel(requestedTier)} 未生效，Codex 实际使用 ${formatServiceTierLabel(resolvedTier)} (${resolvedTier})`
        );
      }
    } else {
      delete job.resolvedServiceTier;
    }
    return job.resolvedServiceTier !== previousTier;
  }

  async executeTurn(job, prompt, turnOptions = {}) {
    if (job.cancelRequested) return;
    const conn = await this.ensureConnected();
    if (job.cancelRequested) return;
    await this.applySandboxCeiling(job);
    if (job.cancelRequested) return;

    const hasTurnOverride = turnOptions.hasTurnServiceTierOverride ?? (job.turnServiceTier !== undefined);
    const explicitRequestedTier =
      turnOptions.serviceTierMode === "inherit"
        ? ""
        : normalizeServiceTier(
            turnOptions.serviceTier !== undefined
              ? turnOptions.serviceTier
              : (hasTurnOverride ? job.turnServiceTier : job.serviceTier)
          );
    const explicitBaselineTier = hasTurnOverride ? normalizeServiceTier(job.serviceTier) : explicitRequestedTier;
    let baselineTier = explicitBaselineTier;
    let turnOnlyTier = hasTurnOverride ? explicitRequestedTier : "";
    if (job.threadId && (!baselineTier || (hasTurnOverride && !turnOnlyTier))) {
      const configTier = await this.readEffectiveConfigServiceTier(conn, job.cwd);
      if (job.cancelRequested) return;
      if (!baselineTier) {
        baselineTier = configTier ?? "";
      } else if (configTier !== undefined) {
        // A one-off auto/inherit uses standard speed when config has no tier.
        turnOnlyTier = configTier || "default";
      }
    }

    let returnedTier = "";
    const threadRpcTier = encodeRpcServiceTier(baselineTier);
    if (!conn.resumedThreads.has(job.threadId)) {
      const threadId = job.threadId;
      const params = {
        cwd: job.cwd,
        model: job.model,
        ...(threadRpcTier !== undefined ? { serviceTier: threadRpcTier } : {}),
        sandbox: job.sandbox,
        approvalPolicy: "never",
        config: threadConfig(job, this),
        developerInstructions: threadDeveloperInstructions(job),
        ...(threadId ? { threadId } : {}),
      };
      const result = await this.sendRequestOn(conn, threadId ? "thread/resume" : "thread/start", params);
      if (!threadId) {
        if (!result?.thread?.id) throw new Error("codex app-server 未返回 thread.id");
        job.threadId = result.thread.id;
      }
      returnedTier = readRpcServiceTier(result);
      const tierChanged = this.recordResolvedServiceTier(
        conn, job, explicitBaselineTier, turnOnlyTier ? "" : returnedTier
      );
      conn.resumedThreads.add(job.threadId);
      if (!threadId || tierChanged) await this.onProgress?.(job, { immediate: true });
    }

    if (job.cancelRequested) return;
    await this.applySandboxCeiling(job);
    if (job.cancelRequested) return;

    const turnRpcTier = encodeRpcServiceTier(baselineTier && (returnedTier || baselineTier));
    job._turnStreamText = "";
    job._finalAgentMessages = "";
    job._turnError = undefined;
    const starting = { events: [], bytes: 0, completions: new Map() };
    conn.startingTurns.set(job.threadId, starting);
    try {
      const turnDone = await this.sendRequestOn(conn, "turn/start", {
        threadId: job.threadId,
        input: [{ type: "text", text: prompt, text_elements: [] }],
        model: job.model,
        effort: job.reasoningEffort,
        ...(turnRpcTier !== undefined ? { serviceTier: turnRpcTier } : {}),
        ...(turnOnlyTier ? { serviceTierForTurn: canonicalServiceTierAlias(turnOnlyTier) } : {}),
        cwd: job.cwd,
        approvalPolicy: "never",
        sandboxPolicy: buildSandboxPolicy(job),
      }, 30_000, (result) => {
        const turnId = result?.turn?.id;
        if (!turnId) throw new Error("codex app-server 未返回 turn.id");
        if (turnOnlyTier) {
          // The thread reply describes the baseline. A scoped turn may omit its resolved tier.
          const resolvedTier = readRpcServiceTier(result.turn) || readRpcServiceTier(result);
          this.recordResolvedServiceTier(conn, job, turnOnlyTier, resolvedTier);
        }
        job.activeTurnId = turnId;
        const key = JSON.stringify([job.threadId, turnId]);
        const promise = new Promise((resolve) => {
          conn.turnWaiters.set(key, resolve);
        });
        conn.startingTurns.delete(job.threadId);
        for (const { method, params } of starting.events) this.handleNotification(conn, method, params);
        const completed = starting.completions.get(turnId);
        if (completed) this.handleNotification(conn, "turn/completed", completed);
        return { promise };
      });

      if (job.cancelRequested) void this.sendInterruptOn(conn, job);
      await this.onProgress?.(job, { immediate: true });
      const outcome = await turnDone.promise;
      if (outcome.error) throw outcome.error;
      return outcome.turn;
    } finally {
      if (conn.startingTurns.get(job.threadId) === starting) conn.startingTurns.delete(job.threadId);
      if (job.activeTurnId) conn.turnWaiters.delete(JSON.stringify([job.threadId, job.activeTurnId]));
    }
  }

  async runSingleTurn(job, prompt, turnOptions = {}) {
    if (job.status !== "running") return job;
    if (this.activeJob) throw new Error("This Codex app-server client is already running a turn.");
    this.activeJob = job;
    this.interrupt = null;
    try {
      let status;
      let error;
      let eventType;
      let eventText;
      let turn;
      try {
        turn = await this.executeTurn(job, prompt, turnOptions);
      } catch (failure) {
        if (this.conn && !this.conn.closed) this.failProcess(this.conn, failure);
        error = errorMessage(failure);
      }

      // Freeze the Git snapshot before publishing terminal status.
      const git = await collectGitInfo(job.cwd, job.worktreeBase).catch(() => null);
      if (git) Object.assign(job, git);
      const texts = (Array.isArray(turn?.items) ? turn.items : [])
        .filter((item) => item?.type === "agentMessage" && typeof item.text === "string" && item.text.trim())
        .map((item) => item.text);
      if (texts.length) job.lastResponse = sliceTailSurrogateSafe(texts.join("\n\n"), MAX_STORED_RESPONSE_CHARS);

      if (turn?.status === "completed") {
        if (job.cancelRequested) addJobEvent(job, "abort", "中止请求未能在本轮完成前生效");
        status = "completed";
        eventType = "done";
        eventText = job.whipCount > 0 ? "第 " + job.whipCount + " 鞭返工完成，等待复查" : "任务执行完成，等待验收";
      } else if (turn?.status === "interrupted" || (!turn && job.cancelRequested)) {
        status = "aborted";
        eventType = "abort";
        error = job.cancelReason || turn?.error?.message || (turn ? "任务已被中止" : "任务在启动前已被中止");
      } else {
        status = "failed";
        eventType = "error";
        error ||= turn?.error?.message || (turn?.error && JSON.stringify(turn.error)) ||
          job._turnError || "Turn ended with status=" + turn?.status;
      }

      eventText ??= error;
      finishJobRecord(job, status, error, eventType, eventText);
      try {
        await this.onEvent?.(job, eventType, eventText);
      } finally {
        await this.onFinalize?.(job, status, error, eventType, eventText);
      }
      return job;
    } finally {
      this.activeJob = null;
      this.interrupt = null;
    }
  }

  sendInterruptOn(conn, job) {
    const turnId = job.activeTurnId;
    if (!conn || conn.closed || !job.threadId || !turnId ||
        !conn.turnWaiters.has(JSON.stringify([job.threadId, turnId]))) {
      return { ok: true, message: "已标记取消意图 (" + job.jobId + ")，将在启动阶段或拿到 turnId 后立即中止" };
    }
    if (this.interrupt?.turnId === turnId) return this.interrupt.result;
    const entry = { turnId };
    this.interrupt = entry;
    entry.result = this.sendRequestOn(conn, "turn/interrupt", { threadId: job.threadId, turnId }, 10_000)
      .then(() => ({ ok: true, message: "已向 Codex 发送中断指令 (" + job.jobId + ")，等待当前轮次收尾" }))
      .catch((error) => {
        if (this.interrupt === entry) this.interrupt = null;
        const message = "中断请求失败: " + errorMessage(error);
        if (job.status === "running") this.emitEvent(conn, job, "error", message);
        return { ok: false, message };
      });
    return entry.result;
  }

  async requestInterrupt(job, reason = "Cancelled by user") {
    if (!job || job.status !== "running") {
      return { ok: true, message: "任务 " + (job?.jobId || "") + " 当前未在运行" };
    }
    if (this.activeJob && this.activeJob !== job) {
      return { ok: false, message: "任务 " + job.jobId + " 由另一 Codex Runner 运行" };
    }
    if (!job.cancelRequested) {
      job.cancelRequested = true;
      job.cancelReason = reason;
      this.emitEvent(this.conn, job, "abort", "正在请求中止: " + reason, true);
    }
    return this.sendInterruptOn(this.conn, job);
  }

  abortActiveJobs(reason) {
    return this.requestInterrupt(this.activeJob, reason);
  }
}

export {
  gitEnvironment, runGit, worktreeGit, prepareWorktree, parsePorcelainZ, collectGitInfo,
  parseAppxVersion, compareAppxVersions, isRegularFile, pickNewestCodexBinary,
  queryRegisteredWindowsAppCodex, scanWindowsAppsDirectoryCodex, findLatestWindowsAppCodex, resolveCodexLaunchSpec,
  killProcessTree, killProcessTreeSync, describeThreadItem, threadConfig, threadDeveloperInstructions, buildSandboxPolicy,
  parseListedModels, parseTomlConfigServiceTier, readLocalConfigServiceTier, CodexAppServerClient, truncateDiffText, sliceTailSurrogateSafe,
};
