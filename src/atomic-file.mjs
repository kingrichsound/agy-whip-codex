import { isUtf8 } from "node:buffer";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const TRANSIENT_FILE_ERRORS = new Set(["EBUSY", "EPERM", "EACCES"]);
const pause = new Int32Array(new SharedArrayBuffer(4));

export function retryFileOperation(operation, budgetMs = 1500) {
  const deadline = performance.now() + budgetMs;
  let delay = 15;
  while (true) {
    try {
      return operation();
    } catch (error) {
      const remaining = deadline - performance.now();
      if (!TRANSIENT_FILE_ERRORS.has(error.code) || remaining <= 0) throw error;
      Atomics.wait(pause, 0, 0, Math.min(remaining, delay + Math.random() * 10));
      delay = Math.min(250, delay * 2);
    }
  }
}

export function removeFileWithRetry(filePath, budgetMs = 300) {
  retryFileOperation(() => fs.rmSync(filePath, { force: true }), budgetMs);
}

export function atomicWriteFileSync(filePath, content, { mode, fsync = false, instanceId, renameBudgetMs } = {}) {
  const owner = /^[a-zA-Z0-9_-]+$/.test(instanceId ?? "") ? instanceId : "tmp";
  const tmp = `${filePath}.${owner}.${randomBytes(8).toString("hex")}.tmp`;
  const cleanupDeadline = renameBudgetMs === undefined ? Infinity : performance.now() + renameBudgetMs;
  const errors = [];
  let created = false;
  try {
    const fd = fs.openSync(tmp, "wx", mode);
    created = true;
    try {
      fs.writeFileSync(fd, Buffer.from(content, "utf8"));
      if (fsync) fs.fsyncSync(fd);
    } catch (error) {
      errors.push(error);
    } finally {
      fs.closeSync(fd);
    }
    if (!errors.length) {
      retryFileOperation(() => fs.renameSync(tmp, filePath), renameBudgetMs ?? 1000);
      return;
    }
  } catch (error) {
    errors.push(error);
  }
  if (created) {
    try {
      removeFileWithRetry(tmp, Math.min(300, Math.max(0, cleanupDeadline - performance.now())));
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  throw new AggregateError(errors, `Could not write ${path.basename(filePath)}: ${errors[0].message}`);
}

const reasons = {
  ALL_ZERO: "内容全为 0x00（常见于 Windows 异常断电或重启）",
  EMPTY_FILE: "文件内容为空",
  INVALID_JSON: "JSON 格式损坏",
  INVALID_SCHEMA: "JSON 数据结构无效",
};

export class StoreCorruptError extends Error {
  constructor(file, size, reason, code) {
    super(`[${code}] ${file}（${size} 字节）${reasons[reason]}。原文件已保留、未自动覆盖。` +
      "请先备份该文件，检查未清理的 worktree 后再移走或重置该文件。");
    this.name = "StoreCorruptError";
    this.code = code;
    this.reason = reason;
    this.file = file;
    this.size = size;
  }
}

export function isJsonObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Only classify bytes from a successful read. Never expose JSON.parse's input excerpt.
export function parseStoreJson(buf, file, validate, code = "STORE_CORRUPT") {
  const corrupt = (reason) => new StoreCorruptError(file, buf.length, reason, code);
  if (!buf.length) throw corrupt("EMPTY_FILE");
  if (buf.every((byte) => byte === 0)) throw corrupt("ALL_ZERO");
  if (!isUtf8(buf)) throw corrupt("INVALID_JSON");
  let value;
  try {
    value = JSON.parse(buf.toString("utf8"));
  } catch {
    throw corrupt("INVALID_JSON");
  }
  if (!validate(value)) throw corrupt("INVALID_SCHEMA");
  return value;
}
