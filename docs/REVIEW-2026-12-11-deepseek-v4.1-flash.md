# Review: pi-provider-local

- Date: 2026-12-11
- Reviewer: DeepSeek V4.1 Flash (opencode-go/deepseek-v4.1-flash)
- Scope: README.md, docs/PRD.md, Makefile, .editorconfig, .gitignore
- No files were modified.

Read all five files plus the pi 1.8.0 docs, the built-in `llama.cpp` extension source,
`provider-composer.js`/`model-runtime.js`, `~/.pi/agent/models.json`, and probed the live
endpoints on this host (n5-pro).

## Blocking issues

### B1. The discovery-only design shows zero local models at startup, in `-p`, and in `--list-models`

Pi never fetches provider catalogs at startup: `ModelRuntime` is created without
`allowModelNetwork` (`core/agent-session-services.js:57`) and refreshed with
`allowNetwork:false` (`:111`); `main.js:103/123/170` does the same. `models.refresh()` runs
phase 1 with `allowNetwork:false`, then phase 2 only when network is allowed
(`pi-ai/dist/models.js:193-215`). A network catalogue refresh happens only when `/model`
opens (`model-selector.js:127`) or `pi update --models`. So R8's "next refresh" is really
"user opens /model", and `pi -p --model llamacpp/X`, scripts, and `--list-models` fail
because the model does not exist.

Fix: R7b - honour `context.allowNetwork` and `PI_OFFLINE`, never fetch in phase 1; and
prime models two ways: an awaited fetch in the async factory (docs/extensions.md:215-250
explicitly sanctions it) and `context.publish({persist:{models,checkedAt}})` restored from
`context.stored`, exactly as the built-in llama.cpp provider does. Add success criteria for
`pi -p`, `--list-models`, and cold start with all servers down.

### B2. R6 ("use server-reported metadata") is wrong for llama.cpp and corrupts context windows

On this box `/v1/models` reports `context_length=1048576` for Qwen4 and both Spark Q8
presets, while the presets are served with `--ctx-size 262144` (visible in `status.args`).
That is 4× too large for 5 of 10 models, so compaction will not trigger and requests will
fail at the server. `reasoning` is not reported at all (only `/props.chat_template`
contains `enable_thinking`, and only for loaded models); `input_modalities` contains
`video`, which pi's `input` cannot express; decision models are identifiable only via
`output_modalities:["decisions"]`.

Fix: per-server adapters with an explicit precedence table - loaded `meta.n_ctx` →
`status.args --ctx-size` → override rule → conservative default; `reasoning` only from the
override table (or `/props` for loaded models); filter modalities to `text|image`;
`maxTokens` from the rule/default, never from trained context (halogen:
`max_tokens_default` 8192, not `max_tokens_cap` 262144).

### B3. R5 "map each returned id" registers models that cannot chat and models that are not loaded

The n5-pro router currently returns 10 entries: 1 decision model
(`Cloudflare_clef-flash-Q8_0`, which the models.json comments say 500s on
`/v1/chat/completions`) and 9 unloaded presets. The built-in provider filters on `status`
(loaded/sleeping, or autoload+unloaded+not failed) and on `output_modalities`, and asks
`/props` for `models_autoload` (true here).

Fix: specify the same selection semantics in R5, and either register decision models as
`classifier`/`typesafe-system-one` or skip them explicitly - never as chat.

### B4. Failure semantics are unspecified, and the natural implementation is destructive

For a legacy provider the returned list *replaces* the live models
(`core/provider-composer.js:404-420`); returning `[]` wipes every local model, while
throwing keeps the previous list and surfaces a per-provider error in `/model`
("Could not refresh llamacpp; showing cached models"). R7 says "skipped with one warning"
and R14 says an empty list is legitimate - those two rules produce opposite outcomes for
a timeout during a profile switch.

Fix: R7 → on failure never return an empty list; throw so pi keeps the last published
list; R14's empty list only when the server answered 200 with `data: []`. Test both.
Also: `refreshModels` gets no UI context, so "one warning" needs a channel - accumulate
per-server status, emit at `session_start` via `ctx.ui.notify` and render in `/local`.

### B5. Discovery deletes the cost/limit table and nothing replaces it

models.json prices every model at Anthropic rates and states the rule "never leave a model
silently at zero"; it also carries per-model `contextWindow`/`maxTokens`. The extension
path applies no defaults: `extensionModelFromDefinition` spreads the definition as-is,
unlike `modelFromJson`, which supplies 128000/16384/zero-cost
(`provider-composer.js:95-115`, `:158-160`). R11 moves only the Qwen3.8/Qwen4 thinking
blocks.

Fix: the override table must also carry cost, limits, name, and input (or a second
cost-tier table), every discovered model must resolve to a cost, and `/local` must list
models with no matching rule. Add the success criterion that `--list-models` shows today's
cost/context values.

### B6. R1 has no configuration contract

No file path, format, schema, precedence, validation, or env override. The goal
"host-specific URLs are configuration, not code" contradicts R2's hardcoded defaults, and
only halogen's default is host-dependent with no defined host-matching rule.

Fix: one JSONC file (e.g. `~/.pi/agent/pi-provider-local.json`) with `$schema`; per server
`{name, baseUrl, urlsByHost?, apiKey?, enabled, discovery:{path, timeoutMs}, overrides[]}`;
precedence config > env > built-in defaults; strict validation reported as one startup
diagnostic. Do not use `settings.json`: `pi.getSettings()` is read-only and the file is
pi-owned.

