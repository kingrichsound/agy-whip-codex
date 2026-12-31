import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { transform } from "esbuild";

const source = await readFile(new URL("../src/ui/cleanup-state.ts", import.meta.url), "utf8");
const { code } = await transform(source, { loader: "ts", format: "esm" });
const {
  batchMessage, batchSummary, cancelBatch, cleanupControls, cleanupSelection, historySnapshotAction,
  receiveBatch, resetBatch, startBatch,
} = await import("data:text/javascript," + encodeURIComponent(code));

const idle = resetBatch("session", "s1");
const starting = startBatch(idle, "request");
const progress = {
  batchId: "b", phase: "running", total: 10, processed: 3, cleaned: 2, detached: 1,
  blocked: 0, failed: 0, historyEvicted: 0, hasMore: true, needsForce: [], skipped: [],
};
const pause = { ...progress, phase: "paused", cursor: "opaque" };
const done = { ...progress, phase: "done", processed: 10, cleaned: 9, hasMore: false };
const running = receiveBatch(starting, starting, progress);
const paused = receiveBatch(running, running, pause);
const cancelling = cancelBatch(running);
const finished = receiveBatch(running, running, done);
const history = { clearable: 2, cleanupCandidates: 7, otherSessionWorktrees: 0, blockedByWorktree: 7, running: 0 };
const flags = { loading: false, clearing: false, whipping: false, singleBusy: false, confirming: false };

test("双击只启动一次，分片使用后端游标，完成后停止发请求", () => {
  assert.equal(batchMessage(idle), "");
  assert.deepEqual(starting.command, { action: "start", request_id: "request" });
  assert.match(batchMessage(starting), /正在获取/);
  assert.deepEqual(running.command, { action: "status", batch_id: "b" });
  assert.match(batchMessage(running), /3 \/ 10/);
  assert.deepEqual(paused.command, { action: "continue", batch_id: "b", cursor: "opaque" });
  const resumed = receiveBatch(paused, paused, progress);
  assert.deepEqual(resumed.command, running.command);
  const next = receiveBatch(resumed, resumed, { ...pause, processed: 8, cursor: "next" });
  assert.equal(next.command.cursor, "next");
  for (const active of [starting, running, paused, resumed, cancelling]) {
    assert.equal(startBatch(active, "duplicate"), active);
  }
  const result = receiveBatch(next, next, done);
  assert.equal(result.command, undefined);
  assert.match(batchMessage(result), /清理完成/);
  assert.equal(receiveBatch(result, next, pause), result);
  assert.deepEqual(startBatch(result, "new"), startBatch(idle, "new"));
});

test("取消抢占在途请求，只轮询当前项收尾，迟到的暂停响应不能继续执行", () => {
  for (const state of [idle, starting, cancelling, finished]) assert.equal(cancelBatch(state), state);
  for (const state of [running, paused]) {
    const cancel = cancelBatch(state);
    assert.deepEqual(cancel.command, { action: "cancel", batch_id: "b" });
    assert.equal(receiveBatch(cancel, state, pause), cancel);
    const draining = receiveBatch(cancel, cancel, progress);
    assert.deepEqual(draining.command, running.command);
    assert.match(batchMessage(draining), /正在取消/);
    assert.equal(cancelBatch(draining), draining);
    assert.equal(receiveBatch(draining, draining, pause).command, undefined);
    const result = receiveBatch(draining, draining, { ...progress, phase: "cancelled", hasMore: false });
    assert.equal(result.command, undefined);
    assert.match(batchMessage(result), /已取消.*3 \/ 10/);
    assert.match(batchSummary(result), /已安全清理 2 个/);
  }
});

