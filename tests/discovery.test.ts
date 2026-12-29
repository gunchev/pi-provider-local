import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";

import { DEFAULT_SERVERS } from "../src/config.ts";
import { discoverServer } from "../src/discovery.ts";
import { LLAMACPP_COMPAT, TEMPLATE_THINKING_MAP } from "../src/rules.ts";
import type { LocalChatModel, ServerConfig } from "../src/types.ts";
import type { MockHandler, MockReply } from "./support.ts";
import { halogenEntry, llamaEntry, startMockServer, testServer } from "./support.ts";

interface CatalogFixture {
  catalog: unknown[];
  plainProps?: unknown;
  /** Return undefined to fall back to the 400 "model is not loaded" answer. */
  modelProps?: (id: string) => MockReply | undefined;
}

function catalogHandler(fixture: CatalogFixture): MockHandler {
  return (request) => {
    if (request.path === "/v1/models") return { json: { object: "list", data: fixture.catalog } };
    if (request.path === "/props") {
      const model = request.query.get("model");
      if (model === null) {
        return fixture.plainProps === undefined ? { status: 404 } : { json: fixture.plainProps };
      }
      return (
        fixture.modelProps?.(model) ?? {
          status: 400,
          json: { error: { code: 400, message: "model is not loaded", type: "invalid_request_error" } },
        }
      );
    }
    return { status: 404 };
  };
}

async function discover(
  t: TestContext,
  fixture: CatalogFixture | MockHandler,
  options: {
    server?: Partial<ServerConfig>;
    basePath?: string;
    unpriced?: "warn" | "exclude";
    signal?: AbortSignal;
  } = {},
) {
  const mock = await startMockServer(typeof fixture === "function" ? fixture : catalogHandler(fixture));
  t.after(() => mock.close());
  const baseUrl = `${mock.url}${options.basePath ?? "/v1"}`;
  const server = testServer({ ...options.server, baseUrl });
  const result = await discoverServer(server, {
    baseUrl,
    apiKey: server.apiKey,
    unpriced: options.unpriced,
    signal: options.signal,
    fetchImpl: fetch,
  });
  return { result, mock, server };
}

function byId(models: LocalChatModel[], id: string): LocalChatModel {
  const model = models.find((candidate) => candidate.id === id);
  assert.ok(model, `${id} must be registered`);
  return model;
}

test("router selection keeps loaded, sleeping and autoloadable models", async (t) => {
  const catalog = [
    llamaEntry("loaded-a", { status: "loaded", args: ["--ctx-size", "8192"] }),
    llamaEntry("sleeping-b", { status: "sleeping" }),
    llamaEntry("unloaded-c", { status: "unloaded" }),
    llamaEntry("failed-d", { status: "unloaded", failed: true }),
    llamaEntry("loading-e", { status: "loading" }),
    llamaEntry("decision-f", { status: "loaded", outputs: ["decisions"] }),
    llamaEntry("decision-text-g", { status: "loaded", outputs: ["decisions", "text"] }),
  ];
  const withAutoload = await discover(t, { catalog, plainProps: { models_autoload: true } });
  assert.deepEqual(
    withAutoload.result.models.map((model) => model.id),
    ["loaded-a", "sleeping-b", "unloaded-c", "decision-text-g"],
  );
  assert.equal(withAutoload.mock.requests[0].authorization, "Bearer llama.cpp");

  // An answer without the field means no, too.
  for (const plainProps of [{ models_autoload: false }, {}]) {
    const withoutAutoload = await discover(t, { catalog, plainProps });
    assert.deepEqual(
      withoutAutoload.result.models.map((model) => model.id),
      ["loaded-a", "sleeping-b", "decision-text-g"],
    );
  }
});

