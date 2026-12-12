import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { abortKind, apiKeyOf, isStoredFresh, publishCatalog, storedModels } from "pi-provider-kit";

import { discoverServer } from "./discovery.ts";
import type { DiscoveryResult } from "./discovery.ts";
import { recordStatus } from "./state.ts";
import type {
  DiscoveryStatus,
  FetchLike,
  LocalChatModel,
  ServerConfig,
  UnpricedPolicy,
} from "./types.ts";
import { DEFAULT_CATALOG_TTL_MS } from "./types.ts";

/** Per-provider in-memory state (PRD R11/R12/R17). */
export interface ProviderState {
  /** Last successful in-process answer; undefined until one succeeds (`[]` is authoritative). */
  models?: LocalChatModel[];
  /** Ids the last successful answer left unpriced, for the session-start warning (PRD R19). */
  unpriced: string[];
  /** In-flight network refresh, coalesced onto concurrent callers with the same signal (PRD R17). */
  inflight?: Promise<LocalChatModel[]>;
  inflightSignal?: AbortSignal;
}

export function createProviderState(): ProviderState {
  return { unpriced: [] };
}

export interface RefreshDeps {
  server: ServerConfig;
  /** The endpoint the factory registered; used when pi gives no `context.baseUrl` (PRD R6). */
  registeredBaseUrl: string;
  unpriced: UnpricedPolicy;
  state: ProviderState;
  stateDirectory: string;
  /** PI_OFFLINE: no network in any phase (PRD R11). */
  offline: boolean;
  now: () => number;
  ttlMs?: number;
  fetchImpl?: FetchLike;
  discover?: (server: ServerConfig, options: Parameters<typeof discoverServer>[1]) => Promise<DiscoveryResult>;
  recordStatus?: (directory: string, id: string, status: DiscoveryStatus) => Promise<void>;
}

/**
 * The refreshModels body (PRD R6/R11/R14-R17). The cache-only phase returns the
 * in-memory list, else the stored catalog, else `[]`; the network phase honours
 * the TTL, guards the credential, discovers, publishes and throws on failure so
 * pi keeps the last published list.
 */
export async function runRefresh(context: RefreshModelsContext, deps: RefreshDeps): Promise<LocalChatModel[]> {
  const ttlMs = deps.ttlMs ?? DEFAULT_CATALOG_TTL_MS;
  // The store this provider publishes holds exactly the chat models it owns, so
  // the generic AnyModel copy is the same runtime shape stored above.
  const currentList = (): LocalChatModel[] =>
    deps.state.models ?? (storedModels(context) as LocalChatModel[]);

  // Cache-only phase (PRD R11): no request, no credential use.
  if (!context.allowNetwork) return currentList();
  if (deps.offline) return currentList();

  // A fresh persisted catalog makes the network phase a no-op unless forced (PRD R6).
  if (!context.force && isStoredFresh(context.stored, ttlMs, deps.now())) return currentList();

  // Defensive: R2 makes the key mandatory, so pi always hands out an api_key credential.
  const apiKey = apiKeyOf(context.credential);
  if (apiKey === undefined) return currentList();

  if (deps.state.inflight !== undefined && deps.state.inflightSignal === context.signal) {
    return deps.state.inflight;
  }

  // Discovery follows the registered endpoint, never a fresh host match (PRD R6).
  const baseUrl = context.baseUrl ?? deps.registeredBaseUrl;
  const discover = deps.discover ?? discoverServer;
  const record = deps.recordStatus ?? recordStatus;

  const promise = (async (): Promise<LocalChatModel[]> => {
    try {
      const result = await discover(deps.server, {
        baseUrl,
        apiKey,
        signal: context.signal,
        fetchImpl: deps.fetchImpl,
        unpriced: deps.unpriced,
      });
      const checkedAt = deps.now();
      const published = await publishCatalog(context, result.models, checkedAt);
      if (!published) return result.models;
      deps.state.models = result.models;
      deps.state.unpriced = result.unpriced;
      await record(deps.stateDirectory, deps.server.id, { checkedAt, ok: true });
      return result.models;
    } catch (error) {
      // A caller abort (supersede or the caller's own deadline) is not a failed check:
      // record nothing, and never let a status write mask the discovery error (PRD R16/R17).
      if (abortKind(context.signal) !== "none") throw error;
      await record(deps.stateDirectory, deps.server.id, {
        checkedAt: deps.now(),
        ok: false,
        error: message(error),
      });
      // Never return []: for a legacy provider that would replace the live models (PRD R14).
      throw error;
    }
  })();

  deps.state.inflight = promise;
  deps.state.inflightSignal = context.signal;
  try {
    return await promise;
  } finally {
    if (deps.state.inflight === promise) {
      deps.state.inflight = undefined;
      deps.state.inflightSignal = undefined;
    }
  }
}

function message(error: unknown): string {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? ` (${error.cause.message})` : "";
    return `${error.message}${cause}`;
  }
  return String(error);
}
