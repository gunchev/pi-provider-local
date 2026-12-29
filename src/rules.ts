import type { ModelCost, OpenAICompletionsCompat, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { globMatch } from "pi-provider-kit";

import type { CostOverride, ModelOverrideFields, OverrideRule, ServerConfig } from "./types.ts";

/**
 * The llama.cpp compat baseline from pi's built-in llama.cpp provider. Emitting it
 * keeps local routers off pi's per-host auto-detection, which would claim
 * `max_completion_tokens` and store support they do not have.
 */
export const LLAMACPP_COMPAT: OpenAICompletionsCompat = {
  supportsStore: false,
  supportsReasoningEffort: false,
  supportsUsageInStreaming: true,
  supportsStrictMode: false,
  maxTokensField: "max_tokens",
};

/**
 * pi-ai's `detectCompat()` values for a host it does not recognize, snapshotted
 * here so the emitted halogen models carry explicit values (PRD R10a). Only
 * `thinkingFormat` changes: halogen's thinking control is API-side.
 */
export const UNKNOWN_HOST_COMPAT: OpenAICompletionsCompat = {
  supportsStore: true,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  supportsUsageInStreaming: true,
  supportsFinishReason: true,
  maxTokensField: "max_completion_tokens",
  requiresToolResultName: false,
  requiresAssistantAfterToolResult: false,
  requiresNonNullAssistantContent: false,
  requiresToolsWithToolHistory: false,
  requiresThinkingAsText: false,
  requiresReasoningContentOnAssistantMessages: false,
  thinkingFormat: "openai",
  openRouterRouting: {},
  vercelGatewayRouting: {},
  chatTemplateKwargs: {},
  chatTemplateArgs: {},
  zaiToolStream: false,
  supportsThinkingTokenBudget: false,
  supportsStrictMode: false,
  supportsOpenAIGrammarTools: false,
  supportsMidConvoSystemMessages: false,
  supportsMidConvoToolAdditions: false,
  sendSessionAffinityHeaders: false,
  sessionAffinityFormat: "openai",
  supportsLongCacheRetention: true,
};

export const HALOGEN_COMPAT: OpenAICompletionsCompat = { ...UNKNOWN_HOST_COMPAT, thinkingFormat: "qwen" };

/** The built-in llama.cpp provider's map for a template-derived reasoning model (PRD R9). */
export const TEMPLATE_THINKING_MAP: ThinkingLevelMap = {
  off: "off",
  minimal: null,
  low: null,
  medium: "medium",
  high: null,
  xhigh: null,
};

export const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * Prices of the cheapest cloud offers in USD per MTok, looked up 2026-12-29 by the rule in PRD R20. Each constant names
 * its offer; opper's are in https://api.opper.ai/v3/compat/models (its /v1/models is a short selection).
 */
const price = (input: number, output: number, cacheRead: number): CostOverride =>
  ({ input, output, cacheRead, cacheWrite: input });

/** opper, deepinfra/Qwen/Qwen3.8-Flash: the hosted version of the open-weight Qwen3.8-Flash-Next. */
const QWEN38_FLASH_COST = price(0.113, 0.382, 0.0141);
/** opper, multiverse:eu/qwen3.8-27b. */
const QWEN38_27B_COST = price(0.09, 0.44, 0.0171);
/** OpenRouter, qwen/qwen4-35b-a3b from Darkbloom. */
const QWEN4_35B_COST = price(0.024, 0.144, 0.0012);
/** opper, deepinfra/meta-models/Muse-Glimmer-30B. */
const MUSE_GLIMMER_COST = price(0.3, 1.2, 0.04);
/** OpenRouter, thinkingmachines/inkling-2-mini from Darkbloom. */
const INKLING_2_MINI_COST = price(0.02475, 0.099, 0.01176);
/**
 * No offer of its own: Qwen3.6 35B A3B, which has the same architecture and size. Last known price of opper,
 * flexai:global/Qwen3.6-35B-A3B-FP8, withdrawn on the day of the lookup.
 */
const ORNITH_COST = price(0.1, 0.88, 0.015);
/**
 * Small models without an offer of their own: Gemma 4 26B A4B, the smallest listed model with a cheap one. OpenRouter,
 * google/gemma-4-26b-a4b-it:tee from Cohere.
 */
const SMALL_MODEL_COST = price(0.032, 0.117, 0.00864);

/** Qwen3.8's chat template takes off/low/medium/xhigh and hides the duplicates (PRD R20). */
const QWEN38_THINKING: ThinkingLevelMap = {
  off: "off",
  minimal: null,
  low: "low",
  medium: "medium",
  high: null,
  xhigh: "xhigh",
  max: null,
};

/** Qwen4's template takes only off/low/high/xhigh and defaults to high. */
const QWEN4_THINKING: ThinkingLevelMap = {
  off: "off",
  minimal: null,
  low: "low",
  medium: null,
  high: "high",
  xhigh: "xhigh",
  max: null,
};

/** `thinkingFormat: "chat-template"` plus the kwargs the Qwen3.8/Qwen4 templates read. */
const CHAT_TEMPLATE_THINKING: OpenAICompletionsCompat = {
  thinkingFormat: "chat-template",
  chatTemplateKwargs: {
    enable_thinking: { $var: "thinking.enabled" },
    preserve_thinking: true,
    reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
  },
};

/**
 * The llamacpp-n5 fleet rules, migrated from `models.json` (PRD R20). One rule
 * per id carries the picker name, the price and the limits; the two globs after
 * them add the thinking blocks, so a future Qwen3.8/Qwen4 preset inherits them.
 */
const LLAMACPP_N5_OVERRIDES: readonly OverrideRule[] = [
  {
    match: "Qwen3.8_27B-GSQ_RCO-IQ3_S-MTP-256K",
    fields: {
      name: "Qwen 3.8 27B GSQ-RCO IQ3_S",
      input: ["text", "image"],
      cost: QWEN38_27B_COST,
      contextWindow: 262144,
      maxTokens: 32768,
      reasoning: true,
    },
  },
  {
    match: "Muse_Glimmer_30B-Q4_K_M-128K",
    fields: {
      name: "Muse Glimmer 30B Q4_K_M",
      input: ["text"],
      cost: MUSE_GLIMMER_COST,
      contextWindow: 131072,
      maxTokens: 32768,
      reasoning: true,
    },
  },
  {
    match: "Spark_X2.5_4B-Q4_K_M-1M",
    fields: {
      name: "Spark X2.5 4B Q4_K_M 1M",
      input: ["text"],
      cost: SMALL_MODEL_COST,
      contextWindow: 1048576,
      maxTokens: 32768,
      reasoning: true,
    },
  },
  {
    match: "Spark_X2.5_4B-Q8_0-256K_1",
    fields: {
      name: "Spark X2.5 4B Q8_0 slot 1",
      input: ["text"],
      cost: SMALL_MODEL_COST,
      contextWindow: 262144,
      maxTokens: 32768,
      reasoning: true,
    },
  },
  {
    match: "Spark_X2.5_4B-Q8_0-256K_2",
    fields: {
      name: "Spark X2.5 4B Q8_0 slot 2",
      input: ["text"],
      cost: SMALL_MODEL_COST,
      contextWindow: 262144,
      maxTokens: 32768,
      reasoning: true,
    },
  },
  {
    match: "Ornith_1.5_35B-A3B-APEX-Q5_K-256K",
    fields: {
      name: "Ornith 1.5 35B-A3B APEX Q5_K",
      input: ["text"],
      cost: ORNITH_COST,
      contextWindow: 262144,
      maxTokens: 32768,
      reasoning: true,
    },
  },
  {
    match: "Inkling_2_Mini-UD-Q4_K_XL-256K",
    fields: {
      name: "Inkling 2 Mini UD-Q4_K_XL",
      input: ["text"],
      cost: INKLING_2_MINI_COST,
      contextWindow: 262144,
      maxTokens: 32768,
      reasoning: true,
    },
  },
  {
    match: "MiniCPM5_15B-A2.5B-Q4_K_M-256K",
    fields: {
      name: "MiniCPM5 15B A2.5B Q4_K_M 256K",
      input: ["text"],
      cost: SMALL_MODEL_COST,
      contextWindow: 262144,
      maxTokens: 32768,
      reasoning: true,
      compat: {
        thinkingFormat: "chat-template",
        chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } },
      },
    },
  },
  {
    match: "Qwen4_35B-A3B-UD-Q4_K_XL-256K",
    fields: {
      name: "Qwen4 35B A3B UD-Q4_K_XL 256K",
      input: ["text", "image"],
      cost: QWEN4_35B_COST,
      contextWindow: 262144,
      maxTokens: 32768,
      reasoning: true,
    },
  },
  {
    match: "Qwen3.8_*",
    fields: { reasoning: true, thinkingLevelMap: QWEN38_THINKING, compat: CHAT_TEMPLATE_THINKING },
  },
  { match: "Qwen4_*", fields: { reasoning: true, thinkingLevelMap: QWEN4_THINKING, compat: CHAT_TEMPLATE_THINKING } },
];

