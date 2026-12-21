interface DiffState {
  key: string;
  live: boolean;
  baseline?: string;
}

export function nextDiffState(previous: DiffState | null, detail: {
  jobId: string; whipCount: number; status: string; workspace?: { kind: string };
  isLiveWorktreeDiff?: boolean; diffText?: string; diffStat?: string; changedFiles?: unknown[];
}): DiffState {
  const key = `${detail.jobId}:${detail.whipCount}:${detail.status}`;
  const current = previous?.key === key ? previous : null;
  if (detail.isLiveWorktreeDiff) return { key, live: true, baseline: current?.baseline };

  // 首次刷新可能早于持久化快照，此时第一次轮询只建立基线。
  const baseline = JSON.stringify([detail.diffText, detail.diffStat, detail.changedFiles ?? []]);
  const live = !!current?.live && detail.workspace?.kind !== "cleaned" &&
    (current.baseline === undefined || current.baseline === baseline);
  return { key, live, baseline };
}
