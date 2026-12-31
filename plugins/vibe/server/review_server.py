#!/usr/bin/env python3
"""Minimal MCP stdio server exposing structural CritX artifact reading.

Wraps `vibe -p` in a fresh child with declared read_file and non-interactive
flags. The prompt inlines CritX knowledge, not the caller's transcript.
The child inherits model settings in a private profile. This is not a sandbox or
proof of formal independence. Stdlib only; diagnostics go to stderr.
"""

import ctypes as ct
import json
import os
import signal
from pathlib import Path
import stat
import tempfile
import subprocess
import sys
import threading
import tomllib

MAX_REQUEST = 1024 * 1024
MAX_CONFIG_BYTES = 1024 * 1024
MAX_REPORT = 4 * 1024 * 1024
REQUIRED_HEADINGS = (
    "## Scope reviewed",
    "## Findings",
    "## Unresolved questions",
    "## Explicitly out of scope",
)
KNOWLEDGE_WARNING = ("Warning: review ran without CritX format knowledge. "
                     "Check the plugin's KNOWLEDGE.md before relying on format findings.")

PROTOCOL_VERSION = "2024-11-05"
SERVER_NAME = "vibe-review"
SERVER_VERSION = "0.2.0"

_PLUGIN_ROOT = os.environ.get(
    "PLUGIN_ROOT",
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
)
KNOWLEDGE_PATH = os.path.join(
    _PLUGIN_ROOT, "ai.mistral.vibe", "knowledge", "critx-formats", "KNOWLEDGE.md"
)

TOOLS = [
    {
        "name": "review_artifacts",
        "description": (
            "Run structural CritX reading at `path` in a fresh Vibe CLI child "
            "with read_file on a frozen copy. The caller owns orientation and checks. "
            "Returns a verbatim structural report without verification authority."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Absolute or ~-relative path to the CritX artifact file or directory to review.",
                },
                "focus": {
                    "type": "string",
                    "description": "Optional focus instruction appended to the review prompt (e.g. 'check that every plan criterion names its checks and bound inputs').",
                },
                "max_turns": {
                    "type": "integer",
                    "minimum": 1,
                    "maximum": 200,
                    "default": 30,
                    "description": "Maximum assistant turns for the review session.",
                },
                "timeout_seconds": {
                    "type": "integer",
                    "minimum": 60,
                    "maximum": 3600,
                    "default": 900,
                    "description": "Wall-clock timeout for the review session.",
                },
                "model": {
                    "type": "string",
                    "description": "Optional Vibe model alias for this review only (sets VIBE_ACTIVE_MODEL for the review session). Defaults to the host's configured active model.",
                },
            },
            "additionalProperties": False,
            "required": ["path"],
        },
    }
]

PROMPT_TEMPLATE = """You are a structural CritX artifact reviewer. Base findings on the named artifacts and supplied review task. Do not assume the host excludes prior or global context; disclose material context limitations rather than claiming formal independence.

Target: {target}
{focus_line}
CritX format and tooling awareness (authoritative for this review):
{knowledge}

Review procedure:
1. Enumerate the artifacts in scope. Identify each lifecycle record by its format, work ID, revision, pointer and digest as recorded. Identical bare IDs in different packets are not interchangeable.
2. For every plan criterion read its basis, checks and bound inputs; report missing or inconsistent links.
3. Follow the critic verdict to its bound plan and the decision to the reviews, examinations, runs and plan revision it cites. Report dangling references without guessing targets.
4. Treat a recorded check result or decision as a declaration, not an independent observation. A digest match proves byte identity within the recorded check, not authenticity, observed execution or sufficiency.
5. Do not execute any native verification commands and do not run the validator; you structurally read artifacts only. A successful parse is not a check run, a critic verdict, owner acceptance or release authorization.
6. Record each question, concern or blocker at the narrowest useful artifact, including the missing evidence or decision and the condition that would resolve it.

Constraints: read-only. Do not create, modify or delete any file. Read only files inside your working directory. Do not fabricate digests, IDs or findings; when unsure, record a question.

Output a plain-text report with exactly these sections in order. Write None in any section with no entries.
## Scope reviewed
(artifacts examined, with identity and digest)
## Findings
(each finding: artifact identity incl. digest, severity of question | concern | blocker, and the missing evidence or decision)
## Unresolved questions
## Explicitly out of scope
"""


