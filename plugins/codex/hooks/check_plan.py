"""Report saved Codex plan binding failures without replacing the tool result."""

from contextlib import suppress
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess as sp
import sys
import threading
import time
from typing import BinaryIO

EVENT_LIMIT = 1024 * 1024
PLAN_LIMIT = 16 * EVENT_LIMIT
STREAM_LIMIT = 65536
CLEANUP_SECONDS = 1.0
REFUSED = "Plan check: could not be examined: "
NEXT = "Edit saved. Run critx-runners check RECORD locally."


def runner(name="critx-runners") -> Path | None:
    for entry in os.environ.get("PATH", "").split(os.pathsep):
        if os.name == "nt" and entry.startswith('"') and entry.endswith('"'):
            entry = entry[1:-1]
        directory = Path(entry)
        if not directory.is_absolute():
            continue
        path = directory / (name + (".exe" if os.name == "nt" else ""))
        if path.is_file() and os.access(path, os.X_OK):
            return path
    return None


SHELLS = {"Bash", "shell", "shell_command", "exec_command"}
DENY = {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
        "permissionDecisionReason": "Write refused. Use a scoped patch in the assigned worktree. Return shared paths to the finalizer."}}


def destinations(event: dict, root: Path, strict: bool = False) -> list[Path]:
    """Collect all headers before checking any result, including deleted sources."""
    cwd, args = event.get("cwd"), event.get("tool_input")
    if not isinstance(cwd, str) or not Path(cwd).is_absolute() or not isinstance(args, dict):
        raise ValueError("invalid patch root")
    patch = args.get("command")
    if event.get("tool_name") != "apply_patch" or not isinstance(patch, str):
        raise ValueError("expected patch")
    lines = patch.splitlines()
    if strict and (not lines or lines[0] != "*** Begin Patch" or lines[-1] != "*** End Patch"):
        raise ValueError("incomplete patch")
    paths = {}
    for line in lines:
        match = re.fullmatch(r"\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)", line)
        if match:
            name = match[1]
            if not name.isprintable() or name.strip() != name or len(name.encode()) > 4096:
                raise ValueError("invalid key")
            raw = Path(name)
            if ".." in raw.parts:
                raise ValueError("invalid key")
            if raw.is_absolute():
                raw = raw.relative_to(cwd if raw.is_relative_to(cwd) else root)
            paths[root / raw] = None
            if len(paths) > 256:
                raise ValueError("oversized patch")
        elif strict and line.startswith("***") and line not in (
                "*** Begin Patch", "*** End Patch", "*** End of File"):
            raise ValueError("unknown header")
    if not paths:
        raise ValueError("no destinations")
    return list(paths)


def validate_path(path: Path, root: Path) -> None:
    if (path == root or not path.is_relative_to(root) or ".." in path.parts
            or path.is_symlink() or path.resolve() != path or path.is_dir()):
        raise ValueError("unresolved destination")


def edited(event: object) -> list[Path]:
    if (not isinstance(event, dict) or event.get("hook_event_name") != "PostToolUse"
            or event.get("tool_name") != "apply_patch" or event.get("error") or event.get("is_error")):
        return []
    if not isinstance(event.get("cwd"), str) or not Path(event["cwd"]).is_absolute():
        return []
    root = Path(event["cwd"]).resolve(strict=True)
    records = [path for path in destinations(event, root) if path.suffix.lower() == ".json"]
    if len(records) > 16:
        raise ValueError("too many JSON paths")
    for path in records:
        validate_path(path, root)
    return records


def bounded(argv, root, deadline, body=b""):
    # The input is a single path. Cap Git listings and Workflow responses before decoding.
    with sp.Popen(argv, cwd=root, stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.DEVNULL) as child:
        timer = threading.Timer(max(0, deadline - time.monotonic()), child.kill)
        timer.start()
        try:
            child.stdin.write(body)
            child.stdin.close()
            data = child.stdout.read(EVENT_LIMIT + 1)
            if len(data) > EVENT_LIMIT or child.wait(timeout=max(0, deadline - time.monotonic())):
                raise ValueError("incomplete observation")
            return data
        finally:
            timer.cancel()
            if child.poll() is None:
                child.kill()


