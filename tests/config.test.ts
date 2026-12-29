import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

import {
  DEFAULT_SERVERS,
  configFilePath,
  isLiteralApiKey,
  loadConfig,
  parseConfig,
  resolveServerUrl,
  stateDirectory,
} from "../src/config.ts";
import type { LoadResult } from "../src/config.ts";
import { tempDir } from "./support.ts";

/** A minimal valid server entry; override only the fields under test. */
function entry(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: "x", engine: "llamacpp", baseUrl: "http://h/v1", apiKey: "k", ...extra };
}

function configText(servers: unknown[], unpriced?: string): string {
  return JSON.stringify(unpriced === undefined ? { servers } : { servers, unpriced });
}

/** Writes the text to a config file of its own and loads it. */
async function load(t: TestContext, text: string): Promise<LoadResult & { path: string }> {
  const path = join(await tempDir(t), "config.json");
  await writeFile(path, text, "utf8");
  return { ...(await loadConfig(path)), path };
}

/** Which servers the loaded config has, and whether each one is on. */
function switches(loaded: LoadResult): Record<string, boolean> {
  return Object.fromEntries(loaded.config.servers.map((server) => [server.id, server.enabled]));
}

test("a missing config file yields the shipped defaults", async (t) => {
  const directory = await tempDir(t);
  const loaded = await loadConfig(join(directory, "absent.json"));
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.config.unpriced, "warn");
  assert.deepEqual(
    loaded.config.servers.map((server) => server.id),
    ["llamacpp-n5", "halogen-flash-server"],
  );
  assert.equal(loaded.config.servers[0].baseUrl, "http://172.31.250.3:8081/v1");
  assert.equal(loaded.config.servers[1].baseUrl, "http://172.31.250.7:8731/v1");
  assert.deepEqual(loaded.config.servers[1].urlsByHost, { "n5-pro": "http://10.20.30.2:8731/v1" });
  assert.equal(loaded.config.servers[0].apiKey, "llama.cpp");
  assert.deepEqual(loaded.config.servers[0].overrides, []);
  assert.ok(loaded.config.servers[0].discovery.timeoutMs > 0);
});

test("JSONC line comments, block comments and trailing commas are accepted", async (t) => {
  const directory = await tempDir(t);
  const path = join(directory, "config.json");
  await writeFile(
    path,
    `{
  // the router
  /* a block comment
     spanning lines */
  "servers": [
    { "id": "halogen-flash-server", "enabled": false, },
  ],
  "unpriced": "exclude",
}
`,
    "utf8",
  );
  const loaded = await loadConfig(path);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.config.unpriced, "exclude");
  assert.equal(loaded.config.servers[1].enabled, false);
  assert.equal(loaded.config.servers[1].engine, "halogen");
});

test("every mistake in the file is reported with its path", async (t) => {
  const loaded = await load(t, JSON.stringify({ servers: [{ id: "x", engine: "gufo" }], extra: 1 }));
  assert.ok(loaded.errors.some((error) => error.includes('unknown field "extra"')));
  assert.ok(loaded.errors.some((error) => error.includes('engine "gufo" is not supported')));
  assert.ok(loaded.errors.every((error) => error.startsWith(loaded.path)));
});

test("a file that cannot be used switches the shipped servers off", async (t) => {
  // Nobody knows which servers such a file switches off or moves to another address.
  const cases: [string, RegExp][] = [
    ["{ not json", /invalid JSON/u],
    ["", /invalid JSON/u],
    ["[]", /expected a JSON object/u],
    ['{ "servers": { "id": "halogen-flash-server", "enabled": false } }', /"servers" must be an array/u],
    ['{ "servers": null }', /"servers" must be an array/u],
  ];
  for (const [text, expected] of cases) {
    const loaded = await load(t, text);
    assert.deepEqual(switches(loaded), { "llamacpp-n5": false, "halogen-flash-server": false }, text);
    assert.deepEqual(loaded.brokenServers, ["llamacpp-n5", "halogen-flash-server"], text);
    assert.equal(loaded.errors.length, 1, text);
    assert.match(loaded.errors[0], expected);
  }
});

test("a mistake outside the server entries switches no server off", async (t) => {
  const cases = [
    JSON.stringify({ servers: [], note: "x" }),
    JSON.stringify({ servers: [], unpriced: "ignore" }),
    JSON.stringify({ servers: [{ enabled: false }] }),
  ];
  for (const text of cases) {
    const loaded = await load(t, text);
    assert.deepEqual(switches(loaded), { "llamacpp-n5": true, "halogen-flash-server": true }, text);
    assert.deepEqual(loaded.brokenServers, [], text);
    assert.equal(loaded.errors.length, 1, text);
  }
});

