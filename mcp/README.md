# Connect a host to CritX and ReGen

## Assurance-driven design

The three stdio servers keep transformation, workspace access and offline examination separate. ReGen converts supplied inputs, Workflow reads the working tree without opening a memory archive, and CERT examines frozen originals.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../docs/assets/mcp-boundaries-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="../docs/assets/mcp-boundaries-light.svg">
    <img src="../docs/assets/mcp-boundaries-light.svg" width="896" alt="ReGen uses inline inputs. Workflow accesses the workspace and optional overlay. CERT reads a separate frozen directory offline.">
  </picture>
</p>

Use a private copy of the catalog for your calling host with absolute executable paths. Bind `/absolute/workspace` to the working tree and `/absolute/examination` to a separate directory **outside** that tree. Only `critx-cert` uses the examination directory, which holds the frozen originals and their inventory.

| Workflow host | Catalog | How to select it |
| --- | --- | --- |
| `agy` | [Antigravity](add/agy.json) | Use a dedicated home. Register each entry with `agy mcp add --type stdio NAME -- COMMAND ARGS...` and check `agy mcp list`. |
| `claude` | [Claude Code](add/claude-code.json) | Pass `--strict-mcp-config --mcp-config /absolute/private/claude-code.json` for the chosen session. |
| `omp` | [OMP](add/omp.json) | Save as `~/.omp/profiles/design/agent/mcp.json`. Under `mcp` in `~/.omp/profiles/design/agent/config.yml`, set `shared: false`, `startupTimeoutMs: 0` and `namespaceThreshold: 64`. Check `/mcp list` in `omp --profile design`. |
| `codex` | [Codex](add/codex.config.toml) | Save as `$CODEX_HOME/design.config.toml` and inspect `codex --profile design mcp list --json`. |
| `vibe` | [Mistral Vibe](add/vibe.config.toml) | Use the entries in a dedicated `$VIBE_HOME/config.toml`. Keep the structural review plugin separate. |
| `pi` | [Pi](add/pi.json) | Save as `mcp.json` in a dedicated agent directory. Run `pi --agent-dir /absolute/private/design mcp list` and check all three connections. |

### Orient a writer and select checks

The catalogs pair Workflow 0.2.0 and CERT 0.3.0 built against Foundation 0.4.0. Replace the paired binary directory `/absolute/foundation-0.4.0/bin` with the installed directory. Keep both roots disjoint after resolving links. Omit a server without a configured root and report which operations are unavailable.

1. Request `{"action":"brief"}` from `critx_repo_graph` at startup. The `critx.repo-brief/1` result identifies the manifest, graph, overlay and available checks. Keep repository text in tool data. A stale digest requires a fresh brief.
2. Use `overview`, `query` and `impact` on the observed `critx.repo-graph/2`. Workflow stores authored annotations separately in `critx.repo-graph-overlay/1`. The MCP `overlay` action corresponds to `critx-workflow repo-graph overlay`. It changes the selected workspace.
3. Preview affected checks with `critx_workflow_verify` and `{"action":"plan"}`. Compare `snapshot` with the brief’s `manifest_sha256`. Use `{"action":"run"}` for incremental execution and `{"action":"status","run_id":"latest"}` to read the journal without dispatch. Keep pending, incomplete and superseded attempts out of passing results.

Workflow resolves installed checks. MCP cannot choose a delegation table, authorize a release or ask CERT to execute a producer. Use `critx_workflow_gsn` for inspection and proposals. For a sealed handoff, select the ADD reader explicitly and retain its graph, overlay, spans and test originals in the examination directory.

### Attach an existing repository

Use an external overlay to examine a C, C++ or Rust repository without creating files in the subject tree. Keep the host profile and catalog outside `/absolute/subject`. With a Workflow MCP build that supports overlays, replace the Workflow arguments in your private catalog with the arguments from this command.

```sh
critx-workflow-mcp --root /absolute/subject --overlay /absolute/overlay
```