def shell_changes(event, root, before, deadline):
    """Compare the pre-command HEAD, index, working bytes and untracked files."""
    git = runner("git")
    if not git:
        raise ValueError("git unavailable")
    def query(*args):
        return bounded([git, *args], root, deadline)
    if Path(os.fsdecode(query("rev-parse", "--show-toplevel").rstrip(b"\n"))).resolve() != root:
        raise ValueError("wrong worktree")
    identity = [str(root), event.get("session_id"), event.get("tool_use_id")]
    key = hashlib.sha256(json.dumps(identity).encode()).hexdigest()
    directory = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "critx-shell"
    record = directory / key
    head = query("rev-parse", "--verify", "HEAD").decode().strip()
    if not re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}", head):
        raise ValueError("invalid head")
    # Include the staged object and mode even when the working file is unchanged.
    entries = query("diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z", "--").split(b"\0")[:-1]
    staged = {name: info.decode("ascii") for info, name in zip(entries[::2], entries[1::2], strict=True)}
    dirty = {}
    remaining = 4 * PLAN_LIMIT
    sources = (query("diff", "--no-renames", "--name-only", "-z", "--"),
               b"".join(name + b"\0" for name in staged),
               query("ls-files", "-z", "--others", "--exclude-standard"))
    for source in sources:
        for name in source.split(b"\0")[:-1]:
            if name.decode() in dirty:
                continue
            path = root / name.decode()
            if path.resolve() != path or not path.is_relative_to(root) or len(dirty) >= 256:
                raise ValueError("unresolved shell scope")
            if path.is_file():
                stat = path.stat()
                remaining -= stat.st_size
                if stat.st_size > PLAN_LIMIT or remaining < 0:
                    raise ValueError("shell input too large")
                with path.open("rb") as stream:
                    content = [stat.st_mode, hashlib.file_digest(stream, "sha256").hexdigest()]
            else:
                content = None
            dirty[name.decode()] = [staged.get(name), content]
    if before:
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        baseline = json.dumps([head, dirty])
        if len(baseline) > EVENT_LIMIT:
            raise ValueError("shell baseline too large")
        record.write_text(baseline, encoding="utf-8")
        return []
    with record.open("rb") as source:
        previous, initial = json.loads(source.read(EVENT_LIMIT + 1))
    record.unlink()
    if not re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}", previous):
        raise ValueError("invalid baseline")
    names = {k for k in dirty.keys() | initial.keys() if k not in dirty or k not in initial or dirty[k] != initial[k]}
    if head != previous:
        committed = query("diff", "--no-renames", "--name-only", "-z", previous, head, "--")
        names.update(key.decode() for key in committed.split(b"\0")[:-1])
    return [root / name for name in sorted(names)]