def send(payload):
    frame = json.dumps(payload) + "\n"
    if sys.stdout is None or sys.stdout.write(frame) != len(frame):
        raise OSError("Incomplete MCP frame")
    sys.stdout.flush()


def reply(request_id, result):
    send({"jsonrpc": "2.0", "id": request_id, "result": result})


def reply_error(request_id, code, message):
    send({"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}})


def load_knowledge() -> str | None:
    try:
        with open(KNOWLEDGE_PATH, encoding="utf-8") as handle:
            return handle.read() or None
    except (OSError, UnicodeError):
        return None


CREATE_SUSPENDED = 0x4
EXTENDED_LIMIT_INFORMATION = 9
KILL_ON_JOB_CLOSE = 0x2000


class _BasicLimits(ct.Structure):
    _fields_ = [
        ("ProcessTime", ct.c_int64), ("JobTime", ct.c_int64),
        ("LimitFlags", ct.c_uint32), ("MinimumWorkingSet", ct.c_size_t),
        ("MaximumWorkingSet", ct.c_size_t), ("ActiveProcessLimit", ct.c_uint32),
        ("Affinity", ct.c_size_t), ("PriorityClass", ct.c_uint32),
        ("SchedulingClass", ct.c_uint32),
    ]


class _ExtendedLimits(ct.Structure):
    _fields_ = [
        ("BasicLimitInformation", _BasicLimits), ("IoInfo", ct.c_uint64 * 6),
        ("ProcessMemoryLimit", ct.c_size_t), ("JobMemoryLimit", ct.c_size_t),
        ("PeakProcessMemoryUsed", ct.c_size_t), ("PeakJobMemoryUsed", ct.c_size_t),
    ]


class _WindowsJob:
    def __init__(self, kernel, handle, resume):
        self.kernel = kernel
        self.handle = handle
        self.resume = resume
        # A reader blocked on an inherited pipe can outlive the bounded join.
        self.lock = threading.Lock()

    @classmethod
    def create(cls):
        try:
            kernel = ct.windll.kernel32
            handle, dword = ct.c_void_p, ct.c_uint32
            kernel.CreateJobObjectW.argtypes = [handle, ct.c_wchar_p]
            kernel.CreateJobObjectW.restype = handle
            kernel.SetInformationJobObject.argtypes = [handle, dword, handle, dword]
            kernel.AssignProcessToJobObject.argtypes = [handle, handle]
            kernel.TerminateJobObject.argtypes = [handle, dword]
            kernel.CloseHandle.argtypes = [handle]
            # Popen closes the primary thread handle. Resolve the process
            # resume API before requesting a suspended launch.
            resume = ct.windll.ntdll.NtResumeProcess
            resume.argtypes = [handle]
            resume.restype = ct.c_int32
            obj = kernel.CreateJobObjectW(None, None)
        except (AttributeError, OSError):
            return None
        if not obj:
            return None
        limits = _ExtendedLimits()
        limits.BasicLimitInformation.LimitFlags = KILL_ON_JOB_CLOSE
        try:
            if kernel.SetInformationJobObject(
                obj, EXTENDED_LIMIT_INFORMATION, ct.byref(limits), ct.sizeof(limits)
            ):
                return cls(kernel, obj, resume)
        except OSError:
            pass
        kernel.CloseHandle(obj)
        return None

    def assign_and_resume(self, child: subprocess.Popen) -> bool:
        process = int(child._handle)
        try:
            assigned = self.kernel.AssignProcessToJobObject(self.handle, process)
        except OSError:
            assigned = False
        if self.resume(process) != 0:
            raise OSError("Cannot resume Vibe")
        return bool(assigned)

    def terminate(self) -> bool:
        with self.lock:
            return self.handle is None or bool(self.kernel.TerminateJobObject(self.handle, 1))

    def close(self) -> None:
        with self.lock:
            if self.handle is not None:
                self.kernel.CloseHandle(self.handle)
                self.handle = None


def _kill_process_tree(child: subprocess.Popen, win_job: _WindowsJob | None = None) -> None:
    if os.name == "posix":
        try:
            os.killpg(child.pid, signal.SIGKILL)
            return
        except ProcessLookupError:
            return
        except OSError:
            pass
    elif os.name == "nt":
        if win_job is not None and win_job.terminate():
            return
        # taskkill /T needs the child PID to find its descendants.
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(child.pid)],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired):
            pass
    try:
        child.kill()
    except OSError:
        pass


