const RECONCILE_INTERVAL_MS = 4_000;
const QUOTA_AUTO_MIN_INTERVAL_MS = 60_000;
const QUOTA_AUTO_MAX_BACKOFF_MS = 30 * 60_000;

export function createJobPoller(store, { inspect = false } = {}) {
  let nextReconcileAt = 0;

  function reconcileIfNeeded({ background = false } = {}) {
    const now = Date.now();
    if (background && now < nextReconcileAt) return;
    const snapshot = store.inspectJobsSnapshot();
    if (now < nextReconcileAt) return snapshot;
    nextReconcileAt = now + RECONCILE_INTERVAL_MS;
    // Runner heartbeats live in sidecars and can expire without any change to jobs.json.
    if (!snapshot.jobs.some((job) => job.status === "running")) return snapshot;
    try {
      const { recoveredCount } = store.reconcileStaleJobs();
      return recoveredCount ? store.inspectJobsSnapshot() : snapshot;
    } catch (error) {
      // The locked read may detect corruption after a successful snapshot.
      if (error.code === "STORE_CORRUPT") return { jobs: [], error };
      process.emitWarning(`Could not reconcile Codex jobs (${error.code || error.name}).`);
      return snapshot;
    }
  }

  return inspect ? reconcileIfNeeded : (options) => reconcileIfNeeded(options)?.jobs;
}

export function quotaRefreshAllowed(refresh, nowMs, { automatic = false } = {}) {
  const { nextAttemptAtMs, lastAttemptAtMs, failureCount } = refresh;
  if (nowMs < nextAttemptAtMs) return false;
  // Only the short, shared cooldown applies to manual retries.
  if (!automatic || lastAttemptAtMs === null) return true;
  const backoff = QUOTA_AUTO_MIN_INTERVAL_MS * 2 ** Math.max(0, failureCount - 1);
  return nowMs - lastAttemptAtMs >= Math.min(backoff, QUOTA_AUTO_MAX_BACKOFF_MS);
}
