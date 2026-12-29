import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

import { InMemoryModelsStore } from "@earendil-works/pi-ai";
import type { Credential, ModelsPublication, RefreshModelsContext } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRegistry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import extension from "../src/extension.ts";
import type { LocalProviderOptions } from "../src/extension.ts";
import { readStatus, writeStatus } from "../src/state.ts";
import type { MockHandler, MockReply } from "./support.ts";
import {
  captureStderr,
  chatModel,
  fakePi,
  halogenEntry,
  llamaEntry,
  makeRuntime,
  settleRegistration,
  startMockServer,
  tempDir,
  writeConfigFile,
} from "./support.ts";

const PROVIDER = "test-router";

/** Tests never touch the shipped servers: keep their ids but switch them off. */
const SHIPPED_OFF = [
  { id: "llamacpp-n5", enabled: false },
  { id: "halogen-flash-server", enabled: false },
];

/** A valid entry for a server that nothing contacts. */
const TEST_ENTRY = { id: PROVIDER, engine: "llamacpp", baseUrl: "http://127.0.0.1:1/v1", apiKey: "llama.cpp" };

function routerConfig(baseUrl: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    servers: [
      ...SHIPPED_OFF,
      {
        id: PROVIDER,
        name: "Test router",
        engine: "llamacpp",
        baseUrl: `${baseUrl}/v1`,
        apiKey: "llama.cpp",
        discovery: { timeoutMs: 1000 },
        ...extra,
      },
    ],
  };
}

async function launch(
  t: TestContext,
  options: {
    handler: MockHandler;
    config: (baseUrl: string) => unknown;
    options?: Partial<LocalProviderOptions>;
    env?: Record<string, string | undefined>;
    modelsJson?: unknown;
  },
) {
  const directory = await tempDir(t);
  const mock = await startMockServer(options.handler);
  t.after(() => mock.close());
  const configPath = await writeConfigFile(directory, options.config(mock.url));
  const pi = fakePi();
  const stderr = captureStderr();
  const providerOptions: LocalProviderOptions = {
    configPath,
    stateDirectory: join(directory, "state"),
    hostname: "test-host",
    env: options.env ?? {},
    stderr: stderr.write,
    ...options.options,
  };
  await extension(pi.api, providerOptions);
  return { directory, mock, pi, stderr, configPath, providerOptions };
}

function catalog(models: unknown[]): MockHandler {
  return (request) => {
    if (request.path.endsWith("/models")) return { json: { data: models } };
    return { status: 400, json: { error: { message: "model is not loaded" } } };
  };
}

function refreshContext(overrides: Partial<RefreshModelsContext> = {}): RefreshModelsContext {
  return {
    allowNetwork: false,
    signal: new AbortController().signal,
    stored: undefined,
    credential: undefined,
    publish: async () => true,
    ...overrides,
  };
}

function commandContext(runtime: Awaited<ReturnType<typeof makeRuntime>>, notify: string[]): ExtensionCommandContext {
  return {
    hasUI: true,
    mode: "tui",
    signal: undefined,
    modelRegistry: new ModelRegistry(runtime),
    ui: { notify: (message: string) => notify.push(message) },
  } as unknown as ExtensionCommandContext;
}

async function runLocal(
  pi: ReturnType<typeof fakePi>,
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
): Promise<string> {
  const handler = pi.commands.get("local")?.handler;
  assert.ok(handler, "/local must be registered");
  const notified: string[] = [];
  await handler("", commandContext(runtime, notified));
  return notified.join("\n");
}

test("the extension exports a factory", () => {
  assert.equal(typeof extension, "function");
});

test("the factory registers every enabled server and primes its models", async (t) => {
  const { pi, mock, directory } = await launch(t, {
    handler: catalog([
      llamaEntry("model-a", { status: "loaded", args: ["--ctx-size", "8192"] }),
      llamaEntry("model-b", { status: "sleeping" }),
    ]),
    config: (baseUrl) => routerConfig(baseUrl, {
      overrides: [
        { match: "model-a", fields: { name: "Model A", cost: { input: 1, output: 5 } } },
        { match: "model-b", fields: { name: "Model B", cost: { input: 1, output: 5 } } },
      ],
    }),
  });
  assert.equal(pi.providers.length, 1);
  const registration = pi.providers[0];
  assert.equal(registration.id, PROVIDER);
  assert.equal(registration.config.name, "Test router");
  assert.equal(registration.config.baseUrl, `${mock.url}/v1`);
  assert.equal(registration.config.apiKey, "llama.cpp");
  assert.equal(registration.config.api, "openai-completions");
  assert.deepEqual(registration.config.models?.map((model) => model.id), ["model-a", "model-b"]);
  assert.equal(registration.config.models?.[0].name, "Model A");
  assert.equal(typeof registration.config.refreshModels, "function");
  assert.equal(mock.requests[0].authorization, "Bearer llama.cpp");

  const status = await readStatus(join(directory, "state"), PROVIDER);
  assert.equal(status?.ok, true);
  assert.ok((status?.checkedAt ?? 0) > 0);
});