/**
 * halogen-flash-server serves one profile per instance; every profile is priced
 * and shaped separately because the three models differ (PRD R20).
 */
const HALOGEN_OVERRIDES: readonly OverrideRule[] = [
  {
    match: "halogen-qwen3.8-flash-next",
    fields: {
      name: "Qwen 3.8 Flash Next",
      input: ["text", "image"],
      cost: QWEN38_FLASH_COST,
      contextWindow: 262144,
      maxTokens: 65536,
      reasoning: true,
      thinkingLevelMap: { max: "max" },
      compat: { thinkingFormat: "qwen" },
    },
  },
  {
    match: "halogen-qwen3.8-27b",
    fields: {
      name: "Qwen 3.8 27B",
      input: ["text", "image"],
      cost: QWEN38_27B_COST,
      contextWindow: 262144,
      maxTokens: 65536,
      reasoning: true,
      compat: { thinkingFormat: "qwen" },
    },
  },
  {
    match: "halogen-qwen4-35b-a3b",
    fields: {
      name: "Qwen4 35B A3B",
      input: ["text", "image"],
      cost: QWEN4_35B_COST,
      contextWindow: 262144,
      maxTokens: 65536,
      reasoning: true,
      thinkingLevelMap: { minimal: null, medium: null, xhigh: "xhigh", max: null },
      compat: { thinkingFormat: "qwen" },
    },
  },
];

