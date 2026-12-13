import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ModelsPublication, ModelsStoreEntry, RefreshModelsContext } from "@earendil-works/pi-ai";

import type { DiscoveryResult } from "../src/discovery.ts";
import { createProviderState, runRefresh } from "../src/refresh.ts";
import type { RefreshDeps } from "../src/refresh.ts";
import { readStatus, writeStatus } from "../src/state.ts";
import type { ServerConfig } from "../src/types.ts";
import { chatModel, tempDir, testServer } from "./support.ts";

function context(overrides: Partial<RefreshModelsContext> = {}): RefreshModelsContext {
  return {
    allowNetwork: true,
    signal: new AbortController().signal,
    publish: async () => true,
    ...overrides,
  };
}

function countingDiscover(result: DiscoveryResult | Error): {
  discover: NonNullable<RefreshDeps["discover"]>;
  calls: () => number;
} {
  let calls = 0;
  const discover = async (): Promise<DiscoveryResult> => {
    calls += 1;
    if (result instanceof Error) throw result;
    return result;
  };
  return { discover, calls: () => calls };
}

function abortError(message: string): Error {
  return Object.assign(new Error(message), { name: "AbortError" });
}

/** Deps with an inert status writer; tests that assert status inject their own. */
function baseDeps(server: ServerConfig, overrides: Partial<RefreshDeps> = {}): RefreshDeps {
  return {
    server,
    registeredBaseUrl: server.baseUrl,
    unpriced: "warn",
    state: createProviderState(),
    stateDirectory: "",
    offline: false,
    now: () => 42,
    recordStatus: async () => undefined,
    ...overrides,
  };
}

test("cache-only returns the in-memory list without a request or credential read", async () => {
  const server = testServer();
  const state = createProviderState();
  state.models = [chatModel("cached")];
  const { discover, calls } = countingDiscover(new Error("must not be called"));
  const credential = {
    type: "api_key" as const,
    get key(): never {
      throw new Error("the cache-only phase must not read the credential");
    },
  };
  const models = await runRefresh(context({ allowNetwork: false, credential }), baseDeps(server, { state, discover }));
  assert.equal(calls(), 0);
  assert.deepEqual(models.map((model) => model.id), ["cached"]);
  assert.notEqual(models, state.models, "pi gets a copy, not the array the state keeps");
});

test("cache-only keeps an authoritative empty answer", async () => {
  const server = testServer();
  const state = createProviderState();
  state.models = [];
  const deps = baseDeps(server, { state, discover: countingDiscover({ models: [], unpriced: [] }).discover });
  assert.deepEqual(await runRefresh(context({ allowNetwork: false }), deps), []);
});

test("cache-only falls back to the stored catalog as a mutable copy", async () => {
  const server = testServer();
  const stored = [chatModel("stored")];
  const deps = baseDeps(server, { discover: countingDiscover(new Error("must not be called")).discover });
  const models = await runRefresh(context({ allowNetwork: false, stored: { models: stored, checkedAt: 1 } }), deps);
  assert.deepEqual(models.map((model) => model.id), ["stored"]);
  assert.notEqual(models, stored);
  assert.deepEqual(await runRefresh(context({ allowNetwork: false }), deps), []);
});

test("PI_OFFLINE makes the network phase a no-op", async () => {
  const server = testServer();
  const state = createProviderState();
  state.models = [chatModel("cached")];
  const { discover, calls } = countingDiscover(new Error("must not be called"));
  const models = await runRefresh(context(), baseDeps(server, { state, discover, offline: true }));
  assert.equal(calls(), 0);
  assert.deepEqual(models.map((model) => model.id), ["cached"]);
});

test("network refresh is a no-op inside the TTL unless forced", async () => {
  const server = testServer();
  const now = 1_000_000_000;
  const { discover, calls } = countingDiscover({ models: [chatModel("fresh")], unpriced: [] });
  const deps = baseDeps(server, { discover, now: () => now, ttlMs: 1000 });

  const credential = { type: "api_key" as const, key: "k" };
  const fresh = await runRefresh(
    context({ credential, stored: { models: [chatModel("old")], checkedAt: now - 500 } }),
    deps,
  );
  assert.equal(calls(), 0);
  assert.deepEqual(fresh.map((model) => model.id), ["old"]);

  const forced = await runRefresh(
    context({ credential, stored: { models: [chatModel("old")], checkedAt: now - 500 }, force: true }),
    deps,
  );
  assert.equal(calls(), 1);
  assert.deepEqual(forced.map((model) => model.id), ["fresh"]);
});