test("a disabled server is neither registered nor probed", async (t) => {
  const { pi, mock } = await launch(t, {
    handler: catalog([llamaEntry("model-a", { status: "loaded" })]),
    config: (baseUrl) => ({
      servers: [
        ...SHIPPED_OFF,
        { id: PROVIDER, engine: "llamacpp", baseUrl: `${baseUrl}/v1`, apiKey: "llama.cpp", enabled: false },
      ],
    }),
  });
  assert.deepEqual(pi.providers, []);
  assert.equal(mock.requests.length, 0);
  assert.ok(pi.commands.has("local"));
});

test("urlsByHost resolves the registered endpoint from the hostname", async (t) => {
  const { pi, mock } = await launch(t, {
    handler: catalog([llamaEntry("model-a", { status: "loaded" })]),
    config: (baseUrl) => ({
      servers: [
        ...SHIPPED_OFF,
        {
          id: PROVIDER,
          engine: "llamacpp",
          baseUrl: "http://127.0.0.1:1/v1",
          urlsByHost: { "test-host.lab.c00l.one": `${baseUrl}/v1` },
          apiKey: "llama.cpp",
        },
      ],
    }),
    options: { hostname: "test-host.lab.c00l.one" },
  });
  assert.equal(pi.providers[0].config.baseUrl, `${mock.url}/v1`);
  assert.equal(pi.providers[0].config.models?.length, 1);
});

test("the factory prime is parallel and bounded by the per-server deadline", async (t) => {
  const directory = await tempDir(t);
  const hanging = await startMockServer(() => ({ delayMs: 400, json: { data: [] } }));
  const failing = await startMockServer(() => ({ status: 503 }));
  t.after(() => hanging.close());
  t.after(() => failing.close());
  const configPath = await writeConfigFile(directory, {
    servers: [
      ...SHIPPED_OFF,
      {
        id: "slow",
        engine: "llamacpp",
        baseUrl: `${hanging.url}/v1`,
        apiKey: "llama.cpp",
        discovery: { timeoutMs: 100 },
      },
      {
        id: "down",
        engine: "llamacpp",
        baseUrl: `${failing.url}/v1`,
        apiKey: "llama.cpp",
        discovery: { timeoutMs: 100 },
      },
    ],
  });
  const pi = fakePi();
  const started = Date.now();
  await extension(pi.api, { configPath, stateDirectory: join(directory, "state"), env: {}, stderr: () => undefined });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1500, `factory took ${elapsed} ms`);
  assert.deepEqual(pi.providers.map((provider) => provider.id).sort(), ["down", "slow"]);
  for (const provider of pi.providers) assert.deepEqual(provider.config.models, []);
});

test("a down server is still registered and never throws the factory", async (t) => {
  const { pi, stderr, directory } = await launch(t, {
    handler: () => ({ status: 503 }),
    config: (baseUrl) => routerConfig(baseUrl),
  });
  assert.equal(pi.providers.length, 1);
  assert.deepEqual(pi.providers[0].config.models, []);
  assert.deepEqual(stderr.lines, []);
  const runtime = await makeRuntime(directory);
  runtime.registerProvider(pi.providers[0].id, pi.providers[0].config);
  await settleRegistration(runtime);
  const report = await runLocal(pi, runtime);
  assert.match(report, /unreachable: HTTP 503/u);
});

test("PI_OFFLINE registers every provider without a single request", async (t) => {
  const { pi, mock, directory } = await launch(t, {
    handler: catalog([llamaEntry("model-a", { status: "loaded" })]),
    config: (baseUrl) => routerConfig(baseUrl),
    env: { PI_OFFLINE: "0" },
  });
  assert.equal(pi.providers.length, 1);
  assert.deepEqual(pi.providers[0].config.models, []);
  assert.deepEqual(mock.requests, []);
  assert.equal(await readStatus(join(directory, "state"), PROVIDER), undefined);
});

test("a pi-resolved apiKey form skips the factory fetch and still registers", async (t) => {
  for (const apiKey of ["!cat $HOME/.pi/agent/bin/local.key", "$LOCAL_API_KEY"]) {
    const { pi, mock } = await launch(t, {
      handler: catalog([llamaEntry("model-a", { status: "loaded" })]),
      config: (baseUrl) => routerConfig(baseUrl, { apiKey }),
    });
    assert.equal(pi.providers.length, 1, apiKey);
    assert.equal(pi.providers[0].config.apiKey, apiKey, "the form is kept for pi to resolve");
    assert.deepEqual(pi.providers[0].config.models, [], "the literal form is never sent as a bearer token");
    assert.deepEqual(mock.requests, [], apiKey);
  }
});

/** Starts the extension offline on a config text and returns what it registered and reported. */
async function startOffline(t: TestContext, text: string) {
  const directory = await tempDir(t);
  const configPath = join(directory, "pi-provider-local.json");
  await writeFile(configPath, text, "utf8");
  const pi = fakePi();
  const stderr = captureStderr();
  await extension(pi.api, {
    configPath,
    stateDirectory: join(directory, "state"),
    env: { PI_OFFLINE: "1" },
    stderr: stderr.write,
  });
  return { directory, pi, stderr, ids: pi.providers.map((provider) => provider.id) };
}

