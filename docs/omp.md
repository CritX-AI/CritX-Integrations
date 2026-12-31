# Oh My Pi

OMP checks the active profile at `session_start` and `before_agent_start`. In a writer session use `/critx brief` or `/critx-check brief` for the snapshot and retrieval handle. Use `/critx-check affected` to preview the incremental selection without dispatch. The extension checks [assigned paths](../README.md#work-in-an-assigned-tree) before edits and reports changed keys on success.

OMP checks records on demand and gives writers access to Workflow context before and after compaction. The host extension also controls model caps, Codex account selection and protected profile boundaries.

Use OMP 18.12.2 or later below 20.0.0, Bun 1.4.4 and Python 3.11+ for [qualification](integration-testing.md). Plan checks use `critx-runners` 0.2.0. Native context requires Workflow 0.2.0 with LCM and redb on Linux or macOS.

## Install the extensions and connect MCP

1. From the repository root, install the locked dependencies and load both extension entries.

   ```sh
   (cd plugins/omp/extensions && bun install --frozen-lockfile --ignore-scripts)
   omp -e "$PWD/plugins/omp/extensions/critx-context.ts" -e "$PWD/plugins/omp/extensions/critx.ts"
   ```

2. Run `/critx-check PATH` for a plan. For a persisted writer session, set `memory.backend` to `off` and configure [critx.nativeMemory](../plugins/omp/SETTINGS.md#enable-workflow-context-for-a-new-session) in the active profile. Use `/critx context status`, `/critx context search QUERY` and `/critx context expand CHUNK`. Search needs resident support. `/critx-context` controls the model cap.
3. Save the [assurance-driven design (ADD) catalog](../mcp/add/omp.json) as `~/.omp/profiles/design/agent/mcp.json`. Set absolute commands for ReGen, Workflow and CERT. Give CERT a frozen examination directory outside the workspace. In that profile’s `config.yml`, set `shared: false`, `startupTimeoutMs: 0` and `namespaceThreshold: 64` under `mcp`. Check `/mcp list` in `omp --profile design`.
4. For manual lossless context management (LCM), [initialize a separate private session](../mcp/README.md#initialize-one-private-session). Install [omp.json](../mcp/omp.json) with its exact registration under the `atlas` profile using the same MCP settings. Check `/mcp list` in `omp --profile atlas --only-mcp critx-lcm`. Keep this archive separate from native storage.

## Verify the host and model

In the [delegation table](../delegation/delegation.toml), `[defaults]` sets `speed = "standard"` for GPT roles. Only `helper-fast` sets `speed = "fast"`. Select `fast` or `ultrafast` on a role, in its preset entry or with `--speed` for one run. When OMP runs the GPT worker, `fast` maps to `--service-tier priority` and `ultrafast` to `--service-tier ultrafast`.

Run `python3 ci/compat plugins/omp` and expect host receipts for startup, brief inspection and the affected preview. The harness checks write prevention directly. With GPT access, run `omp -p --no-session --model openai-codex/gpt-6-luna 'Use no tools. Reply only READY'` and expect `READY`.

## Protect the reviewer

Use `--host omp` with the [delegation table](../delegation/delegation.toml). The separate `critx-critic` profile requires its configured model and a confirmed memory-off backend. Keep writer MCP entries, prior sessions, native recall and inherited snippets out of critic, discovery and specialist profiles.

| Role | Worker |
| --- | --- |
| `implement-add` | GPT in Codex |
| `review-add` | Isolated read-only Gemini for GPT work |
| `review-gpt`, `review-mistral` | Isolated reviewers for Gemini work |
| `critic` | Protected OMP plan review |
