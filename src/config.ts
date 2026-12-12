import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

import { describeError } from "pi-provider-kit";

import { parseJsonc } from "./jsonc.ts";
import type {
  CostOverride,
  DiscoverySettings,
  Engine,
  ModelOverrideFields,
  OverrideRule,
  ProviderConfigFile,
  ServerConfig,
  UnpricedPolicy,
} from "./types.ts";
import { DEFAULT_DISCOVERY_TIMEOUT_MS } from "./types.ts";

/**
 * Provider ids pi already knows: pi-ai 1.8.0's built-in catalog, the built-in
 * llama.cpp extension, and the Opper extension every local-fleet host has.
 * Registering one would replace a real provider, so a config typo is refused.
 */
const BUILTIN_PROVIDER_IDS: readonly string[] = [
  "amazon-bedrock", "ant-ling", "anthropic", "azure", "baseten", "cerebras",
  "cloudflare-ai-gateway", "cloudflare-workers-ai", "deepseek", "fireworks", "github-copilot",
  "google", "google-vertex", "groq", "huggingface", "kimi-coding", "meta", "minimax",
  "minimax-cn", "mistral", "moonshotai", "moonshotai-cn", "nvidia", "openai", "openai-codex",
  "opencode", "opencode-go", "openrouter", "qwen-token-plan", "qwen-token-plan-cn",
  "qwen-token-plan-individual", "qwen-token-plan-individual-cn", "radius", "together",
  "typesafe", "vercel-ai-gateway", "xai", "xiaomi", "xiaomi-token-plan-ams",
  "xiaomi-token-plan-cn", "xiaomi-token-plan-sgp", "zai", "zai-coding-cn",
];

/** The built-in ids plus the ids this network's pi extensions own (PRD R2). */
const RESERVED_PROVIDER_IDS: readonly string[] = ["llama.cpp", "llamacpp", "opper", ...BUILTIN_PROVIDER_IDS];

const SUPPORTED_ENGINES: readonly Engine[] = ["llamacpp", "halogen"];
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const FIRST_LABEL = /^[^.]*/u;

/**
 * The servers that always exist (PRD R4). A config entry with the same id
 * merges over its default, and `enabled: false` switches it off. Shipped
 * override rules live in `rules.ts`, outside this object, so a config
 * `overrides` array cannot shadow them (PRD R18).
 */
export const DEFAULT_SERVERS: readonly ServerConfig[] = [
  {
    id: "llamacpp-n5",
    name: "llama.cpp (n5-pro)",
    engine: "llamacpp",
    baseUrl: "http://172.31.250.3:8081/v1",
    urlsByHost: {},
    apiKey: "llama.cpp",
    api: "openai-completions",
    enabled: true,
    discovery: { path: "models", propsPath: "/props", timeoutMs: DEFAULT_DISCOVERY_TIMEOUT_MS },
    overrides: [],
  },
  {
    id: "halogen-flash-server",
    name: "halogen-flash-server",
    engine: "halogen",
    // The 10 GbE link on n5-pro; the overlay address works everywhere else.
    baseUrl: "http://172.31.250.7:8731/v1",
    urlsByHost: { "n5-pro": "http://10.20.30.2:8731/v1" },
    apiKey: "llama.cpp",
    api: "openai-completions",
    enabled: true,
    discovery: { path: "models", propsPath: "/props", timeoutMs: DEFAULT_DISCOVERY_TIMEOUT_MS },
    overrides: [],
  },
];

export function configFilePath(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-provider-local.json");
}

export function stateDirectory(agentDir = getAgentDir()): string {
  return join(agentDir, "pi-provider-local-state");
}

/** A fresh copy of the shipped defaults, used when no config file exists or it is invalid. */
export function defaultConfig(): ProviderConfigFile {
  return { servers: DEFAULT_SERVERS.map((server) => structuredClone(server)), unpriced: "warn" };
}

export interface LoadResult {
  config: ProviderConfigFile;
  /** Validation or read errors, already prefixed with the config path. */
  errors: string[];
}

/**
 * Reads and validates the config file. A missing file yields the shipped
 * defaults; a JSON-level error yields the shipped defaults and reports it; a
 * single invalid server entry falls back to that server's shipped default (or
 * is dropped when custom) while the other entries still apply (PRD R2).
 */
