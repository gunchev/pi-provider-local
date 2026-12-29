import { hostname as systemHostname } from "node:os";

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import { describeError } from "pi-provider-kit";

import { configFilePath, isLiteralApiKey, loadConfig, resolveServerUrl, stateDirectory } from "./config.ts";
import { discoverServer } from "./discovery.ts";
import type { ReportModel, ReportServer } from "./report.ts";
import { formatConfigMistakes, formatLocalReport } from "./report.ts";
import { createProviderState, runRefresh } from "./refresh.ts";
import type { ProviderState } from "./refresh.ts";
import { rulesFor, resolveOverride, unmatchedUserRules } from "./rules.ts";
import { readStatus, recordStatus } from "./state.ts";
import type { FetchLike } from "./types.ts";

const NAME = "pi-provider-local";

export interface LocalProviderOptions {
  /** Test seam; production uses `<agent dir>/pi-provider-local.json`. */
  configPath?: string;
  /** Test seam; production uses `<agent dir>/pi-provider-local-state`. */
  stateDirectory?: string;
  /** Test seam; production uses `os.hostname()`. */
  hostname?: string;
  /** Test seam; production uses the global fetch. */
  fetch?: FetchLike;
  /** Test seam; production uses `process.env` (PI_OFFLINE). */
  env?: Record<string, string | undefined>;
  /** Test seam; production uses `Date.now`. */
  now?: () => number;
  /** Diagnostics channel; production writes to stderr (PRD R16). */
  stderr?: (text: string) => void;
}

interface Dependencies {
  configPath: string;
  stateDirectory: string;
  hostname: string;
  fetch: FetchLike;
  env: Record<string, string | undefined>;
  now: () => number;
  stderr: (text: string) => void;
}

/**
 * Registers the local OpenAI-compatible servers. The factory always registers
 * every enabled server and primes models with one bounded fetch per server; it
 * never throws, because a throw discards every registration from the extension
 * (PRD R12).
 */
