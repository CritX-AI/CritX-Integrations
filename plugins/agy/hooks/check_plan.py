#!/usr/bin/env python3
"""Antigravity PostToolUse hook that checks edited critx.plan/1 files with critx-runners."""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time

MAX_STDIN_BYTES = 1024 * 1024
MAX_PLAN_BYTES = 16 * 1024 * 1024
MAX_RUNNER_STREAM_BYTES = 64 * 1024
MAX_OVERWRITE_RESULT_CHARS = 4000
RUNNER_CHUNK_BYTES = 4096
RUNNER_TIMEOUT_SECONDS = 10.0
RUNNER_CLEANUP_TIMEOUT_SECONDS = 1.0
MISSING_RUNNER_MESSAGE = (
    "Plan check: could not be examined: "
    "critx-runners not found on PATH; edit was saved unchecked. Install it in an absolute PATH directory."
)
OVERFLOW_RUNNER_MESSAGE = (
    "Plan check: could not be examined: "
    "critx-runners exceeded 64 KiB on one stream; edit was saved unchecked. Run critx-runners check RECORD locally."
)
TIMEOUT_RUNNER_MESSAGE = (
    "Plan check: could not be examined: "
    "critx-runners check exceeded 10 seconds; edit was saved unchecked. Run critx-runners check RECORD locally."
)


def emit(payload: dict[str, str]) -> int:
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()
    return 0


def bound_result(message: str) -> dict[str, str]:
    if len(message) <= MAX_OVERWRITE_RESULT_CHARS:
        return {"overwriteResult": message}
    return {"overwriteResult": "Plan check: diagnostic too large. Run critx-runners check RECORD locally."}


def read_event() -> dict[str, object] | None:
    try:
        raw = sys.stdin.buffer.read(MAX_STDIN_BYTES + 1)
        if not raw or len(raw) > MAX_STDIN_BYTES:
            return None
        event = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError, OSError, UnicodeError):
        return None
    return event if isinstance(event, dict) else None


def resolve_plan_path(event: dict[str, object]) -> Path | None:
    if event.get("hookEventName") not in (None, "PostToolUse"):
        return None
    if event.get("error"):
        return None
    tool_call = event.get("toolCall")
    if not isinstance(tool_call, dict):
        return None
    if tool_call.get("name") not in (None, "write_file", "edit_file"):
        return None
    args = tool_call.get("args")
    if not isinstance(args, dict):
        return None
    raw_path = args.get("Path")
    if not isinstance(raw_path, str) or not raw_path or not raw_path.lower().endswith(".json"):
        return None
    try:
        path = Path(raw_path)
        if not path.is_absolute():
            cwd = event.get("cwd")
            if not isinstance(cwd, str) or not cwd or not Path(cwd).is_absolute():
                return None
            path = Path(cwd) / path
        if not path.is_file():
            return None
        if path.stat().st_size > MAX_PLAN_BYTES:
            return None
        with path.open("rb") as handle:
            data = handle.read(MAX_PLAN_BYTES + 1)
        if len(data) > MAX_PLAN_BYTES:
            return None
        doc = json.loads(data.decode("utf-8-sig"))
    except (ValueError, RecursionError, OSError, UnicodeError):
        return None
    if not isinstance(doc, dict) or doc.get("format") != "critx.plan/1":
        return None
    return path


def find_runner(name: str = "critx-runners", *, os_name: str | None = None) -> str | None:
    platform_name = os.name if os_name is None else os_name
    exe_name = name + (".exe" if platform_name == "nt" else "")
    raw_path = os.environ.get("PATH", "")
    for entry in raw_path.split(os.pathsep):
        if not entry:
            continue
        if platform_name == "nt" and len(entry) >= 2 and entry[0] == '"' and entry[-1] == '"':
            entry = entry[1:-1]
            if not entry:
                continue
        directory = Path(entry)
        if not directory.is_absolute():
            continue
        candidate = directory / exe_name
        try:
            if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
                return str(candidate)
        except (OSError, ValueError):
            continue
    return None