test("a server with a mistake in its entry is not registered, and the others are", async (t) => {
  const { pi, stderr, ids } = await startOffline(t, JSON.stringify({
    servers: [
      { id: "llamacpp-n5", enabled: false, note: "x" },
      { id: PROVIDER, engine: "gufo" },
    ],
  }));
  assert.deepEqual(ids, ["halogen-flash-server"]);
  assert.match(stderr.lines.join("\n"), /unknown field "note"/u);
  assert.match(stderr.lines.join("\n"), /"gufo" is not supported until phase 2/u);
  assert.match(stderr.lines.join("\n"), /off because of a mistake: llamacpp-n5, test-router/u);
  assert.ok(pi.commands.has("local"));
});

test("a config file that is not JSON registers no server and says why", async (t) => {
  const { pi, stderr, ids } = await startOffline(t, "{ not json");
  assert.deepEqual(ids, []);
  assert.match(stderr.lines.join("\n"), /pi-provider-local\.json: invalid JSON/u);
  assert.match(stderr.lines.join("\n"), /off because of a mistake: llamacpp-n5, halogen-flash-server/u);
  assert.ok(pi.commands.has("local"));
});

test("a config file that cannot be read registers no server and says why", async (t) => {
  const directory = await tempDir(t);
  const pi = fakePi();
  const stderr = captureStderr();
  // A directory where the file should be makes readFile fail with EISDIR.
  const configPath = join(directory, "pi-provider-local.json");
  await mkdir(configPath);
  await extension(pi.api, {
    configPath,
    stateDirectory: join(directory, "state"),
    env: { PI_OFFLINE: "1" },
    stderr: stderr.write,
  });
  assert.deepEqual(pi.providers, []);
  assert.match(stderr.lines.join("\n"), /EISDIR|illegal operation on a directory/u);
});

test("the TUI shows the config mistakes once at session start", async (t) => {
  const { pi, stderr } = await startOffline(t, JSON.stringify({
    servers: [{ id: "halogen-flash-server", note: "x" }],
  }));
  const reported = stderr.lines.length;
  const notified: [string, string][] = [];
  const ctx = { hasUI: true, ui: { notify: (text: string, type: string) => notified.push([text, type]) } };
  const handler = pi.handlers.get("session_start");
  assert.ok(handler);
  handler({ reason: "startup" }, ctx);
  handler({ reason: "new" }, ctx);
  assert.equal(notified.length, 1);
  assert.match(notified[0][0], /unknown field "note"/u);
  assert.match(notified[0][0], /off because of a mistake: halogen-flash-server/u);
  assert.equal(notified[0][1], "warning");
  assert.equal(stderr.lines.length, reported);
});

test("without a UI the config mistakes are not repeated at session start", async (t) => {
  const { pi, stderr } = await startOffline(t, "{ not json");
  const reported = stderr.lines.length;
  assert.ok(reported > 0);
  pi.handlers.get("session_start")?.({ reason: "startup" }, { hasUI: false, ui: { notify: () => undefined } });
  assert.equal(stderr.lines.length, reported);
});

test("the cache-only phase reads no credential and no network", async (t) => {
  const { pi, mock } = await launch(t, {
    handler: catalog([llamaEntry("model-a", { status: "loaded" })]),
    config: (baseUrl) => routerConfig(baseUrl),
  });
  const refresh = pi.providers[0].config.refreshModels;
  assert.ok(refresh);
  const requestsBefore = mock.requests.length;
  const aborted = new AbortController();
  aborted.abort();
  const credential = {
    type: "api_key" as const,
    get key(): never {
      throw new Error("the cache-only phase must not read the credential");
    },
  };
  const context = refreshContext({
    allowNetwork: false,
    // An aborted caller does not matter: the cache-only phase makes no request.
    signal: aborted.signal,
    credential,
  });
  const models = await refresh(context);
  assert.deepEqual(models.map((model) => model.id), ["model-a"]);
  assert.equal(mock.requests.length, requestsBefore);
});

test("the cache-only phase falls back to the stored catalog, as a copy", async (t) => {
  const { pi } = await launch(t, {
    handler: catalog([llamaEntry("model-a", { status: "loaded" })]),
    config: (baseUrl) => routerConfig(baseUrl),
    env: { PI_OFFLINE: "1" },
  });
  const refresh = pi.providers[0].config.refreshModels;
  assert.ok(refresh);
  const storedModels = [chatModel("stored")];
  const models = await refresh(refreshContext({ stored: { models: storedModels, checkedAt: 1 } }));
  assert.equal(models?.length, 1);
  assert.notEqual(models, storedModels);
  assert.equal(models?.[0].name, "stored");

  const empty = await refresh(refreshContext());
  assert.deepEqual(empty, []);
});

test("the network phase honours the TTL, force, and persists a non-empty catalog", async (t) => {
  const now = 1_700_000_000_000;
  const { pi, mock } = await launch(t, {
    handler: catalog([llamaEntry("model-a", { status: "loaded" })]),
    config: (baseUrl) => routerConfig(baseUrl),
    options: { now: () => now },
  });
  const refresh = pi.providers[0].config.refreshModels;
  assert.ok(refresh);
  const publications: ModelsPublication[] = [];
  const publish = async (publication: ModelsPublication) => {
    publications.push(publication);
    return true;
  };
  const credential: Credential = { type: "api_key", key: "llama.cpp" };

  const catalogRequests = () => mock.requests.filter((request) => request.path.endsWith("/models")).length;
  const before = catalogRequests();
  const fresh = await refresh(
    refreshContext({ allowNetwork: true, credential, stored: { models: [], checkedAt: now - 60_000 }, publish }),
  );
  assert.deepEqual(fresh?.map((model) => model.id), ["model-a"]);
  assert.equal(catalogRequests(), before);

  const forced = await refresh(
    refreshContext({
      allowNetwork: true,
      force: true,
      credential,
      stored: { models: [], checkedAt: now - 60_000 },
      publish,
    }),
  );
  assert.deepEqual(forced?.map((model) => model.id), ["model-a"]);
  assert.equal(catalogRequests(), before + 1);
  assert.equal(publications.length, 1);
  assert.deepEqual(publications[0].persist?.models.map((model) => model.id), ["model-a"]);
  assert.equal(publications[0].persist?.checkedAt, now);
});