def lifecycle(event, pre, fenced, deadline):
    binary = runner("critx-workflow")
    if not binary or not isinstance(event, dict):
        if pre and fenced:
            raise ValueError("workflow unavailable")
        return
    cwd = Path(event["cwd"])
    if not cwd.is_absolute():
        raise ValueError("wrong worktree")
    root = cwd.resolve(strict=True)
    binding = os.environ.get("CRITX_WORKTREE_ROOT")
    if (binding or fenced) and root != Path(binding or os.getcwd()).resolve(strict=True):
        raise ValueError("wrong worktree")
    if pre and fenced and (event.get("hook_event_name") != "PreToolUse" or
                           not re.fullmatch("[a-f0-9]{64}", os.environ.get("CRITX_WRITE_FENCE_SHA256", ""))):
        raise ValueError("incomplete assignment")
    if event.get("tool_name") in SHELLS:
        if fenced:
            # Arbitrary shell effects are reconciled by delegate in a private projection.
            raise ValueError("unmediated shell")
        paths = shell_changes(event, root, pre, deadline)
    elif pre:
        if not fenced:
            return
        if not os.environ.get("CRITX_WRITE_FENCE"):
            raise ValueError("missing assignment")
        paths = destinations(event, root, strict=True)
    elif event.get("hook_event_name") == "PostToolUse" and not event.get("error") and not event.get("is_error"):
        paths = destinations(event, root)
    else:
        return
    if len(paths) > 256:
        raise ValueError("scope too large")
    for path in paths:
        validate_path(path, root)
    notices = []
    for path in paths:
        # Workflow's file-event adapter accepts one destination at a time.
        # Its queue combines all keys for the same manifest.
        # Select the JSON response dialect so silent or stale tools cannot allow writes.
        body = json.dumps({"toolCall": {"name": "write_file", "args": {"Path": str(path)}}}).encode()
        response = bounded([binary, "host", "hook", "pre-tool" if pre else "post-tool",
                            "--host", "agy", "--root", root], root, deadline, body)
        result = json.loads(response)
        if result == {}:
            continue
        if pre:
            raise ValueError("outside assignment")
        # A saved-record diagnostic follows enqueue. It does not cancel the
        # other destinations, and its free text need not enter the session.
        if isinstance(result, dict) and isinstance(result.get("overwriteResult"), str):
            notices.append(f"Workflow refused the saved record {path.relative_to(root)}. Check the record locally.")
        else:
            notices.append("Affected checks unknown. Inspect critx-workflow verify --incremental --plan-only.")
    return "\n".join(notices)


def finding(status: int, data: bytes) -> str | None:
    try:
        answer = json.loads(data.decode())
    except (ValueError, RecursionError):
        return None
    if not isinstance(answer, dict) or answer.get("exit", status) != status:
        return None
    field = "violations" if status == 1 else "refusals"
    detail = answer.get("detail", answer)
    if not isinstance(detail, dict):
        return None
    rows = [answer["error"]] if "error" in answer else detail.get(field)
    if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict):
        return None
    code = rows[0].get("code")
    if not isinstance(code, str) or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,96}", code):
        return None
    item = {"code": code, "next": "Restore the bound bytes or correct the reference." if code == "binding_mismatch" else NEXT}
    for key in ("key", "pointer"):
        value = rows[0].get(key)
        if not isinstance(value, str) or not 0 < len(value) <= 512 or not value.isprintable():
            continue
        if (key == "pointer" and value.startswith("/")) or (
            key == "key" and not value.startswith("/") and not re.search(r"[:\\]", value) and ".." not in value.split("/")
        ):
            item[key] = value
    report = {field: [item]}
    if len(rows) > 1:
        report["omitted"] = len(rows) - 1
    return json.dumps({"exit": status, "detail": report}, separators=(",", ":"))


