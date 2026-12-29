# PRD: pi-provider-local

## Summary

A pi extension that registers the local OpenAI-compatible inference servers as
model providers and discovers their models at runtime: llama.cpp first,
halogen-flash-server second, Gufo later. It also owns the override table
(thinking levels, chat-template kwargs, cost, limits) that today lives by hand
in `~/.pi/agent/models.json`.

pi's built-in `llama.cpp` extension already covers one router completely
(`/models` + `/props` + `/llama` load/unload + decision classifiers). The
genuine gaps this extension fills are: **two routers in one process**,
**halogen-flash-server**, and **one override table across all of them**.

- pi floor: 1.8.0. Node floor: 22.19.0.

## Problem

The local fleet is dynamic and host-specific:

- llama.cpp routers load and unload models on demand; ms-s1-max serves `:7626`,
  n5-pro its own router on `:8081`, and pi's built-in extension defaults to
  `127.0.0.1:9931` with provider id `llama.cpp`.
- halogen-flash-server serves every model as a profile from one instance
  (`:8731`; engine `127.0.0.1:8730`): `/v1/models` returns only the active
  profile, so a profile switch looks like models vanishing.
- Gufo is the next engine (Strix Halo, OpenAI-compatible), not deployed yet.

`models.json` currently pins static model lists per host plus long
`modelOverrides` blocks. Every load, rename or host move means editing it again,
and a stale entry fails only at request time.

## Goals

- Local providers appear in pi with no static model list in `models.json`.
- The model list follows what the server reports, including load/unload.
- The `modelOverrides` behavior (thinking levels, chat-template kwargs, cost,
  limits) survives the move out of `models.json`.
- Host-specific URLs are configuration, not code.
- Starting pi with a server down is harmless and fast.

## Non-goals

- Starting, stopping, or restarting the servers (systemd and the quadlets own
  that).
- Downloading models (the llama.cpp `/llama` command already does it).
- Cloud providers.
- Reimplementing the built-in `llama.cpp` provider where it already fits.

## Requirements

### Configuration

- **R1.** One JSONC config file, `~/.pi/agent/pi-provider-local.json`. Not
  `settings.json`: `pi.getSettings()` is read-only and the file is pi-owned.