test("only loaded presets without a reasoning rule are asked for a chat template", async (t) => {
  const catalog = [
    llamaEntry("loaded-a", { status: "loaded" }),
    llamaEntry("sleeping-b", { status: "sleeping" }),
    llamaEntry("unloaded-c", { status: "unloaded" }),
    llamaEntry("priced-d", { status: "loaded" }),
  ];
  const { result, mock } = await discover(t, {
    catalog,
    plainProps: { models_autoload: true },
    modelProps: (id) => (id === "loaded-a" ? { json: { chat_template: "{% if enable_thinking %}" } } : undefined),
  }, {
    server: {
      overrides: [{ match: "priced-d", fields: { cost: { input: 1 } } }],
    },
  });
  assert.equal(byId(result.models, "loaded-a").reasoning, true);
  assert.deepEqual(byId(result.models, "loaded-a").thinkingLevelMap, TEMPLATE_THINKING_MAP);
  assert.equal(byId(result.models, "loaded-a").compat?.thinkingFormat, "qwen-chat-template");
  assert.equal(byId(result.models, "sleeping-b").reasoning, false);
  const propsRequests = mock.requests.filter((request) => request.path === "/props" && request.query.has("model"));
  assert.deepEqual(propsRequests.map((request) => request.url), [
    "/props?model=loaded-a&autoload=false",
    "/props?model=priced-d&autoload=false",
  ]);
});

test("an override rule's reasoning value beats the template", async (t) => {
  const catalog = [llamaEntry("loaded-a", { status: "loaded" })];
  const { result, mock } = await discover(t, {
    catalog,
    modelProps: () => ({ json: { chat_template: "enable_thinking" } }),
  }, {
    server: { overrides: [{ match: "*", fields: { reasoning: false, cost: { input: 1 } } }] },
  });
  assert.equal(byId(result.models, "loaded-a").reasoning, false);
  assert.equal(mock.requests.some((request) => request.query.has("model")), false);
});

test("a missed template degrades the model, it does not fail the refresh", async (t) => {
  const catalog = [
    llamaEntry("slow", { status: "loaded" }),
    llamaEntry("gone", { status: "loaded" }),
    llamaEntry("broken", { status: "loaded" }),
  ];
  const started = Date.now();
  const { result } = await discover(
    t,
    {
      catalog,
      modelProps: (id: string) => {
        if (id === "slow") return { delayMs: 300, json: { chat_template: "enable_thinking" } };
        if (id === "broken") return { text: '{"chat_template": "enable_' };
        return undefined;
      },
    },
    { server: { discovery: { path: "models", propsPath: "/props", timeoutMs: 100 } } },
  );
  assert.ok(Date.now() - started < 2000);
  for (const model of result.models) assert.equal(model.reasoning, false, `${model.id} without a template`);
  assert.equal(byId(result.models, "slow").compat?.thinkingFormat, undefined);
});

test("the whole-server deadline fails /models but only degrades /props", async (t) => {
  const catalog = [llamaEntry("loaded-a", { status: "loaded" })];

  // The /props request outlives the shared deadline: the model degrades.
  const propsTimeout = await discover(t, {
    catalog,
    modelProps: () => ({ delayMs: 300, json: { chat_template: "enable_thinking" } }),
  }, { server: { discovery: { path: "models", propsPath: "/props", timeoutMs: 80 } } });
  assert.equal(propsTimeout.result.models.length, 1);
  assert.equal(propsTimeout.result.models[0].reasoning, false);

  // The /models request outlives it: the server fails with a named deadline.
  const started = Date.now();
  await assert.rejects(
    discover(t, () => ({ delayMs: 300, json: { data: catalog } }), {
      server: { discovery: { path: "models", propsPath: "/props", timeoutMs: 80 } },
    }),
    /model catalog request to .* timed out after 80 ms/u,
  );
  assert.ok(Date.now() - started < 1500);
});

test("a single-model /props deadline degrades to the default context", async (t) => {
  const started = Date.now();
  const { result } = await discover(t, (request) => {
    if (request.path === "/v1/models") return { json: { data: [llamaEntry("solo")] } };
    return {
      delayMs: 300,
      json: { default_generation_settings: { n_ctx: 4096 }, chat_template: "enable_thinking" },
    };
  }, { server: { discovery: { path: "models", propsPath: "/props", timeoutMs: 80 } } });
  assert.ok(Date.now() - started < 1500);
  assert.equal(result.models[0].contextWindow, 128000);
  assert.equal(result.models[0].maxTokens, 32768);
  assert.equal(result.models[0].reasoning, false);
});

