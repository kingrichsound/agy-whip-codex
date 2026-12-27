import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { atomicWriteFileSync, isJsonObject, parseStoreJson, removeFileWithRetry } from "./atomic-file.mjs";

const MAX_PINS = 20;
const MAX_MESSAGES = 300;
const STALE_MS = 15_000;
const pause = new Int32Array(new SharedArrayBuffer(4));

export const boardReadFields = {
  since_seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.number().int().min(1).max(MAX_MESSAGES).optional(),
};
export const boardPostFields = {
  body: z.string().trim().min(1).max(4_000),
  type: z.enum(["note", "contract", "question", "blocker", "handoff", "review"]).optional(),
  to: z.string().trim().min(1).max(80).optional(),
};
export const boardPinFields = {
  key: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(160),
  content: z.string().trim().min(1).max(4_000),
};
export const boardClearFields = {
  target: z.enum(["all", "pins", "messages"]).optional(),
  pin_keys: z.array(z.string().trim().min(1).max(80)).min(1).max(MAX_PINS).optional(),
  message_seqs: z.array(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).min(1).max(MAX_MESSAGES).optional(),
  before_seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
};

export function boardKey(sessionId) {
  if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("session_id is required");
  const prefix = sessionId.slice(0, 24).replace(/[^a-zA-Z0-9_-]/g, "_");
  // Hash the exact JS string, including unpaired UTF-16 surrogates.
  const digest = createHash("sha256").update(sessionId, "utf16le").digest("hex");
  return `${prefix}-${digest}`;
}

function boardFile(dataDir, sessionId) {
  return path.join(dataDir, "boards", `${boardKey(sessionId)}.json`);
}

function signalFile(dataDir, sessionId) {
  return path.join(dataDir, "signals", `board.${boardKey(sessionId)}.json`);
}

function readBoardFile(file, sessionId) {
  return parseStoreJson(fs.readFileSync(file), `boards/${path.basename(file)}`, (board) =>
    typeof board?.sessionId === "string" && board.sessionId.trim() &&
    (sessionId === undefined || board.sessionId === sessionId) &&
    Number.isSafeInteger(board.seq) && board.seq >= 0 &&
    Array.isArray(board.pins) && board.pins.every((pin) => isJsonObject(pin) &&
      typeof pin.key === "string" && typeof pin.title === "string" && typeof pin.content === "string" &&
      typeof pin.updatedBy === "string") &&
    Array.isArray(board.messages) && board.messages.every((msg) => isJsonObject(msg) &&
      Number.isSafeInteger(msg.seq) && msg.seq >= 0 && typeof msg.from === "string" && typeof msg.body === "string" &&
      typeof msg.to === "string" && typeof msg.ts === "string"),
  "BOARD_CORRUPT");
}

function loadBoard(file, sessionId) {
  try {
    return readBoardFile(file, sessionId);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { sessionId, seq: 0, updatedAt: new Date().toISOString(), pins: [], messages: [] };
  }
}

export function listBoardSummaries(dataDir, { includePinTitle = false } = {}) {
  const dir = path.join(dataDir, "boards");
  let files;
  try {
    files = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const summaries = [];
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".json")) continue;
    try {
      const { sessionId, seq, pins, messages, updatedAt } = readBoardFile(path.join(dir, file.name));
      if (file.name !== `${boardKey(sessionId)}.json` ||
          typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt))) continue;
      const summary = { sessionId, seq, pinCount: pins.length, messageCount: messages.length, updatedAt };
      if (includePinTitle && typeof pins[0]?.title === "string") {
        summary.firstPinTitle = pins[0].title.trim().slice(0, 160);
      }
      summaries.push(summary);
    } catch {
      // An unreadable or corrupt file cannot contribute a directory entry.
    }
  }
  return summaries;
}

function writeJson(file, value, { fsync = false } = {}) {
  atomicWriteFileSync(file, JSON.stringify(value), { mode: 0o600, fsync });
}

function ownerAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

