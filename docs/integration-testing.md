# Integration testing

The compatibility harness runs plugin checks in disposable profiles and records the host and product versions it observes. Select the Foundation 0.4.0 builds of Workflow 0.2.0, ReGen 2.2.0 and CERT 0.3.0. Set `CRITX_QUALIFICATION_WORKFLOW` to the absolute CLI path beside its MCP executable. Local [Argent output](../themes/argent/README.md) is outside qualification.

1. Use Python 3.11+ with `qualification/requirements.txt` and an installed host. To check OMP, install the [locked extension dependencies](../plugins/omp/README.md) and run `python3 ci/compat plugins/omp` on POSIX or `python ci/compat plugins/omp` in PowerShell.

2. Each run starts with empty `HOME`, `XDG`, app, and host-specific state in a fresh directory under `COMPAT_WORK` (default `.scratch/`), stops its child processes, and removes that profile afterward. Pi and OMP use a local non-listening fixture endpoint so no model turn is sent. A missing required product or wrong response fails the check, whereas `not_run` means the case could not run (the harness exits `0` without installing missing tools or implying whether the integration works).

   Use `--receipts DIR` to choose where observations are written (default `$COMPAT_WORK/receipts`), and copy only deliberate release-relevant observations into `qualification/receipts`; tests, missing dependencies, and simulated absences stay in scratch. Never commit raw paths, credentials, or transcripts in a receipt.

3. To validate a unit against a Workflow release's case catalog, set `CRITX_CASE_CATALOG` to that release's `crates/critx-runners/catalog/cases` directory. Run `python3 ci/compat UNIT --validate` on POSIX or `python ci/compat UNIT --validate` in PowerShell to check the native manifest and required runner mappings without starting a host. In `compat.json`, `cases` lists catalog IDs while `required` and `optional` declare consumed product interfaces; the harness selects host operations and commands from its adapters.

   Shared `mcp/` and `delegation/` changes select all seven units. To select units changed since a commit, run `python3 ci/affected --catalog DIR --base COMMIT --run` on POSIX or `python ci/affected --catalog DIR --base COMMIT --run` in PowerShell. Use `--host ID` to select cases for that host, or `--product NAME` to select units that declare that product. With `--base`, either option adds to the selection; omit `--base` to select by host or product alone. Required cases are read from the catalog even when the declaration omits them, and without a catalog selection the compatibility table labels the result `local observation only`.

4. Run `python3 ci/render-compat --regen /absolute/path/to/regen` on POSIX or `python ci/render-compat --regen 'C:\path\to\regen.exe'` in PowerShell. ReGen renders [compatibility](../COMPATIBILITY.md) from the host ranges and committed receipts, and [maintainers](../MAINTAINERS.md) from the same units' declarations; observing a host version does not extend its declared range.

## Check each operation

Each catalog case selects a fixed native entry point. The adapters record `startup`, `affected_checks` and `inspection` separately. The five editor integrations also record `write_prevention`. The live driver reads the fresh receipts for the run and rejects missing, duplicate, stale and `not_run` results even if a command exited zero. Match the operation, actor, `performed_by`, platform target and all three [digests](../qualification/README.md) before crediting a host.

The fixtures compare a startup digest with a changed workspace, refuse an out-of-scope edit without changing the original and deliver a valid edit notification twice. Workflow must retain one pending incremental request for the changed key. Herdr reads status without dispatch. The Vibe caller previews checks over MCP. The reviewer has no verification tools. A pending request, a preview and a completed run are separate observations.

## Isolate host processes

`ci/compat` checks the resolved home, profile, application data, temporary, XDG and host-specific directories inside the disposable root. On Windows x86_64 and arm64 it also checks the drive and home path pair, uses `COMSPEC` and starts each process group suspended. The harness assigns the process to a kill-on-close Job Object before resuming it. Cleanup terminates the job and closes its handle and pipes. If job termination fails, the harness attempts `taskkill /T /F`. POSIX runs use a fresh process group.

The harness redirects environment-based paths. A host that reads unrelated machine state or system account services still runs with the operator’s permissions. Mocked Windows tests cover assignment, teardown and fallback. Native host credit requires a receipt from the corresponding platform.