test("a failed autoload probe fails the server instead of dropping its unloaded models", async (t) => {
  const answers: [string, MockReply, RegExp][] = [
    ["an HTTP error", { status: 500 }, /HTTP 500/u],
    ["a deadline miss", { delayMs: 300, json: { models_autoload: true } }, /timed out after 80 ms/u],
    ["a truncated body", { text: '{"models_autoload": tr' }, /JSON/u],
    ["no object", { json: [] }, /not an object/u],
    ["no boolean", { json: { models_autoload: "true" } }, /"models_autoload" is not a boolean/u],
    ["null", { json: { models_autoload: null } }, /"models_autoload" is not a boolean/u],
  ];
  const catalogs = {
    "nothing loaded": [llamaEntry("a", { status: "unloaded" })],
    "one model loaded": [llamaEntry("a", { status: "unloaded" }), llamaEntry("b", { status: "loaded" })],
  };
  for (const [name, reply, reason] of answers) {
    for (const [state, catalog] of Object.entries(catalogs)) {
      await assert.rejects(
        discover(t, (request) => {
          if (request.path === "/v1/models") return { json: { data: catalog } };
          return request.query.has("model") ? { status: 400 } : reply;
        }, { server: { discovery: { path: "models", propsPath: "/props", timeoutMs: 80 } } }),
        (error: Error) => /whether the router autoloads/u.test(error.message) && reason.test(error.message),
        `${name}, ${state}`,
      );
    }
  }
});

test("the autoload probe is skipped when no model depends on it", async (t) => {
  const { result, mock } = await discover(t, {
    catalog: [
      llamaEntry("a", { status: "loaded" }),
      llamaEntry("failed", { status: "unloaded", failed: true }),
      llamaEntry("decision", { status: "unloaded", outputs: ["decisions"] }),
    ],
  });
  assert.deepEqual(result.models.map((model) => model.id), ["a"]);
  assert.equal(mock.requests.some((request) => request.path === "/props" && !request.query.has("model")), false);
});

test("a caller abort during the autoload probe still stops the refresh", async (t) => {
  const controller = new AbortController();
  const mock = await startMockServer((request) => {
    if (request.path === "/v1/models") {
      return { json: { data: [llamaEntry("unloaded-a", { status: "unloaded" })] } };
    }
    controller.abort();
    return { delayMs: 50, json: { models_autoload: true } };
  });
  t.after(() => mock.close());
  const baseUrl = `${mock.url}/v1`;
  const server = testServer({ baseUrl, discovery: { path: "models", propsPath: "/props", timeoutMs: 5000 } });
  await assert.rejects(
    discoverServer(server, { baseUrl, apiKey: "llama.cpp", signal: controller.signal, fetchImpl: fetch }),
    /aborted|abort/u,
  );
});

test("a caller abort during a template stops the refresh", async (t) => {
  const controller = new AbortController();
  const mock = await startMockServer((request) => {
    if (request.path === "/v1/models") return { json: { data: [llamaEntry("loaded-a", { status: "loaded" })] } };
    controller.abort();
    return { delayMs: 50, json: { chat_template: "enable_thinking" } };
  });
  t.after(() => mock.close());
  const baseUrl = `${mock.url}/v1`;
  const server = testServer({ baseUrl, discovery: { path: "models", propsPath: "/props", timeoutMs: 5000 } });
  await assert.rejects(
    discoverServer(server, { baseUrl, apiKey: "llama.cpp", signal: controller.signal, fetchImpl: fetch }),
    /aborted|abort/u,
  );
});