test("a 200 with data:[] is authoritative and persists an empty catalog", async (t) => {
  const now = 1_700_000_000_000;
  const { pi } = await launch(t, {
    handler: catalog([]),
    config: (baseUrl) => routerConfig(baseUrl),
    options: { now: () => now },
  });
  const refresh = pi.providers[0].config.refreshModels;
  assert.ok(refresh);
  const publications: ModelsPublication[] = [];
  const models = await refresh(
    refreshContext({
      allowNetwork: true,
      force: true,
      credential: { type: "api_key", key: "llama.cpp" },
      publish: async (publication) => {
        publications.push(publication);
        return true;
      },
    }),
  );
  assert.deepEqual(models, []);
  assert.deepEqual(publications[0].persist?.models, []);
  // The in-memory authoritative-empty answer wins over a later stored catalog.
  const cached = await refresh(refreshContext({ stored: { models: [chatModel("stale")], checkedAt: now } }));
  assert.deepEqual(cached, []);
});

test("a failed network refresh throws and keeps the last list", async (t) => {
  const directory = await tempDir(t);
  const store = new InMemoryModelsStore();
  const mock = await startMockServer(catalog([llamaEntry("model-a", { status: "loaded" })]));
  const configPath = await writeConfigFile(directory, routerConfig(mock.url));
  const pi = fakePi();
  await extension(pi.api, {
    configPath,
    stateDirectory: join(directory, "state"),
    hostname: "test-host",
    env: {},
    stderr: () => undefined,
  });
  const runtime = await makeRuntime(directory, { store });
  runtime.registerProvider(pi.providers[0].id, pi.providers[0].config);
  await settleRegistration(runtime);

  const first = await runtime.refresh({ providers: [PROVIDER], allowNetwork: true, force: true });
  assert.equal(first.errors.size, 0);
  assert.deepEqual(runtime.getModels(PROVIDER).map((model) => model.id), ["model-a"]);

  await mock.close();
  const second = await runtime.refresh({ providers: [PROVIDER], allowNetwork: true, force: true });
  assert.ok(second.errors.has(PROVIDER));
  assert.deepEqual(runtime.getModels(PROVIDER).map((model) => model.id), ["model-a"]);
  const status = await readStatus(join(directory, "state"), PROVIDER);
  assert.equal(status?.ok, false);
  assert.match(status?.error ?? "", /HTTP 503|fetch failed|ECONNREFUSED/u);
});

test("a failed autoload probe keeps the unloaded models, and /local shows the error", async (t) => {
  let props: MockReply = { json: { models_autoload: true } };
  const { pi, directory } = await launch(t, {
    handler: (request) => request.path === "/props"
      ? props
      : { json: { data: [llamaEntry("model-a", { status: "unloaded" })] } },
    config: (baseUrl) => routerConfig(baseUrl),
  });
  const store = new InMemoryModelsStore();
  const runtime = await makeRuntime(directory, { store });
  runtime.registerProvider(pi.providers[0].id, pi.providers[0].config);
  await settleRegistration(runtime);
  assert.match(await runLocal(pi, runtime), /reachable\n {4}model-a/u);

  props = { status: 500 };
  const report = await runLocal(pi, runtime);
  assert.match(report, /unreachable: cannot tell whether the router autoloads its models: HTTP 500/u);
  assert.match(report, /model-a/u);
  const stored = await store.read(PROVIDER);
  assert.deepEqual(stored?.models.map((model) => model.id), ["model-a"]);
  assert.equal((await readStatus(join(directory, "state"), PROVIDER))?.ok, false);
});

test("the store round-trip serves a later offline run", async (t) => {
  const directory = await tempDir(t);
  const store = new InMemoryModelsStore();
  const mock = await startMockServer(
    catalog([llamaEntry("model-a", { status: "loaded" }), llamaEntry("model-b", { status: "sleeping" })]),
  );
  t.after(() => mock.close());
  const configPath = await writeConfigFile(directory, routerConfig(mock.url));
  const stateDirectory = join(directory, "state");

  const online = fakePi();
  await extension(online.api, { configPath, stateDirectory, hostname: "test-host", env: {}, stderr: () => undefined });
  const first = await makeRuntime(directory, { store });
  first.registerProvider(online.providers[0].id, online.providers[0].config);
  await settleRegistration(first);
  await first.refresh({ providers: [PROVIDER], allowNetwork: true, force: true });
  assert.equal((await store.read(PROVIDER))?.models.length, 2);

  // A later offline run: the factory primes nothing, the cache-only phase restores the store.
  const offline = fakePi();
  await extension(offline.api, {
    configPath,
    stateDirectory,
    hostname: "test-host",
    env: { PI_OFFLINE: "1" },
    stderr: () => undefined,
  });
  const second = await makeRuntime(directory, { store });
  second.registerProvider(offline.providers[0].id, offline.providers[0].config);
  await settleRegistration(second);
  await second.refresh({ providers: [PROVIDER], allowNetwork: false });
  assert.deepEqual(second.getModels(PROVIDER).map((model) => model.id), ["model-a", "model-b"]);
});