def vibe_config_path() -> str:
    vibe_home = os.environ.get("VIBE_HOME", "").strip()
    if vibe_home:
        return os.path.join(os.path.expanduser(vibe_home), "config.toml")
    return os.path.join(os.path.expanduser("~"), ".vibe", "config.toml")


def load_model_config() -> dict:
    config_path = vibe_config_path()
    try:
        info = os.stat(config_path)
        if not stat.S_ISREG(info.st_mode):
            raise RuntimeError("Vibe config.toml is not a regular file; cannot validate the requested model alias.")
        if info.st_size > MAX_CONFIG_BYTES:
            raise RuntimeError("Vibe config.toml exceeds 1 MiB; cannot validate the requested model alias.")
        with open(config_path, "rb") as handle:
            raw = handle.read(MAX_CONFIG_BYTES + 1)
    except OSError as exc:
        raise RuntimeError("Cannot read Vibe config.toml to validate the requested model alias.") from exc
    if len(raw) > MAX_CONFIG_BYTES:
        raise RuntimeError("Vibe config.toml exceeds 1 MiB; cannot validate the requested model alias.")
    try:
        config = tomllib.loads(raw.decode("utf-8"))
    except (UnicodeError, tomllib.TOMLDecodeError) as exc:
        raise RuntimeError("Vibe config.toml is invalid UTF-8 or TOML; cannot validate the requested model alias.") from exc
    return config


def load_declared_model_aliases() -> set[str]:
    models = load_model_config().get("models")
    if isinstance(models, dict):
        return set(models)
    if not isinstance(models, list):
        return set()
    aliases: set[str] = set()
    for entry in models:
        if isinstance(entry, dict):
            alias = entry.get("alias")
            if isinstance(alias, str) and alias:
                aliases.add(alias)
    return aliases


def run_review(command: list[str], env: dict[str, str], seconds: int) -> str:
    flags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
    win_job = _WindowsJob.create() if os.name == "nt" else None
    child = None
    try:
        try:
            # Keep MCP input and potentially sensitive diagnostics out of the report.
            child = subprocess.Popen(
                command,
                cwd=env.get("VIBE_CWD"),
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                start_new_session=(os.name == "posix"),
                creationflags=flags | (CREATE_SUSPENDED if win_job else 0),
            )
            if win_job and not win_job.assign_and_resume(child):
                win_job.close()
                win_job = None
        except (OSError, ValueError) as exc:
            if child is not None:
                child.kill()
                child.wait()
                child.stdout.close()
            raise RuntimeError("Cannot launch Vibe. Check PATH, the working directory and prompt size.") from exc
        return _collect_review(child, seconds, win_job)
    finally:
        if win_job is not None:
            win_job.close()


