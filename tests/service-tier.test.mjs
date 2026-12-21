import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseListedModels, parseTomlConfigServiceTier } from "../src/codex-runtime.mjs";
import {
  dedupeModelServiceTiers, formatServiceTierLabel, normalizeServiceTier, resolveModelServiceTier,
  sanitizeJob, sanitizeSettings, SERVICE_TIER_INPUT_SCHEMA,
} from "../src/job-store.mjs";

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

test("standard normalizes to default before display or configuration inheritance", () => {
  assert.equal(normalizeServiceTier("standard"), "default");
  assert.equal(normalizeServiceTier(" Standard "), "default");
  assert.equal(formatServiceTierLabel("standard"), "标准");
  assert.equal(parseTomlConfigServiceTier('service_tier = "standard"\n'), "default");
});

test("saved settings and historical jobs normalize standard on load", () => {
  assert.equal(sanitizeSettings({ serviceTier: "standard" }).serviceTier, "default");
  const job = sanitizeJob({
    jobId: "history", serviceTier: "standard", turnServiceTier: "standard", resolvedServiceTier: "standard",
  });
  assert.equal(job.serviceTier, "default");
  assert.equal(job.turnServiceTier, "default");
  assert.equal(job.resolvedServiceTier, "default");
});

test("model catalogs exclude standard from additional tiers", () => {
  const serviceTiers = [{ id: "standard", name: "Standard" }, { id: "priority", name: "Fast" }];
  assert.deepEqual(dedupeModelServiceTiers(serviceTiers).map(tier => tier.id), ["priority"]);
  const [model] = parseListedModels([{ id: "example", serviceTiers, defaultServiceTier: "standard" }]);
  assert.equal(model.defaultServiceTier, "default");
  assert.deepEqual(model.serviceTiers.map(tier => tier.id), ["priority"]);
});

test("the UI normalizer maps standard to default", () => {
  const source = readFileSync(new URL("../src/ui/app.ts", import.meta.url), "utf8");
  const normalizer = source.match(/function normalizeServiceTier\([\s\S]*?\n}/)?.[0];
  assert.match(normalizer, /if\s*\(cleaned === "standard"\)\s*return "default"/);
});
