import assert from "node:assert/strict";
import test from "node:test";

import { globMatch } from "pi-provider-kit";

import {
  SHIPPED_OVERRIDES,
  ZERO_COST,
  mergeCompat,
  mergeCost,
  mergeThinkingLevelMap,
  resolveOverride,
  rulesFor,
  unmatchedRules,
  unmatchedUserRules,
} from "../src/rules.ts";
import { DEFAULT_SERVERS } from "../src/config.ts";
import type { OverrideRule } from "../src/types.ts";
import { testServer } from "./support.ts";

test("glob matching is a case-sensitive full-string match", () => {
  assert.equal(globMatch("Qwen4_35B-A3B-UD-Q4_K_XL-256K", "Qwen4_35B-A3B-UD-Q4_K_XL-256K"), true);
  assert.equal(globMatch("Qwen4_*", "Qwen4_35B-A3B"), true);
  assert.equal(globMatch("Qwen4_*", "XQwen4_35B"), false);
  assert.equal(globMatch("*4_35B", "Qwen4_35B"), true);
  assert.equal(globMatch("qwen4_*", "Qwen4_35B"), false);
  assert.equal(globMatch("Spark_?-4B", "Spark_X-4B"), true);
  assert.equal(globMatch("Spark_?-4B", "Spark_XY-4B"), false);
  assert.equal(globMatch("a.b", "a.b"), true);
  assert.equal(globMatch("a.b", "axb"), false);
  assert.equal(globMatch("a*b", "a.b"), true);
  assert.equal(globMatch("a**b", "ab"), true);
});

test("the first rule to set a field wins, field by field", () => {
  const rules: OverrideRule[] = [
    { match: "model-*", fields: { name: "first", contextWindow: 1000 } },
    { match: "*", fields: { name: "second", reasoning: true, maxTokens: 64 } },
    { match: "model-1", fields: { contextWindow: 2000, reasoning: false, maxTokens: 128 } },
  ];
  const fields = resolveOverride(rules, "model-1");
  assert.equal(fields.name, "first");
  assert.equal(fields.contextWindow, 1000);
  assert.equal(fields.reasoning, true);
  assert.equal(fields.maxTokens, 64);
  assert.equal(resolveOverride(rules, "other").name, "second");
  assert.equal(resolveOverride(rules, "other").contextWindow, undefined);
});

test("config rules win per field and the shipped table still fills the rest", () => {
  const server = testServer({
    id: "llamacpp-n5",
    overrides: [{ match: "Qwen4_*", fields: { contextWindow: 4096 } }],
  });
  const fields = resolveOverride(rulesFor(server), "Qwen4_35B-A3B-UD-Q4_K_XL-256K");
  // The config rule wins its field ...
  assert.equal(fields.contextWindow, 4096);
  // ... and every other field still comes from the shipped table.
  assert.equal(fields.name, "Qwen4 35B A3B UD-Q4_K_XL 256K");
  assert.deepEqual(fields.cost, { input: 0.024, output: 0.144, cacheRead: 0.0012, cacheWrite: 0.024 });
  assert.equal(fields.reasoning, true);
  assert.deepEqual(fields.thinkingLevelMap, {
    off: "off",
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: "xhigh",
    max: null,
  });
});

test("object-valued fields merge key by key across matching rules", () => {
  const rules: OverrideRule[] = [
    { match: "*", fields: { cost: { input: 1 } } },
    { match: "*", fields: { cost: { output: 9, cacheRead: 9 } } },
  ];
  const fields = resolveOverride(rules, "x");
  assert.deepEqual(fields.cost, { input: 1, output: 9, cacheRead: 9 });
  const merged = mergeCost({ input: 0, output: 3, cacheRead: 0, cacheWrite: 0 }, fields.cost);
  assert.equal(merged.input, 1);
  assert.equal(merged.output, 9);
  assert.equal(merged.cacheRead, 9);
});

test("a user cost rule corrects one rate and keeps the shipped rates", () => {
  const server = testServer({
    id: "llamacpp-n5",
    overrides: [{ match: "Qwen4_*", fields: { cost: { input: 3 } } }],
  });
  const fields = resolveOverride(rulesFor(server), "Qwen4_35B-A3B-UD-Q4_K_XL-256K");
  assert.deepEqual(fields.cost, { input: 3, output: 0.144, cacheRead: 0.0012, cacheWrite: 0.024 });
});

test("cost tiers replace wholesale but a later rule cannot zero the earlier rates", () => {
  const tiers = [{ input: 1, output: 2, cacheRead: 0, cacheWrite: 0, inputTokensAbove: 1000 }];
  const rules: OverrideRule[] = [
    { match: "*", fields: { cost: { input: 1, tiers } } },
    { match: "*", fields: { cost: { input: 5, tiers: [{ ...tiers[0], inputTokensAbove: 2000 }] } } },
  ];
  const fields = resolveOverride(rules, "x");
  assert.deepEqual(fields.cost, { input: 1, tiers });
});

test("a user compat rule keeps the shipped thinking settings", () => {
  const server = testServer({
    id: "llamacpp-n5",
    overrides: [{ match: "Qwen4_*", fields: { compat: { thinkingFormat: "qwen" } } }],
  });
  const fields = resolveOverride(rulesFor(server), "Qwen4_35B-A3B-UD-Q4_K_XL-256K");
  assert.equal(fields.compat?.thinkingFormat, "qwen");
  // The shipped rule still supplies the kwargs the template reads.
  assert.deepEqual(fields.compat?.chatTemplateKwargs, {
    enable_thinking: { $var: "thinking.enabled" },
    preserve_thinking: true,
    reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
  });
});