test("context window precedence follows the server, then the rule, then the default", async (t) => {
  const catalog = [
    llamaEntry("runtime", {
      status: "loaded",
      args: ["--ctx-size", "8192"],
      runtimeContext: 4096,
      trainedContext: 1048576,
    }),
    llamaEntry("flag-short", { status: "unloaded", args: ["-c", "2048"] }),
    llamaEntry("flag-long", { status: "unloaded", args: ["-ctx", "3072"] }),
    llamaEntry("rule", { status: "unloaded", trainedContext: 1048576 }),
    llamaEntry("plain", { status: "unloaded", trainedContext: 524288 }),
  ];
  const { result } = await discover(t, { catalog, plainProps: { models_autoload: true } }, {
    server: {
      overrides: [
        { match: "rule", fields: { contextWindow: 100000, cost: { input: 1 } } },
        { match: "runtime", fields: { cost: { input: 1 } } },
        { match: "flag-*", fields: { cost: { input: 1 } } },
      ],
    },
  });
  assert.equal(byId(result.models, "runtime").contextWindow, 4096);
  // maxTokens is always clamped to the resolved window.
  assert.equal(byId(result.models, "runtime").maxTokens, 4096);
  assert.equal(byId(result.models, "flag-short").contextWindow, 2048);
  // maxTokens is always clamped to the resolved window.
  assert.equal(byId(result.models, "flag-short").maxTokens, 2048);
  assert.equal(byId(result.models, "flag-long").contextWindow, 3072);
  assert.equal(byId(result.models, "rule").contextWindow, 100000);
  assert.equal(byId(result.models, "plain").contextWindow, 128000);
  assert.equal(byId(result.models, "plain").name, "plain (unpriced)");
});

test("single-model llama.cpp mode registers the sole model and reads plain /props", async (t) => {
  const catalog = [llamaEntry("solo", { trainedContext: 1048576, inputs: ["text"] })];
  const { result, mock } = await discover(t, {
    catalog,
    plainProps: {
      model_alias: "solo",
      default_generation_settings: { n_ctx: 4096 },
      chat_template: "{% if enable_thinking %}...{% endif %}",
    },
  }, {
    server: { overrides: [{ match: "solo", fields: { cost: { input: 1 }, name: "Solo" } }] },
  });
  assert.equal(result.models.length, 1);
  const model = result.models[0];
  assert.equal(model.name, "Solo");
  assert.equal(model.contextWindow, 4096);
  assert.equal(model.maxTokens, 4096);
  assert.equal(model.reasoning, true);
  assert.equal(model.compat?.thinkingFormat, "qwen-chat-template");
  assert.equal(mock.requests.some((request) => request.query.has("model")), false);
});

test("a single-model rule can switch thinking off", async (t) => {
  const { result } = await discover(t, {
    catalog: [llamaEntry("solo")],
    plainProps: {
      default_generation_settings: { n_ctx: 4096 },
      chat_template: "{% if enable_thinking %}...{% endif %}",
    },
  }, {
    server: { overrides: [{ match: "solo", fields: { reasoning: false, cost: { input: 1 } } }] },
  });
  assert.equal(result.models[0].reasoning, false);
  assert.equal(result.models[0].thinkingLevelMap, undefined);
  assert.equal(result.models[0].compat?.thinkingFormat, undefined);
});

test("single-model defaults apply when /props fails", async (t) => {
  const catalog = [llamaEntry("solo")];
  const { result } = await discover(t, { catalog, plainProps: undefined });
  assert.equal(result.models[0].contextWindow, 128000);
  assert.equal(result.models[0].maxTokens, 32768);
  assert.equal(result.models[0].reasoning, false);
});

test("a single-model decision classifier is not registered as chat", async (t) => {
  const { result } = await discover(t, {
    catalog: [llamaEntry("solo-classifier", { outputs: ["decisions"] })],
    plainProps: { default_generation_settings: { n_ctx: 4096 } },
  });
  assert.deepEqual(result, { models: [], unpriced: [] });
});

test("a status-less catalog with several entries or a mix is malformed", async (t) => {
  await assert.rejects(
    discover(t, { catalog: [llamaEntry("a"), llamaEntry("b")] }),
    /only a single-model server may omit status/u,
  );
  await assert.rejects(
    discover(t, { catalog: [llamaEntry("a"), llamaEntry("b", { status: "loaded" })] }),
    /only a single-model server may omit status/u,
  );
});

test("an empty catalog is an authoritative empty answer, not malformed", async (t) => {
  const { result } = await discover(t, { catalog: [] });
  assert.deepEqual(result, { models: [], unpriced: [] });
});

