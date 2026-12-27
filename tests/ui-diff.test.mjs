import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { transform } from "esbuild";

// Compile in memory so the test also runs on Node 20.
const source = await readFile(new URL("../src/ui/diff-state.ts", import.meta.url), "utf8");
const { code } = await transform(source, { loader: "ts", format: "esm" });
const { nextDiffState } = await import("data:text/javascript," + encodeURIComponent(code));
const snapshot = {
  jobId: "a", whipCount: 1, status: "running", diffText: "saved", diffStat: "one",
  changedFiles: [{ path: "a", status: "M" }],
};
const live = { ...snapshot, isLiveWorktreeDiff: true, diffText: "live" };

test("manual refresh survives unchanged polls only until the persisted diff changes", () => {
  const saved = nextDiffState(null, snapshot);
  const refreshed = nextDiffState(nextDiffState(saved, live), live);
  const polled = nextDiffState(refreshed, structuredClone(snapshot));
  assert.equal(polled.live, true);
  for (const change of [{ diffText: "updated" }, { diffStat: "two" }, { changedFiles: [] },
    { status: "completed" }, { whipCount: 2 }, { jobId: "b" }, { workspace: { kind: "cleaned" } }]) {
    assert.equal(nextDiffState(polled, { ...snapshot, ...change }).live, false, JSON.stringify(change));
  }
});

test("a manual refresh that falls back to the unchanged persisted diff clears the live view", () => {
  const saved = { ...snapshot, persistedDiffVersion: "v1", isLiveWorktreeDiff: false };
  const refreshed = nextDiffState(null, { ...live, persistedDiffVersion: "v1" }, { manualRefresh: true });
  assert.equal(refreshed.live, true);
  const polled = nextDiffState(refreshed, saved);
  assert.equal(polled.live, true);
  const fallback = nextDiffState(polled, saved, { manualRefresh: true });
  assert.equal(fallback.live, false);
  assert.equal(nextDiffState(fallback, saved).live, false);
});

test("a live refresh in a new whip yields to the first changed persisted diff", () => {
  const previous = nextDiffState(null, { ...snapshot, persistedDiffVersion: "v1" });
  const refreshed = nextDiffState(previous, { ...live, whipCount: 2, persistedDiffVersion: "v1" });
  const poll = { ...snapshot, whipCount: 2, diffText: "updated", persistedDiffVersion: "v2" };
  assert.equal(nextDiffState(refreshed, poll).live, false);
});

test("a live refresh sees persisted updates before polling and survives unchanged polls", () => {
  const previous = nextDiffState(null, { ...snapshot, persistedDiffVersion: "v1" });
  const refreshed = nextDiffState(previous, { ...live, persistedDiffVersion: "v2" });
  const poll = { ...snapshot, diffText: "updated", persistedDiffVersion: "v2" };
  const polled = nextDiffState(refreshed, poll);
  assert.equal(polled.live, true);
  assert.equal(nextDiffState(polled, { ...poll, persistedDiffVersion: "v3" }).live, false);
});

test("without a version the first poll after an initial live diff only establishes the baseline", () => {
  const refreshed = nextDiffState(null, live);
  const first = nextDiffState(refreshed, snapshot);
  assert.equal(first.live, true);
  assert.equal(nextDiffState(first, snapshot).live, true);
  assert.equal(nextDiffState(first, { ...snapshot, diffText: "updated" }).live, false);
  assert.equal(nextDiffState(refreshed, { ...snapshot, status: "completed" }).live, false);
});