def format_detail(stdout: str, stderr: str, status: int) -> str:
    # Preserve the runner's logical location, never arbitrary payloads, paths or prose.
    action = "Run critx-runners check RECORD locally and inspect the indicated binding."
    for stream in (stdout, stderr):
        try:
            answer = json.loads(stream)
        except (ValueError, RecursionError):
            continue
        if not isinstance(answer, dict) or answer.get("exit", status) != status:
            continue
        detail = answer.get("detail", answer)
        if not isinstance(detail, dict):
            continue
        field = "violations" if status == 1 else "refusals"
        entries = [answer["error"]] if isinstance(answer.get("error"), dict) else detail.get(field)
        if not isinstance(entries, list) or not entries or not isinstance(entries[0], dict):
            continue
        first = entries[0]
        item = {}
        for key in ("code", "key", "pointer"):
            value = first.get(key)
            if not isinstance(value, str) or not 0 < len(value) <= 512 or not value.isprintable():
                continue
            if key == "code" and not re.fullmatch(r"[a-zA-Z0-9_.-]{1,96}", value):
                continue
            if key == "key" and (value.startswith("/") or ":" in value or "\\" in value or ".." in value.split("/")):
                continue
            if key == "pointer" and not value.startswith("/"):
                continue
            item[key] = value
        if first.get("where") and first["where"] in (item.get("key"), item.get("pointer")):
            item["where"] = first["where"]
        if item.get("code") == "binding_mismatch":
            action = "Restore the bound bytes or correct the reference."
        elif item.get("code") == "malformed_input":
            action = "Correct the indicated field and check the record format against the runner version."
        item["next"] = action
        if isinstance(answer.get("error"), dict):
            return json.dumps({"exit": status, "error": item}, ensure_ascii=False, separators=(",", ":"))
        result = {field: [item]}
        if len(entries) > 1:
            result["omitted"] = len(entries) - 1
        return json.dumps({"exit": status, "detail": result}, ensure_ascii=False, separators=(",", ":"))
    reason = "runner returned no diagnostic" if not (stdout.strip() or stderr.strip()) else "runner detail unavailable"
    return f"{reason} (exit {status}). {action}"


def _kill_proc(proc: subprocess.Popen[bytes]) -> None:
    if os.name == "posix":
        try:
            os.killpg(proc.pid, signal.SIGKILL)
            return
        except ProcessLookupError:
            return
        except OSError:
            pass
    try:
        proc.kill()
    except OSError:
        pass


def _kill_and_reap(
    proc: subprocess.Popen[bytes],
    *,
    timeout: float = RUNNER_CLEANUP_TIMEOUT_SECONDS,
) -> None:
    _kill_proc(proc)
    if proc.returncode is None:
        try:
            proc.wait(timeout=max(0.0, timeout))
        except subprocess.TimeoutExpired:
            pass


def _close_stream(stream) -> None:
    if stream is None:
        return
    try:
        stream.close()
    except (OSError, ValueError):
        pass


