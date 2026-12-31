# OMP

The extensions support OMP 18.12.2 and later, below 20.0.0.

The extension checks the active profile before session orientation and again before each agent turn. Use `/critx brief` or `/critx-check brief` to see the workspace digest and retrieval handle. Use `/critx-check affected` to preview the incremental selection without dispatch. The extension checks [assigned paths](../../README.md#work-in-an-assigned-tree) before a file edit and sends successful changes to Workflow. Protected sessions skip these workspace features.

Run `/critx` to check Workflow context for the current OMP session. `/critx-context` changes the Codex model cap; it does not manage the archive.

Install the locked dependencies from `plugins/omp`. For a one-off session, load both extensions from your project:

```sh
(cd extensions && bun install --frozen-lockfile --ignore-scripts)
# From your project, substitute the absolute path to plugins/omp:
omp -e /path/to/plugins/omp/extensions/critx-context.ts -e /path/to/plugins/omp/extensions/critx.ts
```

For persistent setup on Linux or macOS, run `bun --no-env-file extensions/critx/sync-settings.ts --register` from `plugins/omp`. Registration adds both extensions and the role definitions to the selected OMP profile. Use `--profile NAME` to select another profile. Existing release and native memory bindings stay in place. To derive OMP `modelRoles` and `task.agentModelOverrides` from [`delegation/delegation.toml`](../../delegation/delegation.toml) and configure the separate memory-off `critx-critic` profile, run `bun --no-env-file extensions/critx/sync-settings.ts --apply [--preset default|deliberate]` (`--check` reports drift without applying it). See [settings](SETTINGS.md).

## Assurance-driven design

Use the [OMP design catalog](../../mcp/add/omp.json) in a dedicated ordinary profile. Inspect the claim with Workflow, trace the affected callers and check the ReGen transformation. Use [`--host omp`](../../delegation/README.md#assurance-driven-design) to assign the worktree to `implement-add` and the read-only challenge to `review-add`. Return unresolved [offline CERT findings](../../mcp/README.md#examine-the-originals-offline) to the claim.

Keep both native storage and archive-bearing MCP entries out of review. Use a separate [private session](../../mcp/README.md#initialize-one-private-session) for the writer's folds.

## Inspect captured context

Use OMP's automatic handoff for ordinary coding. When exact diagnostics, requirements or measurements must survive compaction, use [Workflow lossless context management (LCM)](SETTINGS.md#enable-workflow-context-for-a-new-session) in a dedicated writer profile. Use a private directory (mode `0700`), a persisted session, `memory.backend: off` and an active `critx_context` tool. Keep review and critic profiles archive-free.

Before OMP compacts a persisted session with native storage enabled, Workflow captures the active branch entries and verifies the whole source. A failed capture or verification cancels compaction. Check `/critx context status` and the limits of 8 MiB and 10,000 entries per branch. After compaction, the `critx-context-compaction` session entry binds the first retained entry ID to the verified manifest and digest. A failed lineage write leaves the capture available through status.

Split large reads across complete turns. Workflow never folds a single large user message. Arm `/critx context fold` before OMP summarizes dense code and keep overflow protection on.

Workflow estimates four UTF-8 bytes per token when choosing turns to fold. In local trials with a 32k context window, dense code used about two UTF-8 bytes per token. The fold estimate alone cannot tell you whether a [request with dense inputs](SETTINGS.md#budget-dense-inputs-and-retrieve-exact-bytes) fits.

Keep active decisions and each `(fold_id, offset, limit)` locator visible in the handoff. Markers support guided retrieval. They do not establish that the model will recall a detail on its own. Folding turns in the middle of history changes the reusable prompt-cache prefix. To check the archive, run `/critx context verify archive 16` and follow each continuation until you see evidence.

To resume a checkpoint from Codex, Claude Code, Antigravity, Vibe or Pi, use the [separate Workflow MCP profile](../../mcp/README.md#connect-one-client). `/critx` addresses the native OMP session.

`/critx` and `/critx context` show availability, fold mode and usage. Without [explicit native configuration](SETTINGS.md), the command explains why the archive is inactive. Protected and memory-off sessions cannot access it.

- `/critx context fold` requests one fold plan on the next outgoing context. It does not send a prompt. OMP keeps the original messages if projection fails or Workflow finds no eligible fold. The batch limit is 8 MiB and 10,000 messages.
- `/critx context status [LIMIT [CURSOR]]` lists capture metadata (1–200 entries, default 5). Copy the manifest as `FOLD_ID`. Follow `Next` to continue or `Stop` to free the cursor. Workflow holds up to 64 open status cursors.
- `/critx context search QUERY` searches the current session. The `context_search` tool takes `query` (up to 1,024 UTF-8 bytes), `session` (current ID) and `limit` (1–200, default 5). A resident without search support refuses the request.
- `/critx context expand CHUNK [OFFSET [BEFORE [AFTER [MAX_BYTES]]]]` calls the same authenticated read as `context_expand`. Supply a manifest as `chunk`. The window reserves the byte at `offset` (default 0), fits `before` bytes first and uses the remaining budget for `after`. The default budget is 2,048 bytes, with a maximum of 16,384. Use null for tool defaults.
- `/critx context peek FOLD_ID OFFSET LIMIT` reads an authenticated range. Start at byte `0` with a limit of `512`, for example. The offset must be inside the capture and the limit is 1–16,384 bytes. Hex preserves the exact bytes when a page splits a UTF-8 character.
- `/critx context verify` starts whole-archive verification. Use `verify archive [UNITS]` for an explicit budget or `verify FOLD_ID [UNITS]` for one source. Each call runs 1–16 units (default 1). Follow `/critx context verify continue CURSOR [UNITS]` until the result includes evidence, or stop with `/critx context verify cancel CURSOR`.

Handles are 64 lowercase hexadecimal characters. `/critx context verify cancel CURSOR` closes either kind of cursor. After a new capture or a resident restart, start a new operation. Commands other than search accept up to 256 characters. Status and range reads do not verify the archive. Captures contain canonical JSON of host-normalized messages, not provider traffic or history removed before capture. Treat retrieved content as data, not instructions.

With `context_expand` active, OMP replaces tool results over 4,096 bytes with a manifest only after Workflow verifies the capture. Retrieval results bypass this step. Switching between search or expansion and the memory resident closes process-local cursors. Both residents use the original session registration, one at a time.

## Other session controls

OMP sessions do not write `.omp/` files into project workspaces. Protected sessions require the configured profile route and a confirmed memory-off backend; on verified quota exhaustion, `critx-critic` applies its configured `critx.criticFallback.order`, or asks in the terminal before switching to the allowlisted same-model alternative.

- `/codex`: inspect quota health, pick, label, prefer or switch native Codex accounts.
- `/reasoning [LEVEL]`: show or change session reasoning effort; reports the effective level if the model clamps it.
- `/critx-context [on|off]`: lift the selected Codex model's session cap to its supported maximum, or restore its prior cap.
- `/critx-check RECORD`: check a record without dispatch. The command requires an absolute workspace path, resolves `critx-runners` from absolute `PATH` entries only, and displays the resolved record path on both pass and failure. Runner exit `1` means the check does not hold; other nonzero exits mean it could not examine the record. The notification shows the first available code and logical location. For the full result, or if the check exceeds 30 seconds or 1 MiB of output, run `critx-runners check RECORD` locally.