test("network refresh skips the fetch without an api_key credential", async () => {
  const server = testServer();
  const state = createProviderState();
  state.models = [chatModel("cached")];
  const { discover, calls } = countingDiscover(new Error("must not be called"));
  const models = await runRefresh(context({ credential: undefined }), baseDeps(server, { state, discover }));
  assert.equal(calls(), 0);
  assert.deepEqual(models.map((model) => model.id), ["cached"]);
});

test("network refresh publishes the catalog, memory and status", async (t) => {
  const directory = await tempDir(t);
  const server = testServer();
  const state = createProviderState();
  const publications: ModelsPublication[] = [];
  const { discover } = countingDiscover({ models: [chatModel("a"), chatModel("b")], unpriced: ["b"] });
  const models = await runRefresh(
    context({
      credential: { type: "api_key", key: "llama.cpp" },
      publish: async (publication) => {
        publications.push(publication);
        return true;
      },
    }),
    baseDeps(server, { state, discover, stateDirectory: directory, recordStatus: writeStatus, now: () => 777 }),
  );
  assert.deepEqual(models.map((model) => model.id), ["a", "b"]);
  assert.equal(state.models?.length, 2);
  assert.notEqual(models, state.models, "pi gets a copy, not the array the state keeps");
  assert.deepEqual(state.unpriced, ["b"]);
  assert.equal(publications.length, 1);
  assert.deepEqual(publications[0].persist?.models.map((model) => model.id), ["a", "b"]);
  assert.equal(publications[0].persist?.checkedAt, 777);
  assert.deepEqual(await readStatus(directory, server.id), { checkedAt: 777, ok: true });
});

test("a 200 data:[] is authoritative and persists an empty catalog", async (t) => {
  const directory = await tempDir(t);
  const server = testServer();
  const state = createProviderState();
  const publications: ModelsPublication[] = [];
  const { discover } = countingDiscover({ models: [], unpriced: [] });
  const models = await runRefresh(
    context({
      credential: { type: "api_key", key: "llama.cpp" },
      publish: async (publication) => {
        publications.push(publication);
        return true;
      },
    }),
    baseDeps(server, { state, discover, stateDirectory: directory, recordStatus: writeStatus }),
  );
  assert.deepEqual(models, []);
  assert.deepEqual(state.models, []);
  assert.deepEqual(publications[0].persist?.models, []);
  const cached = await runRefresh(
    context({ allowNetwork: false, stored: { models: [chatModel("stale")] } }),
    baseDeps(server, { state, discover }),
  );
  assert.deepEqual(cached, []);
});

test("a failed network refresh throws, keeps the last list and records the error", async (t) => {
  const directory = await tempDir(t);
  const server = testServer();
  const state = createProviderState();
  state.models = [chatModel("last-good")];
  const { discover } = countingDiscover(new Error("server down"));
  await assert.rejects(
    runRefresh(
      context({ credential: { type: "api_key", key: "llama.cpp" } }),
      baseDeps(server, { state, discover, stateDirectory: directory, recordStatus: writeStatus, now: () => 7 }),
    ),
    /server down/u,
  );
  assert.deepEqual(state.models?.map((model) => model.id), ["last-good"]);
  assert.deepEqual(await readStatus(directory, server.id), { checkedAt: 7, ok: false, error: "server down" });
});

test("a status write failure never fails a good refresh or masks the discovery error", async (t) => {
  const directory = await tempDir(t);
  // A file where the state directory should be makes every status write fail.
  const notADirectory = join(directory, "status-dir");
  await writeFile(notADirectory, "", "utf8");
  const server = testServer();

  const state = createProviderState();
  const { discover } = countingDiscover({ models: [chatModel("a")], unpriced: [] });
  const models = await runRefresh(
    context({ credential: { type: "api_key", key: "k" } }),
    baseDeps(server, {
      state,
      discover,
      stateDirectory: notADirectory,
      recordStatus: undefined,
    }),
  );
  assert.deepEqual(models.map((model) => model.id), ["a"]);
  assert.equal(state.models?.length, 1, "a diagnostic write cannot fail a good refresh");

  const failing = countingDiscover(new Error("server down"));
  await assert.rejects(
    runRefresh(
      context({ credential: { type: "api_key", key: "k" } }),
      baseDeps(server, { discover: failing.discover, stateDirectory: notADirectory, recordStatus: undefined }),
    ),
    /server down/u,
    "the discovery error, not the status write error, reaches pi",
  );
});

