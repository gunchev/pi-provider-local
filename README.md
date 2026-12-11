# pi-provider-local

A [pi](https://github.com/earendil-works/pi) extension that registers the local
OpenAI-compatible inference servers on this network as model providers and
discovers their models dynamically.

> Status: skeleton. The product requirements live in [docs/PRD.md](docs/PRD.md);
> reviews live in `docs/`.

## Why

The local servers (llama.cpp routers, halogen-flash-server, later Gufo) load and
unload models at runtime, and every host reaches them on a different URL
(overlay vs the 10 GbE link). Static model lists in `~/.pi/agent/models.json`
drift, and hand-written per-family overrides (thinking levels, cost, limits) are
easy to lose. This extension owns both: discovery from each server's
`/v1/models` and the override table.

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

## Layout

```text
docs/PRD.md                                      product requirements
docs/REVIEW-2026-12-11-deepseek-v4.1-flash.md     first review
src/extension.ts                                 entry point (stub)
tests/                                           test files
Makefile                                         development entry points (make help)
```

## Development

```sh
make setup      # npm install
make link       # point node_modules at the installed pi (run last)
make check      # typecheck + tests
make help       # everything else
```

The layout and Makefile follow the sibling repo `pi-provider-opper` (local
checkout: `../pi-provider-opper`), which shares the house style of
`pi-kv-compact` and `pi-resource-guard`.

## Configuration

The extension reads `~/.pi/agent/pi-provider-local.json` (servers, per-host
URLs, overrides); zero configuration works with the defaults in the table
above. `/local` lists the servers, the resolved URL and the discovered models.
`PI_OFFLINE` defined at all (even `0`), or `pi --offline`, disables every
network probe. The n5-pro
default `172.31.250.3` is this host's own AWG address: if the overlay is down,
local pi model access drops with it.

## License

MIT - see [LICENSE](LICENSE).