test("the PRD's example config parses as documented", () => {
  const config = parseConfig(`{ "servers": [
      { "id": "halogen-flash-server", "enabled": false },
      { "id": "llamacpp-test", "engine": "llamacpp",
        "baseUrl": "http://127.0.0.1:8080/v1", "apiKey": "llama.cpp" } ],
    "unpriced": "warn" }`);
  assert.equal(config.unpriced, "warn");
  assert.deepEqual(config.servers.map((server) => server.id), ["llamacpp-n5", "halogen-flash-server", "llamacpp-test"]);
  assert.equal(config.servers[1].enabled, false);
  assert.equal(config.servers[2].name, "llamacpp-test");
  assert.equal(config.servers[2].api, "openai-completions");
});

test("a shipped server merges field by field and arrays replace", () => {
  const config = parseConfig(
    JSON.stringify({
      servers: [
        {
          id: "halogen-flash-server",
          name: "halogen",
          urlsByHost: { "ms-s1-max": "http://10.20.30.3:8731/v1" },
          discovery: { timeoutMs: 500 },
          overrides: [{ match: "halogen-*", fields: { reasoning: true } }],
        },
      ],
    }),
  );
  const halogen = config.servers[1];
  assert.equal(halogen.name, "halogen");
  assert.equal(halogen.baseUrl, "http://172.31.250.7:8731/v1");
  assert.equal(halogen.apiKey, "llama.cpp");
  assert.equal(halogen.discovery.timeoutMs, 500);
  assert.equal(halogen.discovery.path, "models");
  // urlsByHost merges per key, overrides replace wholesale.
  assert.deepEqual(halogen.urlsByHost, {
    "n5-pro": "http://10.20.30.2:8731/v1",
    "ms-s1-max": "http://10.20.30.3:8731/v1",
  });
  assert.equal(halogen.overrides.length, 1);
});

test("a new server must set engine, baseUrl and apiKey", () => {
  assert.throws(
    () => parseConfig(JSON.stringify({ servers: [{ id: "new-router", engine: "llamacpp" }] })),
    /new servers must set "baseUrl"[\s\S]*new servers must set "apiKey"/u,
  );
  const config = parseConfig(
    JSON.stringify({
      servers: [
        { id: "new-router", engine: "llamacpp", baseUrl: "http://127.0.0.1:8080/v1/", apiKey: "llama.cpp" },
      ],
    }),
  );
  const server = config.servers[2];
  assert.equal(server.name, "new-router");
  assert.equal(server.baseUrl, "http://127.0.0.1:8080/v1");
  assert.equal(server.enabled, true);
  assert.deepEqual(server.discovery, { path: "models", propsPath: "/props", timeoutMs: 3000 });
  assert.deepEqual(server.overrides, []);
});

test("unknown fields are rejected at every level", () => {
  const cases: [string, RegExp][] = [
    [JSON.stringify({ servers: [], extra: 1 }), /unknown field "extra"/u],
    [configText([entry({ nope: 1 })]), /unknown field "nope"/u],
    [configText([entry({ discovery: { path: "m", ttl: 1 } })]), /discovery: unknown field "ttl"/u],
    [configText([entry({ discovery: { ttlMs: 1000 } })]), /discovery: unknown field "ttlMs"/u],
    [configText([entry({ overrides: [{ match: "*", extra: 1, fields: {} }] })]), /unknown field "extra"/u],
    [
      configText([entry({ overrides: [{ match: "*", fields: { reasoning: true, temperature: 1 } }] })]),
      /unknown field "fields\.temperature"/u,
    ],
  ];
  for (const [text, expected] of cases) assert.throws(() => parseConfig(text), expected);
});

test("reserved, duplicate and malformed ids are rejected", () => {
  const base = { engine: "llamacpp", baseUrl: "http://h/v1", apiKey: "k" };
  assert.throws(() => parseConfig(configText([{ id: "llama.cpp", ...base }])), /reserved provider id/u);
  assert.throws(() => parseConfig(configText([{ id: "llamacpp", ...base }])), /reserved provider id/u);
  assert.throws(
    () =>
      parseConfig(
        JSON.stringify({
          servers: [
            { id: "dup", ...base },
            { id: "dup", ...base },
          ],
        }),
      ),
    /duplicate server id "dup"/u,
  );
  assert.throws(() => parseConfig(configText([{ id: "../evil", ...base }])), /"id" must be a provider id/u);
});