For `plugins/codex`, the checker stages `hooks.json` and its Python command in `CODEX_HOME`. Codex lists the registration through `hooks/list`. The harness supplies a synthetic `apply_patch` event and checks for `binding_mismatch` at `/scope/subjects/0`. Expect `observed_with_harness`. The event does not exercise interactive trust or refusal display.

## Check model turns

1. Set `CRITX_CASE_CATALOG` to a runner case directory containing the seven mappings, including `codex-plan-binding` and `pi-command`. Run `python3 qualification/live_harnesses.py` to check all units without model calls. Supply `--catalog DIR` to select another catalog. A failed, missing or skipped case prevents success for that unit.
2. Run `python3 qualification/live_harnesses.py --live-models` to send one short prompt per model host after its compatibility check. Use `--host claude-code` or another unit name to narrow the run. The command accepts only an exact per-turn reply and returns 1 for an incomplete run. Check authentication, model availability and the selected version on failure.
3. Inspect the compatibility receipts under `.scratch/live/receipts/`. The launcher removes temporary profiles and prints no raw model replies. A successful turn checks the selected route. Hook delivery, archive integrity and independent review require their own observations.

| Host | Live selection and access |
| --- | --- |
| Antigravity | `gemini-4-neon-high` with the desktop account and an embedded language server. |
| Codex | `gpt-6-luna` in an ephemeral, read-only session. |
| Vibe | `mistral-5-0-flash` with the desktop login or `MISTRAL_API_KEY`. |
| Claude Code | `gpt-6-luna` with `--no-session-persistence` through [claude-code-proxy](claude.md). |
| Pi and OMP | `openai-codex/gpt-6-luna` with `-p --no-session`. |
| Herdr | The workspace pane check runs without a provider. |

The four GPT clients use disposable copies of current Codex access from `$CODEX_HOME/auth.json` or `~/.codex/auth.json`. The harness omits the refresh credential. It forwards the desktop session bus to Antigravity and Vibe where available. Run this command only on the intended account. No provider credentials belong in the repository or a receipt.