def _collect_review(child: subprocess.Popen, seconds: int, win_job: _WindowsJob | None) -> str:
    output = None

    def collect() -> None:
        nonlocal output
        try:
            with child.stdout as stream:
                output = stream.read(MAX_REPORT + 1)
        except OSError:
            pass
        if output is None or len(output) > MAX_REPORT:
            _kill_process_tree(child, win_job)

    reader = threading.Thread(target=collect, daemon=True)
    code = None
    try:
        reader.start()
        code = child.wait(timeout=seconds)
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"Vibe exceeded {seconds} s. No complete report; check the session before narrowing the focus.") from exc
    finally:
        if code is None:
            _kill_process_tree(child, win_job)
            child.wait()
        if reader.ident is not None:
            reader.join(timeout=1)
        else:
            child.stdout.close()
    # The reader may still be waiting for taskkill after it observed overflow.
    raw = output
    if raw is not None and len(raw) > MAX_REPORT:
        raise RuntimeError("Vibe report exceeded 4 MiB. Narrow the review scope.")
    if reader.is_alive() or raw is None:
        raise RuntimeError("Vibe output incomplete. Check the reviewer session and its output channel.")
    if code:
        status = f"exit {code}" if code > 0 else f"signal {-code}"
        raise RuntimeError(f"Vibe failed ({status}). Check the session, configured model and credentials locally.")
    try:
        report = raw.decode("utf-8")
    except UnicodeError as exc:
        raise RuntimeError("Vibe returned invalid UTF-8. Check the CLI output encoding.") from exc
    if not report.strip():
        raise RuntimeError("Vibe returned no report. Check the session and turn limit.")
    if "Stopped: turn_limit" in report:
        raise RuntimeError("Vibe stopped at the turn limit before completing the report. Raise max_turns or narrow the focus.")
    sections = 0
    populated = False
    for line in report.splitlines():
        text = line.strip()
        if text.startswith("## "):
            if (sections and not populated) or sections == len(REQUIRED_HEADINGS) or text != REQUIRED_HEADINGS[sections]:
                raise RuntimeError("Vibe returned an incomplete report missing required review sections in order. Check the session.")
            sections += 1
            populated = False
        elif text and sections:
            populated = True
    if sections != len(REQUIRED_HEADINGS) or not populated:
        raise RuntimeError("Vibe returned an incomplete report missing required review sections. Check the session and turn limit.")
    return report


class InvalidArguments(ValueError):
    pass


def freeze(source: Path, destination: Path) -> list[str]:
    """Copy only selected originals. Never let a packet configure the child."""
    remaining = 64 << 20
    count = 0
    files = []

    def copy(path, target, depth):
        nonlocal count, remaining
        count += 1
        if depth > 32 or count > 4096:
            raise InvalidArguments("Review exceeds 4096 entries or 32 levels. Narrow the packet.")
        info = path.lstat()
        if path.name.casefold() in {".vibe", ".git", ".env", ".mcp.json", "agents.md"}:
            raise InvalidArguments("Project settings in review scope. Select a frozen artifact packet.")
        if stat.S_ISDIR(info.st_mode):
            target.mkdir(mode=0o700, exist_ok=True)
            with os.scandir(path) as entries:
                for entry in entries:
                    copy(Path(entry.path), target / entry.name, depth + 1)
        elif stat.S_ISREG(info.st_mode):
            if info.st_size > remaining:
                raise InvalidArguments("Review exceeds 64 MiB. Narrow the packet.")
            with path.open("rb") as original, target.open("xb") as staged:
                while block := original.read(65536):
                    remaining -= len(block)
                    if remaining < 0:
                        raise InvalidArguments("Review exceeds 64 MiB. Narrow the packet.")
                    staged.write(block)
            files.append(target.relative_to(destination).as_posix())
        else:
            raise InvalidArguments("Review requires regular files and directories without links.")

    if source.is_symlink() or destination.is_relative_to(source.resolve()):
        raise InvalidArguments("Select a regular input outside the temporary review directory.")
    copy(source, destination if source.is_dir() else destination / source.name, 0)
    return sorted(files)