test("/local forces a refresh, persists it, and reports metadata and diagnostics", async (t) => {
  const directory = await tempDir(t);
  const store = new InMemoryModelsStore();
  let empty = false;
  const mock = await startMockServer((request) => {
    if (request.path === "/v1/models") {
      const data = empty ? [] : [llamaEntry("model-a", { status: "loaded", args: ["--ctx-size", "8192"] })];
      return { json: { data } };
    }
    return { status: 400, json: {} };
  });
  t.after(() => mock.close());
  const configPath = await writeConfigFile(directory, routerConfig(mock.url, {
    overrides: [
      {
        match: "model-a",
        fields: { name: "Model A", cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 } },
      },
      { match: "Gone_*", fields: { reasoning: true } },
    ],
  }));
  const pi = fakePi();
  await extension(pi.api, {
    configPath,
    stateDirectory: join(directory, "state"),
    hostname: "test-host",
    env: {},
    stderr: () => undefined,
  });
  const runtime = await makeRuntime(directory, { store, modelsJson: {} });
  runtime.registerProvider(pi.providers[0].id, pi.providers[0].config);
  await settleRegistration(runtime);

  const report = await runLocal(pi, runtime);
  assert.match(report, /pi-provider-local on test-host \(online\)/u);
  assert.match(report, /test-router — http:\/\/127\.0\.0\.1:\d+\/v1 — reachable/u);
  assert.match(report, /model-a — Model A — \$2\/\$10 \(cache 0\.2\/2\.5\) per MTok — ctx 8192 — max 8192/u);
  assert.match(report, /unmatched rules: test-router "Gone_\*"/u);
  assert.equal((await store.read(PROVIDER))?.models.length, 1);

  empty = true;
  const second = await runLocal(pi, runtime);
  assert.match(second, /\(no models\)/u);
  assert.deepEqual((await store.read(PROVIDER))?.models, []);
  assert.deepEqual(runtime.getModels(PROVIDER), []);
});

test("/local marks unpriced models and warns about them", async (t) => {
  const { pi, directory } = await launch(t, {
    handler: catalog([llamaEntry("free", { status: "loaded" })]),
    config: (baseUrl) => routerConfig(baseUrl),
  });
  const runtime = await makeRuntime(directory);
  runtime.registerProvider(pi.providers[0].id, pi.providers[0].config);
  await settleRegistration(runtime);
  const report = await runLocal(pi, runtime);
  assert.match(report, /free \(unpriced\)/u);
  assert.match(report, /unpriced models \(no cost rule, priced at zero\): test-router\/free/u);
});

test("the session-start notice carries the factory prime's unpriced warning", async (t) => {
  const { pi, stderr } = await launch(t, {
    handler: catalog([llamaEntry("free", { status: "loaded" })]),
    config: (baseUrl) => routerConfig(baseUrl),
  });
  const handler = pi.handlers.get("session_start");
  assert.ok(handler);
  handler({ reason: "startup" }, { hasUI: false, ui: { notify: () => undefined } });
  assert.equal(stderr.lines.length, 1);
  assert.match(stderr.lines[0], /no cost rule for test-router\/free; priced at zero/u);
});

test("/local re-reads the config for display only", async (t) => {
  const { pi, directory, mock } = await launch(t, {
    handler: catalog([llamaEntry("model-a", { status: "loaded" })]),
    config: (baseUrl) => routerConfig(baseUrl, { overrides: [{ match: "model-a", fields: { cost: { input: 1 } } }] }),
  });
  const runtime = await makeRuntime(directory);
  runtime.registerProvider(pi.providers[0].id, pi.providers[0].config);
  await settleRegistration(runtime);
  await writeConfigFile(directory, {
    servers: [
      ...SHIPPED_OFF,
      {
        id: PROVIDER,
        engine: "llamacpp",
        baseUrl: `${mock.url}/v1`,
        apiKey: "llama.cpp",
        enabled: false,
      },
    ],
  });
  const requestsBefore = mock.requests.length;
  const report = await runLocal(pi, runtime);
  assert.match(report, /disabled: .*test-router/u);
  assert.equal(mock.requests.length, requestsBefore);
  // Registration is untouched: the provider is still known to the runtime.
  assert.equal(runtime.getProvider(PROVIDER) !== undefined, true);
});

