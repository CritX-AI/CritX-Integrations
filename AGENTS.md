# Integration repository rules

This MIT repository contains plugins for third-party hosts, MCP templates and delegation presets. Keep [Argent](themes/argent/README.md) local to `themes/argent/` and outside plugin registration and qualification. Preserve component licenses and notices; see [NOTICE.md](NOTICE.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [SECURITY.md](SECURITY.md).

Keep host-specific code, declarations, and fixtures with their unit. Keep machine policy, credentials, and live host profiles outside source.

Preserve unrelated user changes, active release bindings, memory configuration, native archive identity, and protected memory-off role boundaries. Do not add hidden provider fallbacks, compatibility shims, or historical artifact rewrites. Read source before changing it and update all affected callers.

Use pinned toolchains and dependency locks. Run the affected consumer path and focused tests in a disposable profile. Report what ran and what did not; do not infer host support from a unit test.