### B7. R12 is factually inverted

`applyExtension` returns *only* the extension's list (`provider-composer.js:194-206`), so
models.json `models` entries for that provider are discarded, and models.json `baseUrl`
does not apply to extension models at all. Only `modelOverrides` win, applied last
(`:370-377`), provider-scoped by exact id.

Fix: restate R12 as "modelOverrides win; models entries do not", and make the migration
concrete: reduce `providers.llamacpp` to `modelOverrides`-only (valid -
`applyModelsJson` accepts an overrides-only stanza). Test the composition against a real
models.json stub.

## Improvements

- **PRD testability.** "Short timeout" → numbers (1.5 s connect / 3 s total per server,
  under `/model`'s 15 s overall refresh budget). Success criteria are unmeasurable as
  written: "startup fast" → with `allowNetwork:false`, two down servers add <100 ms;
  "behaves exactly as before" → a table of offered `/thinking` levels per model;
  "resolves the right URL" → a host matrix. R15's matrix is missing the cases that
  matter: malformed JSON, llama.cpp single-model mode ("Server is not running in
  llama.cpp router mode"), 401, body cut mid-stream, duplicate ids across providers,
  concurrent refresh, and the `allowNetwork:false` path.
- **Resolve open questions that gate requirements.** Halogen's listing question is
  already answered: `/v1/models` returns only the active profile
  (`halogen-qwen4-35b-a3b` right now), and its `/health` reports the profile, engine
  version, `thinking_control`, and `tool_calls` capability. The consequence matters - a
  profile switch looks like models vanishing - so it feeds B4 directly. Open question 1
  (built-in vs this extension for ms-s1-max) should be closed before freezing R2's
  `llamacpp` default, because R2 currently contradicts the non-goal. If the built-in
  keeps 7626, P1 is `llamacpp-n5` + halogen and the PRD shrinks by half.
- **Built-in overlap is larger than acknowledged.** The built-in is provider id
  `llama.cpp` (not `llamacpp`), a complete `Provider` with `LLAMA_BASE_URL` auth, router
  mode `/models`+`/props`+SSE load/unload, status filtering, context precedence, decision
  classifiers, a persisted snapshot, and the `/llama` UI
  (`dist/extensions/llama/provider.js:1-237`, `client.js:1-323`). R5/R6/R9 for llama.cpp
  reproduce a weaker subset and lose `/llama`. The genuine gaps are: two routers in one
  process, halogen, and the override table. Say that in the Summary. Also add a
  requirement for the duplicate case: if `LLAMA_BASE_URL` points at 7626, the same models
  appear under two provider ids.
- **`/local` refresh has no documented mechanism.** There is no documented
  `ctx.modelRegistry.refresh()`; the workable path is fetch-then-`pi.registerProvider()`
  again (immediate after load, docs/extensions.md:1995) or instructing `/reload`. Specify
  which, plus the print-mode (`ctx.hasUI === false`) behaviour and the output format.
- **Override semantics need a real spec.** models.json accepts exact ids only
  (`schemas/models.schema.json` has just `$schema` + `providers`), so "same semantics"
  plus glob is a new feature: define rule order, match precedence, field-vs-object merge
  (pi merges `cost`/`compat`/`thinkingLevelMap` per field, replaces the rest), provider
  scoping (required - the same preset exists on both routers, and halogen shares ids
  across different `thinkingFormat`s), and diagnostics for rules that never match.
  `$var` values inside `chatTemplateKwargs` must be passed through verbatim, not
  resolved. Splitting model definitions across the extension and models.json invites
  drift.
- **Missing packaging contract.** No `package.json`, so `pi -e ./pi-provider-local` or
  `pi install` has no entrypoint. Add `"keywords": ["pi-package"]`,
  `"pi": {"extensions": ["./src/extension.ts"]}`, and put `@earendil-works/pi-*` in
  `peerDependencies: "*"` - not `dependencies` (docs/packages.md:100-115), which also
  explains why `link` is the right dev mechanism.
- **Makefile skeleton.** Every target that matters fails today because `package.json` is
  absent: `setup`, `test`, `typecheck`, `check`, `pack`, `publish` - README presents them
  as available. `TAG ?= latest` contradicts its own comment ("a pilot uses next, never
  latest"). `publish` runs with no `check`/`pack` gate. `release` requires a clean tree
  this repo cannot have yet (zero commits, no remote) and hardcodes `master`; derive the
  branch. The `distclean` comment ("node_modules holds only links") is false after
  `make setup`. `PI_PKGS` links five packages; trim to the ones actually imported so a
  missing peerDependency surfaces. No `lint`/`fmt` target although the sibling
  `pi-ultra-compact` has eslint/prettier - either add them or state there are none.
  `link` should preflight `PI_HOME` and `package.json`, and note that the next
  `npm install` prunes the links.
- **.editorconfig / .gitignore / README.** `.editorconfig` has no rule for `*.ts` (the
  primary language falls back to no indent style), no `*.jsonc` despite the JSONC
  convention, and a leftover `*.go`. `.gitignore` lacks `dist/`, `coverage/`,
  `*.tsbuildinfo`, `.eslintcache`, `.npmrc`, and never decides whether `.trail/` is
  committed even though `make graph` assumes it. README links pi at
  `github.com/badlogic/pi-mono`; the project is `github.com/earendil-works/pi` (MIT per
  the installed package).
