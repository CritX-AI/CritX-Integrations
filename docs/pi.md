# Pi

At `session_start` Pi shows the snapshot and a retrieval handle. Use `/critx-context brief` to see the link. At `tool_call` the extension checks the [writer’s assignment](../README.md#work-in-an-assigned-tree). A successful write or edit at `tool_result` invalidates the displayed snapshot and reports the changed key. The launcher owns the fence when delegation disables extensions.

Pi checks saved CritX plans, archives large tool results and preserves the active branch before compaction. The extension searches observations and expands authenticated byte ranges from the current persisted session.

Use Pi 1.12.0 or later below 2.0.0. Put `critx-runners` 0.2.0 and Workflow 0.2.0 with native context support on absolute PATH entries. Native archives require Linux or macOS. [Qualification](integration-testing.md) uses Python 3.11+.

## Load the extension and connect MCP

1. From the repository root, start a new writer session with `-e` to load the standalone extension. Select one context extension per session. The CritX extension stays inactive when `NECRO_PI_CONTEXT_MODE` is set, even to an empty value.

   ```sh
   pi --agent-dir "$HOME/.pi/writer" --no-extensions -e "$PWD/plugins/pi/index.js"
   ```

2. Use `/critx-context check PATH` for an explicit result after a write or edit. Inspect `/critx-context status` after the first persisted response. Reopen only with the original session file, agent directory, executable and binding. `CRITX_HOOKS=off` skips workspace notifications and automatic plan checks.
3. Save the [assurance-driven design (ADD) catalog](../mcp/add/pi.json) as `mcp.json` in a dedicated design agent directory. Set absolute paths for ReGen, Workflow and CERT. Separate the workspace and examination roots. Run `pi --agent-dir /absolute/private/design mcp list` and expect three connected servers.
4. For manual lossless context management (LCM), [initialize a separate private archive](../mcp/README.md#initialize-one-private-session). Use [pi.json](../mcp/pi.json) with that registration in a writer agent directory. Check `pi --agent-dir /absolute/private/atlas mcp list` for `critx-lcm`. Keep native and MCP storage separate.

## Verify the host and model

For OpenAI and Codex requests without an explicit tier, Pi's `before_provider_request` hook maps `fast` to `priority` and `ultrafast` to `ultrafast`. In interactive and print sessions, set `CRITX_GPT_SPEED` to either mode or use `standard` to leave the request unchanged.

```sh
python3 ci/compat plugins/pi
pi -p --no-session --model openai-codex/gpt-6-luna --no-mcp --no-extensions -e "$PWD/plugins/pi/index.js" 'Use no tools. Reply only READY'
```

Expect host receipts for RPC startup and brief inspection. The harness exercises edit checks directly. A signed-in GPT turn should return `READY`. Ephemeral sessions open no archive. In a saved writer session, try `/critx-context search QUERY` and `/critx-context expand MANIFEST`. A search refusal requires a Workflow resident with search support.

## Keep reviews separate

Use `--host pi` with a [delegation build](../delegation/README.md) that lists Pi. Start isolated reviews with `--no-mcp --no-extensions` in a fresh session.

| Author | Isolated read-only review |
| --- | --- |
| GPT in Pi or `implement-add` | Gemini through `review-add` |
| Gemini | `review-gpt` or `review-mistral` |
