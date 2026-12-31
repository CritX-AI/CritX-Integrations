# Claude Code

With Workflow 0.2.0, `SessionStart` places the snapshot digest and brief handle in `hookSpecificOutput.additionalContext`. The plugin checks the [writer’s assignment](../README.md#work-in-an-assigned-tree) before mutation. After Write, Edit or MultiEdit it reports changed keys and checks saved plans. A matching Workflow project hook owns its event so the marketplace plugin skips the duplicate notification. PreCompact preservation remains independent.

Use Claude Code 2.1.304 or later below 2.2.0, Node.js 22+ and `critx-runners` 0.2.0 on PATH. The launcher and [checker](integration-testing.md) require Python 3.11+.

## Install the plugin and connect MCP

1. From the repository root, run `claude plugin marketplace add "$PWD/plugins/claude-code"` and `claude plugin install critx-hephaestus@critx-local`. Check `claude plugin list` for the enabled plugin.
2. Copy the [assurance-driven design (ADD) catalog](../mcp/add/claude-code.json) to a private directory. Substitute absolute ReGen, Workflow and CERT executable paths, the workspace and a separate examination root. Run `claude --strict-mcp-config --mcp-config /absolute/private/design.json` and inspect `/mcp` for all three servers.
3. For manual lossless context management (LCM), [initialize a private session](../mcp/README.md#initialize-one-private-session) on Linux or macOS. Supply the [LCM catalog](../mcp/claude-code.json) with the same registration in place of the design file. Check `/mcp` for `critx-lcm`.
4. For automatic preservation, set `CRITX_NATIVE_MEMORY=on` in a dedicated writer profile with Workflow 0.2.0. [PreCompact](../plugins/claude-code/README.md#preserve-a-transcript-before-compaction) captures and verifies normalized records in a separate archive. Retain the transcript on failure. `CRITX_HOOKS=off` suppresses startup, post-tool checks and capture.

## Verify the hooks and GPT route

`with_gpt_proxy.py` defaults to `--speed fast` and sets `CCP_CODEX_SERVICE_TIER=fast` only for the proxy. Use `--speed ultrafast` to request `ultrafast` or `--speed standard` to clear any inherited tier.

1. Run `python3 ci/compat plugins/claude-code`. Expect `observed_with_harness` for startup, affected checks, inspection and write prevention. The harness delivers the events directly to the installed commands.
2. Install [claude-code-proxy](https://github.com/raine/claude-code-proxy) 0.1.51. Check `claude-code-proxy codex auth status` and use `claude-code-proxy codex auth login` if needed.
3. Run `python3 plugins/claude-code/scripts/with_gpt_proxy.py --model gpt-6-luna 'Reply only READY'`. Expect `READY`. The launcher starts `claude-code-proxy serve --port PORT --no-monitor`, points Claude at loopback and stops the server on exit.
4. To check the route with disposable Codex access, run `python3 qualification/live_harnesses.py --host claude-code --live-models` with the [case catalog selected](integration-testing.md). Expect an exact reply. The GPT turn establishes no Anthropic model access or live edit delivery.

## Separate author and reviewer

Select `--host claude` in the [delegation table](../delegation/delegation.toml). Keep writer archives out of the reviewer profile.

| Author | Isolated read-only review |
| --- | --- |
| GPT through the proxy or `implement-add` | Gemini through `review-add` |
| Gemini | `review-gpt` or `review-mistral` |