export async function loadConfig(path = configFilePath()): Promise<LoadResult> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { config: defaultConfig(), errors: [] };
    return { config: defaultConfig(), errors: [`${path}: ${describeError(error)}`] };
  }
  try {
    return parseConfigLenient(text, path);
  } catch (error) {
    return { config: defaultConfig(), errors: describeError(error).split("\n") };
  }
}

/** Strict form of {@link parseConfigLenient}, for tests and callers that must fail fast. */
export function parseConfig(text: string, path = "<config>"): ProviderConfigFile {
  const { config, errors } = parseConfigLenient(text, path);
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return config;
}

/**
 * Parses the config text and reports every problem without throwing.
 *
 * Only a JSON-level error is fatal. A server entry that fails validation is not
 * merged: a shipped id keeps its default, a custom id disappears, and the rest
 * of the file (including `enabled: false` and every other server) still applies.
 */
export function parseConfigLenient(text: string, path = "<config>"): LoadResult {
  let value: unknown;
  try {
    value = parseJsonc(text);
  } catch (error) {
    throw new Error(`${path}: invalid JSON: ${describeError(error)}`);
  }
  if (!isRecord(value)) throw new Error(`${path}: expected a JSON object`);
  const issues: string[] = [];
  const where = (detail: string) => `${path}: ${detail}`;

  for (const key of Object.keys(value)) {
    if (key !== "servers" && key !== "unpriced") issues.push(where(`unknown field "${key}"`));
  }

  let unpriced: UnpricedPolicy = "warn";
  if (value.unpriced !== undefined) {
    if (value.unpriced === "warn" || value.unpriced === "exclude") unpriced = value.unpriced;
    else issues.push(where(`"unpriced" must be "warn" or "exclude"`));
  }

  const entries = value.servers ?? [];
  if (!Array.isArray(entries)) {
    issues.push(where(`"servers" must be an array`));
  }

  // The shipped servers always exist; config entries merge over them by id (PRD R2).
  const merged = new Map<string, ServerConfig>();
  for (const shipped of DEFAULT_SERVERS) merged.set(shipped.id, structuredClone(shipped));

  if (Array.isArray(entries)) {
    const provided = new Set<string>();
    entries.forEach((entry, index) => {
      if (!isRecord(entry) || typeof entry.id !== "string" || !ID_PATTERN.test(entry.id)) {
        issues.push(where(`servers[${index}]: "id" must be a provider id (letters, digits, ".", "_", "-")`));
        return;
      }
      if (provided.has(entry.id)) {
        issues.push(where(`duplicate server id "${entry.id}"`));
        return;
      }
      provided.add(entry.id);
      const entryIssues: string[] = [];
      const server = parseServerEntry(entry, index, entryIssues, where, merged.get(entry.id));
      if (server && entryIssues.length === 0) merged.set(server.id, server);
      issues.push(...entryIssues);
    });
  }

  return { config: { servers: [...merged.values()], unpriced }, errors: issues };
}

/**
 * Whether the config `apiKey` is a literal key the factory can send (PRD R2).
 *
 * pi resolves `!command` and `$ENV` forms before it hands a credential to a
 * provider; the factory has no such resolver, so it must not send those forms as
 * a bearer token. The registration still carries the form for pi.
 */
export function isLiteralApiKey(apiKey: string): boolean {
  const value = apiKey.trim();
  return value.length > 0 && !value.startsWith("!") && !value.startsWith("$");
}

/** R3: full-name match, else first-label match; no match falls back to baseUrl. */
export function resolveServerUrl(server: ServerConfig, hostname: string): string {
  const host = hostname.trim().toLowerCase();
  if (!host) return server.baseUrl;
  if (server.urlsByHost[host] !== undefined) return server.urlsByHost[host];
  const hostLabel = firstLabel(host);
  for (const [key, url] of Object.entries(server.urlsByHost)) {
    if (firstLabel(key) === hostLabel) return url;
  }
  return server.baseUrl;
}

function firstLabel(value: string): string {
  return FIRST_LABEL.exec(value.toLowerCase())?.[0] ?? value.toLowerCase();
}

interface ServerDraft {
  id: string;
  name: string;
  engine?: Engine;
  baseUrl?: string;
  urlsByHost: Record<string, string>;
  apiKey?: string;
  api: "openai-completions";
  enabled: boolean;
  discovery: DiscoverySettings;
  overrides: OverrideRule[];
}