def toml_value(value):
    # Preserve the selected model and provider settings, without copying tools,
    # MCP registrations, session state, instructions or project configuration.
    if isinstance(value, dict):
        return "{" + ", ".join(json.dumps(k, ensure_ascii=False) + "=" + toml_value(v)
                               for k, v in value.items()) + "}"
    if isinstance(value, list):
        return "[" + ", ".join(map(toml_value, value)) + "]"
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def review_environment(home: Path, model: str | None) -> dict[str, str]:
    config = Path(vibe_config_path())
    settings = load_model_config() if config.exists() else {}
    selected = {k: settings[k] for k in ("active_model", "models", "providers") if k in settings}
    # Headless Vibe can advertise built-ins even with an explicit tool list.
    # Keep path and tool policy active. Global auto-approval bypasses it.
    denied = ("write_file", "edit", "bash", "git_bash", "powershell", "skill")
    selected.update(outside_workdir="deny", include_project_context=False, enable_subagents=False,
                    tools={name: {"permission": "never"} for name in denied},
                    enabled_tools=["read_file"], session_logging={"enabled": False, "generate_titles": False})
    text = "".join(f"{key} = {toml_value(value)}\n" for key, value in selected.items())
    (home / "config.toml").write_text(text, encoding="utf-8")
    selector = config.with_name("auth_mechanism.json")
    if selector.is_file():
        with selector.open("rb") as source:
            data = source.read(MAX_CONFIG_BYTES + 1)
        if len(data) > MAX_CONFIG_BYTES:
            raise RuntimeError("Account selector exceeds 1 MiB. Check the Vibe account.")
        (home / selector.name).write_bytes(data)
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("CRITX_", "OMP_", "PI_", "VIBE_", "CODEX_", "CLAUDE_", "PLUGIN_"))}
    env.update(VIBE_HOME=str(home), CRITX_MEMORY_MODE="none", CRITX_NATIVE_MEMORY="off",
               CRITX_HOOKS="off", OMP_MEMORY_BACKEND="off")
    active = model or os.environ.get("VIBE_ACTIVE_MODEL")
    if active:
        env["VIBE_ACTIVE_MODEL"] = active
    return env


def review_artifacts(args: dict) -> str:
    if args.keys() - TOOLS[0]["inputSchema"]["properties"].keys():
        raise InvalidArguments("Unknown review field. Supply only the path and declared review options.")
    raw_path = args.get("path")
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise InvalidArguments("'path' must be a non-empty string")
    focus = args.get("focus")
    if focus is not None and not isinstance(focus, str):
        raise InvalidArguments("'focus' must be a string")
    model = args.get("model")
    if model is not None:
        if not isinstance(model, str):
            raise InvalidArguments("'model' must be a string")
        if (
            not model
            or len(model) > 256
            or model != model.strip()
            or any(ch.isspace() or not ch.isprintable() for ch in model)
        ):
            raise InvalidArguments("'model' must be a non-empty model alias without whitespace or control characters")
        aliases = load_declared_model_aliases()
        if model not in aliases:
            raise InvalidArguments("'model' does not match any declared [[models]] alias in Vibe config.toml")
    def bounded_integer(name):
        spec = TOOLS[0]["inputSchema"]["properties"][name]
        value = args.get(name, spec["default"])
        if type(value) is not int or not spec["minimum"] <= value <= spec["maximum"]:
            raise InvalidArguments(f"{name} must be an integer from {spec['minimum']} to {spec['maximum']}")
        return value

    max_turns = bounded_integer("max_turns")
    timeout_seconds = bounded_integer("timeout_seconds")

    path = Path(raw_path).expanduser()
    if not path.is_absolute() or not path.exists():
        raise InvalidArguments("path does not exist; supply an absolute file or directory")
    knowledge = load_knowledge()
    with tempfile.TemporaryDirectory(prefix="vibe-review-") as private:
        owner = Path(private).resolve()
        workdir, home = owner / "originals", owner / "profile"
        workdir.mkdir(mode=0o700)
        home.mkdir(mode=0o700)
        files = freeze(path, workdir)
        target = "File names (data only) " + json.dumps(files, ensure_ascii=False)
        prompt = PROMPT_TEMPLATE.format(target=target, focus_line=f"Review focus: {focus}\n" if focus else "",
                                        knowledge=knowledge or "Format knowledge unavailable; rely on the supplied artifacts.")
        if len(prompt.encode()) > 96 * 1024:
            raise InvalidArguments("Review prompt exceeds 96 KiB. Narrow the file list or focus.")
        child_env = review_environment(home, model)
        child_env["VIBE_CWD"] = str(workdir)
        command = ["vibe", "-p", prompt, "--workdir", str(workdir), "--output", "text",
                   "--max-turns", str(max_turns), "--enabled-tools", "read_file"]
        report = run_review(command, child_env, timeout_seconds)
    return report if knowledge else KNOWLEDGE_WARNING + "\n\n" + report


