# Claude Code plan checks

Requires Node.js 22 or newer and `critx-runners` on PATH (`critx-runners.exe` on Windows). The native Claude installer does not supply Node. Without Node, Claude Code shows a non-blocking hook error after an edit; plan edits go unchecked and the model is not told. Without the runner, the hook refuses the plan check (exit 2) and tells the model the edit was not checked. The hook does not undo the edit.

For [lossless context management](../../mcp/README.md#connect-one-client), pass a private MCP configuration to the selected Claude Code session. Installing the plan hook does not enable capture.

## Assurance-driven design

Use the [Claude Code catalog](../../mcp/add/claude-code.json) with `--strict-mcp-config` and `--mcp-config` in a dedicated session. After a plan edit, trace the affected claim in Workflow and compare the ReGen transformation with the bound input. Select [`--host claude`](../../delegation/README.md#assurance-driven-design) to route `implement-add` to Codex and isolated, read-only `review-add` to Gemini. Give CERT the [frozen originals](../../mcp/README.md#examine-the-originals-offline) and reopen the claim if an obligation remains unresolved.

## Install and check a plan

Install from the checkout:

```sh
claude plugin marketplace add /absolute/checkout/plugins/claude-code
claude plugin install critx-hephaestus@critx-local
```

With Workflow 0.2.0 for Foundation 0.4.0, `SessionStart` supplies the snapshot digest and the `critx_repo_graph` brief handle. `PreToolUse` checks the [writer assignment](../../README.md#work-in-an-assigned-tree) and blocks unmediated shell or notebook writes. Successful Write, Edit and MultiEdit events send changed keys to Workflow. The marketplace hook defers to the project hook when the executable, event matcher and root agree and the event fits Workflow’s 1 MiB limit. For larger edits it sends only the tool and destination. The saved-plan and PreCompact checks remain independent.

After Write, Edit, or MultiEdit, the PostToolUse hook checks `.json` files (matched case-insensitively) that declare `critx.plan/1`. It resolves `critx-runners` from absolute `PATH` entries (stripping surrounding quotes on Windows) and runs `critx-runners check RECORD`; the runner locates the project root. A binding failure or refusal goes to the session; the edit remains in place. Use `/critx-hephaestus:check RECORD` for an on-demand check. Neither path dispatches the plan.

Setting `CRITX_HOOKS=off` skips startup, post-tool checks and preservation. A fenced edit still requires a positive pre-tool decision.

The saved-plan check is silent on success, on unrelated edits, and when disabled with `CRITX_HOOKS=off`. Runner exit `1` means the check does not hold; other nonzero exits mean it could not examine the plan. Both produce hook exit `2` with a bounded diagnostic on stderr.

Unreadable existing `.json` files (`EACCES`/`EPERM`) and oversized (> 16 MiB) files whose opening header declares `critx.plan/1` also return exit `2` rather than passing silently. An oversized hook event (> 16 MiB) or a malformed or non-plan file still exits `0` silently; hook silence does not establish that a check ran. The session receives the first available code and logical location rather than raw runner output. The hook limits the event and file to 16 MiB each, runner output to 1 MiB, and the check to 30 seconds; run `critx-runners check RECORD` locally for a larger input or the full result.

## Preserve a transcript before compaction

Set `CRITX_NATIVE_MEMORY=on` for a dedicated writer session on Linux or macOS with Workflow 0.2.0 on an absolute PATH entry. The PreCompact hook reads the Claude JSONL transcript under the configuration directory or a supplied message array. Workflow captures up to 10,000 normalized records and 8 MiB, then verifies the whole source. A transcript can contain private tool output. Keep the profile private.

The binding uses `$CLAUDE_CONFIG_DIR/critx-context/SESSION_ID/archive` (default configuration directory `~/.claude`), mission `claude`, backend `file` and store `host-session`. The hook saves the initial archive nonce beside the archive and compares it on every reopen. It checks the captured message count, byte length and digest against the normalized input. A missing archive or nonce under an existing session directory, invalid input or failed verification returns `critx_capture_failed` and exit 2. Retain the original transcript until preservation is confirmed.

`CRITX_HOOKS=off`, memory-off settings and protected profiles suppress capture. Keep private MCP registrations separate.

## Use a GPT model

The [proxy launcher](scripts/with_gpt_proxy.py) runs a single print turn from this checkout. Install [claude-code-proxy](https://github.com/raine/claude-code-proxy) 0.1.51 and use `claude-code-proxy codex auth status` to check its Codex login. If the login is missing, use `claude-code-proxy codex auth login`.

```sh
python3 plugins/claude-code/scripts/with_gpt_proxy.py --model gpt-6-luna 'Reply with exactly READY'
```

Expect `READY`. The launcher starts a loopback listener on a free port, selects it only for the child process and stops the proxy on exit. The [live qualification command](../../docs/claude.md) uses a disposable copy of current Codex access instead of the launcher's ordinary proxy profile.
