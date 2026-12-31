# Vibe review boundary

Vibe resolves `plugin.json` and `mcp.json`. The caller owns the workspace brief, edits and checks. The stdio server exposes only `review_artifacts`. It copies the selected regular files into a temporary directory, carries model and provider settings into a fresh profile and starts the installed Vibe CLI with a bounded turn count and timeout. The profile denies outside reads and excludes project context, hooks, memory and subagents. The only declared tool is `read_file`.

Vibe can advertise built-in tools beyond the requested list. The private profile denies file writes, edits, shells and skill calls. The wrapper omits global auto-approval so the child enforces the path and tool rules in headless mode.

A complete report retains the original UTF-8 text. Process separation and tool restrictions establish neither OS containment nor independent review. The compatibility fixture calls the resolver and server directly. A tool list establishes no review run.
