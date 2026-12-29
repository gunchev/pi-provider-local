import type { ModelCost, OpenAICompletionsCompat, ThinkingLevelMap } from "@earendil-works/pi-ai";
import {
  abortKind,
  clampMaxTokens,
  completeModel,
  describeError,
  fetchJson,
  isTimeoutAbort,
  withDeadline,
} from "pi-provider-kit";

import {
  HALOGEN_COMPAT,
  LLAMACPP_COMPAT,
  TEMPLATE_THINKING_MAP,
  ZERO_COST,
  mergeCompat,
  mergeCost,
  mergeThinkingLevelMap,
  resolveOverride,
  rulesFor,
} from "./rules.ts";
import type {
  FetchLike,
  InputModality,
  LocalChatModel,
  ModelOverrideFields,
  OverrideRule,
  ServerConfig,
  UnpricedPolicy,
} from "./types.ts";
import {
  CHAT_INPUT_MODALITIES,
  DEFAULT_HALOGEN_CONTEXT_WINDOW,
  DEFAULT_HALOGEN_MAX_TOKENS,
  DEFAULT_LLAMACPP_CONTEXT_WINDOW,
  DEFAULT_LLAMACPP_MAX_TOKENS,
} from "./types.ts";

export interface DiscoverOptions {
  /** The registered endpoint: the factory's R3 result, or pi's `context.baseUrl` on refresh. */
  baseUrl: string;
  apiKey: string;
  /** Caller cancellation (refresh); omitted in the factory, which has its own deadline only. */
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
  unpriced?: UnpricedPolicy;
}

export interface DiscoveryResult {
  models: LocalChatModel[];
  /** Ids that resolved to no cost rule; /local warns about them (PRD R19). */
  unpriced: string[];
}

interface CatalogStatus {
  value: string;
  args: string[];
  failed: boolean;
}

/** One `/models` entry. llama.cpp and halogen share the envelope, not every field. */
interface CatalogEntry {
  id: string;
  status?: CatalogStatus;
  inputModalities: string[];
  outputModalities: string[];
  /** llama.cpp runtime context, reported only while the model runs. */
  runtimeContext?: number;
  /** halogen: the model's maximum context. */
  maxModelLen?: number;
  /** halogen: the server's default output budget. */
  maxTokensDefault?: number;
}

/**
 * Discovers one server's models. `/models` is always fetched; llama.cpp needs
 * `/props` as well (autoload, chat templates, single-model context), while the
 * halogen adapter reads no template (PRD R7a).
 *
 * One deadline covers `/models` and every `/props` call for this server (PRD
 * R6). A deadline miss on `/models` or on the autoload probe fails the server;
 * a miss on a template degrades that model (PRD R7, R9). A caller abort always
 * stops the refresh.
 */
