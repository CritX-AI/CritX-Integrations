# OpenAI Codex CLI

Retrieve the startup snapshot from the delegate observation or `critx_repo_graph` with `action=brief`. With Workflow 0.2.0 the pre-tool hook checks the entire patch against the [writer’s assignment](../README.md#work-in-an-assigned-tree). A forbidden create, delete or move endpoint blocks the patch before the first write. Post-tool handling reports changed keys and checks saved plans. In an ordinary Git session the shell hooks compare HEAD, index, working bytes and untracked paths. Fenced commands need a private projection.

Use Codex CLI 0.177.0 or later below 1.0.0, Python 3.11+ and `critx-runners` 0.2.0 on absolute PATH entries. Install the [checker dependencies](integration-testing.md) for qualification.

## Install the hook and connect MCP

1. From the repository root, copy the [hook registration](../plugins/codex/hooks.json) and command into a new Codex home. For an existing home, merge the `PreToolUse` and `PostToolUse` arrays without replacing other entries.

   ```sh
   export CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
   mkdir -p "$CODEX_HOME/hooks"
   cp -n plugins/codex/hooks.json "$CODEX_HOME/"
   cp -n plugins/codex/hooks/check_plan.py "$CODEX_HOME/hooks/"
   ```

2. Check `/hooks` in Codex for `apply_patch` and inspect the [host trust state](https://developers.openai.com/codex/hooks/). On Windows, `commandWindows` runs `python` and looks for the hook in `$env:CODEX_HOME`. If that variable is unset or empty, it uses `$env:USERPROFILE/.codex`.
3. Save the [assurance-driven design (ADD) catalog](../mcp/add/codex.config.toml) as `$CODEX_HOME/design.config.toml`. Substitute absolute paths to ReGen, Workflow and CERT. Give Workflow the workspace and CERT a separate frozen examination directory. Run `codex --profile design mcp list --json` and check all three entries.
4. For lossless context management (LCM), [initialize a private session](../mcp/README.md#initialize-one-private-session) on Linux or macOS. Save the [LCM catalog](../mcp/codex.config.toml) as `$CODEX_HOME/atlas.config.toml` with the exact registration. Check `codex --profile atlas mcp get critx-lcm --json`. Keep that profile out of reviews.

## Select the worker

Use `--host codex` with the [delegation table](../delegation/delegation.toml). The `[defaults]` section sets `speed = "standard"` for GPT roles. Only `helper-fast` sets `speed = "fast"`. Select `fast` or `ultrafast` on a role, in its preset entry or with `--speed` for one run. Workflow passes the selected tier to Codex as `--service-tier fast` or `--service-tier ultrafast`.

| Writer | Isolated read-only review |
| --- | --- |
| GPT in Codex or `implement-add` | Gemini through `review-add` |
| Gemini through `implement-writing` | `review-gpt` or `review-mistral` |

## Verify the installation

Run `python3 ci/compat plugins/codex`. Expect `observed_with_harness`. Codex lists the registration. The harness retrieves a brief over MCP, checks allowed and refused paths, sends duplicate edit events and checks the saved-plan diagnostic. A logged-in GPT turn with `codex exec --ephemeral --sandbox read-only --model gpt-6-luna 'Use no tools. Reply only READY'` should return `READY`.

The prompt exercises the provider. To diagnose a [binding refusal](../plugins/codex/README.md), run `critx-runners check RECORD` on the saved plan. `CRITX_HOOKS=off` skips automatic checks.
