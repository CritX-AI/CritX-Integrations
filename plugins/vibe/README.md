# Vibe review integration

`vibe-review` wraps the Vibe CLI for structural CritX artifact reading in a
fresh `vibe -p` child process. The wrapper copies only the requested originals into
a temporary working directory. It declares `read_file`, denies reads outside that
directory and disables project context, subagents, memory and hooks. The caller
owns brief retrieval, affected selection and verification. The server returns the
report verbatim. Each JSON request must use unique object keys, including a single `path` argument for a review.

See [Quickstart](QUICKSTART.md) for first use and
[Architecture](ARCHITECTURE.md) for execution boundaries and assumptions.

## Assurance-driven design

Use the [Vibe catalog](../../mcp/add/vibe.config.toml) in a dedicated home to trace a claim with Workflow, check a ReGen transformation and [examine the originals with CERT](../../mcp/README.md#examine-the-originals-offline). Select [`--host vibe`](../../delegation/README.md#assurance-driven-design) for the calling session. Workflow routes `implement-add` to Codex and isolated, read-only `review-add` to Gemini. The local `review_artifacts` tool reads structure and cannot supply that independent challenge.

## What it provides

| Component | Location | Purpose |
| --- | --- | --- |
| Plugin manifest | `plugin.json` | Agent Plugins 1.0 manifest; Vibe extension with namespace `vibeReview` |
| MCP server | `mcp.json`, `server/review_server.py` | Stdlib-only stdio server exposing `review_artifacts`, which wraps `vibe -p` |
| Knowledge | `ai.mistral.vibe/knowledge/critx-formats/` | CritX artifact identity, relationships, record bindings, evidence boundaries and format fidelity rules inlined into the child prompt; file names are data |
| Skill | `skills/independent-review/` | User-invocable `/independent-review <path>` workflow; uses the declared MCP tool |
| Subagent | `ai.mistral.vibe/agents/critx-reviewer.toml` | Read-only in-session reviewer for when a full CLI process is not needed |

## Install (link globally)

From the repository root, link the plugin into Vibe's user plugin directory.
Use Vibe 3.1.2 or later below 4.0.0 and put `python3` on PATH for the stdio server (standard
library only). On Windows the command must launch Python, not a Store alias.

POSIX shell:

```sh
mkdir -p "$HOME/.vibe/plugins"
ln -s "$PWD/plugins/vibe" "$HOME/.vibe/plugins/vibe-review"
```

PowerShell (directory junction on Windows):

```powershell
New-Item -ItemType Directory -Force "$HOME\.vibe\plugins" | Out-Null
New-Item -ItemType Junction -Path "$HOME\.vibe\plugins\vibe-review" -Target (Resolve-Path "plugins\vibe").Path
```

Then run `/reload-plugins` (or restart Vibe) and confirm `vibe-review` appears
in `/plugins`.

To update after pulling repository changes, run `/reload-plugins` again. To
uninstall, remove the link, not its target.

## How the review model and reasoning effort are configured

The child uses a private Vibe home with the host's model and provider settings and account selector. It inherits the provider environment. The server omits writer profiles, MCP registrations and session logs.
The separate in-session subagent declares `active_model = "mistral-5-0-flash"`.
It runs in the current session without context isolation.

- **Model**: each review session uses the `active_model` from
  `~/.vibe/config.toml` (or the `VIBE_ACTIVE_MODEL` environment variable).
  The `review_artifacts` tool accepts an optional model alias in its `model`
  argument. Before launching `vibe`, the server rejects empty, whitespace, or
  control-character values and verifies that `model` matches a declared
  `[[models]]` alias in `$VIBE_HOME/config.toml` (falling back to
  `~/.vibe/config.toml`, up to 1 MiB). When valid, it sets `VIBE_ACTIVE_MODEL`
  for that review session only, leaving the host configuration untouched.
- **Reasoning effort**: `review_artifacts` invokes `vibe -p` without passing
  `--thinking` on the CLI, so configure `thinking` on the `[[models]]` entry
  (or select a dedicated review model entry via the `model` argument). Direct
  `vibe -p` invocations outside this MCP server (including
  `critx-workflow delegate`) can pass `--thinking` (`low`, `high`, or `max`)
  directly; the interactive `/thinking` slash command does not apply to
  non-interactive runs:

  ```toml
  [[models]]
  name = "mistral-5-0-flash"
  provider = "mistral"
  alias = "mistral-5-0-flash"
  thinking = "high"   # low | high | max
  ```

  A dedicated entry lets you give MCP reviews a higher thinking level than your
  interactive default:

  ```toml
  [[models]]
  name = "mistral-5-0-flash"
  provider = "mistral"
  alias = "critx-reviewer-model"
  thinking = "max"
  ```

  then call `review_artifacts` with `"model": "critx-reviewer-model"`.

- **Cost and turn bounds**: `max_turns` accepts integers from 1 to 200
  (default 30); `timeout_seconds` accepts 60 to 3600 (default 900). The
  wrapper leaves the review directory untrusted. A packet may contain up to
  4,096 entries, 32 directory levels and 64 MiB of regular files. Keep links,
  project configuration and instruction files out of the selected directory.
  The prompt, including file names, must fit in 96 KiB.

## Troubleshooting

- **Plugin not listed in `/plugins`**: check that the symlink exists and points to
  this directory (POSIX: `ls -l ~/.vibe/plugins/vibe-review`; PowerShell:
  `Get-Item "$HOME/.vibe/plugins/vibe-review"`), then run
  `/reload-plugins`. A plugin of the same name at project scope
  (`.vibe/plugins/`) takes precedence; project wins over user.
- **`plugin.manifest.invalid`**: `plugin.json` is missing, unreadable, or has
  an unsupported `$schema` or an extra field. Validate with
  `python3 -c "import json; json.load(open('plugin.json'))"` on POSIX or
  `python -c "import json; json.load(open('plugin.json'))"` in PowerShell, and keep the
  schema URL exactly
  `https://agent-plugins.org/schemas/1.0.0/plugin.schema.json`.
- **`plugin.mcp.connection_failed`**: the server could not start. The manifest
  invokes `python3`, the script path may be wrong, or the script may have a syntax error.
  Test the script by hand on POSIX:

  ```bash
  printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' \
    | python3 ~/.vibe/plugins/vibe-review/server/review_server.py
  ```

  PowerShell (using the Windows Python interpreter name):

  ```powershell
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' |
    python "$HOME/.vibe/plugins/vibe-review/server/review_server.py"
  ```

  A JSON-RPC response confirms that the script starts under the selected interpreter.
  It does not confirm Vibe can find the manifest's `python3` command.

- **`plugin.agent.invalid`**: the agent TOML failed validation. Vibe
  requires snake_case keys (`schema_version`, `agent_type`, `display_name`,
  `active_model`, `enabled_tools`); camelCase keys are rejected as extras.
- **`plugin.skill.invalid`**: the skill name in `SKILL.md` frontmatter must
  match its directory name (`independent-review`).
- **Review times out**: check the session before changing `timeout_seconds`
  (maximum 3600), narrowing the focus or choosing a faster model.
- **Turn limit or incomplete report (`isError`)**: on exit `0`, the server
  rejects `"Stopped: turn_limit"` and requires four nonempty sections in order.
  Use `## Scope reviewed`, `## Findings`, `## Unresolved questions` and
  `## Explicitly out of scope` once each. Write `None` for an empty list.
  If the child ran out of turns, raise `max_turns` (default 30) or narrow `focus`.
- **Unknown or invalid `model` (`isError`)**: `model` must be a non-empty
  printable alias without whitespace or control characters, and it must match a
  declared `[[models]]` alias in `$VIBE_HOME/config.toml` (or
  `~/.vibe/config.toml` when `VIBE_HOME` is unset). An unknown alias or an
  unreadable, oversized (> 1 MiB), or malformed `config.toml` returns
  `isError: true` without launching `vibe` or falling back to the default model.
- **Review failed**: the server marks the tool result `isError` for invalid
  arguments, an unknown model alias, a launch failure, timeout, nonzero exit,
  missing report, `"Stopped: turn_limit"`, missing required review headings,
  invalid UTF-8, or a report over 4 MiB. On timeout or overflow the server
  terminates the POSIX process group or the Windows Job Object. If Windows
  cannot assign or terminate the job, the server tries `taskkill /F /T` for
  up to five seconds before killing the child directly. Descendants can
  survive if `taskkill` fails. Check the local model alias, credentials, and
  session; the server withholds partial output and child stderr. Keep each
  UTF-8 JSON request within 1 MiB including the newline.
- **Warning about missing format knowledge**: the review ran without the
  bundled format notes. Check the plugin's `KNOWLEDGE.md` before relying on
  findings about the format.
- **Reviewer reports it cannot write or execute anything**: the wrapper
  declares only `read_file` and instructs structural reading without native
  verification. This is a requested tool policy, not a demonstrated OS sandbox;
  do not infer containment or successful execution policy from a report.
- **`path does not exist`**: the tool expands `~` but not environment
  variables; pass an absolute or home-relative path.
- Check the caller’s diagnostic on failure. The child profile is temporary.

## Boundaries

The requested review is structural and read-only, not verification. Neither the
process flags nor a report establish isolation or independence. A structural
review is not a check run, a critic verdict, owner acceptance or release
authorization. Keep private packets and review exports outside public source
and release packages.
The integration is [MIT-licensed](../../LICENSE); see the [notice](NOTICE.md).
Vibe, Mistral and the Vibe logo are Mistral AI marks; this integration claims
no endorsement.