test("an entry that repeats an id or takes a reserved one is reported for that alone", async (t) => {
  const again = await load(t, configText([{ id: "llamacpp-n5" }, { id: "llamacpp-n5", note: "x" }]));
  assert.deepEqual(again.errors.map((error) => error.split(": ").at(-1)), ['duplicate server id "llamacpp-n5"']);
  const reserved = await load(t, configText([{ id: "openai", note: "x" }]));
  assert.deepEqual(reserved.errors.map((error) => error.split(": ").at(-1)), ['"openai" is a reserved provider id']);
});

test("ids pi already knows are reserved, so a typo cannot replace a provider", () => {
  const base = { engine: "llamacpp", baseUrl: "http://h/v1", apiKey: "k" };
  for (const id of ["openai", "anthropic", "opper", "zai-coding-cn", "llama.cpp", "llamacpp"]) {
    assert.throws(() => parseConfig(configText([{ id, ...base }])), /reserved provider id/u, id);
  }
  // A local id may still be prefixed with a built-in name.
  assert.equal(parseConfig(configText([{ id: "openai-local", ...base }])).servers.length, 3);
});

test("a mistake in a shipped server's entry switches that server off, and only that one", async (t) => {
  const mistakes: [string, Record<string, unknown>][] = [
    ["an unknown field", { note: "x" }],
    ["an unknown field beside enabled: false", { enabled: false, note: "x" }],
    ["a disable switch of the wrong type", { enabled: "false" }],
    ["another address and an unknown field", { baseUrl: "http://127.0.0.1:9/v1", note: "x" }],
    ["a bad value", { discovery: { timeoutMs: 0 } }],
    ["a bad override rule", { overrides: [{ match: "*", fields: { maxTokens: -1 } }] }],
  ];
  for (const [name, fields] of mistakes) {
    const loaded = await load(t, configText([{ id: "halogen-flash-server", ...fields }]));
    assert.deepEqual(switches(loaded), { "llamacpp-n5": true, "halogen-flash-server": false }, name);
    assert.deepEqual(loaded.brokenServers, ["halogen-flash-server"], name);
    assert.equal(loaded.errors.length, 1, name);
  }
});

test("a mistake in one entry leaves the other entries as configured", async (t) => {
  const loaded = await load(t, configText([
    { id: "halogen-flash-server", enabled: false },
    { id: "llamacpp-test", engine: "llamacpp", baseUrl: "http://127.0.0.1:8080/v1", apiKey: "llama.cpp" },
    { id: "broken", engine: "llamacpp", baseUrl: "not a url", apiKey: "k" },
  ]));
  assert.deepEqual(switches(loaded), { "llamacpp-n5": true, "halogen-flash-server": false, "llamacpp-test": true });
  assert.equal(loaded.config.servers[2].baseUrl, "http://127.0.0.1:8080/v1");
  // The server that the user disabled is not off because of a mistake.
  assert.deepEqual(loaded.brokenServers, ["broken"]);
  assert.equal(loaded.errors.length, 1);
  assert.match(loaded.errors[0], /"broken".*"baseUrl" must be an absolute/u);
});

test("two entries for one server switch it off, because they may contradict each other", async (t) => {
  const loaded = await load(t, configText([
    { id: "halogen-flash-server" },
    { id: "halogen-flash-server", enabled: false },
    entry({ id: "custom" }),
    entry({ id: "custom", enabled: false }),
  ]));
  assert.deepEqual(switches(loaded), { "llamacpp-n5": true, "halogen-flash-server": false });
  assert.deepEqual(loaded.brokenServers, ["halogen-flash-server", "custom"]);
  assert.equal(loaded.errors.length, 2);
});

test("a refused reserved id is not named as a server that is off", async (t) => {
  // `openai` keeps working: it is pi's own provider and never came from this file.
  const loaded = await load(t, configText([entry({ id: "openai" }), entry({ id: "openai" })]));
  assert.deepEqual(switches(loaded), { "llamacpp-n5": true, "halogen-flash-server": true });
  assert.deepEqual(loaded.brokenServers, []);
  assert.equal(loaded.errors.length, 2);
});