def check(binary: Path, record: Path, deadline: float) -> str | None:
    streams = [bytearray(), bytearray()]
    failed = threading.Event()
    child = sp.Popen([binary, "check", record], stdin=sp.DEVNULL, stdout=sp.PIPE, stderr=sp.PIPE,
                     bufsize=0, start_new_session=os.name == "posix")

    def stop() -> None:
        if os.name == "posix":
            try:
                os.killpg(child.pid, signal.SIGKILL)
                return
            except ProcessLookupError:
                return
            except OSError:
                pass
        # TerminateProcess can race the runner's exit on Windows.
        with suppress(OSError):
            child.kill()

    def drain(pipe: BinaryIO, data: bytearray) -> None:
        try:
            while chunk := pipe.read(4096):
                if len(data) + len(chunk) > STREAM_LIMIT:
                    failed.set()
                    stop()
                    return
                data.extend(chunk)
        except (OSError, ValueError):
            failed.set()
            stop()
        finally:
            # Only the reader closes its pipe, even if a descendant holds it open.
            with suppress(OSError, ValueError):
                pipe.close()

    def join_readers(until: float) -> None:
        for reader in readers:
            reader.join(timeout=max(0, until - time.monotonic()))

    readers = [threading.Thread(target=drain, args=(pipe, data), daemon=True)
               for pipe, data in zip((child.stdout, child.stderr), streams)]
    for reader in readers:
        reader.start()
    try:
        status = child.wait(timeout=max(0, deadline - time.monotonic()))
        join_readers(deadline)
        if any(reader.is_alive() for reader in readers):
            raise sp.TimeoutExpired(child.args, 10)
    except (sp.TimeoutExpired, OSError) as error:
        cleanup = time.monotonic() + CLEANUP_SECONDS
        stop()
        with suppress(sp.TimeoutExpired, OSError):
            child.wait(timeout=max(0, cleanup - time.monotonic()))
        join_readers(cleanup)
        if isinstance(error, sp.TimeoutExpired):
            return REFUSED + "10 s deadline exceeded. " + NEXT
        return REFUSED + "runner I/O failed. " + NEXT
    if failed.is_set():
        return REFUSED + "incomplete output or stream over 64 KiB. " + NEXT
    if status == 0:
        return None
    prefix = "Plan check: does not hold: " if status == 1 else REFUSED
    for data in streams:
        message = finding(status, bytes(data))
        if message:
            return prefix + message
    return prefix + f"runner exit {status}. " + NEXT


def advisory(event, deadline) -> str | None:
    for path in edited(event):
        if not path.is_file():
            continue
        with path.open("rb") as source:
            raw = source.read(PLAN_LIMIT + 1)
        if len(raw) > PLAN_LIMIT:
            return REFUSED + "JSON exceeds 16 MiB. " + NEXT
        try:
            doc = json.loads(raw.decode("utf-8-sig"))
        except (ValueError, RecursionError):
            continue
        if not isinstance(doc, dict) or doc.get("format") != "critx.plan/1":
            continue
        binary = runner()
        if not binary:
            return REFUSED + "install critx-runners on an absolute PATH entry. " + NEXT
        message = check(binary, path, deadline)
        if message:
            return message
    return None


def main() -> dict:
    pre = "--pre" in sys.argv
    fenced = "CRITX_WRITE_FENCE" in os.environ or "CRITX_WRITE_FENCE_SHA256" in os.environ
    protected = {"critx-critic", "critx-discovery", "critx-specialist"}
    if (os.environ.get("CRITX_HOOKS") == "off" or os.environ.get("CRITX_MEMORY_MODE") == "none"
            or any(os.environ.get(key) in protected for key in ("PI_PROFILE", "OMP_PROFILE"))):
        return DENY if pre and fenced else {}
    deadline = time.monotonic() + 10
    try:
        data = sys.stdin.buffer.read(EVENT_LIMIT + 1)
        if len(data) > EVENT_LIMIT:
            return DENY if pre and fenced else {"systemMessage": REFUSED + "hook event exceeds 1 MiB. " + NEXT}
        event = json.loads(data.decode())
        pre |= isinstance(event, dict) and event.get("hook_event_name") == "PreToolUse"
        note = None
        try:
            note = lifecycle(event, pre, fenced, min(deadline, time.monotonic() + 4))
        except (ValueError, KeyError, TypeError, RuntimeError, OSError, sp.SubprocessError):
            if pre and fenced:
                return DENY
            note = "Affected checks unknown. Inspect critx-workflow verify --incremental --plan-only."
        if pre:
            return {}
        result = "\n".join(filter(None, (advisory(event, deadline), note)))
    except (OSError, ValueError, TypeError, RuntimeError):
        if pre and fenced:
            return DENY
        result = REFUSED + "check the event, JSON path count (maximum 16) and runner. " + NEXT
    return {"systemMessage": result if len(result) <= 4000 else REFUSED + NEXT} if result else {}


if __name__ == "__main__":
    print(json.dumps(main()))
