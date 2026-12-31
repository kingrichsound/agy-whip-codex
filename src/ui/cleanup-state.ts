export interface HistoryCounts {
  clearable: number;
  blockedByWorktree: number;
  running: number;
  cleanupCandidates?: number;
  otherSessionWorktrees?: number;
}

interface BatchItem {
  jobId: string;
  title: string;
  classification: string;
  code: string;
  risk?: string;
  message: string;
}

export interface BatchResult {
  batchId: string;
  phase: "running" | "paused" | "done" | "cancelled" | "failed";
  total: number;
  processed: number;
  cleaned: number;
  detached: number;
  blocked: number;
  failed: number;
  historyEvicted: number;
  hasMore: boolean;
  cursor?: string;
  needsForce: BatchItem[];
  skipped: BatchItem[];
  error?: string;
}

type BatchCommand =
  | { action: "start"; request_id: string }
  | { action: "status" | "cancel"; batch_id: string }
  | { action: "continue"; batch_id: string; cursor: string };

export interface BatchState {
  scope: "session" | "all";
  sessionId: string | null;
  command?: BatchCommand;
  batch?: BatchResult;
  cancelling?: boolean;
  rejectedCursor?: string;
  error?: string;
}

export function resetBatch(scope: BatchState["scope"], sessionId: string | null): BatchState {
  return { scope, sessionId };
}

export function startBatch(state: BatchState, requestId: string): BatchState {
  if (state.command) return state;
  return { ...resetBatch(state.scope, state.sessionId), command: { action: "start", request_id: requestId } };
}

export function cancelBatch(state: BatchState): BatchState {
  if (!state.command || !state.batch || state.cancelling) return state;
  return { ...state, cancelling: true, command: { action: "cancel", batch_id: state.batch.batchId } };
}

// 每次发请求都保留当时的不可变状态。取消、切换范围或重开批次后，旧响应不再有权推进。
export function receiveBatch(state: BatchState, sent: BatchState, batch?: BatchResult, error?: string): BatchState {
  if (state !== sent || !sent.command) return state;
  const context = resetBatch(state.scope, state.sessionId);
  // 同一批次可被多个侧栏复用。续跑请求失败时先查进度，不能取消其他侧栏已启动的分片。
  if (!batch && sent.command.action === "continue") {
    return { ...state, rejectedCursor: sent.command.cursor, command: { action: "status", batch_id: sent.command.batch_id } };
  }
  if (!batch?.batchId || (sent.batch && (batch.batchId !== sent.batch.batchId || batch.processed < sent.batch.processed))) {
    return { ...context, batch: sent.batch, error: error || "未能获取清理进度，请刷新后检查" };
  }
  const batch_id = batch.batchId;
  if (batch.phase === "running") {
    return { ...state, batch, command: { action: "status", batch_id } };
  }
  if (batch.phase === "paused") {
    if (state.cancelling || !batch.hasMore || !batch.cursor || batch.cursor === state.rejectedCursor) {
      return { ...context, batch, error: "批次已暂停，请刷新后检查" };
    }
    return { ...context, batch, command: { action: "continue", batch_id, cursor: batch.cursor } };
  }
  return { ...context, batch, error: batch.error };
}

// 收尾前发出的快照不能解锁历史操作。无归属任务的单条响应仍可显示详情，
// 但缺少当前绑定会话时，必须重新获取完整授权范围内的计数。
export function historySnapshotAction(
  context: BatchState, snapshot: { scope?: BatchState["scope"]; activeSessionId?: string },
  seq: number, pendingSince: number | null,
) {
  if (snapshot.scope !== context.scope || (pendingSince !== null && seq <= pendingSince)) return "ignore";
  if ((snapshot.activeSessionId ?? null) === context.sessionId) return "apply";
  return context.scope === "all" && !snapshot.activeSessionId ? "refresh" : "ignore";
}

export function batchMessage({ command, batch, cancelling, error }: BatchState) {
  if (!batch) return command ? "正在获取待清理任务…" : error ? "未收到清理结果" : "";
  const progress = `${batch.processed} / ${batch.total}`;
  if (command) return `${cancelling ? "正在取消，等待当前项完成" : "正在清理 Worktree"} · ${progress}`;
  const label = batch.phase === "cancelled" ? "已取消" : batch.phase === "failed" ? "清理失败"
    : error ? "进度中断" : "清理完成";
  return `${label} · ${progress}`;
}

export function batchSummary({ batch, error }: BatchState) {
  if (!batch) return error || "";
  return [
    `已安全清理 ${batch.cleaned} 个 / 解除失效关联 ${batch.detached} 个 / 待逐条确认 ${batch.needsForce.length} 个 / 已跳过 ${batch.skipped.length} 个`,
    batch.failed ? `其中 ${batch.failed} 个失败` : "",
    batch.historyEvicted ? `${batch.historyEvicted} 条已清理记录因历史上限过期` : "",
    error,
  ].filter(Boolean).join("。");
}

export function cleanupControls(history: HistoryCounts, state: BatchState, flags: {
  loading: boolean; clearing: boolean; whipping: boolean; singleBusy: boolean; confirming: boolean;
}) {
  const { clearable, blockedByWorktree, running, cleanupCandidates = 0, otherSessionWorktrees = 0 } = history;
  const { loading, clearing, whipping, singleBusy, confirming } = flags;
  const busy = loading || clearing || whipping || singleBusy || Boolean(state.command);
  const hints = [];
  if (clearable) hints.push(`可清除 ${clearable} 条`);
  if (blockedByWorktree) hints.push(`${blockedByWorktree} 条需先清理独立 Worktree`);
  if (running) hints.push(`${running} 条运行中，不能清除`);
  const hint = loading ? "正在加载历史记录…" : clearing ? "正在清空历史记录…" : singleBusy ? "正在清理 Worktree…"
    : hints.join("，") || "暂无可清除的历史记录";
  return {
    busy,
    canClear: !busy && clearable > 0,
    canStart: !busy && !confirming && cleanupCandidates > 0,
    label: `清理 Worktree (${loading ? 0 : cleanupCandidates})`,
    hint: otherSessionWorktrees && !loading
      ? `${hint}。其他会话有 ${otherSessionWorktrees} 个 Worktree，请在全局侧栏切换会话后清理。` : hint,
    showHint: !loading && Boolean(!clearable || blockedByWorktree || running || otherSessionWorktrees),
  };
}

// 详情可以来自列表截断位置之后。仅当请求的目标两处都缺失时才回退。
export function cleanupSelection(selected: string | null, detailId: string | undefined, jobs: { jobId: string }[]) {
  if (selected && (selected === detailId || jobs.some(job => job.jobId === selected))) return selected;
  return detailId ?? null;
}