test("/local names a server that the changed config switches off as in use until /reload", async (t) => {
  const { pi, directory } = await launch(t, {
    handler: catalog([llamaEntry("model-a", { status: "loaded" })]),
    config: (baseUrl) => routerConfig(baseUrl),
  });
  const runtime = await makeRuntime(directory);
  runtime.registerProvider(pi.providers[0].id, pi.providers[0].config);
  await settleRegistration(runtime);
  assert.doesNotMatch(await runLocal(pi, runtime), /until \/reload/u);
  const changes = {
    disabled: JSON.stringify({ servers: [...SHIPPED_OFF, { ...TEST_ENTRY, enabled: false }] }),
    broken: JSON.stringify({ servers: [...SHIPPED_OFF, { ...TEST_ENTRY, note: "x" }] }),
    removed: JSON.stringify({ servers: SHIPPED_OFF }),
    "no JSON": "{ not json",
  };
  for (const [change, text] of Object.entries(changes)) {
    await writeFile(join(directory, "pi-provider-local.json"), text, "utf8");
    // The shipped servers were off from the start, so only this one is still in use.
    const report = await runLocal(pi, runtime);
    assert.match(report, /^in use until \/reload: test-router$/mu, change);
    assert.doesNotMatch(report, /models\.json/u, change);
  }
});

test("/local does not count a registration that pi refused", async (t) => {
  const { pi, directory } = await launch(t, {
    handler: catalog([]),
    config: (baseUrl) => routerConfig(baseUrl),
    env: { PI_OFFLINE: "1" },
  });
  // pi takes the registrations after the factory has returned; this entry makes it refuse the one here.
  const runtime = await makeRuntime(directory, { modelsJson: { providers: { [PROVIDER]: { oauth: "radius" } } } });
  assert.throws(() => runtime.registerProvider(pi.providers[0].id, pi.providers[0].config), /"baseUrl" is required/u);
  assert.match(await runLocal(pi, runtime), /test-router — .* — not registered in this session \(run \/reload\)$/mu);
  await writeConfigFile(directory, { servers: SHIPPED_OFF });
  assert.doesNotMatch(await runLocal(pi, runtime), /until \/reload/u);
});

test("/local says when pi has the models of an off server from models.json", async (t) => {
  const { pi, directory } = await launch(t, {
    handler: catalog([]),
    config: () => ({
      servers: [...SHIPPED_OFF, { ...TEST_ENTRY, note: "x" }],
    }),
    env: { PI_OFFLINE: "1" },
  });
  const { baseUrl, apiKey } = TEST_ENTRY;
  const entry = { baseUrl, apiKey, api: "openai-completions", models: [{ id: "static" }] };
  const modelsJson = { providers: { "llamacpp-n5": entry, [PROVIDER]: entry } };
  const runtime = await makeRuntime(directory, { modelsJson });
  const report = await runLocal(pi, runtime);
  assert.match(report, /^off here, but models\.json gives pi models for: llamacpp-n5, test-router$/mu);
  assert.doesNotMatch(report, /until \/reload/u);
  // An enabled server that this session did not register is no registration of ours either.
  await writeConfigFile(directory, { servers: [...SHIPPED_OFF, TEST_ENTRY] });
  assert.match(await runLocal(pi, runtime), /test-router — .* — not registered in this session \(run \/reload\)$/mu);
});

test("/reload takes away a server that the changed config switches off", async (t) => {
  const directory = await tempDir(t);
  const mock = await startMockServer(catalog([llamaEntry("model-a", { status: "loaded" })]));
  t.after(() => mock.close());
  const configPath = await writeConfigFile(directory, routerConfig(mock.url));
  const options = { configPath, stateDirectory: join(directory, "state"), env: {}, stderr: () => undefined };
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    extensionFactories: [(pi) => extension(pi, options)],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    resourceLoader,
    modelRuntime: await makeRuntime(directory),
    sessionManager: SessionManager.inMemory(),
  });
  t.after(() => session.dispose());
  await session.bindExtensions({});
  const models = () => session.modelRuntime.getModelsOfType("chat", PROVIDER).map((model) => model.id);
  assert.deepEqual(models(), ["model-a"]);

  const on = JSON.stringify(routerConfig(mock.url));
  const changes = {
    disabled: JSON.stringify(routerConfig(mock.url, { enabled: false })),
    broken: JSON.stringify(routerConfig(mock.url, { note: "x" })),
    removed: JSON.stringify({ servers: SHIPPED_OFF }),
    "no JSON": "{ not json",
  };
  for (const [change, text] of Object.entries(changes)) {
    await writeFile(configPath, text, "utf8");
    await session.reload();
    assert.equal(session.modelRuntime.getProvider(PROVIDER), undefined, change);
    assert.deepEqual(models(), [], change);
    await writeFile(configPath, on, "utf8");
    await session.reload();
    assert.deepEqual(models(), ["model-a"], `on again after: ${change}`);
  }
});

test("a session that ends takes no server away from the others on the same model runtime", async (t) => {
  const { pi } = await startOffline(t, "{}");
  const taken: string[] = [];
  Object.assign(pi.api, { unregisterProvider: (id: string) => taken.push(id) });
  const handler = pi.handlers.get("session_shutdown");
  assert.ok(handler);
  handler({ reason: "quit" }, {});
  assert.deepEqual(taken, []);
  handler({ reason: "reload" }, {});
  assert.deepEqual(taken, ["llamacpp-n5", "halogen-flash-server"]);
});

