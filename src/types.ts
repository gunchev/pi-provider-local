import type { Model, ModelCost, OpenAICompletionsCompat, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { FetchLike } from "pi-provider-kit";

export type { FetchLike };

/** Adapter discriminator; one discovery/selection strategy per engine (PRD R2, phase 1). */
export type Engine = "llamacpp" | "halogen";

/** What to do with a discovered model no cost rule prices (PRD R19). */
export type UnpricedPolicy = "warn" | "exclude";

export type InputModality = "text" | "image";

/**
 * The runtime shape emitted for every discovered model (PRD R10a).
 * The legacy provider path persists these as `AnyModel`, so api/provider/baseUrl
 * must be set by the producer rather than filled in by pi.
 */
export type LocalChatModel = Model<"openai-completions">;

/** A partial cost: rules may price one field and inherit the rest. */
export interface CostOverride {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  imageOutput?: number;
  tiers?: ModelCost["tiers"];
}

/** The override table fields of PRD R19. */
export interface ModelOverrideFields {
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: InputModality[];
  reasoning?: boolean;
  cost?: CostOverride;
  thinkingLevelMap?: ThinkingLevelMap;
  compat?: OpenAICompletionsCompat;
}

/** One override rule: a case-sensitive full-string glob plus partial fields (PRD R18). */
export interface OverrideRule {
  match: string;
  fields: ModelOverrideFields;
}

export interface DiscoverySettings {
  /** Appended to the server baseUrl. */
  path: string;
  /** Total per-server deadline for the catalog and every props request. */
  timeoutMs: number;
  /** Origin-relative; llama.cpp serves /props at the server root, not under /v1. */
  propsPath: string;
}

/** A fully merged server: shipped defaults first, the config file on top. */
export interface ServerConfig {
  id: string;
  name: string;
  engine: Engine;
  baseUrl: string;
  urlsByHost: Record<string, string>;
  apiKey: string;
  api: "openai-completions";
  enabled: boolean;
  discovery: DiscoverySettings;
  /** Config-file rules only; the shipped table stays separate (PRD R18). */
  overrides: OverrideRule[];
}

/** The validated `pi-provider-local.json`. */
export interface ProviderConfigFile {
  servers: ServerConfig[];
  unpriced: UnpricedPolicy;
}

/** Last known discovery outcome for one server, shown by /local (PRD R12, R16). */
export interface DiscoveryStatus {
  checkedAt: number;
  ok: boolean;
  error?: string;
}

/** Default total per-server discovery deadline (PRD R6). */
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 3000;

/** A network refresh is a no-op while the persisted catalog is younger than this (PRD R6). */
export const DEFAULT_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

/** Conservative llama.cpp fallbacks (PRD R8, R10a). */
export const DEFAULT_LLAMACPP_CONTEXT_WINDOW = 128000;
export const DEFAULT_LLAMACPP_MAX_TOKENS = 32768;

/** halogen-flash-server fallbacks (PRD R10a). */
export const DEFAULT_HALOGEN_CONTEXT_WINDOW = 262144;
export const DEFAULT_HALOGEN_MAX_TOKENS = 8192;

export const CHAT_INPUT_MODALITIES: readonly InputModality[] = ["text", "image"];
