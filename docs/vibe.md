# Mistral Vibe

Vibe reads CritX artifacts in a fresh CLI process with the read-file tool. The plugin supplies format knowledge, a review skill and a read-only agent. The caller retrieves the repository brief and schedules affected checks. The child receives only frozen review files in a private profile with outside reads, memory and hooks disabled. Preserve its findings verbatim.

Use `vibe` 3.1.2 or later below 4.0.0, plugin 0.2.0 and a working `python3` command. The stdio server uses the standard library. The [qualification harness](integration-testing.md) requires Python 3.11+ and the pinned checker dependency.

## Install the review tool and connect MCP

1. Link the [review package](../plugins/vibe/README.md) from the repository root. Restart Vibe or run `/reload-plugins` and check `/plugins` for `vibe-review`.

   ```sh
   mkdir -p "$HOME/.vibe/plugins"
   ln -s "$PWD/plugins/vibe" "$HOME/.vibe/plugins/vibe-review"
   ```

2. In a separate design home, copy the [assurance-driven design (ADD) catalog](../mcp/add/vibe.config.toml) into `$VIBE_HOME/config.toml`. Set absolute commands for ReGen, Workflow and CERT. Give Workflow the working tree and CERT a separate directory of frozen originals.
3. For lossless context management (LCM), [initialize a private Workflow session](../mcp/README.md#initialize-one-private-session) on Linux or macOS. Use a separate writer home with the [LCM catalog](../mcp/vibe.config.toml) and the original session arguments. Ask Vibe to list the tools of `critx-lcm` and expect `critx_context` and `critx_memory`. Exclude the archive from structural and independent reviews.

## Assign an independent review

The [delegation table](../delegation/delegation.toml) accepts `--host vibe`. A local `/independent-review PATH` request provides a structural reading. It cannot verify a run or establish reviewer independence.

| Author | Isolated read-only review |
| --- | --- |
| GPT through `implement-add` | Gemini through `review-add` |
| Gemini | `review-mistral` in Vibe or `review-gpt` in Codex |

## Verify the installation

Run `python3 ci/compat plugins/vibe`. The harness resolves the plugin and checks the review tool list and the refusal of a verification request. Separate startup and affected receipts cover the calling client’s Workflow interface. Check the server directly with the following request.

```sh
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | python3 plugins/vibe/server/review_server.py
vibe -p 'Use no tools. Reply only READY' --model mistral-5-0-flash --max-turns 1
```

Expect `review_artifacts` in the first reply and `READY` in the second. If a review returns `isError`, inspect the model alias and turn limit before relying on any report.
