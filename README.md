# pi-provider-local

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

A [pi](https://github.com/earendil-works/pi) extension that registers the local
OpenAI-compatible inference servers on this network as model providers and
discovers their models dynamically.

The product requirements live in [docs/PRD.md](docs/PRD.md); reviews live in
`docs/`.

## Setup

1. Install it: `pi install npm:pi-provider-local` (or `pi -e ./src/extension.ts`
   while developing). It loads automatically once installed; `pi config`
   enables or disables it, and `/reload` applies a change.
2. Configure the servers only if the shipped defaults do not fit
   (`~/.pi/agent/pi-provider-local.json`, see [Configuration](#configuration));
   zero configuration works.
3. Start pi, run `/local` to see each server's resolved URL, status and
   discovered models and to force a refresh, then pick a model with `/model`.

## Why

The local servers (llama.cpp routers, later Gufo) load and unload models at
runtime, and every host reaches them on a different URL (overlay vs the 10 GbE
link). Static model lists in `~/.pi/agent/models.json` drift, and hand-written
per-family overrides (thinking levels, cost, limits) are easy to lose. This
extension owns both: discovery from each server's `/v1/models` and the override
table.

pi's built-in `llama.cpp` extension already covers one router (including
`/llama` load/unload). The genuine gaps this extension fills are running two
routers in one process, halogen-flash-server, and the override table.

## Providers

| Provider id | Endpoint | Owner |
| --- | --- | --- |
| `llama.cpp` | `127.0.0.1:9931` by default, or `$LLAMA_BASE_URL` | pi built-in |
| `llamacpp` | `172.31.250.7:7626` (ms-s1-max) | `models.json` (phase 1 leaves it) |
| `llamacpp-n5` | `172.31.250.3:8081` (n5-pro) | this extension |
| `halogen-flash-server` | `10.20.30.2:8731` (from n5-pro) / `172.31.250.7:8731` | this extension |

If `LLAMA_BASE_URL` points at a router another provider already serves, the
same models appear under two provider ids. That is expected, not a bug.

## Shared library

The generic provider-lifecycle pieces come from the sibling library
[`pi-provider-kit`](../pi-provider-kit): glob matching, deadline/abort
classification, fetch-JSON error handling, credential narrowing, complete model
assembly, max-token clamping, the two-phase refresh bookkeeping and the mock
HTTP server used by the tests. It is published on npm and declared here as
`^0.1.1`; `make setup` installs it and `make link` supplies pi itself. This
extension keeps only its configuration loader, discovery adapters, override
table, status files, report and provider registration.

### Publishing

`make publish` runs the tests and packs the tarball; `guard-publish` refuses any
`file:`/`link:`/`workspace:` dependency (npm would publish it verbatim). Bump
with `make V=X.Y.Z release` and publish with `make publish`.

## Layout

```text
docs/PRD.md                                      product requirements
docs/REVIEW-2026-12-11-deepseek-v4.1-flash.md     first review
src/extension.ts                                 factory, /local command, session notices
src/config.ts                                    JSONC config, defaults, validation, host matching
src/jsonc.ts                                     comment/trailing-comma tolerant JSON parser
src/types.ts                                     types and constants
src/rules.ts                                     shipped override tables, rule resolution and merges
src/discovery.ts                                 per-engine discovery adapters
src/refresh.ts                                   two-phase refreshModels body
src/state.ts                                     per-server discovery status (atomic writes)
src/report.ts                                    /local formatting
tests/                                           mock-server tests
tools/check-publish-deps.mjs                     refuses a local dependency at publish time
Makefile                                         development entry points (make help)
```

## Configuration

The extension reads `~/.pi/agent/pi-provider-local.json` (servers, per-host
URLs, overrides); zero configuration works with the defaults in the table
above. `/local` lists the servers, the resolved URL and the discovered models.
`PI_OFFLINE` defined at all (even `0`), or `pi --offline`, disables every
network probe. The n5-pro
default `172.31.250.3` is this host's own AWG address: if the overlay is down,
local pi model access drops with it.

A mistake in a server's entry, even one unknown field, switches that server off
until it is fixed; the other entries still apply. A file that cannot be read, is
no JSON object or whose `servers` is no array switches both shipped servers off.
pi shows the mistake and the servers that are off at startup and in `/local`.
The extension does not fall back to the shipped settings, because the entry may
have been there to disable the server or to give it another address. Models that
you list for the server in `models.json` stay in pi: that file is yours, and
`/local` says when it matters.

Provider ids pi already knows - pi-ai's built-in catalog, the
built-in `llama.cpp` extension, `llamacpp` and `opper` - are reserved and
refused, so a typo cannot replace a real provider. `apiKey` may be a literal
key, `!command` or `$ENV`; pi resolves the last two, and the factory skips its
startup fetch for them instead of sending the form as a bearer token. Changing
servers, URLs, keys or `enabled` requires `/reload`; `/local` re-reads the file
for display only and names the servers that it switches off but pi still uses.

Override rules merge field by field: a scalar takes the first matching rule and
the object fields (`cost`, `compat`, `thinkingLevelMap`) merge key by key, so a
rule that sets only `cost.input` keeps the shipped output and cache rates
(`cost.tiers` replaces wholesale). See R18 in [docs/PRD.md](docs/PRD.md).

### Migration from `models.json`

`modelOverrides` in `models.json` still win: pi applies them last. `models`
entries for a provider this extension owns (`llamacpp-n5`,
`halogen-flash-server`) are discarded, because the extension replaces the
provider's model list; for a server that is off here they apply again. Keep the `models` entries as a fallback until the
extension is enabled by default; then delete them, and migrate the two
providers to overrides-only stanzas in the same change. Migration is manual,
never done by the extension at runtime.

Tested on pi <!-- tested-pi -->1.12.0<!-- /tested-pi --> (Node 22.19+).

## Development

```sh
make setup      # npm install (the published pi-provider-kit)
make link       # replace the pi in node_modules by links to the installed one (run last)
make check      # pi version in node_modules + typecheck + tests
make e2e        # opt-in end-to-end: real pi + a sibling mock_llm checkout
make help       # everything else
```

The layout and Makefile follow the sibling repo `pi-provider-opper` (local
checkout: `../pi-provider-opper`), which shares the house style of
`pi-kv-compact` and `pi-resource-guard`.

## Roadmap

- **1.0.0 - DoS protection and hardening.** Cap the maximum response size
  accepted from `/v1/models` and `/props`, validate every server field
  (context, max tokens, modalities, status, ids) against its range and length,
  and reject oversized or adversarial payloads.

## License

[MIT + NO CLAUDE (MITNC-1.0)](LICENSE) — MIT-style terms for everyone except Anthropic, PBC (and
its affiliates, personnel acting for it, and its crawlers, models and training/evaluation
pipelines). Source-available, not OSI open source; the license text is the [LICENSE](LICENSE)
file.