test("a user thinkingLevelMap rule keeps the shipped levels", () => {
  const server = testServer({
    id: "llamacpp-n5",
    overrides: [{ match: "Qwen4_*", fields: { thinkingLevelMap: { off: "none" } } }],
  });
  const fields = resolveOverride(rulesFor(server), "Qwen4_35B-A3B-UD-Q4_K_XL-256K");
  assert.deepEqual(fields.thinkingLevelMap, {
    off: "none",
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: "xhigh",
    max: null,
  });
});

test("cost merges per field but tiers replace wholesale", () => {
  const base = { ...ZERO_COST, tiers: [{ input: 1, output: 2, cacheRead: 0, cacheWrite: 0, inputTokensAbove: 100 }] };
  const replaced = mergeCost(base, {
    tiers: [{ input: 5, output: 6, cacheRead: 0, cacheWrite: 0, inputTokensAbove: 200 }],
  });
  assert.deepEqual(replaced.tiers, [{ input: 5, output: 6, cacheRead: 0, cacheWrite: 0, inputTokensAbove: 200 }]);
  assert.equal(replaced.input, 0);
  assert.deepEqual(mergeCost(ZERO_COST, undefined), ZERO_COST);
  // The base object is never mutated.
  assert.notEqual(mergeCost(ZERO_COST, undefined), ZERO_COST);
});

test("compat merges per field and keeps chat-template variables verbatim", () => {
  const merged = mergeCompat(
    { supportsStore: true, thinkingFormat: "openai", chatTemplateKwargs: { keep: 1, shared: "base" } },
    {
      supportsStore: false,
      chatTemplateKwargs: { shared: "override", enable_thinking: { $var: "thinking.enabled" } },
    },
  );
  assert.equal(merged?.supportsStore, false);
  assert.equal(merged?.thinkingFormat, "openai");
  assert.deepEqual(merged?.chatTemplateKwargs, {
    keep: 1,
    shared: "override",
    enable_thinking: { $var: "thinking.enabled" },
  });
  assert.equal(mergeCompat(undefined, undefined), undefined);
  assert.deepEqual(mergeCompat({ thinkingFormat: "qwen" }, undefined), { thinkingFormat: "qwen" });
});

test("thinkingLevelMap merges per level", () => {
  assert.deepEqual(mergeThinkingLevelMap({ off: "off", low: "low" }, { low: null, high: "high" }), {
    off: "off",
    low: null,
    high: "high",
  });
  assert.equal(mergeThinkingLevelMap(undefined, undefined), undefined);
  assert.deepEqual(mergeThinkingLevelMap(undefined, { off: "off" }), { off: "off" });
});

test("unmatched rules are reported against the discovered ids", () => {
  const rules: OverrideRule[] = [
    { match: "Qwen4_*", fields: {} },
    { match: "Gone_*", fields: {} },
    { match: "halogen-qwen4-*", fields: {} },
  ];
  assert.deepEqual(
    unmatchedRules(rules, ["Qwen4_35B-A3B", "halogen-qwen4-35b-a3b"]).map((rule) => rule.match),
    ["Gone_*"],
  );
  assert.deepEqual(unmatchedRules(rules, []).map((rule) => rule.match), ["Qwen4_*", "Gone_*", "halogen-qwen4-*"]);
});

test("the shipped tables cover the migrated fleets", () => {
  const llamacpp = SHIPPED_OVERRIDES["llamacpp-n5"];
  const halogen = SHIPPED_OVERRIDES["halogen-flash-server"];
  assert.equal(llamacpp.length, 11);
  assert.deepEqual(llamacpp.slice(-2).map((rule) => rule.match), ["Qwen3.8_*", "Qwen4_*"]);
  assert.deepEqual(
    halogen.map((rule) => rule.match),
    ["halogen-qwen3.8-flash-next", "halogen-qwen3.8-27b", "halogen-qwen4-35b-a3b"],
  );
  // Every fleet entry is priced; the three halogen profiles have different prices.
  for (const rule of [...llamacpp.slice(0, 9), ...halogen]) {
    assert.ok(rule.fields.cost, `${rule.match} must be priced`);
  }
  const halogenCosts = halogen.map((rule) => rule.fields.cost?.input);
  assert.equal(new Set(halogenCosts).size, 3);
});

test("unmatched diagnostics ignore shipped rules for inactive profiles", () => {
  const halogen = DEFAULT_SERVERS.find((server) => server.id === "halogen-flash-server");
  assert.ok(halogen);
  const ids = ["halogen-qwen4-35b-a3b"];
  assert.deepEqual(unmatchedUserRules(halogen, ids), []);
  assert.ok(unmatchedRules(rulesFor(halogen), ids).length > 0);

  const withUserRule = { overrides: [{ match: "Gone_*", fields: { reasoning: true } }] };
  assert.deepEqual(unmatchedUserRules(withUserRule, ids), ["Gone_*"]);
});

test("a partial user chatTemplateKwargs rule keeps the shipped keys", () => {
  const server = testServer({
    id: "llamacpp-n5",
    overrides: [
      { match: "Qwen4_*", fields: { compat: { chatTemplateKwargs: { preserve_thinking: false } } } },
    ],
  });
  const fields = resolveOverride(rulesFor(server), "Qwen4_35B-A3B-UD-Q4_K_XL-256K");
  assert.deepEqual(fields.compat?.chatTemplateKwargs, {
    enable_thinking: { $var: "thinking.enabled" },
    preserve_thinking: false,
    reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
  });
});