test("a caller abort records no status and rethrows", async () => {
  const server = testServer();
  const controller = new AbortController();
  const { discover } = countingDiscover(abortError("the refresh was superseded"));
  controller.abort();
  let recorded = false;
  await assert.rejects(
    runRefresh(
      context({ credential: { type: "api_key", key: "llama.cpp" }, signal: controller.signal }),
      baseDeps(server, {
        discover,
        recordStatus: async () => {
          recorded = true;
        },
      }),
    ),
    /superseded/u,
  );
  assert.equal(recorded, false);
});

test("a superseded publication leaves memory and status alone", async () => {
  const server = testServer();
  const state = createProviderState();
  const { discover } = countingDiscover({ models: [chatModel("new")], unpriced: [] });
  let recorded = false;
  const models = await runRefresh(
    context({ credential: { type: "api_key", key: "llama.cpp" }, publish: async () => false }),
    baseDeps(server, {
      state,
      discover,
      recordStatus: async () => {
        recorded = true;
      },
    }),
  );
  assert.deepEqual(models.map((model) => model.id), ["new"]);
  assert.equal(state.models, undefined);
  assert.equal(recorded, false);
});

test("concurrent refreshes with the same signal coalesce onto one promise", async () => {
  const server = testServer();
  const state = createProviderState();
  const { discover, calls } = countingDiscover({ models: [chatModel("a")], unpriced: [] });
  const signal = new AbortController().signal;
  const deps = baseDeps(server, { state, discover });
  const first = runRefresh(context({ credential: { type: "api_key", key: "k" }, signal }), deps);
  const second = runRefresh(context({ credential: { type: "api_key", key: "k" }, signal }), deps);
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(calls(), 1, "discover must run once");
  assert.equal(r1, r2, "both callers receive the same result");
  assert.equal(state.inflight, undefined, "in-flight is cleared after settle");
});

test("the refresh uses context.baseUrl and falls back to the registered URL", async () => {
  const server = testServer({ baseUrl: "http://registered.example/v1" });
  const seen: string[] = [];
  const discover: NonNullable<RefreshDeps["discover"]> = async (_server, options) => {
    seen.push(options.baseUrl);
    return { models: [chatModel("a")], unpriced: [] };
  };
  const deps = baseDeps(server, { discover });
  await runRefresh(
    context({ credential: { type: "api_key", key: "ctx-key" }, baseUrl: "http://from-context.example/v1" }),
    deps,
  );
  await runRefresh(context({ credential: { type: "api_key", key: "ctx-key" } }), deps);
  assert.deepEqual(seen, ["http://from-context.example/v1", "http://registered.example/v1"]);
});

test("the store round-trip restores a published catalog in a later cache-only pass", async () => {
  const server = testServer();
  let snapshot: ModelsStoreEntry | undefined;
  const { discover } = countingDiscover({ models: [chatModel("x"), chatModel("y")], unpriced: [] });
  await runRefresh(
    context({
      credential: { type: "api_key", key: "k" },
      publish: async (publication) => {
        snapshot = publication.persist ?? undefined;
        return true;
      },
    }),
    baseDeps(server, { discover }),
  );
  assert.equal(snapshot?.models.length, 2);

  const restored = await runRefresh(
    context({ allowNetwork: false, stored: snapshot }),
    baseDeps(server, { discover: countingDiscover(new Error("must not be called")).discover }),
  );
  assert.deepEqual(restored.map((model) => model.id), ["x", "y"]);
});

test("the status file is one per server and written atomically", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-provider-local-status-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  await writeStatus(directory, "a", { checkedAt: 1, ok: true });
  await writeStatus(directory, "b", { checkedAt: 2, ok: false, error: "x" });
  assert.deepEqual(await readStatus(directory, "a"), { checkedAt: 1, ok: true });
  assert.deepEqual(await readStatus(directory, "b"), { checkedAt: 2, ok: false, error: "x" });
  assert.equal(await readFile(join(directory, "b.json"), "utf8"), '{"checkedAt":2,"ok":false,"error":"x"}\n');
  await writeFile(join(directory, "a.json"), "not json", "utf8");
  assert.equal(await readStatus(directory, "a"), undefined);
});