export default async function localProviderExtension(
  pi: ExtensionAPI,
  options: LocalProviderOptions = {},
): Promise<void> {
  const dependencies: Dependencies = {
    configPath: options.configPath ?? configFilePath(getAgentDir()),
    stateDirectory: options.stateDirectory ?? stateDirectory(getAgentDir()),
    hostname: options.hostname ?? systemHostname(),
    fetch: options.fetch ?? fetch,
    env: options.env ?? process.env,
    now: options.now ?? Date.now,
    stderr: options.stderr ??
      ((text) => {
        try {
          process.stderr.write(`${text}\n`);
        } catch {
          // A closed stderr must not turn a diagnostic into a factory failure.
        }
      }),
  };
  const offline = dependencies.env.PI_OFFLINE !== undefined;
  let startupReported = false;

  try {
    const loaded = await loadConfig(dependencies.configPath);
    const configMistakes = loaded.errors.length > 0 ? formatConfigMistakes(loaded) : undefined;
    if (configMistakes) dependencies.stderr(configMistakes);
    const file = loaded.config;
    const enabled = file.servers.filter((server) => server.enabled);
    const states = new Map<string, ProviderState>();
    const urls = new Map<string, string>();
    for (const server of enabled) {
      states.set(server.id, createProviderState());
      urls.set(server.id, resolveServerUrl(server, dependencies.hostname));
    }
    const primeFailures = new Map<string, string>();

    // Prime every enabled server in parallel (PRD R12). The factory prime writes
    // the in-memory list and the status file; it never persists to the store, and
    // a failed server contributes no models but is still registered.
    await Promise.all(
      enabled.map(async (server) => {
        const state = states.get(server.id);
        const baseUrl = urls.get(server.id);
        // pi resolves `!command`/`$ENV` keys itself; sending one as a bearer would be wrong (PRD R2).
        if (!state || !baseUrl || offline || !isLiteralApiKey(server.apiKey)) return;
        try {
          const result = await discoverServer(server, {
            baseUrl,
            apiKey: server.apiKey,
            fetchImpl: dependencies.fetch,
            unpriced: file.unpriced,
          });
          state.models = result.models;
          state.unpriced = result.unpriced;
          await recordStatus(dependencies.stateDirectory, server.id, { checkedAt: dependencies.now(), ok: true });
        } catch (error) {
          const reason = describeError(error);
          primeFailures.set(server.id, reason);
          await recordStatus(
            dependencies.stateDirectory,
            server.id,
            { checkedAt: dependencies.now(), ok: false, error: reason },
          );
        }
      }),
    );

    const registeredIds = new Set<string>();
    for (const server of enabled) {
      const state = states.get(server.id);
      const baseUrl = urls.get(server.id);
      if (!state || !baseUrl) continue;
      const registration: ProviderConfig = {
        name: server.name,
        baseUrl,
        apiKey: server.apiKey,
        api: server.api,
        models: state.models ?? [],
        refreshModels: (context) =>
          runRefresh(context, {
            server,
            registeredBaseUrl: baseUrl,
            unpriced: file.unpriced,
            state,
            stateDirectory: dependencies.stateDirectory,
            offline,
            now: dependencies.now,
            fetchImpl: dependencies.fetch,
          }),
      };
      try {
        pi.registerProvider(server.id, registration);
        registeredIds.add(server.id);
      } catch (error) {
        dependencies.stderr(`${NAME}: ${server.id}: registration failed: ${describeError(error)}`);
      }
    }

    const emit = (ctx: Pick<ExtensionContext, "hasUI" | "ui">, text: string, type: "info" | "warning" = "info") => {
      if (ctx.hasUI) ctx.ui.notify(text, type);
      else dependencies.stderr(text);
    };

    const buildReport = async (ctx: ExtensionCommandContext): Promise<string> => {
      // pi's own record: it takes a registration only after the factory has returned, and may refuse it.
      // Unlike getProvider() it leaves out the providers that are only in models.json.
      const isRegistered = (id: string) => ctx.modelRegistry.getRegisteredProviderConfig(id) !== undefined;
      // Display only: server/URL/key/enabled changes need /reload (PRD R13).
      const current = await loadConfig(dependencies.configPath);
      const display = current.config;
      const refreshable = display.servers.filter((server) => server.enabled);
      const errors = new Map<string, string>();
      if (!offline && refreshable.length > 0) {
        try {
          // The single refresh path: force:true so the TTL cannot gate it; it persists too.
          const result = await ctx.modelRegistry.refresh({
            providers: refreshable.map((server) => server.id),
            allowNetwork: true,
            force: true,
            signal: ctx.signal,
          });
          for (const [id, error] of result.errors) errors.set(id, describeError(error));
        } catch (error) {
          return `${NAME}: refresh failed: ${describeError(error)}`;
        }
      }

      const servers: ReportServer[] = [];
      const unpriced: string[] = [];
      for (const server of display.servers) {
        // Named with the mistake above the report; "disabled" is for what the user switched off.
        if (current.brokenServers.includes(server.id)) continue;
        const models = ctx.modelRegistry.getModelsOfType("chat", server.id);
        const ids = models.map((model) => model.id);
        const rules = rulesFor(server);
        if (server.enabled && display.unpriced === "warn") {
          for (const id of ids) {
            if (resolveOverride(rules, id).cost === undefined) unpriced.push(`${server.id}/${id}`);
          }
        }
        const registered = isRegistered(server.id);
        servers.push({
          id: server.id,
          enabled: server.enabled,
          registered,
          url: resolveServerUrl(server, dependencies.hostname),
          reachable: server.enabled && registered && !offline ? !errors.has(server.id) : undefined,
          error: errors.get(server.id),
          lastStatus: await readStatus(dependencies.stateDirectory, server.id),
          models: models.map((model): ReportModel => ({
            id: model.id,
            name: model.name,
            cost: model.cost,
            contextWindow: model.contextWindow,
            maxTokens: model.maxTokens,
          })),
          unmatchedRules: server.enabled ? unmatchedUserRules(server, ids) : [],
        });
      }
      const on = new Set(refreshable.map((server) => server.id));
      const off = new Set([...display.servers.map((server) => server.id), ...current.brokenServers]);
      const report = formatLocalReport({
        hostname: dependencies.hostname,
        offline,
        servers,
        unpriced,
        inUseUntilReload: [...registeredIds].filter((id) => !on.has(id) && isRegistered(id)),
        offButInModelsJson: [...off].filter((id) =>
          !on.has(id) && !isRegistered(id) && ctx.modelRegistry.getModelsOfType("chat", id).length > 0
        ),
      });
      return current.errors.length > 0 ? `${formatConfigMistakes(current)}\n${report}` : report;
    };

    try {
      pi.registerCommand("local", {
        description: "List local providers, URLs and models; force a catalog refresh",
        handler: async (_args, ctx) => {
          emit(ctx, await buildReport(ctx));
        },
      });
    } catch (error) {
      dependencies.stderr(`${NAME}: /local registration failed: ${describeError(error)}`);
    }

    const onSessionStart = (_event: unknown, ctx: ExtensionContext): void => {
      // pi already reports failed provider refreshes; the config mistakes, the factory prime's
      // failures and the unpriced warning are ours to report, once per process (PRD R16, R19).
      if (startupReported) return;
      startupReported = true;
      const notices: string[] = [];
      // Without a UI this would only repeat what the factory wrote to stderr.
      if (configMistakes && ctx.hasUI) notices.push(configMistakes);
      if (primeFailures.size > 0) {
        const failures = [...primeFailures].map(([id, error]) => `${id}: ${error}`);
        notices.push(`${NAME}: discovery failed for ${failures.join("; ")}`);
      }
      if (file.unpriced === "warn") {
        const unpriced = [...states].flatMap(([id, state]) => state.unpriced.map((model) => `${id}/${model}`));
        if (unpriced.length > 0) {
          notices.push(`${NAME}: no cost rule for ${unpriced.join(", ")}; priced at zero`);
        }
      }
      if (notices.length > 0) emit(ctx, notices.join("\n"), "warning");
    };
    try {
      pi.on("session_start", onSessionStart);
    } catch (error) {
      dependencies.stderr(`${NAME}: session_start registration failed: ${describeError(error)}`);
    }

    // pi keeps an extension's providers over a /reload, so a server that the changed config
    // disables, breaks or no longer has would stay in use (PRD R13). At any other end of a
    // session there is nothing to replace, and other sessions may share its model runtime.
    const onSessionShutdown = (event: { reason: string }): void => {
      if (event.reason !== "reload") return;
      for (const id of registeredIds) pi.unregisterProvider(id);
    };
    try {
      pi.on("session_shutdown", onSessionShutdown);
    } catch (error) {
      dependencies.stderr(`${NAME}: session_shutdown registration failed: ${describeError(error)}`);
    }
  } catch (error) {
    // The factory must never throw: a throw discards every registration (PRD R12).
    dependencies.stderr(`${NAME}: startup failed: ${describeError(error)}`);
  }
}