The Claude launcher runs `claude-code-proxy serve --port PORT --no-monitor` on a free loopback port. It sets `ANTHROPIC_BASE_URL=http://127.0.0.1:PORT`, `ANTHROPIC_AUTH_TOKEN=critx-proxy` and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` for the child. The process scope closes the proxy on success, failure or interruption. The [standalone launcher](../plugins/claude-code/README.md#use-a-gpt-model) uses the proxy’s own Codex login.

## Interpret harness output

`ci/compat` reports the result and receipt name on stdout. Without a catalog, it warns on stderr and records a local observation. Host output is limited to 4 MiB per stream. An incomplete response fails the case; receipts omit raw output, command arguments and exception text. Check the named operation in a disposable profile to investigate a failure.

`ci/affected` writes one JSON selection per line. With `--run`, host summaries go to stderr. Both commands return `1` for a failed check or output error and `2` for invalid arguments. Exit `0` can include `not_run`; inspect each result before using it as evidence.

## CI evidence

CI checks the guidelines lock, delegation table, host declarations and generated tables. Each selected job uploads the `ci/affected` selection log and any new receipts in `qualification-TARGET`, plus the offline CERT examination in `cert-case-TARGET`. A successful job can contain `not_run` results. A failed operation or invalid catalog mapping fails the job.

Compare the [platform matrix](harness-matrix.md) with the [individual receipts](../COMPATIBILITY.md). For release qualification, match `unit_sha256`, `harness_sha256` and `catalog_sha256` to the release inputs and check which actor performed the operation. Historical receipts without all three bindings cannot qualify a release.

## Assurance-driven design and lossless context

On Linux or macOS with Python 3.11+, set `CRITX_QUALIFICATION_WORKFLOW` to the absolute path of `critx-workflow` 0.2.0 with Pi delegation, GSN and `lcm`, beside `critx-workflow-mcp` with `mcp,lcm`. Put `regen` with MCP support, `critx-cert-mcp`, `agy`, `claude`, `omp`, `codex`, `vibe` and `pi` on `PATH`. Run the following checks from the repository root.

```sh
python3 delegation/check.py "$CRITX_QUALIFICATION_WORKFLOW"
python3 -m unittest discover -v -s qualification -p test_add.py
python3 -I -B -m unittest discover -v -s mcp/tests
```

The [route check](../delegation/README.md#check-the-shipped-table) requires exactly six hosts with two presets each and compares all 15 effective roles. Without Workflow, qualification checks the three commands and separate roots in all six [design catalogs](../mcp/README.md#assurance-driven-design), the configured writer and reviewer, and rejection of extra hosts and presets. It substitutes a Gemini writer, a GPT reviewer, shared context and review write access separately in all twelve role listings. Each substitution must fail.

With `CRITX_QUALIFICATION_WORKFLOW` set or `critx-workflow` on an absolute `PATH` entry, qualification repeats the substitutions on Workflow's listings. It also passes a temporary table to `delegate --config`. Workflow must list a GPT reviewer for the added `codex/fast` preset, and the checker must reject the table.

On POSIX with `CRITX_QUALIFICATION_WORKFLOW` set, disposable profiles exercise Codex lookup, Antigravity and Vibe registration, Pi server connections and OMP tool discovery. The protected OMP critic must not discover the ordinary profile's tools. The static Claude Code check validates the entire `--strict-mcp-config` document against the shipped three-server schema. The native check uses `claude mcp add-json` and `claude mcp get`. Neither observes strict configuration loading in a live session.

The design handoff checks `critx.add-bundle/2`, `critx.repo-graph/2`, `critx.repo-graph-overlay/1` and `critx.repo-brief/1`. It compares the `critx_workflow_verify` preview snapshot with the brief and checks the CERT reader capabilities on a separate root.

A separate stdio test converts a retry limit twice, challenges the resulting claim and checks that CERT still reports the challenge after a successful inventory audit. A same-size edit must then fail the affected binding. These checks send no model prompts and cannot establish the independence of a live review.

## Lossless context management

The [private templates](../mcp/README.md#connect-one-client) keep the original archive binding across clients. The handoff test starts Workflow with each template's arguments and compares the reopened messages byte for byte. Its original targets include Codex CLI 0.177.4 for named profile lookup, Antigravity CLI 1.5.30 for registration and OMP 19.6.0 for tool discovery. For Pi 1.12.0, the test registers the server with `pi mcp add` and checks the template with `pi mcp list` in a disposable agent directory. Claude Code 2.1.346 and Vibe use configuration checks for this archive path. The test does not drive an interactive handoff.

## Focused checks

These unit and smoke suites exercise the integrations directly; this repository does not maintain a requirements trace.

- `python3 -m unittest discover -s qualification` (PowerShell: `python -m unittest discover -s qualification`): range comparison, wrong-case substitution, profile isolation, failure receipt redaction and mocked live orchestration.
- `python3 -I -B -m unittest discover -s plugins/agy/tests` (PowerShell: `python -I -B -m unittest discover -s plugins/agy/tests`): Antigravity `PostToolUse` hook with a binding-refusal stub, `CRITX_HOOKS=off`, `PATH` filtering, and strict JSON output checks.
- `python3 -I -B -m unittest discover -s plugins/codex/tests` exercises patch paths, crossing moves, shell refusal, incorrect worktrees, disabled hooks, runner bounds and advisory output.
- `node --test plugins/claude-code/tests/hook.test.cjs` checks the registered PostToolUse command and PreCompact exclusions. Set `CRITX_QUALIFICATION_WORKFLOW` to exercise capture, verification and reopening on a native archive.
- `node --test plugins/pi/tests/*.test.mjs` uses Node.js with native TypeScript support and Pi on `PATH`. Set `CRITX_QUALIFICATION_WORKFLOW` to exercise the registered hooks with a saved test session and a real resident. The tests supply synthetic tool results and compaction events. `python3 ci/compat plugins/pi` compares the RPC startup notice and brief command with the fixture snapshot in an ephemeral profile.
- `bun --no-install test ./plugins/omp/extensions/critx` uses the unit's locked Bun dependencies. For the `/critx` RPC and native memory cases on Linux and macOS, put `omp` on `PATH` and set `CRITX_QUALIFICATION_WORKFLOW` to the absolute path of the Workflow executable. The tests create disposable profiles and archives.
