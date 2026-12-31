# Codex plan checks

Use the delegate observation or `critx_repo_graph` with `action=brief` in the workspace for the startup snapshot. The [Codex hooks](https://developers.openai.com/codex/hooks/) check every `apply_patch` destination before a scoped edit. A patch can name up to 256 distinct paths. A denied create, update, delete or move endpoint prevents the whole patch. The post-tool hook reports changed keys to Workflow 0.2.0 and adds an advisory `systemMessage` if a saved plan fails.

A [fenced writer](../../README.md#work-in-an-assigned-tree) cannot use the shared shell. In an ordinary Git session the shell hooks compare HEAD, staged objects, working files and untracked paths. They keep the baseline under the Codex home. Missing baselines or oversized observations leave affected checks unknown. The launcher owns private shell execution and reconciliation on interruption.

## Install in a Codex home

1. Put Python 3.11 or later and `critx-runners` 0.2.0 on absolute PATH entries. Use Codex 0.177.0 or later below 1.0.0.
2. Run these commands from the repository root for a new Codex home. For an existing home, merge the `PreToolUse` and `PostToolUse` arrays from [hooks.json](hooks.json) and retain other registrations.

   ```sh
   export CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"
   mkdir -p "$CODEX_HOME/hooks"
   cp -n plugins/codex/hooks.json "$CODEX_HOME/"
   cp -n plugins/codex/hooks/check_plan.py "$CODEX_HOME/hooks/"
   ```

   On Windows, copy the same two files to the corresponding locations under `$env:CODEX_HOME` or, if unset or empty, `$env:USERPROFILE/.codex`. The Windows command uses `python`. Use `python3` in `commandWindows` if that is the installed interpreter.
3. Check the registration in Codex with `/hooks`. Codex applies its own trust settings. Run `python3 ci/compat plugins/codex` to list a disposable registration and check the [wrong binding](fixtures/wrong-binding/plan.json) directly. Expect `observed_with_harness` and a refusal for `/scope/subjects/0`.

## Diagnostic limits

Set `CRITX_HOOKS=off` to skip notifications and plan verification. A disabled hook cannot admit a fenced edit. The hook accepts a 1 MiB event with up to 16 distinct edited JSON paths and reads at most 16 MiB per file. It passes only objects declaring `critx.plan/1` to `critx-runners check RECORD`. Checks share a ten-second deadline and allow 64 KiB per output stream. The hook allows up to one additional second to stop the runner and finish reading its output. Diagnostics stop at 4,000 characters.

Exit 1 from the runner means the check does not hold. A refusal, missing executable or limit leaves the plan unchecked. Inspect the saved record with the runner before dispatch. Silence gives no execution credit.