test("/local names the servers that are off because of a config mistake", async (t) => {
  const { pi, directory } = await launch(t, {
    handler: catalog([llamaEntry("model-a", { status: "loaded" })]),
    config: (baseUrl) => routerConfig(baseUrl),
    env: { PI_OFFLINE: "1" },
  });
  const runtime = await makeRuntime(directory);
  runtime.registerProvider(pi.providers[0].id, pi.providers[0].config);
  await settleRegistration(runtime);

  await writeConfigFile(directory, {
    servers: [{ id: "llamacpp-n5", enabled: false }, { id: "halogen-flash-server", enabled: false, note: "x" }],
  });
  const entryMistake = await runLocal(pi, runtime);
  assert.match(entryMistake, /unknown field "note"/u);
  assert.match(entryMistake, /off because of a mistake: halogen-flash-server$/mu);
  // Only the server that the user switched off counts as disabled.
  assert.match(entryMistake, /^disabled: llamacpp-n5$/mu);

  await writeFile(join(directory, "pi-provider-local.json"), "{ not json", "utf8");
  const fileMistake = await runLocal(pi, runtime);
  assert.match(fileMistake, /invalid JSON/u);
  assert.match(fileMistake, /off because of a mistake: llamacpp-n5, halogen-flash-server$/mu);
  assert.doesNotMatch(fileMistake, /^disabled:/mu);
});

test("/local under PI_OFFLINE reports the stored status without fetching", async (t) => {
  const { pi, directory, mock } = await launch(t, {
    handler: catalog([llamaEntry("model-a", { status: "loaded" })]),
    config: (baseUrl) => routerConfig(baseUrl),
    env: { PI_OFFLINE: "1" },
  });
  await writeStatus(join(directory, "state"), PROVIDER, {
    checkedAt: Date.UTC(2026, 11, 11, 20, 15, 0),
    ok: false,
    error: "HTTP 401 Unauthorized",
  });
  const runtime = await makeRuntime(directory);
  runtime.registerProvider(pi.providers[0].id, pi.providers[0].config);
  await settleRegistration(runtime);
  const requestsBefore = mock.requests.length;
  const report = await runLocal(pi, runtime);
  assert.match(report, /\(offline\)/u);
  assert.match(report, /last checked 2026-12-11 20:15:00 UTC: HTTP 401 Unauthorized/u);
  assert.equal(mock.requests.length, requestsBefore);
});

test("the factory prime's failures are reported once per process", async (t) => {
  const { pi, stderr } = await launch(t, {
    handler: () => ({ status: 503 }),
    config: (baseUrl) => routerConfig(baseUrl),
  });
  const handler = pi.handlers.get("session_start");
  assert.ok(handler);
  const ctx = { hasUI: false, ui: { notify: () => undefined } };
  handler({ reason: "startup" }, ctx);
  handler({ reason: "reload" }, ctx);
  assert.equal(stderr.lines.length, 1);
  assert.match(stderr.lines[0], /discovery failed for test-router: HTTP 503/u);
});

test("the cache-only and network phases both leave the registry usable", async (t) => {
  const { pi } = await launch(t, {
    handler: catalog([llamaEntry("model-a", { status: "loaded" })]),
    config: (baseUrl) => routerConfig(baseUrl),
  });
  const runtime = await makeRuntime(await tempDir(t));
  runtime.registerProvider(pi.providers[0].id, pi.providers[0].config);
  await settleRegistration(runtime);
  const cached = await runtime.refresh({ providers: [PROVIDER], allowNetwork: false });
  assert.equal(cached.errors.size, 0);
  assert.deepEqual(runtime.getModels(PROVIDER).map((model) => model.id), ["model-a"]);
  const live = await runtime.refresh({ providers: [PROVIDER], allowNetwork: true, force: true });
  assert.equal(live.errors.size, 0);
  assert.deepEqual(runtime.getModels(PROVIDER).map((model) => model.id), ["model-a"]);
});

test("models.json models are discarded and modelOverrides still win", async (t) => {
  const directory = await tempDir(t);
  const mock = await startMockServer(
    catalog([llamaEntry("model-a", { status: "loaded", args: ["--ctx-size", "8192"] })]),
  );
  t.after(() => mock.close());
  const configPath = await writeConfigFile(directory, routerConfig(mock.url, {
    overrides: [{ match: "model-a", fields: { name: "Extension A", cost: { input: 1, output: 5 } } }],
  }));
  const pi = fakePi();
  await extension(pi.api, {
    configPath,
    stateDirectory: join(directory, "state"),
    hostname: "test-host",
    env: {},
    stderr: () => undefined,
  });
  const runtime = await makeRuntime(directory, {
    modelsJson: {
      providers: {
        [PROVIDER]: {
          baseUrl: `${mock.url}/v1`,
          modelOverrides: { "model-a": { name: "Override A", contextWindow: 1234, cost: { input: 7 } } },
          models: [
            {
              id: "ghost",
              api: "openai-completions",
              reasoning: false,
              input: ["text"],
              contextWindow: 4096,
              maxTokens: 4096,
            },
          ],
        },
      },
    },
  });
  runtime.registerProvider(pi.providers[0].id, pi.providers[0].config);
  await settleRegistration(runtime);
  await runtime.refresh({ providers: [PROVIDER], allowNetwork: false });
  const models = runtime.getModels(PROVIDER);
  assert.deepEqual(models.map((model) => model.id), ["model-a"]);
  assert.equal(models[0].name, "Override A");
  assert.equal(models[0].contextWindow, 1234);
  assert.equal(models[0].cost.input, 7);
  assert.equal(models[0].cost.output, 5);
});