test("modalities are filtered to text and image", async (t) => {
  const catalog = [
    llamaEntry("video-only", { status: "loaded", inputs: ["video"] }),
    llamaEntry("all", { status: "loaded", inputs: ["text", "image", "video"] }),
    llamaEntry("rule-input", { status: "loaded", inputs: [] }),
  ];
  const { result } = await discover(t, { catalog }, {
    server: { overrides: [{ match: "rule-input", fields: { input: ["image"], cost: { input: 1 } } }] },
  });
  assert.deepEqual(byId(result.models, "video-only").input, ["text"]);
  assert.deepEqual(byId(result.models, "all").input, ["text", "image"]);
  assert.deepEqual(byId(result.models, "rule-input").input, ["image"]);
});

test("unpriced models are marked or dropped", async (t) => {
  const catalog = [llamaEntry("free", { status: "loaded" }), llamaEntry("priced", { status: "loaded" })];
  const overrides = [{ match: "priced", fields: { cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 } } }];
  const warn = await discover(t, { catalog }, { server: { overrides }, unpriced: "warn" });
  assert.deepEqual(warn.result.unpriced, ["free"]);
  assert.equal(byId(warn.result.models, "free").name, "free (unpriced)");
  assert.deepEqual(byId(warn.result.models, "free").cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

  const exclude = await discover(t, { catalog }, { server: { overrides }, unpriced: "exclude" });
  assert.deepEqual(exclude.result.models.map((model) => model.id), ["priced"]);
  assert.deepEqual(exclude.result.unpriced, []);
});

test("halogen registers every listed id, takes the server's limits and reads no template", async (t) => {
  const catalog = [
    halogenEntry("halogen-qwen4-35b-a3b", { runtimeContext: 131072, maxModelLen: 262144, maxTokensDefault: 8192 }),
    halogenEntry("halogen-extra", { maxModelLen: 65536, maxTokensDefault: 4096, inputs: ["text"] }),
  ];
  const { result, mock } = await discover(t, { catalog }, {
    server: { ...DEFAULT_SERVERS[1], baseUrl: "" },
  });
  assert.deepEqual(result.models.map((model) => model.id), ["halogen-qwen4-35b-a3b", "halogen-extra"]);
  const profile = byId(result.models, "halogen-qwen4-35b-a3b");
  assert.equal(profile.contextWindow, 131072);
  assert.equal(profile.maxTokens, 65536);
  assert.equal(profile.compat?.thinkingFormat, "qwen");
  assert.deepEqual(profile.thinkingLevelMap, { minimal: null, medium: null, xhigh: "xhigh", max: null });
  const extra = byId(result.models, "halogen-extra");
  assert.equal(extra.contextWindow, 65536);
  assert.equal(extra.maxTokens, 4096);
  assert.deepEqual(extra.thinkingLevelMap, undefined);

  // No /props requests at all: halogen's thinking control is API-side.
  assert.deepEqual(mock.requests.map((request) => request.path), ["/v1/models"]);
});

test("halogen falls back to its default context and output budget", async (t) => {
  const { result } = await discover(t, { catalog: [halogenEntry("halogen-bare", { inputs: ["text"] })] }, {
    server: { ...DEFAULT_SERVERS[1] },
  });
  const model = result.models[0];
  assert.equal(model.contextWindow, 262144);
  assert.equal(model.maxTokens, 8192);
  assert.deepEqual(model.input, ["text"]);
});

test("HTTP errors, malformed JSON and truncated bodies fail the server", async (t) => {
  await assert.rejects(
    discover(t, () => ({ status: 401, json: { error: { message: "invalid api key" } } })),
    (error: Error) => {
      assert.match(error.message, /HTTP 401/u);
      assert.doesNotMatch(error.message, /Bearer|llama\.cpp/u);
      return true;
    },
  );
  await assert.rejects(discover(t, () => ({ text: "not json" })), /Malformed JSON/u);
  await assert.rejects(discover(t, () => ({ text: '{"data": [{"id": "' })), /Malformed JSON/u);
  await assert.rejects(discover(t, () => ({ json: { object: "list" } })), /has no "data" array/u);
  await assert.rejects(discover(t, () => ({ json: { data: [{ object: "model" }] } })), /has no id/u);
});

