#!/usr/bin/env python3
"""Expand this plugin for a selected workspace, then link the expanded directory."""

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tomllib
import threading

UNIT = Path(__file__).resolve().parent
from ranges import in_range, read

MAX_WALK_DEPTH = 8
MAX_WALK_ENTRIES = 4096
MAX_MANIFEST_BYTES = 1024 * 1024


class InstallError(ValueError):
    pass


def scan_critx_html(
    critx_dir: Path,
    *,
    max_depth: int = MAX_WALK_DEPTH,
    max_entries: int = MAX_WALK_ENTRIES,
) -> tuple[bool, bool]:
    """Bounded non-symlink walk under `.critx` to detect HTML and review.html pages."""
    try:
        info = os.lstat(critx_dir)
    except OSError:
        return (False, False)
    if not stat.S_ISDIR(info.st_mode):
        return (False, False)
    has_html = False
    has_review = False
    visited = 0
    stack: list[tuple[Path, int]] = [(critx_dir, 0)]
    while stack:
        current, depth = stack.pop()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    visited += 1
                    if visited > max_entries:
                        return (has_html, has_review)
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            if depth < max_depth:
                                stack.append((Path(entry.path), depth + 1))
                        elif entry.is_file(follow_symlinks=False):
                            if entry.name == "review.html":
                                return (True, True)
                            if entry.name.endswith(".html"):
                                has_html = True
                    except OSError:
                        continue
        except OSError:
            continue
    return (has_html, has_review)


def probe(args: list[str], operation: str, *, allowed=(0,)) -> str:
    # Read a bounded CLI response. Do not retain diagnostic streams.
    child = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT if "--help" in args else subprocess.DEVNULL)
    output = None

    def read_output() -> None:
        nonlocal output
        try:
            with child.stdout as stream:
                output = stream.read(65537)
        except (OSError, ValueError):
            output = None
        if output is None or len(output) > 65536:
            child.kill()

    reader = threading.Thread(target=read_output, daemon=True)
    reader.start()
    try:
        code = child.wait(timeout=10)
    except subprocess.TimeoutExpired as exc:
        child.kill()
        child.wait()
        raise InstallError(f"{operation} exceeded 10 seconds; check the selected installation.") from exc
    finally:
        reader.join(timeout=1)
    if reader.is_alive() or output is None or len(output) > 65536:
        raise InstallError(f"{operation} needs a complete response of at most 64 KiB; check the installation.")
    if code not in allowed:
        raise InstallError(f"{operation} failed (status {code}); check the selected installation.")
    try:
        return output.decode("utf-8").strip()
    except UnicodeDecodeError as exc:
        raise InstallError(f"{operation} returned invalid UTF-8; check the selected tool's output encoding.") from exc


