# Changelog

All notable changes to this project are documented here.

## Unreleased

- Models no longer disappear when a llama.cpp router lists them but does not say whether it loads them on demand
  (`/props` fails, times out or gives a `models_autoload` that is neither true nor false). The refresh of that server
  now fails: pi keeps the last list and `/local` shows the error. A model that the router has added since appears once
  `/props` answers again.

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