test("only a literal apiKey is sent by the factory", () => {
  assert.equal(isLiteralApiKey("llama.cpp"), true);
  assert.equal(isLiteralApiKey("  sk-local-123  "), true);
  assert.equal(isLiteralApiKey("!cat $HOME/.pi/agent/bin/local.key"), false);
  assert.equal(isLiteralApiKey("$LOCAL_API_KEY"), false);
  assert.equal(isLiteralApiKey(""), false);
});

test("keys, engines, api and unpriced values are validated", () => {
  const base = { id: "x", engine: "llamacpp", baseUrl: "http://h/v1" };
  assert.throws(() => parseConfig(configText([{ ...base, apiKey: "" }])), /"apiKey" must be a non-empty/u);
  assert.throws(() => parseConfig(JSON.stringify({ servers: [{ ...base, apiKey: "k", engine: "gufo" }] })), /gufo/u);
  assert.throws(() => parseConfig(configText([{ ...base, apiKey: "k", engine: "vllm" }])), /"engine" must be one/u);
  assert.throws(
    () => parseConfig(JSON.stringify({ servers: [{ ...base, apiKey: "k", api: "anthropic-messages" }] })),
    /"api" must be "openai-completions"/u,
  );
  assert.throws(() => parseConfig(JSON.stringify({ servers: [], unpriced: "ignore" })), /"unpriced" must be/u);
  const empty = parseConfig(JSON.stringify({ servers: [] }));
  assert.equal(empty.unpriced, "warn");
  assert.equal(empty.servers.length, 2);
});

test("baseUrl must be an absolute http(s) URL", () => {
  assert.throws(() => parseConfig(configText([entry({ baseUrl: "ftp://h/v1" })])), /"baseUrl" must be an absolute/u);
  assert.throws(() => parseConfig(configText([entry({ baseUrl: "not a url" })])), /"baseUrl" must be an absolute/u);
});

test("urlsByHost keys are lowercased", () => {
  const config = parseConfig(
    JSON.stringify({
      servers: [
        {
          id: "x",
          engine: "halogen",
          baseUrl: "http://h/v1",
          apiKey: "k",
          urlsByHost: { "N5-Pro.Lab.C00L.ONE": "http://10.20.30.9:8731/v1" },
        },
      ],
    }),
  );
  assert.deepEqual(config.servers[2].urlsByHost, { "n5-pro.lab.c00l.one": "http://10.20.30.9:8731/v1" });
});

test("two urlsByHost keys sharing a first label are rejected", () => {
  assert.throws(
    () =>
      parseConfig(
        JSON.stringify({
          servers: [
            {
              id: "x",
              engine: "llamacpp",
              baseUrl: "http://h/v1",
              apiKey: "k",
              urlsByHost: { "n5-pro": "http://a/v1", "n5-pro.lab": "http://b/v1" },
            },
          ],
        }),
      ),
    /share the first-label match "n5-pro"/u,
  );
  // The shipped halogen entry already owns the "n5-pro" first label.
  assert.throws(
    () =>
      parseConfig(
        JSON.stringify({
          servers: [{ id: "halogen-flash-server", urlsByHost: { "N5-Pro.Lab.C00L.ONE": "http://10.0.0.1/v1" } }],
        }),
      ),
    /share the first-label match "n5-pro"/u,
  );
});

test("host matching uses the full name, then the first label, then baseUrl", () => {
  const server = DEFAULT_SERVERS[1];
  assert.equal(resolveServerUrl(server, "n5-pro.lab.c00l.one"), "http://10.20.30.2:8731/v1");
  assert.equal(resolveServerUrl(server, "N5-PRO"), "http://10.20.30.2:8731/v1");
  assert.equal(resolveServerUrl(server, "ms-s1-max"), "http://172.31.250.7:8731/v1");
  assert.equal(resolveServerUrl({ ...server, urlsByHost: { "n5-pro.lab": "http://x/v1" } }, "n5-pro"), "http://x/v1");
  const elsewhere = { ...server, urlsByHost: { other: "http://x/v1" } };
  assert.equal(resolveServerUrl(elsewhere, "n5-pro"), "http://172.31.250.7:8731/v1");
  assert.equal(resolveServerUrl(elsewhere, ""), "http://172.31.250.7:8731/v1");
});