/**
 * Shipped rules per provider id (PRD R20). They are kept out of `ServerConfig`
 * so a config `overrides` array replaces only the config tier: resolution still
 * falls back to these (PRD R18).
 */
export const SHIPPED_OVERRIDES: Readonly<Record<string, readonly OverrideRule[]>> = {
  "llamacpp-n5": LLAMACPP_N5_OVERRIDES,
  "halogen-flash-server": HALOGEN_OVERRIDES,
};

/** Config rules first, shipped rules second, for first-match-per-field resolution (PRD R18). */
export function rulesFor(server: Pick<ServerConfig, "id" | "overrides">): OverrideRule[] {
  return [...server.overrides, ...(SHIPPED_OVERRIDES[server.id] ?? [])];
}

/**
 * `/local` diagnostic: only user rules. Shipped rules for inactive profiles
 * always miss (halogen lists just the active profile, R7a) and would read as
 * config drift on every run.
 */
export function unmatchedUserRules(server: Pick<ServerConfig, "overrides">, ids: readonly string[]): string[] {
  return unmatchedRules(server.overrides, ids).map((rule) => rule.match);
}

/**
 * Resolves the override fields for one model id (PRD R18).
 *
 * Scalar fields take the first rule that sets them, so a config rule wins over
 * the shipped table as long as it comes first. Object-valued fields (`cost`,
 * `compat`, `thinkingLevelMap`) merge key by key across every matching rule,
 * first rule wins each key: a user `{ cost: { input: 3 } }` rule corrects the
 * input rate and keeps the shipped output/cache rates instead of zeroing them.
 */
export function resolveOverride(rules: readonly OverrideRule[], id: string): ModelOverrideFields {
  const fields: ModelOverrideFields = {};
  for (const rule of rules) {
    if (!globMatch(rule.match, id)) continue;
    takeScalars(fields, rule.fields, "name", "contextWindow", "maxTokens", "input", "reasoning");
    mergeRuleCost(fields, rule.fields.cost);
    mergeRuleThinkingLevelMap(fields, rule.fields.thinkingLevelMap);
    mergeRuleCompat(fields, rule.fields.compat);
  }
  return fields;
}

