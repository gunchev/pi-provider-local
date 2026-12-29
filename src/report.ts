import type { ModelCost } from "@earendil-works/pi-ai";

import type { LoadResult } from "./config.ts";
import type { DiscoveryStatus } from "./types.ts";

export interface ReportModel {
  id: string;
  name: string;
  cost: ModelCost;
  contextWindow: number;
  maxTokens: number;
}

/** One line of the /local report (PRD R13). */
export interface ReportServer {
  id: string;
  enabled: boolean;
  /** Whether this session has a registration; config changes need /reload. */
  registered: boolean;
  url: string;
  /** Set only by a refresh in this run; undefined offline or before any check. */
  reachable?: boolean;
  error?: string;
  lastStatus?: DiscoveryStatus;
  models: ReportModel[];
  unmatchedRules: string[];
}

export interface LocalReport {
  hostname: string;
  offline: boolean;
  servers: ReportServer[];
  unpriced: string[];
  /** Registered in this session, but the config file has since switched them off or lost them. */
  inUseUntilReload: string[];
  /** Off, but pi has models for them from `models.json`, which this extension leaves alone (PRD R21). */
  offButInModelsJson: string[];
}

/** What is wrong in the config file and which servers that switches off (PRD R2, R16). */
export function formatConfigMistakes({ errors, brokenServers }: LoadResult): string {
  const lines = ["pi-provider-local: mistakes in the config file; fix them, then restart pi or run /reload:"];
  lines.push(...errors.map((error) => `  ${oneLine(error)}`));
  if (brokenServers.length > 0) lines.push(`  off because of a mistake: ${brokenServers.join(", ")}`);
  return lines.join("\n");
}

export function formatLocalReport(report: LocalReport): string {
  const lines = [`pi-provider-local on ${report.hostname} (${report.offline ? "offline" : "online"})`];
  const disabled: string[] = [];
  for (const server of report.servers) {
    if (!server.enabled) {
      disabled.push(server.id);
      continue;
    }
    lines.push(`  ${server.id} — ${server.url} — ${serverState(server)}`);
    if (server.models.length === 0) {
      lines.push("    (no models)");
      continue;
    }
    for (const model of server.models) {
      lines.push(
        `    ${model.id} — ${model.name} — ${formatCost(model.cost)} per MTok — ` +
          `ctx ${model.contextWindow} — max ${model.maxTokens}`,
      );
    }
  }
  if (disabled.length > 0) lines.push(`disabled: ${disabled.join(", ")}`);
  if (report.inUseUntilReload.length > 0) lines.push(`in use until /reload: ${report.inUseUntilReload.join(", ")}`);
  if (report.offButInModelsJson.length > 0) {
    lines.push(`off here, but models.json gives pi models for: ${report.offButInModelsJson.join(", ")}`);
  }

  const unmatched = report.servers.flatMap((server) =>
    server.unmatchedRules.map((rule) => `${server.id} "${rule}"`),
  );
  if (unmatched.length > 0) lines.push(`unmatched rules: ${unmatched.join(", ")}`);
  if (report.unpriced.length > 0) {
    lines.push(`unpriced models (no cost rule, priced at zero): ${report.unpriced.join(", ")}`);
  }
  return lines.join("\n");
}

function serverState(server: ReportServer): string {
  if (!server.registered) return "not registered in this session (run /reload)";
  if (server.reachable === true) return "reachable";
  if (server.reachable === false) return `unreachable: ${oneLine(server.error ?? "refresh failed")}`;
  if (server.lastStatus) {
    const outcome = server.lastStatus.ok ? "ok" : oneLine(server.lastStatus.error ?? "failed");
    return `last checked ${formatWhen(server.lastStatus.checkedAt)}: ${outcome}`;
  }
  if (server.models.length > 0) return "cached models (offline)";
  return "not checked";
}

function formatCost(cost: ModelCost): string {
  const cache = `cache ${rate(cost.cacheRead)}/${rate(cost.cacheWrite)}`;
  return `$${rate(cost.input)}/$${rate(cost.output)} (${cache})`;
}

function rate(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(4)));
}

function formatWhen(timestamp: number): string {
  return `${new Date(timestamp).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

function oneLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}