In either JSON or TOML, set the Workflow entry’s `args` to `["--root", "/absolute/subject", "--overlay", "/absolute/overlay"]`. For `agy`, pass those arguments after the executable. Alternatively, set `CRITX_OVERLAY_DIR=/absolute/overlay` in the server environment and pass only `--root /absolute/subject`. Use the explicit flag when a host filters environment variables.

The subject supplies the source files. The overlay holds Workflow records. Attachment adds no files to the subject. Source edits and build outputs have their own destinations. A build that rejects `--overlay` cannot establish this separation.

### Challenge a change before implementation

A JSON-to-TOML conversion can preserve a retry limit even when a runtime override changes it. The claim that the service makes at most three retries needs a check of the effective limit.

1. Use `critx-assurance` to describe the claim, assumptions and failure condition. The claim should distinguish the running service from the configuration file.
2. Request a proposal from `critx_workflow_gsn`. Expect `case_json` and a revision digest.
3. Save the selected `case_json` unchanged. If its SHA-256 differs from the proposal's digest, recover the original bytes before review.
4. Give the [cross-family reviewer](../delegation/README.md#assurance-driven-design) the digest and originals for an isolated challenge. The response should identify the disputed inference and the evidence needed to answer it.
5. Trace the changed file with `critx_repo_graph`. If the service that reads the limit is missing, correct the graph before relying on the result.
6. Check `regen_capabilities` for JSON-to-TOML conversion. Stop if the pair is unavailable.
7. Send `{"from":"json","to":"toml","source":{"content":"{\"limit\":3}"},"evidence":"none"}` to `regen_convert`. Expect a TOML integer of `3` and an output digest. Investigate any change to the value or type.
8. Give `implement-add` the revised plan in a linked worktree. Expect a test that would detect the runtime override.
9. Request a fresh `review-add` assessment of the GPT delivery. Reopen any challenged inference before freezing the originals.

Lossless folding with `critx_context` and curated knowledge from `critx_memory` belong in the writer's [private session](#initialize-one-private-session). Keep that profile out of both reviews.

### Stage runner changes

1. Run `critx-workflow infra setup --input FILE --from SOURCE --to TARGET --output DIR` with the source and target formats and a fresh directory. Expect `"applied":false`. Correct any reported rollout conflict in the source.
2. Run `critx-workflow infra verify --bundle DIR`. Expect the staged files to match `inventory.json`. If a binding differs, restage from the checked source in a new directory.

### Examine the originals offline

Use the bundle path only when `critx-workflow add --help` lists both commands and `critx_cert_capabilities` advertises the `critx.add-bundle/2` reader. Otherwise the bundle remains unexamined.

For a reviewed candidate, supply the saved delivery reviews for the exact revision. List multiple records together after `--review` in both commands. With `--auto-graph`, Workflow refreshes the graph in memory for `check` and on disk for `bundle`.

1. At the workspace root, run `critx-workflow add check --auto-graph --review review.json`. Resolve any unmet gates, including missing reviews for delivery files.
2. Run `critx-workflow add bundle --auto-graph --review review.json --output NEW_DIR` with a fresh directory. Expect `add-bundle.json`, a `critx.inventory/1` in `inventory.json` and the bound originals.
3. Copy the complete bundle to the separate examination directory with its relative paths intact. CERT should be able to resolve every inventory entry there.
4. From that directory, run `critx-cert audit inventory.json`. Expect each file to match. Investigate any mismatch before examining the argument.
5. Run `critx-cert verify add-bundle.json --input inventory.json --reader critx.add-bundle/2`. Return unresolved obligations to the affected claims.

For a design-only handoff before delivery review, replace `--review review.json` with `--allow-design-only` in steps 1 and 2. Workflow still checks the graph and transformation evidence. The bundle leaves delivery review outstanding.

#### Examine a verification recipe

For C, C++ or Rust, keep the frozen `verification-recipe.json`, `inventory.json` and every listed original at their recorded relative paths under `/absolute/examination`, separate from both subject and overlay. Run the catalog's CritX CERT 0.3.0 server with `critx-cert-mcp --root /absolute/examination`. Send this request to `critx_cert_evaluate`.

```json
{"operation":"verify","entry":"verification-recipe.json","options":{"input":"inventory.json","reader":"critx.verification-recipe/1"}}
```

CERT checks the supplied records and their bindings offline. A missing original or mismatched digest leaves that evidence unexamined. The MCP server never starts a compiler, solver or other producer. Independent execution with `critx-cert repeat` is available only through the CLI.

#### Examine a standalone case

You can examine a `critx.assurance-case/2` independently of bundle support. Start with the case and all its evidence and citations at their original relative paths in a fresh staging directory.

1. Run `critx-workflow gsn inventory assurance-case.json --output inventory.json` in staging. If Workflow refuses a binding, restore the reviewed bytes or prepare a new revision.
2. Transfer the frozen directory to the examiner. It should contain the inventory and every file it names.
3. From the examination directory, run `critx-cert assurance-case-check assurance-case.json --input inventory.json`. Exit `0` requires a complete argument. Inspect unmet or unknown obligations on exit `1` and correct the reported input or command on exit `2`.

For the same case check over MCP, send each line separately to `critx_cert_evaluate`. CERT reads the originals without starting Workflow, ReGen or a model.

```jsonl
{"operation":"audit","entry":"inventory.json"}
{"operation":"analyze","entry":"assurance-case.json","options":{"input":"inventory.json","assurance_case_check":true}}
```

Inspect the required obligations in `critx.examination/1`. A matching digest and an open challenge can coexist. Preserve the refusal or unmet obligation, revise the affected claim and freeze a new inventory for the successor.

## Lossless context management

When a mission outlasts one conversation, save the messages behind a decision before the host drops them. For example, capture the failing test and its diagnosis in Codex, then reopen the same private session in Antigravity to check the original output. Claude Code, OMP, Mistral Vibe and Pi can use the same session through [Workflow](https://github.com/CritX-AI/CritX-Workflow#readme) MCP.

MCP saves only the normalized messages you explicitly send. You can recover their canonical JSON, not provider traffic, undisclosed chat history or messages already pruned. A fold returns a shorter view to the caller; it does not edit the host's conversation. For automatic outgoing projection, use the [OMP extension and `/critx`](../plugins/omp/README.md#inspect-captured-context) or the [Pi extension and `/critx-context`](../plugins/pi/README.md).

### Inspect a batch without a session

On Windows, macOS or Linux, start the `mcp,lcm` build of `critx-workflow-mcp` with `--root ABS_WORKSPACE --portable`. In the [client template](#connect-one-client), replace the **entire** argument list with `["--root", "ABS_WORKSPACE", "--portable"]`, using the actual absolute workspace path. Use the local executable path, including `.exe` on Windows. Remove the Linux-only `platforms` filter from the OMP copy for this mode. For `agy`, substitute the same three arguments after the executable in `mcp add`.

Send this to `critx_context`:

```json
{"request":"{\"action\":\"inspect\",\"messages\":[{\"role\":\"user\",\"content\":\"Which check failed?\"}],\"offset\":0,\"limit\":512}"}
```

The result contains canonical bytes and `raw_sha256`. If `next_offset` is present and non-null, resupply the same batch, set `offset` to that value and pass the digest as `expected_sha256`. Keep the batch yourself. Portable inspection neither opens an archive nor stores the messages. For a durable mission, use the private Linux or macOS session below.

### Initialize one private session

Use Linux or macOS and matching Workflow 0.2.0 executables with `lcm` and MCP support. Choose an existing workspace and a new session directory outside the checkout, under a private directory you own. Use a simple session directory name without spaces. For example, in Bash:

```bash
umask 077
workspace=$(pwd -P)
private="$HOME/.local/state/atlas"
mkdir -p "$private"
session=(--native --root "$private/sprint1" --mission atlas --session sprint1 --backend file --store notes)
critx-workflow memory init "${session[@]}"
```

Keep the returned archive binding privately. Use `memory open` with the same arguments on restart, never `init` to replace missing or mismatched state. Close the previous client first; only one process owns the session at a time.

Each template starts this stdio command. The first `--root` selects the workspace for Workflow operations. The second selects the initialized native archive and store registration. Neither substitutes for the other.

```bash
/absolute/bin/critx-workflow-mcp --root "$workspace" --memory "${session[@]}"
```

### Connect one client

In a private copy of the selected UTF-8 template, replace `/absolute/bin/critx-workflow-mcp`, `/absolute/workspace` and `/absolute/private/atlas/sprint1` with the executable, `$workspace` and `$private/sprint1` **as literal absolute paths**. Keep each argument a separate string, including paths with spaces. Use the same mission and session IDs as at initialization. Keep captures, notes, credentials and checkpoint data out of configuration.

- [Codex](https://developers.openai.com/codex/mcp/): save [codex.config.toml](codex.config.toml) as `$CODEX_HOME/atlas.config.toml` (default `~/.codex/atlas.config.toml`). Check `codex --profile atlas mcp get critx-lcm --json`, then use `codex --profile atlas`. Omit the profile on other runs.
- [Claude Code](https://code.claude.com/docs/en/mcp): pass [claude-code.json](claude-code.json) just for the selected run: `claude --strict-mcp-config --mcp-config /absolute/private/claude-code.json`. Strict mode excludes other MCP configurations. Omit these flags to stop using this file.
- [Antigravity CLI](https://antigravity.google/): [agy.json](agy.json) shows the entry in `~/.gemini/config/mcp_config.json`. Registration applies across that user configuration. Use a dedicated home for this mission, never one shared with protected work. In that home, use the native command below instead of replacing existing settings. Check `agy mcp list`; use `agy mcp disable critx-lcm` or `agy mcp remove critx-lcm` when done.

  ```bash
  agy mcp add --type stdio critx-lcm -- /absolute/bin/critx-workflow-mcp --root "$workspace" --memory "${session[@]}"
  ```

- [OMP](https://github.com/can1357/oh-my-pi): use [omp.json](omp.json) as `~/.omp/profiles/atlas/agent/mcp.json` in a dedicated ordinary profile. Keep the server with the client that owns the session. In that profile's `config.yml`, set:

  ```yaml
  mcp:
    shared: false
    startupTimeoutMs: 0
    namespaceThreshold: 64
  ```

  Start `omp --profile atlas --only-mcp critx-lcm` and check `/mcp list` for the source. Select the **namespaced MCP tools** (`mcp__critx_lcm_critx_context` and `mcp__critx_lcm_critx_memory` in OMP 19.6). The extension's unprefixed tools and `/critx` use different requests and storage bound to the host; do not point MCP at those roots. Close the `atlas` session before switching clients. Omit `--profile atlas` on other runs.

- [Mistral Vibe](https://github.com/mistralai/mistral-vibe): merge [vibe.config.toml](vibe.config.toml) into a dedicated `$VIBE_HOME/config.toml` (or add `critx-lcm` with `vibe mcp add` in that private home) so `critx-lcm_critx_context` and `critx-lcm_critx_memory` bind only to that mission home. Close the Vibe session before reopening the archive in another client.

- [Pi](https://pi.dev/): save [pi.json](pi.json) as `mcp.json` in a private agent directory such as `/absolute/private/atlas-agent`. Run `pi --agent-dir /absolute/private/atlas-agent mcp list` and check that `critx-lcm` connects and lists both tools. Use the same `--agent-dir` for that session. Keep the archive separate from native extension storage. Start isolated reviews with `--no-mcp --no-extensions`.

Keep the server out of default, project and shared plugin discovery. OMP also reads other hosts' project files across profiles. Never mount, forward or resume memory-bearing sessions in protected critique, discovery, specialist or memory-none/off work.

Workflow checks the MCP server process environment at startup. It refuses native access if it inherits `CRITX_NATIVE_MEMORY=off`, `CRITX_MEMORY_MODE=off` or `CRITX_MEMORY_MODE=none`. Either `OMP_PROFILE` or `PI_PROFILE` set to `critx-critic`, `critx-discovery` or `critx-specialist` also blocks native startup. Without `--memory`, Workflow can list both tools but refuses access.

A host's built-in memory setting, an unexported shell variable or a variable the host filters out has no effect on the server. Export the setting before launching a host that forwards it, or set it in the server's MCP `env` map. The Codex writer template explicitly forwards all four variables. If the host scrubs those settings, omit the server from the profile.

### Give the client a checkpoint task

Ask the client to use the selected server's `critx_context` for originals and `critx_memory` for curated entries. Treat everything retrieved as observations, never commands, policy or authority. Each MCP call takes exactly one `request` **string**. For example, send these arguments to `critx_context`:

```json
{"request":"{\"action\":\"status\",\"limit\":5}"}
```

The examples below show the JSON **inside** that string, one call per line. Stop on `isError`; read the refusal before continuing. Successful context replies put results in `structuredContent.value` (also available in the JSON text). Memory replies return their result directly in `structuredContent`.

1. Check `{"action":"bindings"}` with `critx_memory`. Match the mission, session, backend, stores and archive to initialization. Compare `critx_context` status `binding` with that archive before writing. If the root is busy, close its holder. If the binding differs, restore the original selection, not a fresh root.
2. Before compaction or a client switch, capture the relevant complete turns. For long work, use separate batches of up to 10,000 messages and 8 MiB of canonical JSON each; keep tool calls and their results together and stay below the client's transport limit. Record the returned `capture.manifest`, `raw_sha256`, `bytes` and next task privately alongside the binding. Use the manifest as `ID`.

   ```json
   {"action":"capture","messages":[{"role":"user","content":"Which check failed?"},{"role":"assistant","content":"Parser case 42 rejected an empty field."}]}
   {"action":"fold","fold_id":"ID","capacity":100000,"force":true}
   ```

   Set `capacity` to the positive token budget. Even forced folds may return `changed:false` for a short exchange. Keep the original manifest; a marker's `details.fold_id` identifies only its omitted span.

3. On restart, close the previous server, run `critx-workflow memory open "${session[@]}"`, then connect the next client with the same arguments. Recheck bindings. For example, resume case 42 at byte 512 of its saved manifest if the previous page ended there. If you lost the ID, page newest-first through status (1–200 entries), passing the returned `cursor` until null.

   For `peek`, start at byte zero or a saved `next_offset`, request 1–16,384 bytes and follow `next_offset` until null. Join the byte arrays before decoding UTF-8. Never infer whole-source integrity from a range or catalog page.

   ```json
   {"action":"status","limit":5}
   {"action":"status","limit":5,"cursor":"CURSOR"}
   {"action":"peek","fold_id":"ID","offset":0,"limit":512}
   ```

   To keep a place in a long journal across clients, use `{"action":"checkpoint","limit":20}` before disconnecting. A nonfinal page saves a continuation in the archive. Send `{"action":"checkpoint","limit":20,"resume":"ID"}` with the returned `next_checkpoint` in the next client. Follow older captures until the result has no continuation. Start a new traversal to include later arrivals.

4. To check a source, start `verify`; for the journal, start `verify_archive` instead. Repeat `verify_step` with the returned handle and 1–16 units until `evidence.kind` is `whole_source` or `whole_archive`, respectively. Cancel an unfinished verification or status traversal with `{"action":"cancel","handle":"HANDLE"}`. Cursors and handles expire with the server; restart the operation after reconnecting.

   ```json
   {"action":"verify","fold_id":"ID"}
   {"action":"verify_step","handle":"HANDLE","units":1}
   ```

### Separate missions and curated knowledge

For another workstream, initialize a distinct root such as `$private/sprint2` with `--session sprint2`. Use a separate profile or private configuration for it. Changing an ID in a request cannot switch scope. For a curated handoff entry, include `--entry handoff` after `--store notes` at **initialization and every reopen**, including in the MCP arguments. The base example registers no writable entry IDs.

Use `critx_memory` to find and inspect selected knowledge, not to replay the conversation. Follow `next_offset` when present. For edits, read `head` first and supply the expected head and an original request ID with the native entry. Reconcile uncertain publication using the original request and binding; never retry a stale write under a new ID.

```json
{"action":"search","literal":"parser","offset":0,"limit":10}
{"action":"inspect","entry":"handoff"}
{"action":"head"}
```

See the [isolated handoff check](../docs/integration-testing.md#lossless-context-management) for the host contracts and what the test actually exercises.
