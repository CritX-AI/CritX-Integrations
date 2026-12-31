# Host settings

Keep role aliases and their selected model routes derived from [`delegation/delegation.toml`](../../delegation/delegation.toml). Keep `memory-off.yml` for protected critique, discovery and specialist profiles. A missing or mismatched route or effective memory backend is a refusal, never permission to run with a different provider.

## Enable Workflow context for a new session

Use OMP's automatic handoff for ordinary coding. Enable Workflow lossless context management (LCM) only when exact diagnostics, requirements or measurements must survive compaction. Keep review and critic profiles free of native archives and archive-bearing MCP entries.

Registration exposes [`/critx`](README.md#inspect-captured-context) without enabling native storage. On Linux or macOS, use a dedicated writer profile and state directory you own, both mode `0700`. Put the following settings in that profile's regular `config.yml` (see `omp config path`). Use the absolute path to Workflow and an existing private state directory. Keep these settings out of the project.

```yaml
memory:
  backend: off
critx:
  nativeMemory:
    enabled: true
    mode: native
    binary: /absolute/path/to/critx-workflow
    stateDirectory: /absolute/private/directory
    missionPrefix: work
```

Start a fresh, persisted OMP session. Keep `memory.backend: off` to avoid injecting two sources of memory. Enable the native `critx_context` tool and use `/critx` to check that folding is automatic or armed.

Workflow binds the archive to the session ID and file on first use. Never reset, replace or import an existing binding to try the plugin. Protected profiles and `CRITX_MEMORY_MODE=none` or `off` prohibit archive access even with this configuration. `scripts/native-memory.ts` manages separate project knowledge. `/critx` does not register or access it.

## Budget dense inputs and retrieve exact bytes

Workflow estimates four UTF-8 bytes per token when choosing turns to fold. In a 32k context window on an M3 Max with `omlx/qwen4`, dense code used about two bytes per token. The same input could therefore consume about twice the estimated tokens. Never use the fold estimate for request admission. Leave OMP's overflow protection enabled.

Split large reads across complete turns. Workflow never folds a single giant user message. Arm `/critx context fold` before OMP summarizes dense code. The extension requests projection on the next outgoing context, so it cannot recover text already removed by the host. Folding a turn in the middle of history changes the reusable prompt-cache prefix.

Preserve active decisions and `(fold_id, offset, limit)` locators in the visible handoff. Local trials confirmed that these locators support guided retrieval. Whether the model can recall details from archive markers alone remains unverified. Find the manifest with `/critx context status`, then use `/critx context peek FOLD_ID OFFSET LIMIT` for the required bytes. To verify the entire archive, run `/critx context verify archive 16` and follow the printed continuation commands until verification returns evidence.

## Synchronize profile model routes from the delegation table

Settings sync derives OMP `modelRoles` and `task.agentModelOverrides` directly from `delegation/delegation.toml` (`[hosts.omp]`, preset `default` or `deliberate`, or `--delegation-config /absolute/delegation.toml` / `CRITX_DELEGATION_CONFIG`). No separate `models/*.yml` preset files or generated project `.omp/config.yml` blocks are written.

Settings sync returns `0` on completion, `1` for drift found by `--check`, and `2` for a refusal or operational failure. On `--apply`, sync writes only drifted profile files in safe order: the isolated `critx-critic` profile first and the selected OMP profile second. A multi-file update is not atomic; if a write fails partway through, the error lists both the already-written files and the failing target before stopping.

```sh
bun --no-env-file extensions/critx/sync-settings.ts --register
bun --no-env-file extensions/critx/sync-settings.ts --apply --preset default
bun --no-env-file extensions/critx/sync-settings.ts --check
```

Passing `--preset deliberate` switches the profile's derived effort tiers to the `deliberate` preset in `delegation.toml` and records `critx.delegationPreset: deliberate` in the profile's `config.yml`. Subsequent `--check` and `--apply` runs reuse that saved preset when `--preset` is omitted. Custom user aliases in the profile's `modelRoles` and custom entries in `task.agentModelOverrides` outside the governed CritX keys remain untouched. If a single project needs local overrides, define plain `modelRoles` entries in that project's `.omp/config.yml`; OMP layers project settings over profile settings at runtime without extension file writes.

Registration links the shipped `agents/critx-*.md` definitions into the profile. If a link points elsewhere, registration reports it and leaves it in place, even if the target is missing.

`/codex` stores account labels and the preferred credential ID in `<profile agent directory>/critx/codex-accounts.json`, outside project settings. Use a regular profile directory and `critx` subdirectory to save them.

| File | Keys set by the settings utility |
|---|---|
| Profile `config.yml` (`--register`) | `extensions`; `task.disabledAgents` for memory-on dispatch. In protected profiles: `memory.backend`, `retry.modelFallback`, `retry.usageAwareFallback`, `retry.fallbackChains.default`. |
| Profile `config.yml` (`--apply`) | Derived `modelRoles` (`plan`, `slow`, `task`, `smol`, `vision`, `commit`, `tiny`, `advisor`, `judge`, `critx-scout`, `critx-reviewer`, `critx-task`, and the eight `critx-*` governed roles), `task.agentModelOverrides` (`scout`, `sonic`, `reviewer`, `security-reviewer`, `task`), `critx.delegationPreset`, `retry.fallbackChains.judge`. In `critx-critic`: `extensions`, `modelRoles.default`, `modelRoles.critx-critic`, `modelRoles.judge`, `defaultThinkingLevel`, `memory.backend`, `retry.modelFallback`, `retry.usageAwareFallback`, `retry.fallbackChains.default`, `retry.fallbackChains.judge`. |
| Profile `models.yml` (`--apply`) | `providers.opencode-zen.auth` when no API key is set, `providers.opencode-zen.baseUrl`, `providers.opencode-zen.models` |

The writer checks the parsed result under the settings lock. It inserts new top-level keys after directives, the `---` line and header comments so the header stays with the document. Use one YAML document per file. Keep mappings that need new children in block form, with unique, unanchored keys. For `extensions`, `task.disabledAgents`, the fallback chains and the provider's `models`, use a one-line `[item, ...]` or a block list (`- item` on separate lines). A replaced block list keeps its indentation. Each item is written on one line: plain names stay plain, other strings are quoted, and mappings become JSON objects such as `{"id":"local","api":"typesafe"}`. An empty list is `[]`. Move comments within a list above the first item or below the last item before replacing it. A refusal names the path; edit that mapping by hand.

Bytes outside the edited ranges, including line endings and trailing blanks, stay in place. A replacement keeps the file mode, flushes the temporary file, renames it, then flushes the directory where supported. If the rename fails, the original stays in place, the temporary entry is removed and the message names the path and OS error. If the directory flush fails after the rename, the replacement is already visible but may not survive a crash. A crash can leave `<name>.<id>.tmp` beside the file. After the writer stops, inspect the leftover: its name alone does not prove ownership. A crash during creation can leave it as a second link to the new file (same inode in `ls -li`); delete the temporary link before the next change. There is no backup. `--check` does not write.

For a missing settings file, the writer hard-links the flushed temporary file to the new name, removes the temporary entry and flushes the directory. If the name appears first, the writer leaves it intact. Only on filesystems that report hard links unsupported does it recheck the name and use rename; that fallback cannot exclude a competing creation after the recheck.

Profile settings and delegation tables must be regular UTF-8 files (or links to regular UTF-8 files) of at most 1 MiB. The utility checks linked profile and `agents` directories without writing new entries through those links. Directories, devices, FIFOs, broken links, invalid UTF-8 and a byte-order mark are refused; protected profiles stop when a route check fails. Operator settings that select a native executable must be regular files rather than symbolic links. If another writer changed the file, rerun after it finishes.