test("a down server costs one deadline at most", async (t) => {
  const started = Date.now();
  await assert.rejects(
    discover(t, () => ({ delayMs: 500, json: { data: [] } }), {
      server: { discovery: { path: "models", propsPath: "/props", timeoutMs: 80 } },
    }),
    /timed out after 80 ms/u,
  );
  assert.ok(Date.now() - started < 1000);
});

test("field parity: the llamacpp-n5 fleet gets the shipped values", async (t) => {
  const catalog = [
    llamaEntry("Cloudflare_clef-flash-Q8_0", {
      status: "unloaded",
      args: ["--ctx-size", "16384"],
      outputs: ["decisions"],
    }),
    llamaEntry("Inkling_2_Mini-UD-Q4_K_XL-256K", {
      status: "unloaded",
      args: ["--ctx-size", "262144"],
      trainedContext: 1048576,
    }),
    llamaEntry("MiniCPM5_15B-A2.5B-Q4_K_M-256K", { status: "unloaded", args: ["--ctx-size", "262144"] }),
    llamaEntry("Muse_Glimmer_30B-Q4_K_M-128K", { status: "unloaded", args: ["--ctx-size", "131072"] }),
    llamaEntry("Ornith_1.5_35B-A3B-APEX-Q5_K-256K", { status: "unloaded", args: ["--ctx-size", "262144"] }),
    llamaEntry("Qwen3.8_27B-GSQ_RCO-IQ3_S-MTP-256K", {
      status: "unloaded",
      args: ["--ctx-size", "262144"],
      inputs: ["text", "image"],
    }),
    llamaEntry("Qwen4_35B-A3B-UD-Q4_K_XL-256K", {
      status: "unloaded",
      args: ["--ctx-size", "262144"],
      inputs: ["text", "image", "video"],
    }),
    llamaEntry("Spark_X2.5_4B-Q4_K_M-1M", { status: "unloaded", args: ["--ctx-size", "1048576"] }),
    llamaEntry("Spark_X2.5_4B-Q8_0-256K_1", { status: "unloaded", args: ["--ctx-size", "262144"] }),
    llamaEntry("Spark_X2.5_4B-Q8_0-256K_2", { status: "unloaded", args: ["--ctx-size", "262144"] }),
  ];
  const { result } = await discover(t, { catalog, plainProps: { models_autoload: true } }, {
    server: { ...DEFAULT_SERVERS[0] },
  });
  assert.equal(result.unpriced.length, 0);
  assert.equal(result.models.length, 9);

  // name, input, [input, output, cacheRead, cacheWrite] per MTok, contextWindow.
  const expected: [id: string, name: string, input: ("text" | "image")[], cost: number[], ctx: number][] = [
    [
      "Qwen3.8_27B-GSQ_RCO-IQ3_S-MTP-256K", "Qwen 3.8 27B GSQ-RCO IQ3_S",
      ["text", "image"], [0.09, 0.44, 0.0171, 0.09], 262144,
    ],
    ["Muse_Glimmer_30B-Q4_K_M-128K", "Muse Glimmer 30B Q4_K_M", ["text"], [0.3, 1.2, 0.04, 0.3], 131072],
    ["Spark_X2.5_4B-Q4_K_M-1M", "Spark X2.5 4B Q4_K_M 1M", ["text"], [0.032, 0.117, 0.00864, 0.032], 1048576],
    ["Spark_X2.5_4B-Q8_0-256K_1", "Spark X2.5 4B Q8_0 slot 1", ["text"], [0.032, 0.117, 0.00864, 0.032], 262144],
    ["Spark_X2.5_4B-Q8_0-256K_2", "Spark X2.5 4B Q8_0 slot 2", ["text"], [0.032, 0.117, 0.00864, 0.032], 262144],
    ["Ornith_1.5_35B-A3B-APEX-Q5_K-256K", "Ornith 1.5 35B-A3B APEX Q5_K", ["text"], [0.05, 0.7, 0.025, 0.05], 262144],
    [
      "Inkling_2_Mini-UD-Q4_K_XL-256K", "Inkling 2 Mini UD-Q4_K_XL",
      ["text"], [0.02475, 0.099, 0.01176, 0.02475], 262144,
    ],
    [
      "MiniCPM5_15B-A2.5B-Q4_K_M-256K", "MiniCPM5 15B A2.5B Q4_K_M 256K",
      ["text"], [0.032, 0.117, 0.00864, 0.032], 262144,
    ],
    [
      "Qwen4_35B-A3B-UD-Q4_K_XL-256K", "Qwen4 35B A3B UD-Q4_K_XL 256K",
      ["text", "image"], [0.024, 0.144, 0.0012, 0.024], 262144,
    ],
  ];
  for (const [id, name, input, cost, contextWindow] of expected) {
    const model = byId(result.models, id);
    assert.equal(model.name, name, `${id} name`);
    assert.deepEqual(model.input, input, `${id} input`);
    assert.deepEqual(
      [model.cost.input, model.cost.output, model.cost.cacheRead, model.cost.cacheWrite],
      cost,
      `${id} cost`,
    );
    assert.equal(model.contextWindow, contextWindow, `${id} contextWindow`);
    assert.equal(model.maxTokens, 32768, `${id} maxTokens`);
    assert.equal(model.reasoning, true, `${id} reasoning`);
    assert.equal(model.type, "chat", `${id} type`);
    assert.equal(model.api, "openai-completions");
    assert.equal(model.provider, "llamacpp-n5");
    assert.ok(model.baseUrl.endsWith("/v1"));
  }

  assert.deepEqual(byId(result.models, "Qwen3.8_27B-GSQ_RCO-IQ3_S-MTP-256K").thinkingLevelMap, {
    off: "off",
    minimal: null,
    low: "low",
    medium: "medium",
    high: null,
    xhigh: "xhigh",
    max: null,
  });
  assert.deepEqual(byId(result.models, "Qwen4_35B-A3B-UD-Q4_K_XL-256K").thinkingLevelMap, {
    off: "off",
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: "xhigh",
    max: null,
  });
  assert.deepEqual(byId(result.models, "MiniCPM5_15B-A2.5B-Q4_K_M-256K").compat, {
    ...LLAMACPP_COMPAT,
    thinkingFormat: "chat-template",
    chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } },
  });
  // A model with no thinking rule keeps the plain llama.cpp compat baseline.
  assert.deepEqual(byId(result.models, "Muse_Glimmer_30B-Q4_K_M-128K").compat, LLAMACPP_COMPAT);
  assert.equal(byId(result.models, "Muse_Glimmer_30B-Q4_K_M-128K").thinkingLevelMap, undefined);
});