function staleLock(lockPath) {
  try {
    const stat = fs.statSync(lockPath, { bigint: true });
    if (Date.now() - Number(stat.mtimeMs) <= STALE_MS) return;
    const pid = Number(fs.readFileSync(lockPath, "utf8"));
    if (!ownerAlive(pid)) return `${stat.dev}:${stat.ino}:${stat.mtimeNs}`;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function tryLock(lockPath) {
  let fd;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return;
  }
  try {
    fs.writeFileSync(fd, String(process.pid));
  } catch (error) {
    releaseLock(lockPath, fd, error);
  }
  return fd;
}

function releaseLock(lockPath, fd, firstError) {
  try {
    fs.closeSync(fd);
  } catch (error) {
    firstError ??= error;
  }
  try {
    removeFileWithRetry(lockPath, 300);
  } catch (error) {
    firstError ??= error;
  }
  if (firstError) throw firstError;
}

function reclaimLock(lockPath) {
  const stale = staleLock(lockPath);
  if (!stale) return;
  // Serialize scavengers so a second one cannot unlink a replacement lock.
  const guard = `${lockPath}.reap`;
  const fd = tryLock(guard);
  if (fd === undefined) {
    reclaimLock(guard);
    return;
  }
  try {
    if (staleLock(lockPath) === stale) fs.unlinkSync(lockPath);
  } finally {
    releaseLock(guard, fd);
  }
}

function updateBoard(dataDir, sessionId, change, signal) {
  const file = boardFile(dataDir, sessionId);
  const lockPath = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + STALE_MS + 5000;
  let fd = tryLock(lockPath);
  while (fd === undefined) {
    reclaimLock(lockPath);
    if (Date.now() >= deadline) throw new Error("Timed out acquiring board lock");
    Atomics.wait(pause, 0, 0, 10 + Math.floor(Math.random() * 15));
    fd = tryLock(lockPath);
  }
  let firstError;
  try {
    const board = loadBoard(file, sessionId);
    const result = change(board);
    board.updatedAt = new Date().toISOString();
    writeJson(file, board, { fsync: true });
    try {
      signal?.(board, result);
    } catch (error) {
      process.emitWarning(`Board committed; wake signal update failed (${error.code || error.name}).`);
    }
    return result;
  } catch (error) {
    firstError = error;
  } finally {
    releaseLock(lockPath, fd, firstError);
  }
}

export function readBoard(dataDir, sessionId, { sinceSeq, limit = MAX_MESSAGES } = {}) {
  const board = loadBoard(boardFile(dataDir, sessionId), sessionId);
  board.messages = sinceSeq === undefined
    ? board.messages.slice(Math.max(0, board.messages.length - limit))
    : board.messages.filter((message) => message.seq > sinceSeq).slice(0, limit);
  return board;
}

export function postBoardMessage(dataDir, sessionId, msg) {
  const { body, type = "note", to = "all" } = z.object(boardPostFields).parse(msg);
  return updateBoard(dataDir, sessionId, (board) => {
    if (board.seq === Number.MAX_SAFE_INTEGER) throw new Error("Board sequence exhausted");
    const message = {
      seq: ++board.seq,
      id: randomUUID(),
      from: z.string().trim().min(1).max(80).parse(msg.from),
      to,
      type,
      body,
      ...(msg.jobId ? { jobId: msg.jobId } : {}),
      ts: new Date().toISOString(),
    };
    board.messages.push(message);
    board.messages = board.messages.slice(-MAX_MESSAGES);
    return message;
  }, (board, lastMessage) => {
    const file = signalFile(dataDir, sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJson(file, { sessionId, seq: board.seq, lastMessage });
  });
}

export function upsertBoardPin(dataDir, sessionId, pin) {
  const fields = z.object(boardPinFields).parse(pin);
  const updatedBy = z.string().trim().min(1).max(80).parse(pin.updatedBy);
  return updateBoard(dataDir, sessionId, (board) => {
    const entry = { ...fields, updatedBy, updatedAt: new Date().toISOString() };
    const index = board.pins.findIndex(({ key }) => key === entry.key);
    if (index >= 0) {
      board.pins[index] = entry;
    } else {
      if (board.pins.length >= MAX_PINS) throw new Error("Board already has 20 pins");
      board.pins.push(entry);
    }
    return entry;
  });
}

export function removeBoardPin(dataDir, sessionId, key) {
  return updateBoard(dataDir, sessionId, (board) => {
    board.pins = board.pins.filter((pin) => pin.key !== key);
  });
}

export function clearBoard(dataDir, sessionId, options = {}) {
  const { target, pin_keys: pinKeys, message_seqs: messageSeqs, before_seq: beforeSeq } =
    z.object(boardClearFields).strict().parse(options ?? {});
  const hasPinFilter = Boolean(pinKeys?.length);
  const hasMessageFilter = Boolean(messageSeqs?.length) || beforeSeq !== undefined;
  const hasFilter = hasPinFilter || hasMessageFilter;
  if (target === "all" && hasFilter) {
    throw new Error("Omit target when using selective pin_keys, message_seqs, or before_seq.");
  }
  if (target === "pins" && hasMessageFilter) {
    throw new Error("Cannot combine target='pins' with message_seqs or before_seq.");
  }
  if (target === "messages" && hasPinFilter) {
    throw new Error("Cannot combine target='messages' with pin_keys.");
  }

  const clearAllPins = target === "all" || (!hasFilter && !target) || (target === "pins" && !hasPinFilter);
  const clearAllMessages = target === "all" || (!hasFilter && !target) || (target === "messages" && !hasMessageFilter);
  const pinKeySet = hasPinFilter ? new Set(pinKeys) : null;
  const msgSeqSet = messageSeqs?.length ? new Set(messageSeqs) : null;

  let signalAction = null;
  const result = updateBoard(dataDir, sessionId, (board) => {
    const prevPins = board.pins.length;
    const prevMessages = board.messages.length;
    if (clearAllPins) {
      board.pins = [];
    } else if (pinKeySet) {
      board.pins = board.pins.filter((pin) => !pinKeySet.has(pin.key));
    }
    if (clearAllMessages) {
      board.messages = [];
    } else if (hasMessageFilter) {
      board.messages = board.messages.filter(
        (msg) => !(msgSeqSet?.has(msg.seq) || (beforeSeq !== undefined && msg.seq <= beforeSeq))
      );
    }
    const removedPins = prevPins - board.pins.length;
    const removedMessages = prevMessages - board.messages.length;
    if (clearAllMessages || (hasMessageFilter && board.messages.length === 0)) {
      signalAction = { type: "remove" };
    } else if (hasMessageFilter) {
      signalAction = {
        type: "sync",
        seq: board.seq,
        lastMessage: board.messages.at(-1),
      };
    }
    return {
      removedPins,
      removedMessages,
      remainingPins: board.pins.length,
      remainingMessages: board.messages.length,
    };
  }, () => {
    const file = signalFile(dataDir, sessionId);
    if (!signalAction) return;
    if (signalAction.type === "remove") {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJson(file, { sessionId, seq: signalAction.seq, lastMessage: signalAction.lastMessage });
  });
  return result;
}
