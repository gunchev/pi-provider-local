# TODO

## 1.0.0

Hardening against oversized or adversarial answers is in the [README's roadmap](README.md#roadmap).

- **Revisit how `models.json` and `pi-provider-local.json` work together.** `models` that `~/.pi/agent/models.json`
  lists for one of our servers come back when that server is off here (disabled, or a mistake in its entry), so pi can
  still use it. Since 0.2.0 `/local` says so and leaves the file alone. To decide: keep that; hide those models while
  the server is off (register it without models); or finish the migration in README and PRD R21, delete the `models`
  lists and keep only `modelOverrides`. The lists were kept as a fallback for when the extension does not load; check
  whether anybody still needs that.
