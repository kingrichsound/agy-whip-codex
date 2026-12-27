export interface DiffState {
  key: string;
  live: boolean;
  baseline?: string;
}

export function nextDiffState(previous: DiffState | null, detail: {
  jobId: string; whipCount: number; status: string; workspace?: { kind: string };
  isLiveWorktreeDiff?: boolean; persistedDiffVersion?: string;
  diffText?: string; diffStat?: string; changedFiles?: unknown[];
}, { manualRefresh = false } = {}): DiffState {
  const key = `${detail.jobId}:${detail.whipCount}:${detail.status}`;
  const current = previous?.key === key ? previous : null;
  if (detail.isLiveWorktreeDiff) {
    return { key, live: true, baseline: detail.persistedDiffVersion ?? current?.baseline };
  }

  const baseline = detail.persistedDiffVersion ??
    JSON.stringify([detail.diffText, detail.diffStat, detail.changedFiles ?? []]);
  const live = !manualRefresh && !!current?.live && detail.workspace?.kind !== "cleaned" &&
    (current.baseline === undefined || current.baseline === baseline);
  return { key, live, baseline };
}