export async function discoverServer(server: ServerConfig, options: DiscoverOptions): Promise<DiscoveryResult> {
  const fetchImpl: FetchLike = options.fetchImpl ?? fetch;
  const unpriced = options.unpriced ?? "warn";
  const timeoutMs = server.discovery.timeoutMs;
  const signal = withDeadline(options.signal, timeoutMs);
  const rules = rulesFor(server);

  const requestJson = async (url: string, what: string): Promise<unknown> => {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
    try {
      return await fetchJson<unknown>(fetchImpl, url, { signal, headers });
    } catch (error) {
      // Keep the fetch's own message (HTTP status, malformed body) but name the
      // deadline, which the bare TimeoutError does not (PRD R16).
      if (signal.aborted && isTimeoutAbort(signal)) {
        throw new Error(`${what} request to ${url} timed out after ${timeoutMs} ms`, { cause: error });
      }
      throw error;
    }
  };

  const modelsUrl = endpointUrl(options.baseUrl, server.discovery.path);
  const payload = await requestJson(modelsUrl, "model catalog");
  const entries = parseCatalog(payload, modelsUrl);

  const propsUrl = originUrl(options.baseUrl, server.discovery.propsPath);
  const loadProps = async (url: string): Promise<Record<string, unknown> | undefined> => {
    try {
      const props = await requestJson(url, "server properties");
      return isRecord(props) ? props : undefined;
    } catch (error) {
      // A missed template degrades the model to no thinking support; any abort
      // of the caller signal - whatever its reason - must still stop the refresh
      // (PRD R9).
      if (abortKind(options.signal) !== "none") throw error;
      return undefined;
    }
  };
  // Without a usable answer the unloaded models would silently leave the list, so the
  // refresh fails and pi keeps the last one. An answer without the field means no (PRD R7, R14).
  const probeAutoload = async (): Promise<boolean> => {
    try {
      const props = await requestJson(propsUrl, "server properties");
      if (!isRecord(props)) throw new Error(`${propsUrl} is not an object`);
      const autoload = props.models_autoload;
      if (autoload === undefined) return false;
      if (typeof autoload !== "boolean") throw new Error(`"models_autoload" is not a boolean in ${propsUrl}`);
      return autoload;
    } catch (error) {
      if (abortKind(options.signal) !== "none") throw error;
      throw new Error(`cannot tell whether the router autoloads its models: ${describeError(error)}`, {
        cause: error,
      });
    }
  };

  if (server.engine === "llamacpp") {
    return discoverLlamaCpp(server, entries, rules, options.baseUrl, unpriced, propsUrl, loadProps, probeAutoload);
  }
  if (server.engine === "halogen") {
    return buildHalogen(server, entries, rules, options.baseUrl, unpriced);
  }
  throw new Error(`unknown engine "${server.engine}"`);
}

async function discoverLlamaCpp(
  server: ServerConfig,
  entries: CatalogEntry[],
  rules: readonly OverrideRule[],
  baseUrl: string,
  unpricedPolicy: UnpricedPolicy,
  propsUrl: string,
  loadProps: (url: string) => Promise<Record<string, unknown> | undefined>,
  probeAutoload: () => Promise<boolean>,
): Promise<DiscoveryResult> {
  const statusless = entries.filter((entry) => entry.status === undefined).length;
  if (statusless > 0) {
    if (entries.length !== 1) {
      throw new Error(
        `model catalog mixes ${statusless} status-less entries with ${entries.length - statusless} router entries; ` +
          "only a single-model server may omit status",
      );
    }
    const entry = entries[0];
    // A single-model server can serve a classifier; this extension ships no
    // classifier implementation, so a decision-only model is still skipped (PRD R7).
    if (isDecisionOnly(entry)) return { models: [], unpriced: [] };
    const props = await loadProps(propsUrl);
    return buildLlamaModels(server, rules, [entry], baseUrl, unpricedPolicy, (candidate) => {
      const fields = resolveOverride(rules, candidate.id);
      return {
        contextWindow:
          firstPositive(readNumber(props?.default_generation_settings, "n_ctx"), fields.contextWindow) ??
          DEFAULT_LLAMACPP_CONTEXT_WINDOW,
        // The rule decides reasoning when it sets it; the template must not add a map or format then.
        templateReasoning: fields.reasoning === undefined && templateEnablesThinking(props?.chat_template),
      };
    });
  }

  // Router mode: an unloaded preset is selectable only when the router autoloads it.
  const autoload = entries.some((entry) => !isDecisionOnly(entry) && !isSelectable(entry.status, false) &&
    isSelectable(entry.status, true)) && await probeAutoload();
  const selected = entries.filter((entry) => isSelectable(entry.status, autoload));
  const chat = selected.filter((entry) => !isDecisionOnly(entry));

  // Only loaded presets answer /props without side effects; unloaded ones return 400,
  // which means "no template", never a refresh failure (PRD R9).
  const templates = new Map<string, boolean>();
  await Promise.all(
    chat
      .filter((entry) => entry.status?.value === "loaded" && resolveOverride(rules, entry.id).reasoning === undefined)
      .map(async (entry) => {
        const url = `${propsUrl}?model=${encodeURIComponent(entry.id)}&autoload=false`;
        const props = await loadProps(url);
        templates.set(entry.id, templateEnablesThinking(props?.chat_template));
      }),
  );

  return buildLlamaModels(server, rules, chat, baseUrl, unpricedPolicy, (entry) => {
    const fields = resolveOverride(rules, entry.id);
    return {
      contextWindow:
        firstPositive(entry.runtimeContext, configuredContextWindow(entry.status?.args), fields.contextWindow) ??
        DEFAULT_LLAMACPP_CONTEXT_WINDOW,
      templateReasoning: templates.get(entry.id) === true,
    };
  });
}