test("另一侧栏已续跑时查询共享批次，既不误取消也不重复提交失效游标", () => {
  const checking = receiveBatch(paused, paused, undefined, "清理进度已变化");
  assert.deepEqual(checking.command, { action: "status", batch_id: "b" });
  assert.equal(receiveBatch(checking, paused, done), checking);
  const resumed = receiveBatch(checking, checking, progress);
  assert.deepEqual(resumed.command, checking.command);
  for (const state of [checking, resumed]) {
    const stopped = receiveBatch(state, state, pause);
    assert.equal(stopped.command, undefined);
    assert.match(stopped.error, /已暂停/);
    assert.equal(receiveBatch(state, state, undefined, "连接失败").command, undefined);
    assert.equal(receiveBatch(state, state, done).batch.phase, "done");
    const next = receiveBatch(state, state, { ...pause, processed: 8, cursor: "next" });
    assert.deepEqual(next.command, { action: "continue", batch_id: "b", cursor: "next" });
  }
  assert.equal(cancelBatch(checking).command.action, "cancel");
});

test("切会话、切范围、关闭摘要或重新绑定同一上下文，均不接收旧响应", () => {
  for (const context of [resetBatch("all", "s1"), resetBatch("session", "s2"), resetBatch("all", null),
    resetBatch("session", "s1")]) {
    assert.equal(batchSummary(context), "");
    assert.equal(context.command, undefined);
    const reopened = startBatch(context, "new");
    for (const sent of [starting, running, paused, cancelling, finished]) {
      assert.equal(receiveBatch(context, sent, done), context);
      assert.equal(receiveBatch(reopened, sent, pause), reopened);
      assert.equal(receiveBatch(reopened, sent, undefined, "old error"), reopened);
    }
  }
});

test("无有效游标、批次不匹配、进度倒退和传输异常均停止推进，不覆盖已有统计", () => {
  for (const batch of [{ ...pause, hasMore: false }, { ...pause, cursor: "" }, { ...pause, cursor: undefined },
    { ...progress, processed: 1 }, { ...progress, batchId: "other" }, undefined]) {
    const stopped = receiveBatch(running, running, batch);
    assert.equal(stopped.command, undefined);
    assert.ok(stopped.error);
    assert.equal(stopped.batch.batchId, "b");
    assert.equal(stopped.batch.processed, 3);
    assert.match(batchMessage(stopped), /中断/);
  }
  const rejected = receiveBatch(starting, starting, undefined, "会话不匹配");
  assert.equal(rejected.command, undefined);
  assert.equal(batchSummary(rejected), "会话不匹配");
  assert.equal(cleanupControls(history, rejected, flags).canStart, true);
  const failed = receiveBatch(paused, paused, { ...progress, phase: "failed", error: "[STORE_CORRUPT]" });
  assert.equal(failed.command, undefined);
  assert.match(batchMessage(failed), /失败/);
  assert.match(batchSummary(failed), /\[STORE_CORRUPT\]/);
});

test("批次与清空、单条清理和返工互斥，已有单条确认时不发起批次", () => {
  for (const key of ["loading", "clearing", "whipping", "singleBusy", "confirming"]) {
    const controls = cleanupControls(history, idle, { ...flags, [key]: true });
    assert.equal(controls.canStart, false, key);
  }
  for (const state of [starting, running, paused, cancelling]) {
    const controls = cleanupControls(history, state, flags);
    assert.ok(controls.busy);
    assert.equal(controls.canClear, false);
    assert.equal(controls.canStart, false);
  }
  const controls = cleanupControls(history, finished, flags);
  assert.equal(controls.busy, false);
  assert.ok(controls.canClear && controls.canStart);
});

test("终态摘要先显示，迟到快照、关闭摘要和错误上下文不能解锁旧历史计数", () => {
  const snap = { scope: "session", activeSessionId: "s1" };
  assert.match(batchSummary(finished), /已安全清理 9 个/);
  for (const state of [finished, resetBatch("session", "s1")]) {
    for (const [seq, response] of [
      [8, snap], [9, snap], [10, { scope: "all", activeSessionId: "s1" }],
      [10, { scope: "session", activeSessionId: "s2" }], [10, { scope: "session" }],
    ]) {
      assert.equal(historySnapshotAction(state, response, seq, 9), "ignore");
    }
    const waiting = cleanupControls(history, state, { ...flags, loading: true });
    assert.equal(waiting.canClear || waiting.canStart, false);
    assert.equal(waiting.busy, true);
    assert.equal(historySnapshotAction(state, snap, 10, 9), "apply");
    assert.ok(cleanupControls(history, state, flags).canClear);
  }
});