test("override rules validate their field types", () => {
  const build = (fields: unknown) =>
    JSON.stringify({
      servers: [{ ...entry(), overrides: [{ match: "*", fields }] }],
    });
  assert.throws(() => parseConfig(build({ contextWindow: 0 })), /contextWindow must be a positive integer/u);
  assert.throws(() => parseConfig(build({ maxTokens: 1.5 })), /maxTokens must be a positive integer/u);
  assert.throws(() => parseConfig(build({ input: ["audio"] })), /fields\.input must be/u);
  assert.throws(() => parseConfig(build({ reasoning: "yes" })), /fields\.reasoning must be a boolean/u);
  assert.throws(() => parseConfig(build({ cost: { input: -1 } })), /cost\.input must be a non-negative/u);
  assert.throws(() => parseConfig(build({ cost: { ttl: 1 } })), /cost: unknown field "ttl"/u);
  assert.throws(() => parseConfig(build({ thinkingLevelMap: { weird: "x" } })), /unknown level "weird"/u);
  assert.throws(() => parseConfig(build({ compat: { nonsense: true } })), /compat: unknown field "nonsense"/u);
  assert.throws(
    () => parseConfig(build({ compat: { chatTemplateKwargs: { enable_thinking: { $var: "thinking.nope" } } } })),
    /is not a template value/u,
  );
  assert.throws(
    () => parseConfig(build({ compat: { chatTemplateKwargs: "nope" } })),
    /chatTemplateKwargs must be an object/u,
  );
  assert.throws(
    () => parseConfig(build({ compat: { chatTemplateArgs: 3 } })),
    /chatTemplateArgs must be an object/u,
  );

  const config = parseConfig(
    build({
      cost: { input: 2, tiers: [{ input: 1, output: 2, cacheRead: 0, cacheWrite: 0, inputTokensAbove: 1000 }] },
      thinkingLevelMap: { off: "off", minimal: null },
      compat: {
        thinkingFormat: "chat-template",
        chatTemplateKwargs: {
          enable_thinking: { $var: "thinking.enabled" },
          preserve_thinking: true,
          reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
        },
      },
    }),
  );
  const fields = config.servers[2].overrides[0].fields;
  assert.deepEqual(fields.cost, {
    input: 2,
    tiers: [{ input: 1, output: 2, cacheRead: 0, cacheWrite: 0, inputTokensAbove: 1000 }],
  });
  assert.deepEqual(fields.thinkingLevelMap, { off: "off", minimal: null });
  assert.deepEqual(fields.compat?.chatTemplateKwargs, {
    enable_thinking: { $var: "thinking.enabled" },
    preserve_thinking: true,
    reasoning_effort: { $var: "thinking.effort", omitWhenOff: true },
  });
});

test("discovery defaults and normalisation", () => {
  const config = parseConfig(
    JSON.stringify({
      servers: [
        {
          id: "x",
          engine: "halogen",
          baseUrl: "http://h:1/v1",
          apiKey: "k",
          discovery: { path: "/models", propsPath: "props", timeoutMs: 42 },
        },
      ],
    }),
  );
  assert.deepEqual(config.servers[2].discovery, { path: "models", propsPath: "/props", timeoutMs: 42 });
  assert.throws(
    () =>
      parseConfig(
        JSON.stringify({
          servers: [{ id: "x", engine: "halogen", baseUrl: "http://h/v1", apiKey: "k", discovery: { timeoutMs: 0 } }],
        }),
      ),
    /timeoutMs must be a positive integer/u,
  );
});

test("the agent dir helpers keep the file next to models.json", () => {
  assert.equal(configFilePath("/agent"), "/agent/pi-provider-local.json");
  assert.equal(stateDirectory("/agent"), "/agent/pi-provider-local-state");
});

test("a baseUrl with userinfo is rejected", () => {
  assert.throws(() => parseConfig(configText([entry({ baseUrl: "http://user:pass@h/v1" })])), /baseUrl/);
});

test("tier rates must be finite and non-negative", () => {
  const tier = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, inputTokensAbove: 1000 };
  assert.throws(
    () => parseConfig(configText([entry({ overrides: [{ match: "x", fields: { cost: { input: 1, output: 1, cacheRead: 0,
      cacheWrite: 0, tiers: [{ ...tier, output: -1 }] } } }] })])),
    /tiers\[0\]/u,
  );
  assert.throws(
    () => parseConfig(configText([entry({ overrides: [{ match: "x", fields: { cost: { input: 1, output: 1, cacheRead: 0,
      cacheWrite: 0, tiers: [{ ...tier, input: Number.POSITIVE_INFINITY }] } } }] })])),
    /tiers\[0\]/u,
  );
});

test("a userinfo URL reports the credential reason", () => {
  assert.throws(
    () => parseConfig(configText([entry({ baseUrl: "http://user:pass@h/v1" })])),
    /embedded credentials/u,
  );
});
