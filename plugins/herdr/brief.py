"""Herdr reads one installed worktree. No event field selects an executable or root."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from install import probe
from ranges import pairs, read

HASH = re.compile("[0-9a-f]{64}")


def bound_worktree(root: Path, raw: str) -> Path:
    if len(raw.encode()) > 1024 * 1024:
        raise ValueError("event size")
    event = json.loads(raw, object_pairs_hook=pairs)
    data = event.get("data", event)
    if not isinstance(data, dict):
        raise ValueError("event shape")
    paths = []
    for row in (event, data, data.get("workspace"), data.get("worktree")):
        if isinstance(row, dict):
            paths.extend(row[k] for k in ("path", "cwd", "worktree_path", "root") if k in row)
    if not paths or any(not isinstance(p, str) or not Path(p).is_absolute()
                        or Path(p).resolve(strict=True) != root for p in paths):
        raise ValueError("wrong worktree")
    return root


def valid_key(key) -> bool:
    return (isinstance(key, str) and key.isprintable() and len(key.encode()) <= 4096
            and not re.search(r"[:\\]", key) and all(part not in ("", ".", "..") for part in key.split("/")))


def status(workflow: str, root: Path, snapshot: str) -> str:
    pending = root / ".critx/cache/affected.json"
    journal = root / ".critx/verify"
    try:
        queued = "unknown"
        if pending.exists():
            queue = read(pending)
            keys = queue["keys"]
            if (queue["status"] != "pending" or not HASH.fullmatch(queue["snapshot"])
                    or queue["request"] != {"action": "run", "incremental": True}
                    or queue["request"]["incremental"] is not True
                    or not isinstance(keys, list) or not keys or not all(map(valid_key, keys))
                    or len(set(keys)) != len(keys)):
                return "unknown"
            queued = "pending" if queue["snapshot"] == snapshot else "stale"
        if not (journal / "latest.json").is_file():
            return queued
        outcome = json.loads(probe([workflow, "verify", "status", "latest", "--json", "--root", str(root)],
                                   "verify status", allowed=(0, 1)), object_pairs_hook=pairs)
        if not isinstance(outcome, dict):
            return "unknown"
        if outcome.get("state") == "pending":
            # Workflow validates the campaign before returning just its run ID.
            run = outcome["run_id"]
            if not HASH.fullmatch(run) or "result" in outcome:
                return "unknown"
            campaign = read(journal / run / "campaign.json")
            if campaign["run_id"] != run:
                return "unknown"
            recorded, result = campaign["snapshot"], "pending"
        else:
            recorded, result = outcome["snapshot"], outcome["result"]
            if "state" in outcome or result not in ("incremental_passed", "release_passed", "incomplete", "no_changes"):
                return "unknown"
        if not HASH.fullmatch(recorded):
            return "unknown"
        if recorded != snapshot:
            return "pending" if queued == "pending" else "stale"
        return result
    except (ValueError, KeyError, TypeError, OSError, RecursionError, subprocess.SubprocessError):
        pass
    return "unknown"


def view(workflow: str, root: Path) -> str:
    # A disposable external state overlay keeps even the brief cache off the subject.
    with tempfile.TemporaryDirectory(prefix="critx-pane-") as overlay:
        brief = json.loads(probe([workflow, "--root", str(root), "--overlay", str(Path(overlay).resolve()), "repo-graph", "brief"],
                                 "repo-graph brief"), object_pairs_hook=pairs)
    digest = brief["manifest_sha256"]
    if brief["format"] != "critx.repo-brief/1" or not HASH.fullmatch(digest):
        raise ValueError("invalid brief")
    return (f"Snapshot {digest}\nAffected checks {status(workflow, root, digest)}\n"
            f"Checks {len(brief['checks'])}, open claims {len(brief['assurance']['open'])}\n"
            "Retrieve with critx_repo_graph action=brief in the calling CLI.")


def main(workflow: str, workspace: str, action: str) -> None:
    protected = {"critx-critic", "critx-discovery", "critx-specialist"}
    if (os.environ.get("CRITX_HOOKS") == "off" or os.environ.get("CRITX_MEMORY_MODE") == "none"
            or any(os.environ.get(key) in protected for key in ("PI_PROFILE", "OMP_PROFILE"))):
        return
    root = Path(workspace).resolve(strict=True)
    if action == "created":
        bound_worktree(root, os.environ.get("HERDR_PLUGIN_EVENT_JSON", ""))
        print(view(workflow, root), flush=True)
        subprocess.run([workflow, "host", "herdr-event", "--root", root], check=True, timeout=10)
    elif action == "brief":
        print(view(workflow, root), flush=True)
        if sys.stdin.isatty():
            input("Press Enter to close.")


if __name__ == "__main__":
    try:
        main(*sys.argv[1:])
    except (OSError, EOFError, ValueError, TypeError, KeyError, AttributeError, RecursionError, subprocess.SubprocessError):
        sys.exit("Brief unavailable. Check the bound worktree and installed Workflow.")