function parseServerEntry(
  entry: Record<string, unknown>,
  index: number,
  issues: string[],
  where: (detail: string) => string,
  shipped: ServerConfig | undefined,
): ServerConfig | undefined {
  const label = `servers[${index}]`;
  const id = entry.id as string;
  const at = (detail: string) => where(`${label} ("${id}"): ${detail}`);
  if (RESERVED_PROVIDER_IDS.includes(id)) {
    issues.push(at(`"${id}" is a reserved provider id`));
    return undefined;
  }

  const draft: ServerDraft = shipped
    ? structuredClone(shipped)
    : {
        id,
        name: id,
        urlsByHost: {},
        api: "openai-completions",
        enabled: true,
        discovery: { path: "models", propsPath: "/props", timeoutMs: DEFAULT_DISCOVERY_TIMEOUT_MS },
        overrides: [],
      };

  for (const key of Object.keys(entry)) {
    if (key === "id") continue;
    if (key !== "name" && key !== "engine" && key !== "baseUrl" && key !== "urlsByHost" && key !== "apiKey" &&
        key !== "api" && key !== "enabled" && key !== "discovery" && key !== "overrides") {
      issues.push(at(`unknown field "${key}"`));
    }
  }

  if (entry.name !== undefined) {
    if (nonEmptyString(entry.name)) draft.name = entry.name;
    else issues.push(at(`"name" must be a non-empty string`));
  }

  if (entry.engine !== undefined) {
    if (entry.engine === "gufo") issues.push(at(`engine "gufo" is not supported until phase 2`));
    else if (SUPPORTED_ENGINES.includes(entry.engine as Engine)) draft.engine = entry.engine as Engine;
    else issues.push(at(`"engine" must be one of ${SUPPORTED_ENGINES.join(", ")}`));
  }

  if (entry.baseUrl !== undefined) {
    const baseUrl = normalizeBaseUrl(entry.baseUrl);
    if (baseUrl) draft.baseUrl = baseUrl;
    else if (hasUserinfo(entry.baseUrl)) issues.push(at(`"baseUrl" must not carry embedded credentials`));
    else issues.push(at(`"baseUrl" must be an absolute http(s) URL`));
  }

  if (entry.urlsByHost !== undefined) {
    if (!isRecord(entry.urlsByHost)) {
      issues.push(at(`"urlsByHost" must be an object`));
    } else {
      for (const [rawKey, rawUrl] of Object.entries(entry.urlsByHost)) {
        const key = rawKey.trim().toLowerCase();
        const url = normalizeBaseUrl(rawUrl);
        if (!key) issues.push(at(`"urlsByHost" keys must not be empty`));
        else if (hasUserinfo(rawUrl)) issues.push(at(`urlsByHost["${rawKey}"] must not carry embedded credentials`));
        else if (!url) issues.push(at(`urlsByHost["${rawKey}"] must be an absolute http(s) URL`));
        else draft.urlsByHost[key] = url;
      }
    }
  }

  if (entry.apiKey !== undefined) {
    if (nonEmptyString(entry.apiKey)) draft.apiKey = entry.apiKey;
    else issues.push(at(`"apiKey" must be a non-empty string (use the "llama.cpp" placeholder)`));
  }

  if (entry.api !== undefined) {
    if (entry.api === "openai-completions") draft.api = entry.api;
    else issues.push(at(`"api" must be "openai-completions"`));
  }

  if (entry.enabled !== undefined) {
    if (typeof entry.enabled === "boolean") draft.enabled = entry.enabled;
    else issues.push(at(`"enabled" must be a boolean`));
  }

  if (entry.discovery !== undefined) {
    parseDiscovery(entry.discovery, draft.discovery, at, issues);
  }

  if (entry.overrides !== undefined) {
    if (!Array.isArray(entry.overrides)) {
      issues.push(at(`"overrides" must be an array`));
    } else {
      const rules: OverrideRule[] = [];
      entry.overrides.forEach((rule, ruleIndex) => {
        const parsed = parseOverrideRule(rule, `${label}.overrides[${ruleIndex}]`, at, issues);
        if (parsed) rules.push(parsed);
      });
      draft.overrides = rules;
    }
  }

  if (!shipped) {
    if (entry.engine === undefined) issues.push(at(`new servers must set "engine"`));
    if (entry.baseUrl === undefined) issues.push(at(`new servers must set "baseUrl"`));
    if (entry.apiKey === undefined) issues.push(at(`new servers must set "apiKey"`));
  }

  const labels = new Map<string, string>();
  for (const key of Object.keys(draft.urlsByHost)) {
    const labelName = firstLabel(key);
    const previous = labels.get(labelName);
    if (previous !== undefined) {
      issues.push(at(`urlsByHost keys "${previous}" and "${key}" share the first-label match "${labelName}"`));
    } else {
      labels.set(labelName, key);
    }
  }

  return {
    id: draft.id,
    name: draft.name,
    engine: draft.engine ?? "llamacpp",
    baseUrl: draft.baseUrl ?? "",
    urlsByHost: draft.urlsByHost,
    apiKey: draft.apiKey ?? "",
    api: draft.api,
    enabled: draft.enabled,
    discovery: draft.discovery,
    overrides: draft.overrides,
  } satisfies ServerConfig;
}