test("全部历史缺失绑定时仅暂用单条详情，未绑定面板和新范围可正常解锁", () => {
  const all = resetBatch("all", "s1");
  const partial = { scope: "all" };
  assert.equal(historySnapshotAction(all, partial, 1, null), "refresh");
  assert.equal(historySnapshotAction(all, partial, 1, 1), "ignore");
  assert.equal(historySnapshotAction(all, { ...partial, activeSessionId: "s1" }, 2, 1), "apply");
  assert.equal(historySnapshotAction(all, { ...partial, activeSessionId: "s2" }, 2, 1), "ignore");
  for (const scope of ["all", "session"]) {
    assert.equal(historySnapshotAction(resetBatch(scope, null), { scope }, 3, 2), "apply");
    const next = resetBatch(scope, "s2");
    assert.equal(historySnapshotAction(next, { scope, activeSessionId: "s2" }, 4, 3), "apply");
  }
});

test("工具栏按两个独立计数启用，旧快照不推断批次权限，其他会话给出切换入口", () => {
  const onlyWorktrees = cleanupControls({ ...history, clearable: 0, cleanupCandidates: 41 }, idle, flags);
  assert.ok(onlyWorktrees.canStart);
  assert.equal(onlyWorktrees.canClear, false);
  assert.equal(onlyWorktrees.label, "清理 Worktree (41)");
  const old = cleanupControls({ clearable: 1, blockedByWorktree: 2, running: 1 }, idle, flags);
  assert.ok(old.canClear);
  assert.equal(old.canStart, false);
  assert.match(old.hint, /1 条运行中/);
  assert.doesNotMatch(old.hint, /全局侧栏/);
  const other = cleanupControls({ ...history, cleanupCandidates: 0, otherSessionWorktrees: 7 }, idle, flags);
  assert.equal(other.canStart, false);
  assert.match(other.hint, /其他会话有 7 个 Worktree.*全局侧栏切换会话/);
  assert.equal(other.showHint, true);
  const loading = cleanupControls(history, idle, { ...flags, loading: true });
  assert.equal(loading.label, "清理 Worktree (0)");
  assert.equal(loading.showHint, false);
});

test("任务详情可超出前 40 条，历史淘汰时回退或清空选择，保留独立汇总", () => {
  const visible = Array.from({ length: 40 }, (_, i) => ({ jobId: String(i) }));
  assert.equal(cleanupSelection("old", "old", visible), "old");
  assert.equal(cleanupSelection("old", "0", visible), "0");
  assert.equal(cleanupSelection("old", undefined, []), null);
  assert.equal(cleanupSelection("5", "0", visible), "5");
  assert.equal(cleanupSelection(null, "0", visible), "0");
  const mixed = receiveBatch(running, running, {
    ...done, cleaned: 4, detached: 1, failed: 1, blocked: 2, historyEvicted: 2,
    needsForce: [{ jobId: "a" }, { jobId: "b" }], skipped: [{}, {}, {}],
  });
  assert.match(batchSummary(mixed), /已安全清理 4 个 \/ 解除失效关联 1 个 \/ 待逐条确认 2 个 \/ 已跳过 3 个/);
  assert.match(batchSummary(mixed), /其中 1 个失败.*2 条.*过期/);
  assert.doesNotMatch(batchSummary(finished), /失败|过期/);
  const empty = receiveBatch(starting, starting, { ...done, total: 0, processed: 0, cleaned: 0, detached: 0 });
  assert.equal(empty.command, undefined);
  assert.match(batchSummary(empty), /已安全清理 0 个.*已跳过 0 个/);
});
