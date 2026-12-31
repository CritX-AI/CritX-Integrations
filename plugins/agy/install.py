"""Install Antigravity's hook with the platform's Python launcher."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def stage(destination: Path, interpreter: str) -> None:
    shutil.copytree(Path(__file__).resolve().parent, destination)
    manifest = destination / "hooks.json"
    hooks = json.loads(manifest.read_text(encoding="utf-8"))
    for entries in hooks["critx-plan-check"].values():
        for entry in entries:
            for handler in entry.get("hooks", [entry]):
                handler["command"] = handler["command"].replace("python3 ", interpreter + " ", 1)
    manifest.write_text(json.dumps(hooks, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    if sys.version_info < (3, 11):
        sys.exit("Install with Python 3.11 or later.")
    agy = shutil.which("agy")
    if not agy:
        sys.exit("The hook installer could not find agy on PATH. Install Antigravity or add its directory to PATH.")
    with tempfile.TemporaryDirectory() as tmp:
        plugin = Path(tmp) / "plugin"
        stage(plugin, "python" if os.name == "nt" else "python3")
        sys.exit(subprocess.call([agy, "plugin", "install", str(plugin)]))
