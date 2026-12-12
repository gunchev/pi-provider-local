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

/** Rates copied verbatim from models.json; local models are priced at the hosted tier they match. */
const OPUS_COST: CostOverride = { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 };
const SONNET_COST: CostOverride = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 };
const HAIKU_COST: CostOverride = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };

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
 * per id carries the picker name and today's tier/limits; the two globs after
 * them add the thinking blocks, so a future Qwen3.8/Qwen4 preset inherits them.
 */
const LLAMACPP_N5_OVERRIDES: readonly OverrideRule[] = [
  {
    match: "Qwen3.8_27B-GSQ_RCO-IQ3_S-MTP-256K",
    fields: {
      name: "Qwen 3.8 27B GSQ-RCO IQ3_S",
      input: ["text", "image"],
      cost: SONNET_COST,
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
      cost: SONNET_COST,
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
      cost: HAIKU_COST,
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
      cost: HAIKU_COST,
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
      cost: HAIKU_COST,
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
      cost: HAIKU_COST,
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
      cost: OPUS_COST,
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
      cost: HAIKU_COST,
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
      cost: HAIKU_COST,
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
 * and shaped separately because the three tiers differ (PRD R20).
 */
const HALOGEN_OVERRIDES: readonly OverrideRule[] = [
  {
    match: "halogen-qwen3.8-flash-next",
    fields: {
      name: "Qwen 3.8 Flash Next",
      input: ["text", "image"],
      cost: OPUS_COST,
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
      cost: SONNET_COST,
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
      cost: HAIKU_COST,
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
 * Resolves the override fields for one model id: for each field the first rule
 * that sets it wins, which makes config rules override the shipped table as long
 * as they come first (PRD R18).
 */
export function resolveOverride(rules: readonly OverrideRule[], id: string): ModelOverrideFields {
  const fields: ModelOverrideFields = {};
  for (const rule of rules) {
    if (!globMatch(rule.match, id)) continue;
    if (fields.name === undefined && rule.fields.name !== undefined) fields.name = rule.fields.name;
    if (fields.contextWindow === undefined && rule.fields.contextWindow !== undefined) {
      fields.contextWindow = rule.fields.contextWindow;
    }
    if (fields.maxTokens === undefined && rule.fields.maxTokens !== undefined) fields.maxTokens = rule.fields.maxTokens;
    if (fields.input === undefined && rule.fields.input !== undefined) fields.input = rule.fields.input;
    if (fields.reasoning === undefined && rule.fields.reasoning !== undefined) fields.reasoning = rule.fields.reasoning;
    if (fields.cost === undefined && rule.fields.cost !== undefined) fields.cost = rule.fields.cost;
    if (fields.thinkingLevelMap === undefined && rule.fields.thinkingLevelMap !== undefined) {
      fields.thinkingLevelMap = rule.fields.thinkingLevelMap;
    }
    if (fields.compat === undefined && rule.fields.compat !== undefined) fields.compat = rule.fields.compat;
  }
  return fields;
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