function takeScalars<K extends keyof ModelOverrideFields>(
  fields: ModelOverrideFields,
  rule: ModelOverrideFields,
  ...scalars: K[]
): void {
  for (const key of scalars) {
    if (fields[key] === undefined && rule[key] !== undefined) fields[key] = rule[key];
  }
}

/** `cost.tiers` replaces wholesale; every other rate settles per key (PRD R18). */
function mergeRuleCost(fields: ModelOverrideFields, rule: CostOverride | undefined): void {
  if (!rule) return;
  const cost = (fields.cost ??= {});
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "imageOutput"] as const) {
    if (cost[key] === undefined && rule[key] !== undefined) cost[key] = rule[key];
  }
  if (cost.tiers === undefined && rule.tiers !== undefined) cost.tiers = rule.tiers;
}

function mergeRuleThinkingLevelMap(fields: ModelOverrideFields, rule: ThinkingLevelMap | undefined): void {
  if (!rule) return;
  fields.thinkingLevelMap ??= {};
  const map = fields.thinkingLevelMap as unknown as Record<string, unknown>;
  for (const [level, value] of Object.entries(rule)) {
    if (value !== undefined && map[level] === undefined) map[level] = value;
  }
}

function mergeRuleCompat(fields: ModelOverrideFields, rule: OpenAICompletionsCompat | undefined): void {
  if (!rule) return;
  fields.compat ??= {};
  const compat = fields.compat as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(rule)) {
    if (value === undefined) continue;
    if ((NESTED_COMPAT_KEYS as readonly string[]).includes(key)) {
      // First rule wins each sub-key, like pi's per-field compat merge (PRD R18).
      const existing = compat[key];
      const existingIsObject = typeof existing === "object" && existing !== null;
      const valueIsObject = typeof value === "object" && value !== null;
      if (existingIsObject || valueIsObject) {
        compat[key] = {
          ...(valueIsObject ? (value as Record<string, unknown>) : {}),
          ...(existingIsObject ? (existing as Record<string, unknown>) : {}),
        };
        continue;
      }
    }
    if (compat[key] === undefined) compat[key] = value;
  }
}

/** Rules whose glob matched none of the ids. */
export function unmatchedRules(rules: readonly OverrideRule[], ids: readonly string[]): OverrideRule[] {
  return rules.filter((rule) => !ids.some((id) => globMatch(rule.match, id)));
}

/** pi merges cost per field but keeps `tiers` wholesale (PRD R18). */
export function mergeCost(base: ModelCost, override: CostOverride | undefined): ModelCost {
  if (!override) return { ...base };
  return {
    input: override.input ?? base.input,
    output: override.output ?? base.output,
    cacheRead: override.cacheRead ?? base.cacheRead,
    cacheWrite: override.cacheWrite ?? base.cacheWrite,
    imageOutput: override.imageOutput ?? base.imageOutput,
    tiers: override.tiers ?? base.tiers,
  };
}

const NESTED_COMPAT_KEYS = [
  "openRouterRouting",
  "vercelGatewayRouting",
  "chatTemplateKwargs",
  "chatTemplateArgs",
] as const;

/** Mirrors pi's compat merge: per field, with the nested maps merged per key. */
export function mergeCompat(
  base: OpenAICompletionsCompat | undefined,
  override: OpenAICompletionsCompat | undefined,
): OpenAICompletionsCompat | undefined {
  if (!override) return base;
  const merged: Record<string, unknown> = { ...base, ...override };
  const baseRecord = base as Record<string, unknown> | undefined;
  const overrideRecord = override as Record<string, unknown>;
  for (const key of NESTED_COMPAT_KEYS) {
    const baseValue = baseRecord?.[key];
    const overrideValue = overrideRecord[key];
    const baseIsObject = typeof baseValue === "object" && baseValue !== null;
    const overrideIsObject = typeof overrideValue === "object" && overrideValue !== null;
    if (baseIsObject || overrideIsObject) {
      merged[key] = { ...(baseValue as object | undefined), ...(overrideValue as object | undefined) };
    }
  }
  return merged as OpenAICompletionsCompat;
}

export function mergeThinkingLevelMap(
  base: ThinkingLevelMap | undefined,
  override: ThinkingLevelMap | undefined,
): ThinkingLevelMap | undefined {
  if (!override) return base;
  return { ...base, ...override };
}
