import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { DiscoveryStatus } from "./types.ts";

/**
 * One file per server, so a concurrent writer refreshing another server never
 * loses this server's last known status (PRD R12).
 */
export function statusFilePath(directory: string, id: string): string {
  return join(directory, `${id}.json`);
}

export async function readStatus(directory: string, id: string): Promise<DiscoveryStatus | undefined> {
  let text: string;
  try {
    text = await readFile(statusFilePath(directory, id), "utf8");
  } catch {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return undefined;
    const record = value as Record<string, unknown>;
    if (typeof record.checkedAt !== "number" || typeof record.ok !== "boolean") return undefined;
    return {
      checkedAt: record.checkedAt,
      ok: record.ok,
      ...(typeof record.error === "string" ? { error: record.error } : {}),
    };
  } catch {
    return undefined;
  }
}

let temporaryCounter = 0;

/** Atomic write-and-rename; a partial file is never visible to a reader. */
export async function writeStatus(directory: string, id: string, status: DiscoveryStatus): Promise<void> {
  await mkdir(directory, { recursive: true });
  const target = statusFilePath(directory, id);
  const temporary = `${target}.${process.pid}.${temporaryCounter++}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(status)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Best-effort status write (PRD R16).
 *
 * Status is a diagnostic: a failed write must never fail a good refresh, and it
 * must never replace the discovery error the failed branch is about to rethrow.
 */
export async function recordStatus(directory: string, id: string, status: DiscoveryStatus): Promise<void> {
  try {
    await writeStatus(directory, id, status);
  } catch {
    // Reporting a diagnostic is not worth losing the refresh for.
  }
}
