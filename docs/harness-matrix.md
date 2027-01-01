# Harness features and platform verification

Use MCP for tools a model calls on demand. Add a host plugin when an edit, outgoing message or pane must trigger work in that host. The [committed receipts](../qualification/receipts/) identify which operations the host performed and which the harness invoked directly.

## Feature support in CritX Integrations 0.2.0

The six calling hosts are Antigravity (`agy`), Claude Code (`claude`), OMP (`omp`), Codex (`codex`), Mistral Vibe (`vibe`) and Pi (`pi`). The first three rows apply to all six. Plugin ranges come from each unit's `compat.json`. A closing parenthesis excludes the upper endpoint.

| Unit | Version and host | Capability |
| --- | --- | --- |
| [`mcp/add/`](../mcp/README.md#assurance-driven-design) | Six hosts | Three stdio servers for assurance-driven design (ADD). ReGen converts inline inputs, Workflow reads the workspace and CERT examines frozen originals outside it. No writer archive. |
| [`mcp/`](../mcp/README.md#lossless-context-management) | Six hosts | Separate opt-in templates for manual lossless context management (LCM). Capture selected messages, reopen a private session, read ranges and verify the archive. |
| [`delegation/`](../delegation/delegation.toml) | 15 roles × 6 hosts × 2 presets | Both `default` and `deliberate` pair writable Codex `implement-add` with isolated, read-only Gemini `review-add`. For Gemini-authored work, choose `review-gpt` or `review-mistral`. |

## Integration directory

Each guide covers installation and verification for plugin version 0.2.0. The package links include the native commands and operating limits.

| Guide | Package and maintained host range | Native capability |
| --- | --- | --- |
| [Antigravity](agy.md) | [agy](../plugins/agy/README.md) `[1.5.0, 2.0.0)` | Startup digest, pre-tool guard and edit notifications for `write_file` and `edit_file`. |
| [Codex](codex.md) | [codex](../plugins/codex/README.md) `[0.177.0, 1.0.0)` | Delegate or MCP brief, patch fence, saved-plan diagnostics and shell reconciliation. |
| [Vibe](vibe.md) | [vibe](../plugins/vibe/README.md) `[3.1.2, 4.0.0)` | Structural reading with `review_artifacts`, format knowledge, a review skill and a read-only agent. |
| [Claude Code](claude.md) | [claude-code](../plugins/claude-code/README.md) `[2.1.304, 2.2.0)` | Startup, guarded edits, affected checks, opt-in PreCompact preservation and a GPT proxy launcher. |
| [Pi](pi.md) | [pi](../plugins/pi/README.md) `[1.12.0, 2.0.0)` | Startup, guarded edits, plan checks, result capture, active branch preservation, projection, search and expansion. |
| [Oh My Pi](omp.md) | [omp](../plugins/omp/README.md) `[18.12.2, 20.0.0)` | Session brief, affected preview, guarded edits, Codex accounts, reasoning, model caps, role sync, protected profiles, projection and recall. |
| [Herdr](herdr.md) | [herdr](../plugins/herdr/README.md) `[0.9.0, 0.10.0)` | Worktree events, brief, affected status, mission dashboard, context references, processes, review and documentation panes. |

[Argent](../themes/argent/README.md) provides local styling outside the plugin support matrix.

## Platform verification by operation

The [48 current receipts](../COMPATIBILITY.md#receipts-by-operation) record the same seven host-verified operations on Linux x86_64 and macOS arm64. Direct harness calls account for 19 of the 26 Linux receipts and 15 of the 22 macOS receipts. The four Claude Code receipts cover Linux only.

Herdr displayed an unknown check status in the brief pane. OMP previewed an incremental selection. Neither host dispatched checks.

| Operation | Linux x86_64 | macOS arm64 | Windows x86_64 and arm64 | Linux x86_64 (WSL2) |
| --- | --- | --- | --- | --- |
| `mcp/add/` server registration | Unobserved | Unobserved | Unobserved | Unobserved |
| `mcp/` archive handoff | Unobserved | Unobserved | Unobserved | Unobserved |
| `delegation/` role selection | Unobserved | Unobserved | Unobserved | Unobserved |
| Pi 1.12.0 startup and brief inspection | Host-verified | Host-verified | Unobserved | Unobserved |
| OMP startup, brief inspection and affected preview | Host-verified (19.8.15) | Host-verified (19.8.14) | Unobserved | Unobserved |
| Herdr 0.9.5 workspace inspection and affected status | Host-verified | Host-verified | Unobserved | Unobserved |
| Pi affected checks and Herdr startup | Harness-invoked | Harness-invoked | Unobserved | Unobserved |
| Antigravity, Codex and Vibe startup, affected checks and inspection | Harness-invoked | Harness-invoked | Unobserved | Unobserved |
| Antigravity, Codex, OMP and Pi write guards | Harness-invoked | Harness-invoked | Unobserved | Unobserved |
| Claude Code startup, affected checks, inspection and write guard | Harness-invoked | Unobserved | Unobserved | Unobserved |
| Native write prevention in all five editors | Unobserved | Unobserved | Unobserved | Unobserved |

- **Host-verified (current unit)** requires the host actor, the named operation, the target and matching unit, harness and catalog digests. Pi and OMP returned the same snapshot at startup and on brief inspection without a model turn.
- **Harness-invoked** identifies a direct call to a hook, adapter or server. Antigravity and Claude Code installed their plugins, and Codex listed its hooks. The harness supplied the edit events, called Herdr's installed `worktree.created` command and retrieved briefs through Workflow MCP for Codex and Vibe. The Vibe inspection used its resolver and started the review server.
- **Unobserved / `not_run`** gives no host credit. Windows [profile redirection and Job Objects](integration-testing.md#isolate-host-processes) cover x86_64 and arm64 in the harness. No Windows or WSL2 receipts are committed. The [MCP and delegation tests](integration-testing.md#assurance-driven-design-and-lossless-context) do not produce host receipts.

On macOS 27.3, OMP used a physical workspace path because Workflow rejected the `/tmp` symlink. Herdr used a short profile path to fit both Unix socket names. Native write prevention and live delivery of post-edit notifications remain unobserved on every platform.

## Operations that require the host

### Model-invoked operations belong in MCP

The Model Context Protocol (MCP) replaces per-host wrappers for explicit reads, conversion, repository graphs, Goal Structuring Notation (GSN) and offline examination. Across all six hosts, `regen mcp` converts supplied data, `critx-workflow-mcp` serves workspace reads, `critx_repo_graph` and `critx_workflow_gsn`, and `critx-cert-mcp` checks frozen evidence. Running producers again with `critx-cert repeat` remains a CLI operation. Only the separate writer templates attach a private session for manual `critx_context` calls.

For isolated read-only Mistral reviews, `critx-workflow delegate run review-mistral` replaces most of the Vibe subprocess wrapper. Keep the plugin for in-session `review_artifacts`, its format knowledge and Vibe-specific review controls. A structural reading cannot establish independent acceptance.

### ACP sends review questions out of Studio

Review Studio (`critx-review`) uses the Agent Client Protocol (ACP) as an outbound client. With `permissions = "deny"`, Studio can request read-only interpretation from an agent such as `agy acp`. This connection cannot intercept file edits, prompt compaction or tool permission decisions inside another host.

### Host callbacks enforce timing and isolation

- **OMP** supplies the outgoing messages to [`critx-context.ts`](../plugins/omp/extensions/critx-context.ts). With explicit native opt-in and an active `critx_context` tool, the extension can project eligible turns before host compaction. [Launch selectors](../plugins/omp/extensions/critx/native-memory-provenance.ts) come from Linux procfs or the Darwin `KERN_PROCARGS2` sysctl. If the Darwin query fails, operator scripts can read the initial environment before autoload with `--no-env-file`. [`memory-policy.ts`](../plugins/omp/extensions/critx/memory-policy.ts) blocks direct and namespaced memory tools in protected sessions. The critic also requires its configured route and confirmed memory-off backend. See [`critx-integrations:G5`](../assurance-case.json).
- **Pi** exposes tool results before the next request. The [native extension](../plugins/pi/README.md) captures large results, preserves structured output and cancels compaction if Workflow cannot verify the original branch. OMP uses the same pre-compaction check for persisted sessions with native storage enabled.
- **Antigravity, Codex and Claude Code** deliver `PostToolUse` immediately after eligible file edits. The hooks check `critx.plan/1` and leave the edit in place. These diagnostics are advisory. Workflow rechecks the plan at dispatch and refuses work if verification fails.
- **Herdr** owns multiplexer panes and the selected workspace. The model CLI inside each pane selects its own MCP catalog and delegation preset.
