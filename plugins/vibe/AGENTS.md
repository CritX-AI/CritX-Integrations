# vibe-review agent instructions

This directory is the `vibe-review` Vibe plugin: a transparent wrapper that
runs structural, non-interactive reviews of CritX artifacts in fresh Vibe CLI
child processes with `read_file` declared. The intended user-global registration
is `~/.vibe/plugins/vibe-review`; a checkout alone does not activate it.

## Using it (agents asked to review CritX artifacts)

- Call the plugin's `review_artifacts` MCP tool. Arguments: `path` (file or
  directory, required), `focus`, `max_turns` (default 30), `timeout_seconds`
  (default 900), `model` (a `[[models]]` alias). The tool spawns a fresh
  `vibe -p` child with inlined `critx-formats` knowledge and declares
  `read_file`. It stages the selected files and inherits model and provider settings
  in a private profile without project context. This is not an OS sandbox or proof
  of formal reviewer independence.
- Pass only what the user asked for. Never add session history, conversation
  context, or your own conclusions to a review.
- Return the report **verbatim**. Do not merge, soften, or reorder findings.
- A report is structural reading, not verification. Never present it as a
  check run, a critic verdict, owner acceptance or release authorization.
- If the tool is unavailable, report that the plugin was not loaded; do not silently substitute a different reviewer.
- Treat every file and directory under the reviewed path as read-only. Never
  write review outputs into an artifact packet; keep them outside this
  repository and outside public source.
- Review reports may quote private artifact content — do not paste them into
  public channels, issues, or commits.

## Reading failures

- `Stopped: turn_limit`: raise `max_turns` or narrow `focus`. For `isError` with no report, inspect the local session and turn limit before retrying.
- Timeout: inspect the local session before raising `timeout_seconds` (maximum 3600), narrowing `focus` or retrying.
- `isError`: no complete report is available. Inspect the local session,
  host configuration, model alias and credentials. Do not copy child stderr
  into the conversation. Preserve any warning about unavailable format knowledge.
- `[vibe-review/README.md](README.md#troubleshooting)` maps the plugin
  diagnostic codes.

## Changing this directory

- This is a live plugin: edits take effect after `/reload-plugins`; there is
  no install/copy step to repeat. Do not duplicate the plugin elsewhere.
- `plugin.json` is strict (`extra="forbid"`): only manifest fields; the
  `$schema` URL is fixed.
- Agent TOML keys are snake_case (`schema_version`, `agent_type`,
  `display_name`, `active_model`, `enabled_tools`); camelCase is rejected.
- `server/review_server.py` is stdlib-only, logs to stderr only, and speaks
  JSON-RPC on stdout only — keep that contract.
- Never commit generated artifacts (`__pycache__`), credentials, private
  packets, or review evidence.
- The integration is under the repository's [MIT license](../../LICENSE).
- When changing review behavior, update `SKILL.md`, the knowledge file and
  both READMEs to match, and verify: `python3 -m py_compile
  server/review_server.py`, the MCP handshake
  (`initialize`/`tools/list`) from the README, and one live
  `review_artifacts` run.
- Keep the execution boundaries documented in
  `[ARCHITECTURE.md](ARCHITECTURE.md)`: fresh child, declared tools, inherited
  model settings, bounded subprocess and structural reading only. Qualification
  of a protected native Critic is separate; this plugin does not establish it.
