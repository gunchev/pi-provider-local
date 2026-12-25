# TODO

## 1.0.0

Hardening against oversized or adversarial answers is in the [README's roadmap](README.md#roadmap).

- [ ] **A failed `/props` must not remove models.** When a llama.cpp router answers `/v1/models` but the
      `/props` request that tells whether it autoloads fails or times out, the extension assumes it does
      not (`loadProps` in `src/discovery.ts`): every unloaded preset disappears, and the refresh is saved
      as a success. With no preset loaded the saved list is empty, which R14 is there to prevent.
      - Fix: a failed autoload probe fails that server's refresh, so pi keeps the last list. A failed
        template request still only costs the model its thinking support (R9).
      - PRD: R7 and R9 say nothing about a failed autoload probe; add it.
      - Tests: `/props` answers 500, or outlives the deadline, with no preset loaded and with one loaded:
        the earlier list stays and `/local` shows the error.
- [ ] **A disabled server must stay disabled.** Any mistake in a server's config entry, even one unknown
      field, drops the whole entry (`parseConfigLenient` in `src/config.ts`). A shipped server then falls
      back to its default, which is enabled: `{ "id": "halogen-flash-server", "enabled": false, "note": "x" }`
      switches it on.
      - Fix: `enabled: false` holds whatever else is wrong in the entry; the mistake is still reported.
      - PRD: R2 says that an invalid entry falls back to the shipped default; add this exception, and say
        whether an unknown field makes an entry invalid or is only reported.
      - Tests: a shipped server with `enabled: false` and an unknown field, a bad value or a bad override
        rule: it is not registered, and the mistake is reported.