- **R2.** Per server: `{ id, name, engine, baseUrl, urlsByHost?, apiKey, api?,
  enabled, discovery: { path, timeoutMs, propsPath? }, overrides: [...] }`.
  `id` is the provider id (`llamacpp-n5`, `halogen-flash-server`); `name` is
  the display name. `api` defaults to `openai-completions` (everything here
  speaks it). The file is `{ "servers": [ ... ], "unpriced"?: "warn" |
  "exclude" /* "warn" */ }`; unknown fields are reported, ids must be unique,
  and every id pi already knows is reserved and refused: pi-ai's built-in
  provider catalog (`make preflight` compares the list), the built-in `llama.cpp` extension, the ms-s1-max
  `llamacpp` id and the `opper` extension. A typo therefore cannot replace a
  real provider. The file is applied per server: any mistake in an entry, also
  an unknown field or a second entry with the same id, switches that server off
  until it is fixed, and every other entry still applies. The shipped default is
  no substitute, because the entry may have been there to disable the server or
  to give it another address: `{ "id": "halogen-flash-server", "enabled": false,
  "note": "x" }` must not switch it on. A file that cannot be read, is no JSON
  object or whose `servers` is no array switches both R4 servers off for the
  same reason. Mistakes that belong to no server's entry (an unknown top-level
  field, a bad `unpriced`, an entry without a usable id or with a reserved one)
  are only reported. An entry that repeats an id or takes a reserved one is
  reported for that alone, not for its other mistakes. A mistyped id is a new server with a mistake: the R4 server
  it was meant for stays as shipped. The R4 servers
  exist without any config: a config entry with the same `id`
  merges over them field by field (objects per key, arrays such as `overrides`
  replace) and `enabled: false` is how one is switched off. A new `id` must
  set `engine`, `baseUrl` and `apiKey`; `name` defaults to the id. `urlsByHost`
  keys are lowercased, and two keys with the same first label are rejected
  (R3's first-label match would be ambiguous). Example:
  ```jsonc
  { "servers": [
      { "id": "halogen-flash-server", "enabled": false },
      { "id": "llamacpp-test", "engine": "llamacpp",
        "baseUrl": "http://127.0.0.1:8080/v1", "apiKey": "llama.cpp" } ],
    "unpriced": "warn" }
  ```
  `engine` is the adapter discriminator (`llamacpp | halogen`; `gufo` is
  rejected until phase 2). `apiKey` is mandatory (placeholder `llama.cpp`):
  omitting it makes pi prompt for a login instead of using the key file, and
  an empty string registers as a configured empty key, so validation rejects
  `""`. A `!command` or `$ENV` form is valid because pi resolves it before the
  refresh; the factory cannot, so it skips its prime fetch for such a server
  (R6) instead of sending the form as a bearer token. `enabled` defaults to
  true. `discovery.path` defaults to `models` and
  is appended to `baseUrl`; `discovery.propsPath` defaults to `/props` and is
  origin-relative. llama.cpp serves props at the server root (live:
  `/v1/props` is 404, `/props` 200). A disabled server is skipped entirely: no
  probe, no registration, no warning. Precedence: config > built-in defaults
  (no environment tier until variables are actually defined). Validation
  errors are reported through R16.
- **R3.** Host matching: `os.hostname()` is lowercased and matched against
  `urlsByHost` keys by full name and by first label, comparing the first labels
  of both the hostname and the key; a key may be either form. No match falls
  back to `baseUrl`. `/local` shows the resolved URL.
- **R4.** Defaults: `llamacpp-n5` at `http://172.31.250.3:8081/v1` (a plain
  `baseUrl`: the fleet-wide AWG address, and this host's own on n5-pro, so it
  depends on the overlay being up), `halogen-flash-server` at
  `http://10.20.30.2:8731/v1` on n5-pro via `urlsByHost` (the FQDN
  `n5-pro.lab.c00l.one` matches `n5-pro` through R3), with
  `http://172.31.250.7:8731/v1` as `baseUrl` elsewhere. The ms-s1-max
  `llamacpp` endpoint stays as it is - served from `models.json` over generic
  `openai-completions` today - and is not owned by this extension in phase 1
  (the `llamacpp` engine name and the unowned `llamacpp` provider id are
  unrelated; phase 1 ships `llamacpp-n5` and `halogen-flash-server`). The
  built-in defaults carry the placeholder `apiKey` (`llama.cpp`), so every
  server is registered with a key.
- **R5.** Coexist with the built-in `llama.cpp` provider: never unregister it,
  and document in README.md which endpoint each provider id owns. If
  `LLAMA_BASE_URL` points at the same router, the same models appear under two
  provider ids - document that too.

### Discovery

- **R6.** Per server, `GET <baseUrl>/<discovery.path>` with the refresh
  `signal` and a total per-server deadline (default 3000 ms, via
  `AbortSignal.timeout`; fetch exposes no per-connect timeout knob). All
  servers are probed in parallel. The 3000 ms deadline covers the `/models`
  request and every subsequent `/props` request for that server, combined
  with `context.signal`. The factory registers each provider with its
  R3-resolved `baseUrl`, and the refresh phase uses `context.baseUrl` (that
  registered endpoint), never a fresh host match, so discovery cannot diverge
  from the URL streaming uses after a config edit; requests carry the
  registered key (`context.credential.key` in the network phase, the config
  `apiKey` in the factory); guard `context.credential?.type === "api_key"` as
  the built-in does (defensive: R2 makes the key mandatory) and skip the fetch
  when unconfigured. A network refresh is a no-op when a snapshot younger
  than the TTL (default 24 h) exists, unless forced. The factory has no
  `context.signal`: it uses
  its own timeout; under `PI_OFFLINE` the factory still registers the
  providers but performs no fetch (a skipped registration would also skip the
  cache-only restore in R11); it also skips the prime for a `!command`/`$ENV`
  `apiKey`, which only pi can resolve (R2). The factory cannot
  see the model store, so it has no freshness check; freshness belongs to
  `refreshModels`.
- **R7.** For llama.cpp, selection mirrors the built-in: register a model when
  it is loaded or sleeping, or when the router autoloads
  (`/props.models_autoload`) and the model is unloaded but not failed. When
  that question decides about a model and `/props` fails, misses the deadline
  or is no JSON object, or `models_autoload` is there but no boolean, the
  server's refresh fails (R14): taking it for "no" would drop every unloaded model and save the shorter list as a success. An
  answer without `models_autoload` means no. Never
  register a decision-only model as chat: skip it explicitly (legacy config
  can carry `classifiers`, but this extension ships no classifier
  implementation). A model with both `decisions` and `text` output is kept as
  chat. A catalog whose sole entry has no `status` means single-model mode
  (llama-server serves `/props` there too): register that model and skip
  router semantics. Any other status-less catalog (mixed, or several entries)
  is malformed and fails that server (R14). The built-in rejects any
  status-less catalog, so single-model support is this extension's addition.
- **R7a.** halogen-flash-server has no `status` field; it serves `/props` for
  the active profile only, and its adapter reads no template because thinking
  is API-side (`thinkingFormat: qwen`). Every id its `/v1/models` lists is the
  active profile (one id today), so its adapter registers all listed ids. A profile switch is a
  *successful* fetch returning a different single model; the other profiles
  vanish silently by design (no error, no warning).
- **R8.** Per-server adapters with an explicit metadata precedence. llama.cpp:
  `meta.n_ctx` (reported for loaded models) → `status.args` `--ctx-size` (also
  `-c`, `-ctx`) → override rule → conservative default (128000); `/v1/models`'
  `context_length` is the trained window and is not used directly (presets
  served with `--ctx-size 262144` report 1048576). Single-model mode has no
  `status`: take `contextWindow` from plain `/props`
  `default_generation_settings.n_ctx`. llama.cpp `maxTokens` defaults to
  32768 (a deliberate pin: the built-in uses `maxTokens: contextWindow`, and
  pi's docs example uses smaller values), clamped
  to the resolved context window (a 4096-ctx single-model server cannot take
  32768). halogen: `meta.n_ctx`, then `max_model_len` → override
  rule → default. The rule sits below server-reported values deliberately; to
  correct a wrong report use `models.json` `modelOverrides` (R21).
- **R9.** Modalities are filtered to `text|image`. The chat template is queried
  only for loaded models (`/props?model=<id>&autoload=false`): llama.cpp
  answers 400 for unloaded presets, which means "no template", never a refresh
  failure; in router mode plain `/props` carries none. The `/props` requests
  run in parallel under R6's deadline: a template missed under that deadline
  degrades the model to `reasoning: false`, while a caller abort still stops
  the refresh. `reasoning` comes from
  the override table or that template; a template-derived reasoning model gets
  `thinkingFormat: qwen-chat-template` and the built-in's map
  `{ off: "off", minimal: null, low: null, medium: "medium", high: null,
  xhigh: null }`. `maxTokens` never from trained context (halogen:
  `max_tokens_default` 8192, not `max_tokens_cap` 262144).
- **R10.** Server-reported metadata is used only where it is trustworthy
  (such as ids, loaded status and modalities); everything else follows R8/R9.
- **R10a.** Per-engine emitted fields (the legacy path supplies no defaults,
  so every model carries all of pi's required fields):

  | field | llamacpp | halogen |
  | --- | --- | --- |
  | name | rule → id | rule → id |
  | contextWindow | meta.n_ctx → --ctx-size/-c/-ctx → rule → 128000 | meta.n_ctx/max_model_len → rule → 262144 |
  | maxTokens | rule → 32768, always clamped to contextWindow | rule → max_tokens_default → 8192, always clamped |
  | input | modalities ∩ text,image → rule → ["text"] | same |
  | reasoning | rule → loaded /props template → false | rule |
  | cost | rule → unpriced sentinel | rule → unpriced sentinel |
  | compat | rule → the built-in llama.cpp baseline | rule → thinkingFormat "qwen" + pi's unknown-host defaults |

  The contextWindow row is router mode; single-model mode takes plain
  `/props` `default_generation_settings.n_ctx` (R8).

  Every emitted model also carries `api: "openai-completions"`,
  `provider: <server id>` and the server `baseUrl` (and is a chat model): the
  legacy registration path adds these fields when it applies a definition, but
  `context.publish` persists `AnyModel` entries that must already have them.

### Startup and refresh priming

- **R11.** Honour `context.allowNetwork` and `PI_OFFLINE`: the cache-only
  phase sends no request and reads no key file (it may receive
  `context.credential` but never uses it).
  It returns the in-memory list - including an empty one when the last
  successful answer was `data: []` - else `[...context.stored.models]` (a
  mutable copy; the stored array is readonly), else `[]`
  (`undefined` does not typecheck, and `[]` is equivalent when there is
  neither memory nor store). The factory prime writes the in-memory list; a
  failed server writes nothing (so `context.stored` is used); a 200 with
  `data: []` sets the authoritative-empty flag. `PI_OFFLINE` counts as set
  when it is defined at all (`!== undefined`), matching pi's model
  networking, which treats `PI_OFFLINE=0` as offline too (pi's package/tool
  managers accept only `1`/`true`/`yes`).
- **R12.** Prime models two ways: an awaited fetch in the async extension
  factory (the factory always registers; only the fetch is gated by
  `PI_OFFLINE`; it can use only the config `apiKey`, and it publishes
  nothing), and the store written by `refreshModels` via
  `context.publish({ persist: { models, checkedAt } })`, restored from
  `context.stored`. `models` are complete runtime models (R10a): the store
  holds `AnyModel` entries, which require `api`, `provider` and `baseUrl`.
  Discovery status persists in the extension's own state directory
  (`~/.pi/agent/pi-provider-local-state/<id>.json`, atomic write-and-rename:
  `{ checkedAt, ok, error }`; one file per server, so concurrent writers never
  lose another server's status); `ModelsStoreEntry` has no `status` field and
  pi's store is never edited directly. `pi -p` and `--list-models` work
  in the same run because the factory registers the models. Across runs the
  store is seeded by any online network refresh (interactive startup,
  opening `/model`, running `/local`), never by `pi -p` alone (print mode is cache-only);
  without it, a later offline run has no models. The factory must never throw (a throw discards every
  registration from the extension): a failed server contributes no models but
  is still registered, is not recorded as an authoritative empty answer, and
  does not block the other servers. The in-memory list is the last successful in-process answer, with
  an authoritative-empty flag. The factory prime never persists: when the
  store is stale the startup refresh fetches again and persists, so an
  interactive start costs two fetches (the fresh-store case still pays the
  factory fetch, since the factory cannot see the store). Accepted.
- **R13.** `/local` re-reads `pi-provider-local.json` for display only; changing
  servers, URLs, keys or `enabled` requires `/reload` (a refresh cannot
  reconcile registrations or auth). pi keeps an extension's providers over a
  `/reload`, so the extension takes its own back at `session_shutdown` with the
  reason `reload`, and the new instance registers what the file says then. The refresh itself always re-fetches. It lists configured
  servers, the resolved URL, reachability, per-model metadata (name, cost,
  context, maxTokens) and unmatched override rules, names the config mistakes
  and the servers that are off because of them (R2) apart from the disabled
  ones, names the servers this session registered that the file no longer
  enables (in use until `/reload`) and the ones that are off but have models in
  `models.json` (R21), and forces one refresh for all enabled servers:
  `ctx.modelRegistry.refresh({ providers: ids, allowNetwork: true, force: true, signal })`
  (the same registry path `/llama` uses, plus `force: true` so R6's TTL cannot
  gate a manual refresh), reporting `result.errors`. This is the single
  refresh path: it both fetches and persists. Re-registration is not an
  alternative - its implicit refresh is cache-only and persists nothing.
  Under `PI_OFFLINE` it reports the stored state without fetching. In the TUI
  it uses `ctx.ui.notify`; with no UI it prints to stderr.

### Failures

- **R14.** On a failed fetch, **throw** so pi keeps the last published list and
  shows its per-provider error. Never return `[]` on failure: for a legacy
  provider the returned list replaces the live models.
- **R15.** For a network refresh, `[]` is returned only for a successful
  answer (the cache-only phase can return `[]` with no server answer, R11):
  a 200 with `data: []`, or a 200 whose entries all filter out (no selectable
  chat model). A failed fetch throws (R14).
- **R16.** pi already shows "Could not refresh X; showing cached models" for a
  failed provider refresh, so the extension reports only what pi does not:
  per-server discovery status from `/local` (`ctx.ui.notify` in the TUI,
  stderr in print mode), persisted as the last known status so `/local` in a
  later run can show it. Status writes are best effort in both phases (one
  safe wrapper): a failed write can neither fail a good refresh nor replace
  the discovery error the failed branch rethrows. `refreshModels` has no UI context: it records status
  and never renders it. A per-process flag prevents repeats. The same channel
  carries the unpriced-model warning (R19). The factory has no ctx: config
  mistakes, with the servers they switch off (R2), go to `process.stderr` in
  every mode; with a UI the first `session_start` shows them again as a
  warning, since a missing provider needs a visible reason. The factory
  prime records status in the state file directly (best effort).
- **R17.** pi already supersedes a provider's own refresh
  (`supersedeProviderRefresh` aborts the previous controller). Any guard in
  the extension only coalesces callers, which receive the same promise.

### Overrides

- **R18.** Rules support exact ids and globs, scoped per provider: `{ match,
  fields }`. `match` is a case-sensitive full-string glob (`*` any run, `?` one
  character; ids are flat, so no `**`), and `fields` is a partial model
  override using R19's fields. A scalar field takes the first config rule that
  sets it, else the first shipped rule. The object-valued fields (`cost`,
  `compat`, `thinkingLevelMap`) merge key by key across every matching rule,
  first rule wins each key, so a user `{ cost: { input: 3 } }` rule corrects one
  rate and keeps the shipped output/cache rates instead of zeroing them;
  `cost.tiers` still replaces wholesale. pi merges `cost` (per field, but
  `cost.tiers` wholesale), `compat`, `thinkingLevelMap`, `inputLimits`,
  `samplingParams`, `samplingParamsByThinkingLevel` and `promptCache` per field
  and replaces the rest; the extension does the same.
- **R19.** The override table carries `cost`, `contextWindow`, `maxTokens`,
  `name`, `input`, `reasoning`, `thinkingLevelMap` and `compat` including
  `chatTemplateKwargs`. A model with no cost rule is `unpriced`: included by
  default with `" (unpriced)"` appended to `name` and a warning in `/local` (a
  top-level setting in
  the config file, `unpriced: "warn" | "exclude"`, can drop it). pi requires a cost object, so
  it carries zeros; the picker and `/local` show the marker, while pi's
  footer prints the id and hides zero cost.
  `$var` values inside `chatTemplateKwargs` pass through verbatim.
  `modelOverrides` from `models.json` apply to chat models only.
- **R20.** Ship, copied from `models.json` at migration and verified by the
  R23 parity test: the full `llamacpp-n5` fleet rule set (per-id `name`,
  `input`, `contextWindow`, `maxTokens`, `reasoning`, and MiniCPM5's
  `compat.thinkingFormat`/`chatTemplateKwargs`), the Qwen3.8/Qwen4 thinking
  blocks, and per-profile halogen id rules carrying today's `name`, `input`,
  `contextWindow`, `maxTokens`, `reasoning`, `thinkingLevelMap` and
  `compat.thinkingFormat`. Each per-id rule also ships a `cost`, which is
  not copied: it is the price of the cheapest cloud offer of the same model,
  so that pi's cost figures show what the work would have cost there.
  Cheapest is measured on an agent's token mix, 7 new and 190 cached input
  tokens per output token, over the price lists of opper, OpenCode Zen,
  Hugging Face and OpenRouter. Free, batch, flex and data-sharing offers and
  temporary discounts do not count. Writing to the cache costs the input
  price, because none of the chosen offers lists a price for it. Where nobody
  offers the model, it takes the price of another one: Qwen3.6 35B A3B for
  Ornith (same architecture and size), Gemma 4 26B A4B for the small models
  Spark X2.5 and MiniCPM5. The three halogen profiles have different prices,
  so one glob would misprice two of them.
- **R21.** `models.json` `modelOverrides` win over the extension, applied last
  by pi. `models.json` `models` entries for a provider the extension owns are
  discarded - document that. For a server that is off here (disabled, or a
  mistake in its entry, R2) pi uses them again: the file is the user's, so the
  extension only says so in `/local`. Keep the `models` entries until the extension is
  enabled by default (they are the fallback when it fails to load), then
  delete them and migrate `providers.llamacpp-n5` and
  `providers.halogen-flash-server` to overrides-only stanzas in the same
  change. Migration is manual, never done by the extension at runtime.

### Packaging and quality

- **R22.** `package.json` with `"keywords": ["pi-package"]`,
  `"pi": {"extensions": ["./src/extension.ts"]}`, pi packages in
  `peerDependencies: "*"` (add `@earendil-works/pi-ai` to peers and `PI_PKGS`
  when the source imports it), a `tsconfig.json` with
  `allowImportingTsExtensions` and `erasableSyntaxOnly` (`node --test` runs
  `.ts` through type stripping), and `tests/`. `make setup` uses
  `--legacy-peer-deps`; `make link` preflights `package.json` and replaces a
  pi that npm installed; `make check` refuses to test against a pi in
  `node_modules` that is not the installed one. The kit is
  published on npm and declared as a version range (`^0.1.1`); `make publish`
  still refuses any `file:` spec (npm would publish it verbatim), and the kit
  ships compiled JS + `.d.ts` because Node cannot type-strip inside
  `node_modules`.
- **R23.** Export the discovery and merge helpers as pure functions with an
  injectable fetch/context (the factory itself registers providers), so they
  are testable without booting pi. Tests against a mock HTTP server:
  discovery, status/decision filtering, context precedence, override matching
  and merge, down-server behavior (throw, list preserved), `allowNetwork:false`
  (no request, no credential use), `PI_OFFLINE`, malformed JSON, single-model
  mode, 401, truncated body, duplicate ids across providers, concurrent
  refresh, store round-trip (publish → restart → `--list-models`),
  a forced `modelRegistry.refresh()` that fetches, publishes and persists
  both a non-empty and a `data: []` result, and field-parity fixtures (name, input, cost,
  limits, reasoning, thinkingLevelMap, compat) for both the `llamacpp-n5` and
  halogen fleets.
- **R24.** Every blocking call takes `signal`; no secrets or tokens are
  logged.

## Phases

1. **halogen-flash-server** + **llamacpp-n5**.
2. **Gufo** once its API surface is verified (models, embeddings, ASR, TTS,
   reranking are separate model types).
3. Optional: unify with the built-in `/llama` load/unload flow.

## Success criteria

- Deleting the static model lists for these providers from `models.json` still
  lists every registered model in pi, including `pi -p` and `--list-models`
  in the same run as a prime, and in a later offline run only after an online
  network refresh (interactive startup, opening `/model` or running `/local`)
  has seeded the store.
- Loading a new model in the router makes it selectable after `/local`.
- With `PI_OFFLINE` set (the only switch the factory sees), the factory still
  registers every provider and performs no fetch; without it, a down server
  costs at most the 3000 ms deadline (all servers in parallel).
- The factory prime is bounded: all servers in parallel, ≤ 3 s total, and that
  path (not only the cache-only refresh) is measured.
- `/local` and a unit test of the model objects show the shipped cost (R20) and
  today's context and maxTokens values for every configured model, except where
  R8 deliberately corrects the context window.
- The Qwen3.8/Qwen4 thinking levels are identical to today's, per model.
- `/local` shows the resolved URL on this host, and a non-matching hostname
  falls back to `baseUrl`.

## Resolved questions

- halogen-flash-server's `/v1/models` lists only the active profile (verified
  2026-12-11: `halogen-qwen4-35b-a3b`); `/health` reports the profile, engine
  version, `thinking_control` and `tool_calls`.
- Gufo is not deployed; phase 2.
- ms-s1-max stays with `models.json`/the built-in; phase 1 excludes it.