function parseDiscovery(
  value: unknown,
  target: DiscoverySettings,
  at: (detail: string) => string,
  issues: string[],
): void {
  if (!isRecord(value)) {
    issues.push(at(`"discovery" must be an object`));
    return;
  }
  for (const key of Object.keys(value)) {
    if (key !== "path" && key !== "propsPath" && key !== "timeoutMs") {
      issues.push(at(`discovery: unknown field "${key}"`));
    }
  }
  if (value.path !== undefined) {
    if (nonEmptyString(value.path)) target.path = value.path.replace(/^\/+/u, "");
    else issues.push(at(`discovery.path must be a non-empty string`));
  }
  if (value.propsPath !== undefined) {
    if (nonEmptyString(value.propsPath)) target.propsPath = `/${value.propsPath.replace(/^\/+/u, "")}`;
    else issues.push(at(`discovery.propsPath must be a non-empty string`));
  }
  if (value.timeoutMs !== undefined) {
    if (isPositiveInteger(value.timeoutMs)) target.timeoutMs = value.timeoutMs;
    else issues.push(at(`discovery.timeoutMs must be a positive integer`));
  }
}

const RULE_FIELDS = [
  "name",
  "contextWindow",
  "maxTokens",
  "input",
  "reasoning",
  "cost",
  "thinkingLevelMap",
  "compat",
] as const;

const COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "imageOutput", "tiers"] as const;
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const COMPAT_FIELDS = [
  "supportsStore",
  "supportsDeveloperRole",
  "supportsReasoningEffort",
  "supportsUsageInStreaming",
  "supportsFinishReason",
  "maxTokensField",
  "requiresToolResultName",
  "requiresAssistantAfterToolResult",
  "requiresNonNullAssistantContent",
  "requiresToolsWithToolHistory",
  "requiresThinkingAsText",
  "requiresReasoningContentOnAssistantMessages",
  "thinkingFormat",
  "chatTemplateKwargs",
  "chatTemplateArgs",
  "openRouterRouting",
  "vercelGatewayRouting",
  "zaiToolStream",
  "thinkingTokenBudgetField",
  "supportsThinkingTokenBudget",
  "supportsOpenAIGrammarTools",
  "supportsMidConvoSystemMessages",
  "supportsMidConvoToolAdditions",
  "supportsStrictMode",
  "cacheControlFormat",
  "sendSessionAffinityHeaders",
  "sessionAffinityFormat",
  "promptCacheKeyMode",
  "supportsLongCacheRetention",
  "vllmPriority",
] as const;

