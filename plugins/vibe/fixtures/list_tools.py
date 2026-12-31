"""Use the installed Vibe loader without starting a conversation."""

import json
import os
from pathlib import Path
import subprocess
from vibe.core.plugins import PluginResolver

profile = Path(os.environ["VIBE_HOME"])
result = PluginResolver(
    user_roots=[profile / "plugins"], data_root_base=profile / "data"
).resolve()
if result.issues or [p.name for p in result.plugins] != ["vibe-review"]:
    raise RuntimeError(f"Vibe plugin discovery: {result.issues}")
(server,) = result.mcp_servers
cfg = server.server
requests = [
    {"method": "tools/list"},
    {"method": "tools/call", "params": {"name": "review_artifacts",
                                         "arguments": {"path": "fixture", "verify": True}}},
    {"method": "tools/call", "params": {"name": "not-a-review-tool"}},
]
wire = "".join(
    json.dumps(dict(msg, id=i, jsonrpc="2.0")) + "\n"
    for i, msg in enumerate(requests, 1)
)
proc = subprocess.run(
    [*cfg.command, *cfg.args],
    input=wire,
    text=True,
    capture_output=True,
    check=True,
    timeout=10,
)
listed, unauthorized, refused = map(json.loads, proc.stdout.splitlines())
if (unauthorized["result"].get("isError") is not True
        or "Unknown review field" not in unauthorized["result"]["content"][0]["text"]):
    raise ValueError("review server did not refuse verification authority")
if [t["name"] for t in listed["result"]["tools"]] != ["review_artifacts"] or refused[
    "error"
]["code"] != -32602:
    raise ValueError("unexpected tools/list or unknown-tool result")