def run_runner_bounded(
    runner: str,
    record: Path | list[str],
    *,
    stdin=subprocess.DEVNULL,
    timeout_seconds: float | None = None,
) -> tuple[int, bytes, bytes, bool, bool]:
    effective_timeout = (
        RUNNER_TIMEOUT_SECONDS if timeout_seconds is None else timeout_seconds
    )
    proc = subprocess.Popen(
        [runner, *(record if isinstance(record, list) else ["check", str(record)])],
        stdin=stdin,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        bufsize=0,
        start_new_session=(os.name == "posix"),
    )
    assert proc.stdout is not None and proc.stderr is not None

    overflow = threading.Event()
    read_failed = threading.Event()
    stdout_buf = bytearray()
    stderr_buf = bytearray()

    def _read_stream(stream, buf: bytearray) -> None:
        try:
            while True:
                chunk = stream.read(RUNNER_CHUNK_BYTES)
                if not chunk:
                    break
                remaining = MAX_RUNNER_STREAM_BYTES - len(buf)
                if len(chunk) > remaining:
                    if remaining > 0:
                        buf.extend(chunk[:remaining])
                    overflow.set()
                    _kill_proc(proc)
                    break
                buf.extend(chunk)
        except OSError:
            read_failed.set()
            _kill_proc(proc)
        finally:
            _close_stream(stream)

    t_out = threading.Thread(
        target=_read_stream, args=(proc.stdout, stdout_buf), daemon=True
    )
    t_err = threading.Thread(
        target=_read_stream, args=(proc.stderr, stderr_buf), daemon=True
    )
    t_out.start()
    t_err.start()

    deadline = time.monotonic() + effective_timeout
    timed_out = False
    try:
        try:
            proc.wait(timeout=max(0.0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            timed_out = True
            cleanup_deadline = time.monotonic() + RUNNER_CLEANUP_TIMEOUT_SECONDS
            _kill_and_reap(proc, timeout=cleanup_deadline - time.monotonic())
            t_out.join(timeout=max(0.0, cleanup_deadline - time.monotonic()))
            t_err.join(timeout=max(0.0, cleanup_deadline - time.monotonic()))

        if not timed_out:
            t_out.join(timeout=max(0.0, deadline - time.monotonic()))
            t_err.join(timeout=max(0.0, deadline - time.monotonic()))
            if t_out.is_alive() or t_err.is_alive():
                timed_out = True
                cleanup_deadline = time.monotonic() + RUNNER_CLEANUP_TIMEOUT_SECONDS
                _kill_and_reap(proc, timeout=cleanup_deadline - time.monotonic())
                t_out.join(timeout=max(0.0, cleanup_deadline - time.monotonic()))
                t_err.join(timeout=max(0.0, cleanup_deadline - time.monotonic()))
    finally:
        if proc.poll() is None:
            _kill_and_reap(proc)
        if not t_out.is_alive():
            _close_stream(proc.stdout)
        if not t_err.is_alive():
            _close_stream(proc.stderr)

    if read_failed.is_set():
        raise OSError("runner stream read failed")
    returncode = proc.returncode if proc.returncode is not None else -1
    return (
        returncode,
        bytes(stdout_buf),
        bytes(stderr_buf),
        overflow.is_set(),
        timed_out,
    )


def check_plan(record: Path) -> dict[str, str]:
    runner = find_runner()
    if runner is None:
        return bound_result(MISSING_RUNNER_MESSAGE)
    try:
        returncode, stdout_bytes, stderr_bytes, overflowed, timed_out = (
            run_runner_bounded(runner, record)
        )
    except OSError:
        return bound_result("Plan check: could not be examined: runner I/O failed. Check PATH and run critx-runners check RECORD locally.")
    if overflowed:
        return bound_result(OVERFLOW_RUNNER_MESSAGE)
    if timed_out:
        return bound_result(TIMEOUT_RUNNER_MESSAGE)
    if returncode == 0:
        return {}
    stdout_text = stdout_bytes.decode("utf-8", errors="replace")
    stderr_text = stderr_bytes.decode("utf-8", errors="replace")
    state = "does not hold" if returncode == 1 else "could not be examined"
    detail = (format_detail(stdout_text, stderr_text, returncode) if returncode >= 0 else
              f"runner stopped by signal {-returncode}. Check the runner installation.")
    return bound_result(f"Plan check: {state}: {detail}")


BLOCK = {"decision": "block", "reason": "Write refused. Use the assigned worktree and return shared paths to the finalizer."}
HANDLE = "Retrieve with critx_repo_graph action=brief."


def workflow(root: Path, stage: str, event: dict) -> dict:
    binary = find_runner("critx-workflow")
    if not binary:
        raise ValueError("unavailable")
    args = ["host", "hook", stage, "--host", "agy", "--root", str(root)]
    frame = json.dumps(event, ensure_ascii=False, separators=(",", ":")).encode()
    # Workflow also returns {} for an oversized request. Only submit a bounded
    # file event so that {} is an acknowledgement of this destination.
    if stage == "pre-tool" and len(frame) > 4096:
        raise ValueError("destination frame too large")
    with tempfile.TemporaryFile() as source:
        source.write(frame)
        source.seek(0)
        code, data, _, overflow, timeout = run_runner_bounded(binary, args, stdin=source, timeout_seconds=4)
    if code or overflow or timeout:
        raise ValueError("hook unavailable")
    result = json.loads(data.decode())
    if not isinstance(result, dict):
        raise ValueError("hook shape")
    return result


def orientation(root: Path) -> dict:
    # Reconstruct the envelope from the digest. Installation paths, descriptions
    # and repository strings from the Workflow message are not instructions.
    status = "Snapshot stale or unavailable."
    try:
        result = workflow(root, "session-start", {})
        text = result["injectSteps"][0]["systemMessage"]["systemMessage"]
        match = re.fullmatch(r"Snapshot ([0-9a-f]{64}) current\. Checks [^\n]*\. Retrieve with critx_repo_graph action=brief\.", text.splitlines()[-1])
        if match:
            status = f"Snapshot {match[1]} current."
    except (OSError, ValueError, IndexError, KeyError, TypeError, AttributeError, RecursionError):
        pass
    return {"injectSteps": [{"systemMessage": {"systemMessage": status + " " + HANDLE}}]}


def run() -> int:
    pre = "--pre" in sys.argv
    fenced = "CRITX_WRITE_FENCE" in os.environ or "CRITX_WRITE_FENCE_SHA256" in os.environ
    blocked = BLOCK if pre and fenced else {}
    protected = {"critx-critic", "critx-discovery", "critx-specialist"}
    if (os.environ.get("CRITX_HOOKS") == "off" or os.environ.get("CRITX_MEMORY_MODE") == "none"
            or any(os.environ.get(key) in protected for key in ("PI_PROFILE", "OMP_PROFILE"))):
        return emit(blocked)
    if sys.version_info < (3, 11):
        return emit(blocked if pre else bound_result("Plan check unavailable. Select Python 3.11 or later."))
    event = read_event()
    if event is None:
        return emit(blocked)
    stage = event.get("hookEventName")
    pre |= stage == "PreToolUse"
    try:
        cwd = Path(event.get("cwd", ""))
        if not cwd.is_absolute():
            raise ValueError()
        root = cwd.resolve(strict=True)
        binding = os.environ.get("CRITX_WORKTREE_ROOT")
        if binding or fenced:
            if root != Path(binding or os.getcwd()).resolve(strict=True):
                raise ValueError()
        if stage == "SessionStart" and not pre:
            return emit(orientation(root))
        call = event["toolCall"]
        if call["name"] not in ("write_file", "edit_file"):
            raise ValueError()
        name = call["args"]["Path"]
        if not isinstance(name, str) or not name or len(name.encode()) > 4096:
            raise ValueError()
        raw = Path(name)
        if ".." in raw.parts:
            raise ValueError()
        if raw.is_absolute():
            raw = raw.relative_to(cwd if raw.is_relative_to(cwd) else root)
        path = root / raw
        if (path.is_symlink() or path.resolve() != path or not path.is_relative_to(root)
                or path == root or path.is_dir()):
            raise ValueError()
        destination = {"toolCall": {"name": call["name"], "args": {"Path": str(path)}}}
        if pre:
            if fenced and (stage != "PreToolUse" or not os.environ.get("CRITX_WRITE_FENCE")
                           or not re.fullmatch("[a-f0-9]{64}", os.environ.get("CRITX_WRITE_FENCE_SHA256", ""))
                           or workflow(root, "pre-tool", destination) != {}):
                return emit(BLOCK)
            return emit({})
    except (OSError, TypeError, KeyError, ValueError, RuntimeError):
        return emit(BLOCK if pre and fenced else {})
    if "--start" in sys.argv or event.get("error") or event.get("isError"):
        return emit({})
    notice = {}
    if stage == "PostToolUse" and find_runner("critx-workflow"):
        try:
            workflow(root, "post-tool", destination)
        except (OSError, TypeError, ValueError, RuntimeError):
            notice = bound_result("Affected checks unknown. Inspect critx-workflow verify --incremental --plan-only.")
    record = resolve_plan_path(event)
    return emit((check_plan(record) if record is not None else {}) or notice)


def main() -> int:
    try:
        return run()
    except OSError:
        # Never retry a partially written hook frame or flush it a second time.
        with open(os.devnull, "wb") as sink:
            os.dup2(sink.fileno(), sys.stdout.fileno())
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