function parseOverrideRule(
  value: unknown,
  label: string,
  at: (detail: string) => string,
  issues: string[],
): OverrideRule | undefined {
  if (!isRecord(value)) {
    issues.push(at(`${label} must be an object`));
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (key !== "match" && key !== "fields") issues.push(at(`${label}: unknown field "${key}"`));
  }
  if (!nonEmptyString(value.match)) {
    issues.push(at(`${label}: "match" must be a non-empty glob`));
    return undefined;
  }
  if (!isRecord(value.fields)) {
    issues.push(at(`${label}: "fields" must be an object`));
    return undefined;
  }
  const fields: ModelOverrideFields = {};
  for (const key of Object.keys(value.fields)) {
    if (!(RULE_FIELDS as readonly string[]).includes(key)) {
      issues.push(at(`${label}: unknown field "fields.${key}"`));
    }
  }
  const raw = value.fields;
  if (raw.name !== undefined) {
    if (nonEmptyString(raw.name)) fields.name = raw.name;
    else issues.push(at(`${label}: fields.name must be a non-empty string`));
  }
  if (raw.contextWindow !== undefined) {
    if (isPositiveInteger(raw.contextWindow)) fields.contextWindow = raw.contextWindow;
    else issues.push(at(`${label}: fields.contextWindow must be a positive integer`));
  }
  if (raw.maxTokens !== undefined) {
    if (isPositiveInteger(raw.maxTokens)) fields.maxTokens = raw.maxTokens;
    else issues.push(at(`${label}: fields.maxTokens must be a positive integer`));
  }
  if (raw.input !== undefined) {
    const input = parseInputModalities(raw.input);
    if (input) fields.input = input;
    else issues.push(at(`${label}: fields.input must be a non-empty array of "text" and "image"`));
  }
  if (raw.reasoning !== undefined) {
    if (typeof raw.reasoning === "boolean") fields.reasoning = raw.reasoning;
    else issues.push(at(`${label}: fields.reasoning must be a boolean`));
  }
  if (raw.cost !== undefined) {
    const cost = parseCostOverride(raw.cost, `${label}: fields.cost`, at, issues);
    if (cost) fields.cost = cost;
  }
  if (raw.thinkingLevelMap !== undefined) {
    const map = parseThinkingLevelMap(raw.thinkingLevelMap, `${label}: fields.thinkingLevelMap`, at, issues);
    if (map) fields.thinkingLevelMap = map;
  }
  if (raw.compat !== undefined) {
    const compat = parseCompat(raw.compat, `${label}: fields.compat`, at, issues);
    if (compat) fields.compat = compat;
  }
  return { match: value.match, fields };
}

function parseInputModalities(value: unknown): ("text" | "image")[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const result: ("text" | "image")[] = [];
  for (const entry of value) {
    if (entry !== "text" && entry !== "image") return undefined;
    if (!result.includes(entry)) result.push(entry);
  }
  return result.length > 0 ? result : undefined;
}

function parseCostOverride(
  value: unknown,
  label: string,
  at: (detail: string) => string,
  issues: string[],
): CostOverride | undefined {
  if (!isRecord(value)) {
    issues.push(at(`${label} must be an object`));
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (!(COST_FIELDS as readonly string[]).includes(key)) issues.push(at(`${label}: unknown field "${key}"`));
  }
  const cost: CostOverride = {};
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "imageOutput"] as const) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) cost[key] = raw;
    else issues.push(at(`${label}.${key} must be a non-negative number`));
  }
  if (value.tiers !== undefined) {
    if (!Array.isArray(value.tiers)) {
      issues.push(at(`${label}.tiers must be an array`));
    } else {
      const tiers: NonNullable<CostOverride["tiers"]> = [];
      value.tiers.forEach((tier, index) => {
        if (!isRecord(tier) || !isNonNegativeNumber(tier.input) || !isNonNegativeNumber(tier.output) ||
            !isNonNegativeNumber(tier.cacheRead) || !isNonNegativeNumber(tier.cacheWrite) ||
            !isPositiveInteger(tier.inputTokensAbove)) {
          issues.push(at(`${label}.tiers[${index}] must carry numeric rates and inputTokensAbove`));
          return;
        }
        tiers.push({
          input: tier.input,
          output: tier.output,
          cacheRead: tier.cacheRead,
          cacheWrite: tier.cacheWrite,
          inputTokensAbove: tier.inputTokensAbove,
        });
      });
      cost.tiers = tiers;
    }
  }
  return cost;
}

function parseThinkingLevelMap(
  value: unknown,
  label: string,
  at: (detail: string) => string,
  issues: string[],
): ModelOverrideFields["thinkingLevelMap"] | undefined {
  if (!isRecord(value)) {
    issues.push(at(`${label} must be an object`));
    return undefined;
  }
  const map: NonNullable<ModelOverrideFields["thinkingLevelMap"]> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!(THINKING_LEVELS as readonly string[]).includes(key)) {
      issues.push(at(`${label}: unknown level "${key}"`));
      continue;
    }
    if (entry === null || typeof entry === "string") map[key as keyof typeof map] = entry;
    else issues.push(at(`${label}.${key} must be a string or null`));
  }
  return map;
}

