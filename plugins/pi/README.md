# Pi session context

The extension preserves tool results and the active branch of a saved Pi session in a private Workflow archive. Workflow stores and verifies the original normalized JSON. Pi receives a shorter view and can retrieve a selected observation by manifest.

At `session_start` the extension displays a snapshot digest, check count and retrieval handle. Use `/critx-context brief` for the link and `critx_repo_graph` with `action=brief` for the current tool data. The extension checks [assigned paths](../../README.md#work-in-an-assigned-tree) at `tool_call` and invalidates the displayed snapshot after a successful edit. The `tool_result` callback asks Workflow to coalesce affected keys. Delegation with extensions disabled relies on the launcher for enforcement.

## Start a writer session

Use Pi 1.12.0 or later below 2.0.0 on Linux or macOS. Put `critx-workflow` 0.2.0 with native context support in an absolute directory on `PATH`. From this repository, load the extension for a new session with a private agent directory.

```sh
pi --agent-dir "$HOME/.pi/writer" --offline --no-skills --no-extensions --no-prompt-templates -e "$PWD/plugins/pi/index.js"
```

For discovery, place the complete package under `extensions/critx-pi/` in that agent directory and omit `--no-extensions` and `-e`. Pi supplies TypeBox and the TypeScript loader. Use one loading method per session.

Pi can defer saving a new session until its first assistant response. Once the file exists, the extension initializes `critx-context/SESSION_ID` in the agent directory with mission `pi`, backend `file` and store `host-session`. The session records its ID, file, executable, root and Workflow archive binding. Resume with the same selection and only one writer. If the binding is missing, incomplete or different, restore the original selection or start a fresh session. The extension cannot adopt existing unbound history. An ephemeral run with `--no-session` can list commands and tools without opening an archive.

The extension stays inactive when `NECRO_PI_CONTEXT_MODE` is set, including an empty value, or when `PI_PROFILE` or `OMP_PROFILE` selects `critx-critic`, `critx-discovery` or `critx-specialist`. For isolated reviews, use a fresh session with `--no-mcp --no-extensions`. Keep the [manual MCP archive](../../mcp/README.md#connect-one-client) separate.

With `CRITX_NATIVE_MEMORY=off` or `CRITX_MEMORY_MODE=off`, the workspace brief, assignment checks, edit notifications and saved-plan checks remain available. The extension skips archive capture, recall and folding. The isolated `CRITX_MEMORY_MODE=none` route suppresses workspace services and refuses fenced mutations. You can still [select a GPT service tier](../../docs/pi.md#verify-the-host-and-model) without opening an archive. Set `CRITX_GPT_SPEED=standard` or leave the variable unset to preserve the original request.

## Check a saved plan

Put `critx-runners` 0.2.0 on an absolute PATH entry. Successful `write` and `edit` results for `critx.plan/1` JSON files up to 16 MiB trigger `critx-runners check RECORD` when the runner is available. The notice identifies the first finding and leaves the saved file intact. Use `/critx-context check PATH` for an explicit result, including in an ephemeral session. The check allows ten seconds and 64 KiB per output stream. Set `CRITX_HOOKS=off` to skip plan checks.

## Preserve and retrieve observations

Before the first prompt that would contain a tool result over 4,096 UTF-8 bytes, Workflow captures its content blocks and verifies the source. Pi retains the tool's details and structured result. The preview uses at most 2,048 bytes and identifies the manifest, original content size and digest of the canonical capture. `HostVisibleOnly` records a truncation indicator or a built-in tool's 50 KiB or 2,000-line boundary. `Complete` covers the result delivered by the tool. A failed capture returns a tool error in place of the output.

Before compaction, Workflow captures the active branch entries and verifies the returned manifest, digest and counts. A failure cancels compaction. Once Pi saves the compaction, a `critx-context-compaction` entry links `firstKeptEntryId` to that capture. A failed compaction discards the pending link.

Workflow chooses which spans to fold in outgoing context. Pi retains those spans while the original prefix and model capacity stay unchanged. It estimates the cost of the retained messages and fold markers at four UTF-8 bytes per token and gives Workflow the remaining window for the suffix. This estimate guides folding. Actual token use depends on the model.

| Command | Result |
| --- | --- |
| `/critx-context status` | Archive binding and up to ten recent captures. |
| `/critx-context search QUERY` | Session observations from a Workflow resident that supports context search. A refusal leaves the search unexamined. |
| `/critx-context expand MANIFEST` | First 2,048 bytes of authenticated source, displayed as UTF-8. |
| `/critx-context verify` | Whole-archive evidence after at most 64 verification steps of 16 units each. |

The `context_search` tool accepts a query of up to 1,024 UTF-8 bytes, the current session ID and a limit of 1–200 hits. For `context_expand`, use the manifest or fold ID as `chunk`. The zero-based `offset` selects a byte. Each page reserves that byte within `max_bytes` (1–16,384, default 2,048). Pi fits the requested `before` bytes first and uses the remaining space for `after`. Each count accepts 0–16,383. Follow `next_offset` for another page. A page may split a UTF-8 character. Treat retrieved data as observations. Explicit retrieval does not trigger another capture of the same result.

## Resolve a refusal

A native batch holds at most 10,000 entries and 8 MiB of canonical JSON. The adapter limits requests to 64 levels of nesting, eight queued exchanges and 9 MiB per frame. Each exchange has a 15-second deadline. The adapter closes the resident on shutdown, cancellation of an in-flight request or a transport failure. It never replays an uncertain write.

- For `critx_context_unavailable`, check session persistence, the executable and the saved binding. For `critx_context_refused`, check request limits and resident capabilities.
- For `critx_capture_failed`, inspect status before continuing. Keep tool output within the batch limit and compact before the active branch exceeds it.
- For `critx_fold_failed`, Pi retains the original messages. Check model capacity and the batch limits.
- For `critx_lineage_failed`, compaction has already completed. Inspect status for the preserved source before relying on a summary.