interface LlamaModelContext {
  contextWindow: number;
  templateReasoning: boolean;
}

function buildLlamaModels(
  server: ServerConfig,
  rules: readonly OverrideRule[],
  entries: CatalogEntry[],
  baseUrl: string,
  unpricedPolicy: UnpricedPolicy,
  contextOf: (entry: CatalogEntry) => LlamaModelContext,
): DiscoveryResult {
  const models: LocalChatModel[] = [];
  const unpriced: string[] = [];
  for (const entry of entries) {
    const fields = resolveOverride(rules, entry.id);
    const context = contextOf(entry);
    const reasoning = fields.reasoning ?? context.templateReasoning;
    const thinkingLevelMap = mergeThinkingLevelMap(
      context.templateReasoning ? TEMPLATE_THINKING_MAP : undefined,
      fields.thinkingLevelMap,
    );
    const compat = mergeCompat(
      context.templateReasoning ? { ...LLAMACPP_COMPAT, thinkingFormat: "qwen-chat-template" } : LLAMACPP_COMPAT,
      fields.compat,
    );
    const isPriced = fields.cost !== undefined;
    if (!isPriced && unpricedPolicy === "exclude") continue;
    if (!isPriced) unpriced.push(entry.id);
    models.push(
      finishModel(server, baseUrl, {
        id: entry.id,
        name: fields.name ?? entry.id,
        reasoning,
        thinkingLevelMap,
        compat,
        input: effectiveInput(entry, fields),
        cost: mergeCost(ZERO_COST, fields.cost),
        contextWindow: context.contextWindow,
        maxTokens: clampMaxTokens(fields.maxTokens ?? DEFAULT_LLAMACPP_MAX_TOKENS, context.contextWindow),
      }, !isPriced),
    );
  }
  return { models, unpriced };
}

function buildHalogen(
  server: ServerConfig,
  entries: CatalogEntry[],
  rules: readonly OverrideRule[],
  baseUrl: string,
  unpricedPolicy: UnpricedPolicy,
): DiscoveryResult {
  const models: LocalChatModel[] = [];
  const unpriced: string[] = [];
  for (const entry of entries) {
    const fields = resolveOverride(rules, entry.id);
    const contextWindow =
      firstPositive(entry.runtimeContext, entry.maxModelLen, fields.contextWindow) ?? DEFAULT_HALOGEN_CONTEXT_WINDOW;
    const maxTokens = clampMaxTokens(
      fields.maxTokens ?? entry.maxTokensDefault ?? DEFAULT_HALOGEN_MAX_TOKENS,
      contextWindow,
    );
    const isPriced = fields.cost !== undefined;
    if (!isPriced && unpricedPolicy === "exclude") continue;
    if (!isPriced) unpriced.push(entry.id);
    models.push(
      finishModel(server, baseUrl, {
        id: entry.id,
        name: fields.name ?? entry.id,
        reasoning: fields.reasoning ?? false,
        thinkingLevelMap: fields.thinkingLevelMap,
        compat: mergeCompat(HALOGEN_COMPAT, fields.compat),
        input: effectiveInput(entry, fields),
        cost: mergeCost(ZERO_COST, fields.cost),
        contextWindow,
        maxTokens,
      }, !isPriced),
    );
  }
  return { models, unpriced };
}

interface ModelParts {
  id: string;
  name: string;
  reasoning: boolean;
  thinkingLevelMap?: ThinkingLevelMap;
  compat?: OpenAICompletionsCompat;
  input: InputModality[];
  cost: ModelCost;
  contextWindow: number;
  maxTokens: number;
}