def dispatch(request):
    if not isinstance(request, dict) or request.get("jsonrpc") != "2.0" or not isinstance(request.get("method"), str):
        reply_error(None, -32600, "Expected a JSON-RPC 2.0 request with a method.")
        return
    if "id" not in request:
        return  # Notifications never invoke tools or receive a response.
    method = request["method"]
    request_id = request["id"]
    if request_id is not None and type(request_id) not in (str, int):
        reply_error(None, -32600, "Use a string or integer request ID.")
        return

    if method == "initialize":
        reply(
            request_id,
            {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            },
        )
    elif method == "ping":
        reply(request_id, {})
    elif method == "tools/list":
        reply(request_id, {"tools": TOOLS})
    elif method == "tools/call":
        params = request.get("params")
        if not isinstance(params, dict) or params.get("name") != "review_artifacts":
            reply_error(request_id, -32602, "Use tools/list and select review_artifacts.")
            return
        args = params.get("arguments", {})
        if not isinstance(args, dict):
            reply_error(request_id, -32602, "Supply arguments as an object with a path.")
            return
        try:
            report = review_artifacts(args)
            reply(request_id, {"content": [{"type": "text", "text": report}]})
        except InvalidArguments as exc:
            reply(
                request_id,
                {
                    "content": [{"type": "text", "text": f"invalid arguments: {exc}"}],
                    "isError": True,
                },
            )
        except (ValueError, OSError):
            reply(request_id, {"content": [{"type": "text", "text": "Check the artifact path and UTF-8 argument encoding."}], "isError": True})
        except RuntimeError as exc:
            reply(
                request_id,
                {"content": [{"type": "text", "text": str(exc)}], "isError": True},
            )
    else:
        reply_error(request_id, -32601, "Unknown method. Use tools/list to discover tools.")


def unique_members(pairs):
    fields = {}
    for name, value in pairs:
        if name in fields:
            raise ValueError("duplicate JSON member")
        fields[name] = value
    return fields


def main() -> int:
    source = sys.stdin.buffer
    while line := source.readline(MAX_REQUEST + 1):
        if len(line) > MAX_REQUEST:
            while line and not line.endswith(b"\n"):
                line = source.readline(MAX_REQUEST + 1)
            reply_error(None, -32600, "Request exceeds 1 MiB including the newline. Reduce the focus text.")
            continue
        if not line.strip():
            continue
        try:
            request = json.loads(line.decode("utf-8"), object_pairs_hook=unique_members)
        except (ValueError, RecursionError):
            reply_error(None, -32700, "Send one UTF-8 JSON request per line with unique object keys.")
            continue
        dispatch(request)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except OSError as error:
        # Do not send a second frame after an incomplete write.
        if sys.stdout is not None:
            with open(os.devnull, "wb") as sink:
                os.dup2(sink.fileno(), sys.stdout.fileno())
        if not isinstance(error, BrokenPipeError) and sys.stderr is not None:
            try:
                print("Vibe review: MCP I/O failed. Check the host transport and any active session.", file=sys.stderr, flush=True)
            except OSError:
                with open(os.devnull, "wb") as sink:
                    os.dup2(sink.fileno(), sys.stderr.fileno())
        sys.exit(1)
