# TODO

## 1.0.0

Hardening against oversized or adversarial answers is in the [README's roadmap](README.md#roadmap).

- [ ] **A disabled server must stay disabled.** Any mistake in a server's config entry, even one unknown
      field, drops the whole entry (`parseConfigLenient` in `src/config.ts`). A shipped server then falls
      back to its default, which is enabled: `{ "id": "halogen-flash-server", "enabled": false, "note": "x" }`
      switches it on.
      - Fix: `enabled: false` holds whatever else is wrong in the entry; the mistake is still reported.
      - PRD: R2 says that an invalid entry falls back to the shipped default; add this exception, and say
        whether an unknown field makes an entry invalid or is only reported.
      - Tests: a shipped server with `enabled: false` and an unknown field, a bad value or a bad override
        rule: it is not registered, and the mistake is reported.
