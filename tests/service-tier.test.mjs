import assert from "node:assert/strict";
import test from "node:test";
import { resolveModelServiceTier, SERVICE_TIER_INPUT_SCHEMA } from "../src/job-store.mjs";

test("standard requests the explicit default tier with or without a model catalog", () => {
  for (const model of [undefined, { serviceTiers: [{ id: "priority" }] }]) {
    for (const input of ["standard", " Standard ", "default"]) {
      assert.equal(resolveModelServiceTier(SERVICE_TIER_INPUT_SCHEMA.parse(input), model), "default");
    }
  }
});

test("inheritance, fast aliases and custom tiers retain their existing behavior", () => {
  const model = { serviceTiers: [{ id: "priority" }] };
  for (const tier of ["auto", "inherit", ""]) assert.equal(resolveModelServiceTier(tier, model), "");
  assert.equal(resolveModelServiceTier("fast", model), "priority");
  assert.equal(resolveModelServiceTier("ultrafast", model), "ultrafast");
  assert.equal(resolveModelServiceTier("custom-tier", model), "custom-tier");
});
