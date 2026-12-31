# Antigravity plan checks

The Antigravity plugin checks the binding of a saved `critx.plan/1` file after `write_file` or `edit_file`. It reports the first problem and leaves the edit on disk.

With Workflow 0.2.0 for Foundation 0.4.0, `SessionStart` returns the current digest and retrieval handle in `injectSteps`. Use `critx_repo_graph` with `action=brief` to read the record. For an assigned writer the dispatcher checks the complete destination before the call and refuses an unmediated command. Each successful file edit sends the changed key to Workflow, including edits outside JSON plans. [Writer bindings and pending checks](../../README.md#work-in-an-assigned-tree) apply independently of plan diagnostics.

For example, on [fixtures/wrong-binding/plan.json](fixtures/wrong-binding/plan.json), the hook leaves the modified file in place and writes a `Plan check: could not be examined:` diagnostic in the `PostToolUse` `overwriteResult` field. The refusal inside that payload names both the plan pointer and the mismatched workspace file:

```json
{"code":"binding_mismatch","key":"repo/src/lib.rs","pointer":"/scope/subjects/0","where":"repo/src/lib.rs","next":"Restore the bound bytes or correct the reference."}
```

To resume work from another client, [connect Antigravity to a private Workflow session over MCP](../../mcp/README.md#connect-one-client). The plan hook does not capture messages.

## Assurance-driven design

Use the [Antigravity catalog](../../mcp/add/agy.json) in an ordinary design session. After a binding refusal, trace the changed file with `critx_repo_graph` and check its ReGen output before revising the claim with `critx_workflow_gsn`. Follow the [offline examination steps](../../mcp/README.md#examine-the-originals-offline) on the revised originals.

Select `--host agy` for the [calling session](../../delegation/README.md#assurance-driven-design). For work by Codex through `implement-add`, use Gemini's `review-add`. For a draft Gemini wrote in Antigravity or through `implement-writing`, use `review-gpt` or `review-mistral`. Give the reviewer a separate, read-only brief with no access to the writer's session or archive. Installing this hook grants no reviewer isolation.

## Quickstart

Put Python 3.11 or newer (`python3` on POSIX, `python` on Windows) and `critx-runners` 0.2.0 (`critx-runners.exe` on Windows) on absolute `PATH` entries. The hook skips empty, `.`, and relative `PATH` entries and never searches the current working directory implicitly.

On POSIX, validate and install the plugin from the repository root.

```sh
agy plugin validate ./plugins/agy --strict
agy plugin install ./plugins/agy
```

On Windows, run `python plugins/agy/install.py` with `agy` on PATH. The installer registers the hook with the `python` launcher.

## Local verification and platform scope

Run `python3 ci/compat plugins/agy` to validate and install the plugin in a disposable profile. The harness invokes the installed hook directly against [fixtures/wrong-binding/plan.json](fixtures/wrong-binding/plan.json). Expect `observed_with_harness`. The check leaves interactive refusal display unobserved.

On Windows, run `python ci/compat plugins/agy`. The [qualification harness](../../docs/integration-testing.md) also checks for `python3` if it cannot find a suitable `python`.

## Hook behavior and boundaries

For a post-tool event, setting `CRITX_HOOKS=off` (case-sensitive) writes `{}` on stdout immediately without reading `stdin`, inspecting the target file, or invoking `critx-runners`.

An event is eligible for the saved-plan check when a successful `write_file` or `edit_file` call (up to 1 MiB of `PostToolUse` JSON on `stdin`) names a readable `.json` file of at most 16 MiB that parses as a UTF-8 JSON object declaring `"format": "critx.plan/1"`. Ineligible or skipped edits write `{}` on stdout without invoking `critx-runners`.

For each eligible edit, the hook runs `critx-runners check RECORD` with a 10-second runner deadline (plus up to 1 second of cleanup inside the 15-second hook timeout in `hooks.json`). It caps captured `stdout` and `stderr` at 64 KiB each and limits each `overwriteResult` diagnostic to 4,000 characters:

- Exit `0` writes `{}` on stdout.
- Exit `1` reports `Plan check: does not hold`. Other nonzero exits, a missing runner, timeout, I/O failure or excess output report `Plan check: could not be examined`.

The hook returns `0` after writing the JSON response, including a refusal. If it cannot write the response, it returns `1`. The first finding includes the available code, logical key and pointer, plus a count of omitted findings. For full details run `critx-runners check RECORD` locally. The hook does not copy arbitrary process output into the session.