test("field parity: the halogen profiles get the shipped values", async (t) => {
  const profiles = [
    {
      id: "halogen-qwen3.8-flash-next",
      name: "Qwen 3.8 Flash Next",
      cost: [0.113, 0.382, 0.0141, 0.113],
      maxTokens: 65536,
      map: { max: "max" },
    },
    {
      id: "halogen-qwen3.8-27b",
      name: "Qwen 3.8 27B",
      cost: [0.09, 0.44, 0.0171, 0.09],
      maxTokens: 65536,
      map: undefined,
    },
    {
      id: "halogen-qwen4-35b-a3b",
      name: "Qwen4 35B A3B",
      cost: [0.024, 0.144, 0.0012, 0.024],
      maxTokens: 65536,
      map: { minimal: null, medium: null, xhigh: "xhigh", max: null },
    },
  ];
  for (const profile of profiles) {
    const { result } = await discover(t, {
      catalog: [
        halogenEntry(profile.id, {
          runtimeContext: 262144,
          maxModelLen: 262144,
          maxTokensDefault: 8192,
          inputs: ["text", "image"],
        }),
      ],
    }, { server: { ...DEFAULT_SERVERS[1] } });
    const model = byId(result.models, profile.id);
    assert.equal(model.name, profile.name);
    assert.deepEqual(model.input, ["text", "image"]);
    assert.deepEqual([model.cost.input, model.cost.output, model.cost.cacheRead, model.cost.cacheWrite], profile.cost);
    assert.equal(model.contextWindow, 262144);
    assert.equal(model.maxTokens, profile.maxTokens);
    assert.equal(model.reasoning, true);
    assert.deepEqual(model.thinkingLevelMap, profile.map);
    assert.equal(model.compat?.thinkingFormat, "qwen");
    assert.equal(model.provider, "halogen-flash-server");
  }
});