test("a halogen profile switch replaces the model list silently", async (t) => {
  const directory = await tempDir(t);
  let profile = "halogen-qwen4-35b-a3b";
  const mock = await startMockServer((request) => {
    if (request.path.endsWith("/models")) {
      return { json: { data: [halogenEntry(profile, { runtimeContext: 262144, maxModelLen: 262144 })] } };
    }
    return { status: 404 };
  });
  t.after(() => mock.close());
  const configPath = await writeConfigFile(directory, {
    servers: [
      ...SHIPPED_OFF,
      {
        id: "halogen-test",
        engine: "halogen",
        baseUrl: `${mock.url}/v1`,
        apiKey: "llama.cpp",
        overrides: [
          { match: "halogen-qwen4-*", fields: { cost: { input: 1 } } },
          { match: "halogen-qwen3.8-*", fields: { cost: { input: 2 } } },
        ],
      },
    ],
  });
  const pi = fakePi();
  await extension(pi.api, {
    configPath,
    stateDirectory: join(directory, "state"),
    env: {},
    stderr: () => undefined,
  });
  const runtime = await makeRuntime(directory);
  runtime.registerProvider(pi.providers[0].id, pi.providers[0].config);
  await settleRegistration(runtime);
  assert.deepEqual(runtime.getModels("halogen-test").map((model) => model.id), ["halogen-qwen4-35b-a3b"]);

  profile = "halogen-qwen3.8-27b";
  const result = await runtime.refresh({ providers: ["halogen-test"], allowNetwork: true, force: true });
  assert.equal(result.errors.size, 0);
  assert.deepEqual(runtime.getModels("halogen-test").map((model) => model.id), ["halogen-qwen3.8-27b"]);
});

test("the same model id can live under two providers", async (t) => {
  const directory = await tempDir(t);
  const first = await startMockServer(catalog([llamaEntry("shared", { status: "loaded" })]));
  const second = await startMockServer(catalog([llamaEntry("shared", { status: "loaded" })]));
  t.after(() => first.close());
  t.after(() => second.close());
  const configPath = await writeConfigFile(directory, {
    servers: [
      ...SHIPPED_OFF,
      { id: "router-a", engine: "llamacpp", baseUrl: `${first.url}/v1`, apiKey: "llama.cpp" },
      { id: "router-b", engine: "llamacpp", baseUrl: `${second.url}/v1`, apiKey: "llama.cpp" },
    ],
  });
  const pi = fakePi();
  await extension(pi.api, { configPath, stateDirectory: join(directory, "state"), env: {}, stderr: () => undefined });
  const runtime = await makeRuntime(directory);
  for (const provider of pi.providers) runtime.registerProvider(provider.id, provider.config);
  await settleRegistration(runtime);
  const result = await runtime.refresh({ providers: ["router-a", "router-b"], allowNetwork: true, force: true });
  assert.equal(result.errors.size, 0);
  assert.deepEqual(runtime.getModels("router-a").map((model) => model.id), ["shared"]);
  assert.deepEqual(runtime.getModels("router-b").map((model) => model.id), ["shared"]);
});

test("concurrent refreshes leave a coherent catalog", async (t) => {
  const directory = await tempDir(t);
  const store = new InMemoryModelsStore();
  const mock = await startMockServer((request) => {
    if (request.path === "/v1/models") {
      return { delayMs: 20, json: { data: [llamaEntry("model-a", { status: "loaded" })] } };
    }
    return { status: 400, json: {} };
  });
  t.after(() => mock.close());
  const configPath = await writeConfigFile(directory, routerConfig(mock.url));
  const pi = fakePi();
  await extension(pi.api, {
    configPath,
    stateDirectory: join(directory, "state"),
    env: {},
    stderr: () => undefined,
  });
  const runtime = await makeRuntime(directory, { store });
  runtime.registerProvider(pi.providers[0].id, pi.providers[0].config);
  await settleRegistration(runtime);

  await Promise.all([
    runtime.refresh({ providers: [PROVIDER], allowNetwork: true, force: true }),
    runtime.refresh({ providers: [PROVIDER], allowNetwork: true, force: true }),
  ]);
  assert.deepEqual(runtime.getModels(PROVIDER).map((model) => model.id), ["model-a"]);
  assert.equal((await store.read(PROVIDER))?.models.length, 1);
});

test("the refresh phase uses the registered endpoint from the context", async (t) => {
  const { pi, mock } = await launch(t, {
    handler: catalog([llamaEntry("from-context", { status: "loaded" })]),
    config: (baseUrl) => routerConfig(baseUrl),
  });
  const refresh = pi.providers[0].config.refreshModels;
  assert.ok(refresh);
  const models = await refresh(
    refreshContext({
      allowNetwork: true,
      force: true,
      baseUrl: `${mock.url}/custom/v1`,
      credential: { type: "api_key", key: "key-from-context" },
      stored: undefined,
    }),
  );
  assert.deepEqual(models?.map((model) => model.id), ["from-context"]);
  const catalogRequests = mock.requests.filter((request) => request.path.endsWith("/models"));
  assert.equal(catalogRequests.at(-1)?.path, "/custom/v1/models");
  assert.equal(catalogRequests.at(-1)?.authorization, "Bearer key-from-context");
  // The props path stays origin-relative, outside the configured base path.
  assert.equal(mock.requests.some((request) => request.path === "/props" && request.query.has("model")), true);
});
