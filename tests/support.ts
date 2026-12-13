import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import type { MockServerFunction } from "pi-provider-kit/testing";

import type { LocalChatModel, ServerConfig } from "../src/types.ts";

export { startMockServer } from "pi-provider-kit/testing";
export type { MockReply, MockServerFunction } from "pi-provider-kit/testing";

/** The request-to-reply callback the kit's mock server accepts. */
export type MockHandler = MockServerFunction;

export async function tempDir(t: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pi-provider-local-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

export async function writeConfigFile(directory: string, value: unknown): Promise<string> {
  const path = join(directory, "pi-provider-local.json");
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return path;
}

async function writeModelsJson(directory: string, value: unknown = {}): Promise<string> {
  const path = join(directory, "models.json");
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return path;
}

/** A ModelRuntime on a temp models.json and an injected store, with no startup fetch. */
export async function makeRuntime(
  directory: string,
  options: { store?: InMemoryModelsStore; modelsJson?: unknown } = {},
): Promise<ModelRuntime> {
  const modelsPath = await writeModelsJson(directory, options.modelsJson ?? {});
  return ModelRuntime.create({
    modelsPath,
    modelsStore: options.store ?? new InMemoryModelsStore(),
    credentials: new InMemoryCredentialStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
}

export interface FakeCommand {
  description?: string;
  handler: (args: string, context: unknown) => Promise<void>;
}

/**
 * ModelRuntime.registerProvider starts an unawaited cache-only refresh that
 * supersedes (aborts) a refresh started concurrently. The refresh begins after
 * an async models.json load, so wait for its generation bump and for the
 * controller/publication maps to drain before starting a test's own refresh.
 */
export async function settleRegistration(runtime: ModelRuntime): Promise<void> {
  const internals = (runtime as unknown as {
    models: {
      refreshControllers: Map<string, unknown>;
      publicationChains: Map<string, unknown>;
      refreshGenerations: Map<string, number>;
    };
  }).models;
  const before = new Map(internals.refreshGenerations);
  const delay = () => new Promise((resolve) => setTimeout(resolve, 2));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const bumped = [...internals.refreshGenerations].some(([id, generation]) => before.get(id) !== generation);
    if (bumped || internals.refreshControllers.size > 0) break;
    await delay();
  }
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (internals.refreshControllers.size === 0 && internals.publicationChains.size === 0) return;
    await delay();
  }
  throw new Error("the registration refresh did not settle");
}

export interface FakePi {
  api: ExtensionAPI;
  providers: { id: string; config: ProviderConfig }[];
  commands: Map<string, FakeCommand>;
  handlers: Map<string, (event: unknown, context: unknown) => unknown>;
}

/** Records what the factory registers; nothing else of pi is needed. */
export function fakePi(): FakePi {
  const providers: FakePi["providers"] = [];
  const commands = new Map<string, FakeCommand>();
  const handlers = new Map<string, (event: unknown, context: unknown) => unknown>();
  const api = {
    registerProvider: (id: string, config: ProviderConfig) => {
      providers.push({ id, config });
    },
    registerCommand: (name: string, options: FakeCommand) => {
      commands.set(name, options);
    },
    on: (event: string, handler: (event: unknown, context: unknown) => unknown) => {
      handlers.set(event, handler);
      return () => undefined;
    },
  } as unknown as ExtensionAPI;
  return { api, providers, commands, handlers };
}

export function captureStderr(): { lines: string[]; write: (text: string) => void } {
  const lines: string[] = [];
  return {
    lines,
    write: (text: string) => {
      lines.push(text);
    },
  };
}

/** A server config with test defaults; override only what the test cares about. */
export function testServer(overrides: Partial<ServerConfig> = {}): ServerConfig {
  return {
    id: "test-router",
    name: "test-router",
    engine: "llamacpp",
    baseUrl: "http://127.0.0.1:1/v1",
    urlsByHost: {},
    apiKey: "llama.cpp",
    api: "openai-completions",
    enabled: true,
    discovery: { path: "models", propsPath: "/props", timeoutMs: 1000 },
    overrides: [],
    ...overrides,
  };
}

/** A complete runtime chat model, for store entries in tests. */
export function chatModel(id: string, provider = "test-router"): LocalChatModel {
  return {
    type: "chat",
    id,
    name: id,
    api: "openai-completions",
    provider,
    baseUrl: "http://127.0.0.1:1/v1",
    input: ["text"],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 10,
  };
}

export function llamaEntry(
  id: string,
  options: {
    status?: string;
    args?: string[];
    failed?: boolean;
    inputs?: string[];
    outputs?: string[];
    runtimeContext?: number;
    trainedContext?: number;
  } = {},
): Record<string, unknown> {
  return {
    id,
    object: "model",
    ...(options.status === undefined
      ? {}
      : { status: { value: options.status, args: options.args ?? [], failed: options.failed ?? false } }),
    architecture: {
      input_modalities: options.inputs ?? ["text"],
      output_modalities: options.outputs ?? ["text"],
    },
    ...(options.runtimeContext ? { meta: { n_ctx: options.runtimeContext } } : {}),
    ...(options.trainedContext ? { context_length: options.trainedContext } : {}),
  };
}

export function halogenEntry(
  id: string,
  options: {
    inputs?: string[];
    outputs?: string[];
    runtimeContext?: number;
    maxModelLen?: number;
    maxTokensDefault?: number;
  } = {},
): Record<string, unknown> {
  return {
    id,
    object: "model",
    architecture: {
      input_modalities: options.inputs ?? ["text", "image"],
      output_modalities: options.outputs ?? ["text"],
    },
    ...(options.runtimeContext ? { meta: { n_ctx: options.runtimeContext } } : {}),
    ...(options.maxModelLen ? { max_model_len: options.maxModelLen } : {}),
    ...(options.maxTokensDefault ? { max_tokens_default: options.maxTokensDefault } : {}),
  };
}