/** Adds the fields the legacy registration path does not supply (PRD R10a). */
function finishModel(server: ServerConfig, baseUrl: string, parts: ModelParts, unpriced: boolean): LocalChatModel {
  // completeModel validates the runtime shape; the generic pins the API the config admits.
  return completeModel<"openai-completions">({
    type: "chat",
    id: parts.id,
    name: unpriced ? `${parts.name} (unpriced)` : parts.name,
    api: server.api,
    provider: server.id,
    baseUrl,
    reasoning: parts.reasoning,
    ...(parts.thinkingLevelMap ? { thinkingLevelMap: parts.thinkingLevelMap } : {}),
    input: parts.input,
    cost: parts.cost,
    contextWindow: parts.contextWindow,
    maxTokens: parts.maxTokens,
    ...(parts.compat ? { compat: parts.compat } : {}),
  });
}

function effectiveInput(entry: CatalogEntry, fields: ModelOverrideFields): InputModality[] {
  const reported: InputModality[] = [];
  for (const modality of entry.inputModalities) {
    if (isInputModality(modality) && !reported.includes(modality)) reported.push(modality);
  }
  if (reported.length > 0) return reported;
  return fields.input ?? ["text"];
}

function isInputModality(value: string): value is InputModality {
  return (CHAT_INPUT_MODALITIES as readonly string[]).includes(value);
}

function isSelectable(status: CatalogStatus | undefined, autoload: boolean): boolean {
  if (!status) return false;
  if (status.value === "loaded" || status.value === "sleeping") return true;
  return autoload && status.value === "unloaded" && !status.failed;
}

/** Decision-only models cannot chat; a model that also emits text is a chat model (PRD R7). */
function isDecisionOnly(entry: CatalogEntry): boolean {
  return entry.outputModalities.includes("decisions") && !entry.outputModalities.includes("text");
}

function templateEnablesThinking(template: unknown): boolean {
  return typeof template === "string" && template.includes("enable_thinking");
}

/** `--ctx-size`, `-c` and `-ctx` from a preset's arguments (PRD R8). */
function configuredContextWindow(args: readonly string[] | undefined): number | undefined {
  if (!args) return undefined;
  for (let index = 0; index < args.length - 1; index += 1) {
    const flag = args[index];
    if (flag !== "--ctx-size" && flag !== "-c" && flag !== "-ctx") continue;
    const value = Number(args[index + 1]);
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  return undefined;
}

function firstPositive(...values: (number | undefined)[]): number | undefined {
  for (const value of values) {
    if (value !== undefined && Number.isSafeInteger(value) && value > 0) return value;
  }
  return undefined;
}

function parseCatalog(payload: unknown, url: string): CatalogEntry[] {
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    throw new Error(`model catalog from ${url} has no "data" array`);
  }
  return payload.data.map((entry, index) => parseEntry(entry, index, url));
}

function parseEntry(value: unknown, index: number, url: string): CatalogEntry {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id) {
    throw new Error(`model catalog entry ${index} from ${url} has no id`);
  }
  let status: CatalogStatus | undefined;
  if (value.status !== undefined) {
    const raw = value.status;
    if (!isRecord(raw) || typeof raw.value !== "string" || !raw.value) {
      throw new Error(`model catalog entry "${value.id}" from ${url} has an invalid status`);
    }
    status = {
      value: raw.value,
      args: stringArray(raw.args),
      failed: raw.failed === true,
    };
  }
  const architecture = isRecord(value.architecture) ? value.architecture : undefined;
  const meta = isRecord(value.meta) ? value.meta : undefined;
  return {
    id: value.id,
    status,
    inputModalities: stringArray(architecture?.input_modalities),
    outputModalities: stringArray(architecture?.output_modalities),
    runtimeContext: positiveNumber(meta?.n_ctx),
    maxModelLen: positiveNumber(value.max_model_len),
    maxTokensDefault: positiveNumber(value.max_tokens_default),
  };
}

function endpointUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/u, "")}/${path.replace(/^\/+/u, "")}`;
}

/** Resolves an origin-relative path; llama.cpp serves /props outside /v1. */
function originUrl(baseUrl: string, path: string): string {
  return new URL(path.replace(/^\/+/u, "/"), new URL("/", baseUrl)).toString();
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function readNumber(value: unknown, key: string): number | undefined {
  return isRecord(value) ? positiveNumber(value[key]) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
