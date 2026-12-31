# Contributing

Integrations develop on their own maintenance cycle independent of companion releases. Every contribution must preserve the [component notices](NOTICE.md), including the terms and attributions for bundled upstream material.

## Contribution focus

Useful contributions address real host workflows and cross-platform maintenance:

- Fixing reproducible problems in supported hosts.
- Improving review tools, navigation, accessibility, and setup.
- Running host cases on additional platforms and updating adapters as hosts evolve.
- Clarifying guides and sharing ongoing maintenance of an integration.

## Maintaining an integration

To propose a new integration, place its `compat.json`, host manifest (where applicable), guide, notice, and case fixtures together in a unit directory. Declare the host versions and interfaces it uses, and list the matching runner catalog case IDs. With the [testing guide's case catalog](docs/integration-testing.md), validate the unit from the repository root with `python3 ci/compat UNIT --validate` on POSIX or `python ci/compat UNIT --validate` in PowerShell.

To maintain all or part of an existing integration, propose an update to `maintainers` in its `compat.json` for the current maintainers to accept. Provide your name, a contact you choose to publish, and a `scope`: `"whole"` or a list of paths or short descriptions, such as `["hooks/", "Windows fixtures"]`. Maintainers review changes to their parts and keep declared host versions accurate; an optional `github` username in the [maintainers overview](MAINTAINERS.md) identifies an account rather than a person or rights holder.

After editing `maintainers`, regenerate both `MAINTAINERS.md` and `COMPATIBILITY.md` from the repository root and commit any changes. With [ReGen](https://github.com/CritX-AI/ReGen) on your path, run `python3 ci/render-compat` on POSIX or `python ci/render-compat` in PowerShell. Maintainer entries are excluded from the unit digest used for host evidence.

Every contribution to this repository falls under the repository's [MIT license](LICENSE); an integration under other terms belongs in a repository of its own. Add your copyright line to the unit's notice for the part you contributed. Changing maintainers does not transfer copyright, and CritX is the project name and holds no rights.

## Changes

1. Describe the user-visible problem, affected host, prerequisites, and one relevant failure case.
2. Keep host integration separate from portable protocol code and machine state. Use explicit paths or settings for optional dependencies without adding hidden fallbacks.
3. Preserve supported host behavior, user-owned configuration, exact release bindings, and protected memory-off review boundaries, and migrate every affected caller when changing an interface. Update the affected integration-local guide and [compatibility matrix](COMPATIBILITY.md) together, keeping maintenance ranges distinct from exercised host versions.
4. Run the affected consumer path, then focused deterministic tests. Report exact commands, observed results, and platform limits; do not claim Windows or macOS validation from a Linux build.
5. Have the responsible human review the patch and evidence, and disclose meaningful agent assistance and unresolved uncertainty. Do not submit automated bulk issues, pull requests, or release actions.

## Source and fixture hygiene

Use synthetic or temporary fixtures. Never commit credentials, account or profile exports, host inventories, personal paths, memory contents, session archives, or raw logs.

Tests must establish behavior, boundaries, transitions, or errors rather than match source text or incidental wording. Use native host interfaces instead of duplicating a host loader or introducing compatibility shims.
