# Antigravity CLI

With Workflow 0.2.0, `SessionStart` uses `injectSteps` for the snapshot digest and the `critx_repo_graph` brief handle. The dispatcher checks the [writer’s assignment](../README.md#work-in-an-assigned-tree) before a mutation. After `write_file` or `edit_file`, the hook submits the changed key for incremental checks. A saved-plan refusal leaves the edit on disk.

Use `agy` 1.5.0 or later below 2.0.0, Python 3.11+ and `critx-runners` 0.2.0 on absolute PATH entries. The [compatibility check](integration-testing.md) also needs `qualification/requirements.txt`.

## Install the hook and connect MCP

1. From the repository root, run `agy plugin validate ./plugins/agy --strict`. Install with `agy plugin install ./plugins/agy` on POSIX or `python plugins/agy/install.py` on Windows. Expect `critx-plan-check` in `agy plugin list`.
2. In a dedicated design home, register the [assurance-driven design (ADD) catalog](../mcp/add/agy.json). Supply absolute executable paths and separate workspace and frozen examination directories.

   ```sh
   agy mcp add --type stdio regen -- /absolute/bin/regen mcp
   agy mcp add --type stdio critx-workflow -- /absolute/foundation-0.4.0/bin/critx-workflow-mcp --root /absolute/workspace
   agy mcp add --type stdio critx-cert -- /absolute/foundation-0.4.0/bin/critx-cert-mcp --root /absolute/examination
   agy mcp list
   ```

3. For lossless context management (LCM), [initialize a private Workflow session](../mcp/README.md#initialize-one-private-session) on Linux or macOS. In a separate writer home, register [critx-lcm](../mcp/agy.json) with `agy mcp add --type stdio critx-lcm -- /absolute/bin/critx-workflow-mcp --root "$workspace" --memory "${session[@]}"`. Check the registration with `agy mcp list`. Only messages sent to MCP enter that archive.

## Choose a reviewer

Use `--host agy` with the [delegation table](../delegation/delegation.toml). The author’s model family determines the review route.

| Author | Isolated read-only review |
| --- | --- |
| Gemini in Antigravity or `implement-writing` | `review-gpt` or `review-mistral` |
| Codex through `implement-add` | `review-add` on Gemini |

## Verify the installation

Run `python3 ci/compat plugins/agy`. Expect `observed_with_harness` for the startup, write prevention and affected checks that the harness invokes after installation. Inspection uses the [wrong-binding fixture](../plugins/agy/fixtures/wrong-binding/plan.json). With a Gemini login, run `agy --no-server --model gemini-4-neon-high -p 'Use no tools. Reply only READY'` and expect `READY`.

A prompt reply leaves interactive hook delivery untested. If the [plan hook](../plugins/agy/README.md) is silent, check `CRITX_HOOKS` and run `critx-runners check RECORD` on the saved file. Keep reviewer homes free of writer archives.
