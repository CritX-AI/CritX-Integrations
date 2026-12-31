# Herdr

Herdr opens Workflow views beside a shell and pins each pane to the workspace selected at installation. The context pane also needs an existing private archive. The CLI running inside a pane owns model access, MCP configuration and delegation.

Use Herdr 0.9.0 or later below 0.10.0, Workflow 0.2.0 and Python 3.11+. Put both executables on PATH and install the [checker dependency](integration-testing.md).

## Link the workspace and inspect a mission

1. Start Herdr and select a workspace. From the integration repository, run the installer with an absolute workspace and a new private destination.

   ```sh
   python3 plugins/herdr/install.py --root /absolute/workspace --destination /absolute/private/critx-panes
   herdr plugin list
   ```

2. Check for `critx.suite`. Run `herdr plugin pane open --plugin critx.suite --entrypoint status` and verify the workspace path. Use `--entrypoint brief` for the snapshot and affected status. Reopening the pane reads the status without scheduling a check. The `worktree.created` handler checks that the event resolves to the installed worktree. Use `--entrypoint mission` for the work dashboard. The processes pane requires Unix. Review and documentation panes depend on available workspace content and run profiles.
3. To include `context`, add `--context-root /absolute/private/atlas/sprint1 --mission atlas --context-session sprint1 --backend file --store notes` to the installation command, using the original [Workflow session](../mcp/README.md#initialize-one-private-session) values. Close the previous archive client before opening the pane. Expect capture references. A range or status page cannot establish whole-archive integrity.

## Connect a model host in a shell pane

1. For Codex, save the [assurance-driven design (ADD) catalog](../mcp/add/codex.config.toml) as `$CODEX_HOME/design.config.toml` with absolute ReGen, Workflow and CERT commands. Separate the working tree and frozen examination root. Check `codex --profile design mcp list --json`.
2. For manual lossless context management (LCM), use a separate writer profile with the [LCM catalog](../mcp/codex.config.toml) and the original session arguments. Check `codex --profile atlas mcp get critx-lcm --json`. Keep the archive out of review panes.

Use the actual caller, such as `--host codex`, with the [delegation table](../delegation/delegation.toml). Herdr has no worker role.

| Author | Isolated read-only review |
| --- | --- |
| GPT through `implement-add` | Gemini through `review-add` |
| Gemini | `review-gpt` or `review-mistral` |

## Verify the pane and caller

Run `python3 ci/compat plugins/herdr`. Expect host receipts for the status and brief panes. The harness invokes the installed event command directly. Native event delivery remains unobserved. For a live check in a signed-in shell, run `codex exec --ephemeral --model gpt-6-luna 'Use no tools. Reply only READY'`. The reply tests Codex in that shell. Herdr itself sends no model prompt.
