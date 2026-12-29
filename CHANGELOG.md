# Changelog

All notable changes to this project are documented here.

## 0.2.0 - 2026-12-29

- **Changed:** a mistake in a server's config entry now switches that server off until it is fixed. Before, a shipped
  server went back to its default settings, so `{ "id": "halogen-flash-server", "enabled": false, "note": "x" }`
  switched it on. A config file that cannot be read, is no JSON object or whose `servers` is no array switches both
  shipped servers off. pi shows the mistake and the servers that are off at startup and in `/local`. A missing config
  file still gives the shipped servers.
- `/reload` now takes a server away that the changed config disables, breaks or no longer has. Before, pi went on using
  it until a restart. `/local` names the servers that stay in use until `/reload`, and those that are off here but have
  models in `models.json`.
- Models no longer disappear when a llama.cpp router lists them but does not say whether it loads them on demand
  (`/props` fails, times out or gives a `models_autoload` that is neither true nor false). The refresh of that server
  now fails: pi keeps the last list and `/local` shows the error. A model that the router has added since appears once
  `/props` answers again.
- `make check` refuses a pi in `node_modules` that is not the installed one, and `make link` replaces the copy that npm
  installed there.

## 0.1.5 - 2026-12-29

- Ornith takes the cheapest live price of Qwen3.6 35B A3B: 0.05 input, 0.70 output, 0.025 cached input. The offer
  behind the price in 0.1.4 was withdrawn.

## 0.1.4 - 2026-12-29

- The shipped prices of the `llamacpp-n5` and `halogen-flash-server` models are those of the cheapest cloud offer of
  the same model, no longer Anthropic's rates. Ornith, Spark and MiniCPM5, which nobody offers, take the price of a
  similar model. A `cost` field in `modelOverrides` or in `pi-provider-local.json` still wins over the shipped one.
- Checked against pi 1.12.0.

## 0.1.3 - 2026-12-21

- Relicensed from MIT to MIT + NO CLAUDE (MITNC-1.0): MIT-style terms for
  everyone except Anthropic, PBC, its affiliates and personnel, and its crawlers,
  models and training/evaluation pipelines. Source-available, not OSI open source;
  the package metadata now reads `SEE LICENSE IN LICENSE`.

## 0.1.2 - 2026-12-13

- Added a release procedure (AGENTS.md), `make preflight`/`make sync-pi`, and a
  1.0.0 roadmap (DoS protection and hardening).
- Reserved pi-ai 1.10.0's `google-ai-ultra` provider id.
- Checked against pi 1.10.0.

## 0.1.1 - 2026-12-13

- README quick start: install, enable, configure and model selection.

## 0.1.0 - 2026-12-13

- First release, built on `pi-provider-kit`: llama.cpp and halogen-flash-server discovery, the shared
  override table, per-server status and `/local`.