const BOOLEAN_COMPAT_FIELDS = new Set([
  "supportsStore",
  "supportsDeveloperRole",
  "supportsReasoningEffort",
  "supportsUsageInStreaming",
  "supportsFinishReason",
  "requiresToolResultName",
  "requiresAssistantAfterToolResult",
  "requiresNonNullAssistantContent",
  "requiresToolsWithToolHistory",
  "requiresThinkingAsText",
  "requiresReasoningContentOnAssistantMessages",
  "zaiToolStream",
  "supportsThinkingTokenBudget",
  "supportsOpenAIGrammarTools",
  "supportsMidConvoSystemMessages",
  "supportsMidConvoToolAdditions",
  "supportsStrictMode",
  "sendSessionAffinityHeaders",
  "supportsLongCacheRetention",
]);

const ENUM_COMPAT_FIELDS: Readonly<Record<string, readonly string[] | undefined>> = {
  maxTokensField: ["max_completion_tokens", "max_tokens"],
  thinkingFormat: [
    "ant-ling",
    "baseten",
    "chat-template",
    "deepseek",
    "openai",
    "openrouter",
    "qwen",
    "qwen-chat-template",
    "string-thinking",
    "together",
    "zai",
  ],
  thinkingTokenBudgetField: ["thinking_budget", "thinking_budget_tokens", "thinking_token_budget"],
  cacheControlFormat: ["anthropic"],
  sessionAffinityFormat: ["openai", "openai-nosession", "openrouter"],
  promptCacheKeyMode: ["auto", "disabled", "enabled"],
};

const OBJECT_COMPAT_FIELDS = new Set(["openRouterRouting", "vercelGatewayRouting"]);

function parseCompat(
  value: unknown,
  label: string,
  at: (detail: string) => string,
  issues: string[],
): ModelOverrideFields["compat"] | undefined {
  if (!isRecord(value)) {
    issues.push(at(`${label} must be an object`));
    return undefined;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (!(COMPAT_FIELDS as readonly string[]).includes(key)) {
      issues.push(at(`${label}: unknown field "${key}"`));
      continue;
    }
    if (BOOLEAN_COMPAT_FIELDS.has(key)) {
      if (typeof entry !== "boolean") issues.push(at(`${label}.${key} must be a boolean`));
      continue;
    }
    const allowed = ENUM_COMPAT_FIELDS[key];
    if (allowed) {
      if (typeof entry !== "string" || !allowed.includes(entry)) {
        issues.push(at(`${label}.${key} must be one of ${allowed.join(", ")}`));
      }
      continue;
    }
    if (OBJECT_COMPAT_FIELDS.has(key)) {
      if (!isRecord(entry)) issues.push(at(`${label}.${key} must be an object`));
      continue;
    }
    if (key === "vllmPriority" && !(typeof entry === "number" && Number.isFinite(entry))) {
      issues.push(at(`${label}.vllmPriority must be a number`));
    }
  }
  for (const key of ["chatTemplateKwargs", "chatTemplateArgs"] as const) {
    const raw = value[key];
    if (raw === undefined || !isRecord(raw)) continue;
    for (const [name, entry] of Object.entries(raw)) {
      if (!isChatTemplateValue(entry)) issues.push(at(`${label}.${key}.${name} is not a template value`));
    }
  }
  return value as ModelOverrideFields["compat"];
}

function isChatTemplateValue(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return true;
  }
  if (!isRecord(value)) return false;
  const variable = value.$var;
  return (
    (variable === "thinking.budget" || variable === "thinking.effort" || variable === "thinking.enabled") &&
    (value.omitWhenOff === undefined || typeof value.omitWhenOff === "boolean")
  );
}

function hasUserinfo(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value.trim());
    return url.username !== "" || url.password !== "";
  } catch {
    return false;
  }
}

function normalizeBaseUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    // Userinfo would leak into error messages, the status files and /local output.
    if (url.username || url.password) return undefined;
    url.hash = "";
    url.search = "";
    return url.toString().replace(/\/+$/u, "");
  } catch {
    return undefined;
  }
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code: unknown }).code;
  return typeof code === "string" ? code : undefined;
}
