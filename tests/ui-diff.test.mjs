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

test("the first poll after an initial live diff only establishes the baseline", () => {
  const refreshed = nextDiffState(null, live);
  const first = nextDiffState(refreshed, snapshot);
  assert.equal(first.live, true);
  assert.equal(nextDiffState(first, snapshot).live, true);
  assert.equal(nextDiffState(first, { ...snapshot, diffText: "updated" }).live, false);
  assert.equal(nextDiffState(refreshed, { ...snapshot, status: "completed" }).live, false);
});