def install(root: Path, destination: Path, herdr: str, workflow: str, session: str | None = None,
            *, context_root: Path | None = None, mission: str | None = None,
            context_session: str | None = None, backend: str = "file", store: str = "notes") -> None:
    declaration = read(UNIT / "compat.json")
    text = probe([herdr, "--version"], "herdr --version")
    product = probe([workflow, "--version"], "critx-workflow --version").split()
    try:
        if not in_range(declaration["hosts"][0]["range"], text.removeprefix("herdr ")):
            raise InstallError("herdr outside maintained range; select a version listed in compat.json.")
        if not all(in_range(row["range"], product[1]) for row in declaration["required"]):
            raise InstallError("Workflow outside maintained range; select the version listed in compat.json.")
    except InstallError:
        raise
    except (ValueError, IndexError) as error:
        raise InstallError("Invalid version response. Check herdr and critx-workflow --version on PATH.") from error
    root = root.resolve(strict=True)
    profiles = (
        read(root / "critx-host.json")["run"]
        if (root / "critx-host.json").is_file()
        else {}
    )
    help_text = probe([workflow, "host", "--help"], "Workflow host help")
    # Probe the required operation before writing or linking anything.
    subprocess.run(
        [workflow, "host", "status", "--root", root],
        check=True,
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        timeout=10,
    )
    available = {"status"} | {key for key, row in profiles.items() if row.get("argv")}
    if "release-inspect" in available:
        available.add("release")
    has_html, has_review = scan_critx_html(root / ".critx")
    if has_html and "serve PATH" in help_text:
        available.add("explorer")
    if "run" in help_text and has_review:
        available.add("review")
    if os.name != "nt" and "processes" in help_text:
        available.add("processes")
    values = {
        "version": declaration["version"],
        "critx-workflow": str(workflow),
        "root": str(root),
        "python": sys.executable,
        "brief-script": str(UNIT / "brief.py"),
    }
    # Workspace run profiles cannot opt into a private archive.
    available.discard("context")
    available.update(("mission", "brief"))
    if any(v is not None for v in (context_root, mission, context_session)):
        if context_root is None or not context_root.is_absolute() or not context_root.is_dir() or not all(
            isinstance(v, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}", v)
            for v in (mission, context_session, store)
        ):
            raise InstallError("Context needs an existing absolute --context-root, --mission and --context-session.")
        values.update({"context-root": str(context_root), "mission": mission, "context-session": context_session,
                       "backend": backend, "store": store})
        available.add("context")
    blocks = []
    for block in (UNIT / "herdr-plugin.toml").read_text().strip().split("\n\n"):
        section = tomllib.loads(block)
        if any(
            key in section and section[key][0]["id"] not in available
            for key in ("panes", "actions")
        ):
            continue
        if "events" in section and "herdr-event" not in help_text:
            continue
        blocks.append(
            re.sub(
                r'"\{\{([^}]+)\}\}"',
                lambda m: json.dumps(values[m[1]], ensure_ascii=False),
                block,
            )
        )
    manifest = "\n\n".join(blocks) + "\n"
    tomllib.loads(manifest)
    destination.mkdir(parents=True, exist_ok=True)
    file = destination / "herdr-plugin.toml"
    if file.exists():
        with file.open("rb") as existing_handle:
            existing_bytes = existing_handle.read(MAX_MANIFEST_BYTES + 1)
        if len(existing_bytes) > MAX_MANIFEST_BYTES or existing_bytes.decode("utf-8", errors="replace") != manifest:
            raise InstallError("Destination contains a different plugin; choose a fresh directory.")
    else:
        with file.open("x", encoding="utf-8") as output:
            output.write(manifest)
    try:
        subprocess.run(
            [herdr, *(["--session", session] if session else []), "plugin", "link",
             str(destination.resolve()), "--enabled"],
            check=True, timeout=15, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    except (OSError, subprocess.SubprocessError) as error:
        reason = (f"status {error.returncode}" if isinstance(error, subprocess.CalledProcessError) else
                  "15-second timeout" if isinstance(error, subprocess.TimeoutExpired) else "I/O failure")
        raise InstallError(f"Manifest ready, but herdr link not confirmed ({reason}). Inspect plugins in the selected session before changing it.") from error


class Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        self.print_usage(sys.stderr)
        self.exit(2, "herdr install: invalid arguments; use --help for the required paths.\n")

    def print_help(self, file=None) -> None:
        stream = file or sys.stdout
        try:
            stream.write(self.format_help())
            stream.flush()
        except OSError:
            with open(os.devnull, "wb") as sink:
                os.dup2(sink.fileno(), stream.fileno())
            self.exit(1, "herdr install: cannot write help; check the output destination.\n")


if __name__ == "__main__":
    p = Parser(description=__doc__)
    p.add_argument("--root", required=True, type=Path)
    p.add_argument("--destination", required=True, type=Path)
    p.add_argument("--session")
    p.add_argument("--context-root", type=Path)
    p.add_argument("--mission")
    p.add_argument("--context-session")
    p.add_argument("--backend", choices=("file", "redb", "sqlite"), default="file")
    p.add_argument("--store", default="notes")
    a = p.parse_args()
    h, w = shutil.which("herdr"), shutil.which("critx-workflow")
    if not h or not w:
        p.exit(2, "need installed herdr and critx-workflow\n")
    try:
        install(a.root, a.destination, h, str(Path(w).resolve()), a.session, context_root=a.context_root,
                mission=a.mission, context_session=a.context_session, backend=a.backend, store=a.store)
    except InstallError as error:
        sys.exit(f"herdr install: {error}")
    except subprocess.CalledProcessError as error:
        sys.exit(f"herdr install: Workflow host status failed (status {error.returncode}); check the workspace and host configuration.")
    except subprocess.TimeoutExpired:
        sys.exit("herdr install: Workflow host status exceeded 10 seconds. Check the workspace and host configuration.")
    except (ValueError, KeyError, TypeError, AttributeError, IndexError, RecursionError):
        sys.exit("herdr install: check compat.json, critx-host.json run entries and the plugin template.")
    except OSError as error:
        sys.exit(f"herdr install: I/O failed (errno {error.errno}); check PATH, workspace and destination permissions. Inspect any partial manifest.")
