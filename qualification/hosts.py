"""Finite operations in a fresh HOME. No prompt, host installer or online package manager."""

from contextlib import contextmanager, nullcontext
import hashlib
import io
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import subprocess as sp
import time
import threading
import sys
import windows_job
from contracts import ROOT, read, require, semver
from cli import Diagnostic, capture
from plugins.herdr.ranges import pairs


class Unavailable(Exception):
    pass


def platform_id():
    os_id = {"Linux": "linux", "Windows": "windows", "Darwin": "macos"}[
        platform.system()
    ]
    arch = {"amd64": "x86_64", "aarch64": "arm64"}.get(
        platform.machine().lower(), platform.machine().lower()
    )
    return f"{os_id}-{arch}-" + (
        "wsl2" if "microsoft" in platform.release().lower() else "native"
    )


def stop_group(p: sp.Popen) -> None:
    try:
        os.killpg(p.pid, signal.SIGTERM)
        p.wait(timeout=3)
    except (ProcessLookupError, PermissionError, sp.TimeoutExpired):
        pass
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        if p.poll() is None:
            p.kill()


@contextmanager
def service(args, cwd, env, *, capture=False, rpc=False):
    windows = os.name == "nt"
    flags = sp.CREATE_NEW_PROCESS_GROUP | windows_job.CREATE_SUSPENDED if windows else 0
    with windows_job.job() if windows else nullcontext() as handles:
        p = sp.Popen(
            args, cwd=cwd, env=env, stdin=sp.PIPE,
            stdout=sp.PIPE if capture or rpc else sp.DEVNULL,
            stderr=sp.PIPE if capture else sp.DEVNULL,
            bufsize=0, start_new_session=not windows, creationflags=flags,
        )
        try:
            if windows:
                with windows_job.contained(p, handles):
                    yield p
            else:
                try:
                    yield p
                finally:
                    stop_group(p)
        finally:
            try:
                if p.poll() is None:
                    p.kill()
                p.wait(timeout=5)
            finally:
                for pipe in (p.stdin, p.stdout, p.stderr):
                    if pipe:
                        pipe.close()


def wait(observe):
    end = time.monotonic() + 15
    while time.monotonic() < end:
        value = observe()
        if value:
            return value
        time.sleep(0.1)
    raise Diagnostic("Timed out waiting for host observation. Check the disposable host and required components.")


class Profile:
    directories = {
        "HOME": "home", "USERPROFILE": "home",
        "APPDATA": "config", "LOCALAPPDATA": "local",
        "XDG_CONFIG_HOME": "config", "XDG_DATA_HOME": "data",
        "XDG_STATE_HOME": "state", "XDG_CACHE_HOME": "cache",
        "XDG_RUNTIME_DIR": "runtime",
        "TMPDIR": "tmp", "TEMP": "tmp", "TMP": "tmp",
        "PI_CODING_AGENT_DIR": "agent", "OMP_AGENT_DIR": "agent",
        "CLAUDE_CONFIG_DIR": "claude", "VIBE_HOME": "vibe", "CODEX_HOME": "codex",
    }

    def __init__(self, root: Path):
        self.root = root.resolve(strict=True)
        self.performed_by = {}
        self.observed = {}
        self.env = {
            k: os.environ[k]
            for k in ("PATH", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT",
                      "SYSTEMDRIVE", "PROCESSOR_ARCHITECTURE")
            if k in os.environ
        }
        for key, sub in self.directories.items():
            p = self.root / sub
            p.mkdir(mode=0o700, exist_ok=True)
            self.env[key] = str(p)
        if os.name == "nt":
            self.env["HOMEDRIVE"], self.env["HOMEPATH"] = os.path.splitdrive(self.env["USERPROFILE"])
        else:
            self.env["SHELL"] = "/bin/sh"
        self.env.update(
            LANG="C.UTF-8", TERM="xterm-256color",
            DISABLE_AUTOUPDATER="1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",
            TOKIO_WORKER_THREADS="2",
        )

    def observe(self, operation, actor, detail):
        require(operation not in self.observed and actor in ("host", "harness"), "Duplicate operation or invalid actor")
        self.performed_by[operation] = actor
        self.observed[operation] = (actor, detail)

    def verify(self) -> None:
        if os.name == "nt":
            drive, path = os.path.splitdrive(self.env.get("USERPROFILE", ""))
            if not drive or (self.env.get("HOMEDRIVE"), self.env.get("HOMEPATH")) != (drive, path):
                raise Unavailable("test isolation not established: Windows home redirection mismatch")
            if not os.path.isabs(self.env.get("COMSPEC", "")):
                raise Unavailable("test isolation not established: missing absolute COMSPEC")
        for key in self.directories.keys() | {k for k in self.env if k.startswith("XDG_")}:
            path = Path(self.env.get(key, ""))
            try:
                target = path.resolve(strict=True)
            except (OSError, ValueError, RuntimeError):
                target = None
            if (not path.is_absolute() or target is None or not target.is_dir()
                    or target != self.root / self.directories.get(key, "") or target == self.root):
                raise Unavailable(f"test isolation not established: {key} outside disposable profile")

    def run(self, args, input=None, cwd=None, *, timeout=30):
        with service(args, cwd or self.root, self.env, capture=True) as proc:
            return capture(proc, timeout, input)[0]


def find_in_absolute_path(command, raw_path):
    exe_name = (
        f"{command}.exe"
        if os.name == "nt" and not command.lower().endswith(".exe")
        else command
    )
    for entry in raw_path.split(os.pathsep):
        if not entry:
            continue
        if os.name == "nt" and len(entry) >= 2 and entry[0] == '"' and entry[-1] == '"':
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


def installed(name, p, receipt, host=False, *, absolute_path_only=False):
    command = "claude" if name == "claude-code" else name
    if absolute_path_only:
        exe = find_in_absolute_path(command, p.env.get("PATH", ""))
    else:
        exe = shutil.which(command, path=p.env["PATH"])
    if not exe:
        raise Unavailable(f"{name} not installed")
    try:
        text = p.run([exe, "--version"]).strip()
    except sp.CalledProcessError as e:
        reason = f"exit {e.returncode}" if e.returncode >= 0 else f"signal {-e.returncode}"
        raise Diagnostic(f"{name} --version: version interface unavailable ({reason}); check the installation on PATH.") from e
    m = re.search(
        r"(?<![\w.])v?(\d+\.\d+(?:\.\d+)*(?:-[0-9A-Za-z.]+)?(?:\+[0-9A-Za-z.]+)?)", text
    )
    require(m, f"{name} --version: version interface returned no package version")
    v = m[1]
    require(len(v) <= 128, f"{name} --version: version exceeds 128 characters; check the installation on PATH.")
    if host:
        receipt["host_version"] = v
        p.performed_by["version probe"] = "host"
    else:
        with open(exe, "rb") as f:
            digest = hashlib.file_digest(f, "sha256").hexdigest()
        receipt["products"][name] = {"version": v, "sha256": digest}
    return str(Path(exe).absolute()), v


def herdr(p, exe):
    session = "smoke"
    args = [exe, "--session", session]
    cfg = p.root / "herdr.toml"
    shell = p.env["COMSPEC"] if os.name == "nt" else "/bin/sh"
    cfg.write_text(
        f'onboarding = false\n[terminal]\ndefault_shell = {json.dumps(shell)}\nshell_mode = "non_login"\n[update]\nversion_check = false\nmanifest_check = false\n[session]\nresume_agents_on_restore = false\n'
    )
    help_text = p.run([exe, "--help"])
    config_path = re.search(r"^Config:\s*(.+)$", help_text, re.MULTILINE)
    if not config_path or Path(config_path[1]).resolve() != Path(p.env["XDG_CONFIG_HOME"]).resolve() / "herdr/config.toml":
        raise Unavailable("herdr config path not confirmed inside disposable profile")
    p.env["HERDR_CONFIG_PATH"] = str(cfg)
    # Unix sockets have a 107-byte pathname limit. This process-owned fd is
    # just a short spelling of the same private directory, not a shared link.
    from contextlib import ExitStack

    with ExitStack() as stack:
        config = Path(p.env["XDG_CONFIG_HOME"])
        if os.name == "posix" and len(os.fsencode(config / "herdr/sessions/smoke/herdr.sock")) > 107:
            if sys.platform != "linux":
                raise Unavailable("private herdr socket path too long")
            fd = os.open(config, os.O_RDONLY | os.O_DIRECTORY)
            stack.callback(os.close, fd)
            p.env["XDG_CONFIG_HOME"] = f"/proc/{os.getpid()}/fd/{fd}"
        workspace = p.root / "workspace"
        workspace.mkdir()
        other_cwd = p.root / "other-cwd"
        other_cwd.mkdir()
        resolved_workspace = str(workspace.resolve(strict=True))
        server = stack.enter_context(service(args + ["server"], other_cwd, p.env))

        def ready():
            require(server.poll() is None, "isolated herdr server exited")
            try:
                return p.run(args + ["api", "snapshot"])
            except sp.CalledProcessError:
                return False

        wait(ready)
        try:
            p.run(
                [
                    sys.executable,
                    ROOT / "plugins/herdr/install.py",
                    "--root",
                    workspace,
                    "--destination",
                    p.root / "expanded",
                    "--session",
                    session,
                ]
            )
            p.performed_by["run installer"] = "harness"
            data = json.loads(
                p.run(
                    args
                    + [
                        "workspace",
                        "create",
                        "--cwd",
                        str(other_cwd),
                        "--label",
                        "Compatibility",
                    ],
                    cwd=other_cwd,
                )
            )["result"]
            pane = data["root_pane"]["pane_id"]
            opened = json.loads(
                p.run(
                    args
                    + [
                        "plugin",
                        "pane",
                        "open",
                        "--plugin",
                        "critx.suite",
                        "--entrypoint",
                        "status",
                        "--placement",
                        "split",
                        "--target-pane",
                        pane,
                    ],
                    cwd=other_cwd,
                )
            )
            require(opened.get("ok") is not False, "status pane refused")
            info = opened["result"]["plugin_pane"]
            require(
                info["plugin_id"] == "critx.suite" and info["entrypoint"] == "status",
                "unexpected plugin pane",
            )
            status = info["pane"]["pane_id"]
            for expected in ("CritX suite", resolved_workspace):
                p.run(
                    args
                    + [
                        "pane",
                        "wait-output",
                        status,
                        "--match",
                        expected,
                        "--timeout",
                        "5000",
                    ],
                    cwd=other_cwd,
                )
            p.performed_by["status-pane"] = "host"
            p.observe("inspection", "host", "Herdr displayed the bound status pane from another working directory")
            manifest = p.root / "expanded/herdr-plugin.toml"
            import tomllib
            event, = tomllib.loads(manifest.read_text(encoding="utf-8"))["events"]
            command = [sys.executable, "-I", "-B", str(ROOT / "plugins/herdr/brief.py"),
                       str(Path(p.workflow).resolve()), resolved_workspace, "created"]
            require(event == {"on": "worktree.created", "command": command}, "Unexpected Herdr event binding")
            p.env["HERDR_PLUGIN_EVENT_JSON"] = json.dumps({"data": {"path": resolved_workspace}})
            event_output = p.run(command, cwd=other_cwd)
            require(re.search(r"^Snapshot [a-f0-9]{64}$", event_output, re.M), "Missing Herdr event orientation")
            p.observe("startup", "harness", "invoked the installed worktree.created command for the bound workspace")
            response = json.loads(p.run(args + ["plugin", "pane", "open", "--plugin", "critx.suite",
                "--entrypoint", "brief", "--placement", "split", "--target-pane", pane], cwd=other_cwd))
            brief = response["result"]["plugin_pane"]["pane"]["pane_id"]
            p.run(args + ["pane", "wait-output", brief, "--match", "Affected checks unknown", "--timeout", "5000"])
            require(not list(workspace.iterdir()), "Herdr inspection changed the subject")
            p.observe("affected_checks", "host", "brief pane showed unknown status without writing a journal or dispatching work")
            try:
                p.run(
                    args
                    + [
                        "plugin",
                        "pane",
                        "open",
                        "--plugin",
                        "critx.suite",
                        "--entrypoint",
                        "docs-workflow",
                    ],
                    cwd=other_cwd,
                )
            except sp.CalledProcessError as exc:
                error = json.loads(exc.stderr or exc.stdout)["error"]
                require(
                    error.get("code") == "plugin_pane_not_found",
                    "unexpected unavailable pane response",
                )
                p.performed_by["refuse unavailable docs pane"] = "host"
            else:
                raise Diagnostic("Unavailable documentation pane was offered; check the generated herdr manifest.")
            return "harness ran installer; herdr opened the linked status pane from another working directory, displayed CritX suite with the selected workspace root and refused the unavailable docs pane"
        finally:
            p.run(args + ["server", "stop"])


def model_fixture(p, exe):
    if Path(p.run([exe, "config", "path"]).strip()).resolve() != Path(p.env["PI_CODING_AGENT_DIR"]).resolve():
        raise Unavailable("OMP config path not confirmed inside disposable profile")
    agent = Path(p.env["PI_CODING_AGENT_DIR"])
    (agent / "models.yml").write_text(
        "providers:\n  fixture:\n    baseUrl: http://127.0.0.1:1/v1\n    api: openai-completions\n    apiKey: unused\n    models:\n      - id: local\n        name: Local fixture\n"
    )


def omp_commands(p, exe):
    model_fixture(p, exe)
    unit = p.root / "extension"
    shutil.copytree(ROOT / "plugins/omp", unit)
    p.performed_by["stage extension and model fixture"] = "harness"
    rpc_session(p, "omp",
        [
            exe,
            "--mode",
            "rpc",
            "--offline",
            "--model",
            "fixture/local",
            "--no-session",
            "--no-context-files",
            "--no-skills",
            "--no-extensions",
            "-e",
            unit / "extensions/critx-context.ts",
            "-e",
            unit / "extensions/critx.ts",
        ],
    )
    require(not (p.root / "project/.omp").exists(), "OMP wrote unsolicited project settings")
    p.performed_by["preserve clean project root"] = "host"
    return "OMP advertised /critx, check, accounts, reasoning and model-cap commands over RPC without mutating project settings or starting a model turn"


def pi_commands(p, exe):
    agent = Path(p.env["PI_CODING_AGENT_DIR"])
    model = {"baseUrl": "http://127.0.0.1:1/v1", "api": "openai-completions",
             "apiKey": "unused", "models": [{"id": "local", "name": "Local fixture"}]}
    (agent / "models.json").write_text(json.dumps({"providers": {"fixture": model}}), encoding="utf-8")
    unit = p.root / "extension"
    shutil.copytree(ROOT / "plugins/pi", unit)
    entry = unit / "index.js"
    p.performed_by["stage extension and model fixture"] = "harness"
    rpc_session(p, "pi",
        [exe, "--agent-dir", agent, "--mode", "rpc", "--offline", "--model", "fixture/local",
         "--no-session", "--no-mcp", "--no-context-files", "--no-skills", "--no-extensions",
         "--no-prompt-templates", "-e", entry],
    )
    require(not (agent / "critx-context").exists(), "Pi opened an archive during ephemeral inspection.")
    return "Pi advertised /critx-context over offline RPC in an ephemeral session without a model turn"


def vibe_tools(p, exe):
    python = (
        Path(exe).resolve().with_name("python.exe" if os.name == "nt" else "python")
    )
    if not python.is_file():
        raise Unavailable("selected Vibe installation has no isolated Python loader")
    unit = ROOT / "plugins/vibe"
    target = Path(p.env["VIBE_HOME"]) / "plugins/vibe-review"
    shutil.copytree(unit, target)
    p.performed_by["stage plugin"] = "harness"
    p.run([python, "-I", target / "fixtures/list_tools.py"])
    p.performed_by.update({"discover plugin with Vibe resolver": "harness", "list-tools": "harness",
                           "request unknown tool": "harness", "list review_artifacts and refuse unknown tool": "plugin server"})
    return "harness used Vibe's resolver to discover the plugin and started its server, which listed review_artifacts and refused an unknown tool and a verification request"


def agy_entries(p, exe):
    entries = json.loads(p.run([exe, "plugin", "list", "--json"]))
    p.performed_by["list plugins"] = "host"
    root = p.root.resolve()
    for index, entry in enumerate(entries):
        path = entry.get("path")
        if (
            not isinstance(path, str)
            or not Path(path).is_absolute()
            or not Path(path).resolve().is_relative_to(root)
        ):
            raise Diagnostic(f"Antigravity plugin entry {index} path outside disposable profile; check isolation.")
    return entries


def agy(p, exe, python3):
    u = ROOT / "plugins/agy"
    compat = read(u / "compat.json")
    root = p.root.resolve()
    home_raw = p.env.get("HOME", "")
    home = Path(home_raw).resolve() if home_raw else Path()
    if not home_raw or not home.is_dir() or not home.is_relative_to(root):
        raise Unavailable("Antigravity redirected HOME is not inside disposable profile")
    stage = p.root / "plugin"
    from plugins.agy.install import stage as stage_hook

    interpreter = Path(python3).stem.lower() if os.name == "nt" else "python3"
    stage_hook(stage, interpreter)
    p.performed_by.update({
        "stage plugin": "harness",
        "session": "not_observed",
        "PostToolUse": "not_observed",
        "refusal display": "not_observed",
    })
    agy_entries(p, exe)
    state = home / ".gemini"
    if not state.is_dir() or not state.resolve().is_relative_to(root):
        raise Unavailable("Antigravity state not confirmed inside disposable profile")
    state_root = state.resolve()
    validation = json.loads(p.run([exe, "plugin", "validate", str(stage), "--strict", "--json"]))
    require(
        validation.get("name") == compat["id"]
        and validation.get("components", {}).get("hooks", 0) >= 1,
        "Antigravity plugin validation output mismatch",
    )
    p.performed_by["validate plugin"] = "host"
    p.run([exe, "plugin", "install", str(stage)])
    p.performed_by["install plugin"] = "host"
    entries = agy_entries(p, exe)
    matches = [e for e in entries if e.get("name") == compat["id"]]
    require(
        len(matches) == 1,
        f"installed Antigravity package mismatch: expected one CritX plugin, found {len(matches)}",
    )
    entry = matches[0]
    require(
        entry.get("enabled") is True
        and entry.get("version") == compat["version"]
        and "critx-plan-check" in entry.get("hooks", []),
        "installed Antigravity package mismatch",
    )
    p.performed_by["list enabled plugin"] = "host"
    plugin = Path(entry["path"]).resolve()
    require(
        plugin.is_dir() and plugin.is_relative_to(state_root),
        "Installed Antigravity plugin outside redirected .gemini state. Check profile isolation.",
    )
    hook = read(plugin / "hooks.json")["critx-plan-check"]["PostToolUse"][0]
    require(
        {"write_file", "edit_file"} <= set(hook["matcher"].split("|"))
        and hook["hooks"][0]["command"] == f"{interpreter} -I -B ./hooks/check_plan.py",
        "installed PostToolUse registration mismatch",
    )
    p.performed_by["check installed hook registration"] = "harness"
    fixture = p.root / "fixture"
    shutil.copytree(u / "fixtures/wrong-binding", fixture)
    p.performed_by["stage fixture edit_file event"] = "harness"
    event = {
        "hookEventName": "PostToolUse",
        "cwd": str(fixture),
        "toolCall": {
            "id": "compat-1",
            "name": "edit_file",
            "args": {"Path": str(fixture / "plan.json")},
        },
    }
    p.hook = [python3, "-I", "-B", plugin / "hooks/check_plan.py"]
    p.env["PLUGIN_ROOT"] = str(plugin)
    p.performed_by["PostToolUse"] = "harness"
    stdout = p.run(
        [python3, "-I", "-B", "./hooks/check_plan.py"],
        input=json.dumps(event),
        cwd=plugin,
    )
    try:
        out = json.loads(stdout)
    except ValueError as exc:
        raise Diagnostic("Antigravity hook returned non-JSON stdout. Check the PostToolUse registration.") from exc
    require(
        isinstance(out, dict)
        and set(out.keys()) == {"overwriteResult"}
        and isinstance(out.get("overwriteResult"), str),
        "Wrong hook output schema. Check the PostToolUse overwriteResult field.",
    )
    require_binding_refusal(out["overwriteResult"], "Antigravity")
    p.performed_by["observe binding refusal from hook"] = "harness"
    return (
        "Antigravity validated, installed and listed the plugin as enabled; "
        "the harness checked the installed PostToolUse registration, invoked its "
        "command directly with a fixture edit_file event, and observed the binding "
        "refusal returned by the hook via critx-runners"
    )


CLAUDE_BUILTINS = {
    "cc-plugin-agents-md@builtin",
    "cc-plugin-flag-gate@builtin",
    "cc-plugin-flag@builtin",
    "cc-plugin-plugin-authoring@builtin",
    "cc-plugin-privacy@builtin",
    "cc-plugin-verbs@builtin",
}


def claude_entries(p, exe):
    entries = json.loads(p.run([exe, "plugin", "list", "--json"]))
    p.performed_by["list plugins"] = "host"
    for index, entry in enumerate(entries):
        identity = entry["id"]
        for field in ("installPath", "readFromFolder"):
            path = entry.get(field)
            if field == "readFromFolder" and path is None:
                continue
            if field == "installPath" and path is None and identity in CLAUDE_BUILTINS:
                continue
            if not isinstance(path, str) or not Path(path).is_absolute() or not Path(path).resolve().is_relative_to(p.root):
                raise Diagnostic(f"Claude plugin entry {index} {field} outside disposable profile; check isolation.")
    return entries


def claude(p, exe, node):
    u = ROOT / "plugins/claude-code"
    market = p.root / "marketplace"
    shutil.copytree(u, market)
    p.performed_by.update({"stage marketplace": "harness", "session": "not_observed",
                           "PostToolUse": "not_observed", "refusal display": "not_observed"})
    claude_entries(p, exe)
    state = Path(p.env["CLAUDE_CONFIG_DIR"]) / ".claude.json"
    if not state.is_file() or not state.resolve().is_relative_to(p.root):
        raise Unavailable("Claude state not confirmed inside disposable profile")
    p.run([exe, "plugin", "validate", market])
    p.performed_by["validate marketplace"] = "host"
    p.run([exe, "plugin", "marketplace", "add", market])
    p.performed_by["add marketplace"] = "host"
    p.run([exe, "plugin", "install", "critx-hephaestus@critx-local"])
    p.performed_by["install plugin"] = "host"
    entries = claude_entries(p, exe)
    matches = [e for e in entries if e["id"] == "critx-hephaestus@critx-local"]
    require(len(matches) == 1, f"installed Claude package mismatch: expected one CritX plugin, found {len(matches)}")
    entry = matches[0]
    require(
        entry["enabled"] and entry["version"] == read(u / "compat.json")["version"],
        "installed Claude package mismatch",
    )
    p.performed_by["list enabled plugin"] = "host"
    plugin = Path(entry["installPath"])
    hooks = read(plugin / "hooks/hooks.json")["hooks"]
    require(hooks["PreCompact"][0]["hooks"][0]["command"] == 'node "${CLAUDE_PLUGIN_ROOT}/hooks/pre-compact.cjs"'
            and (plugin / "hooks/pre-compact.cjs").is_file(), "Installed PreCompact registration mismatch.")
    p.performed_by["check PreCompact registration"] = "harness"
    hook = hooks["PostToolUse"][0]
    require(
        "Edit" in hook["matcher"].split("|")
        and hook["hooks"][0]["command"] == 'node "${CLAUDE_PLUGIN_ROOT}/hooks/check-plan.cjs"',
        "installed PostToolUse registration mismatch",
    )
    p.performed_by["check installed hook registration"] = "harness"
    fixture = p.root / "fixture"
    shutil.copytree(u / "fixtures/wrong-binding", fixture)
    p.performed_by["stage fixture Edit event"] = "harness"
    event = {
        "cwd": str(fixture),
        "hook_event_name": "PostToolUse",
        "tool_name": "Edit",
        "tool_input": {"file_path": str(fixture / "plan.json")},
    }
    p.hook = [node, plugin / "hooks/check-plan.cjs"]
    p.guard = [node, plugin / "hooks/lifecycle.cjs"]
    p.env["CLAUDE_PLUGIN_ROOT"] = str(plugin)
    p.performed_by["PostToolUse"] = "harness"
    try:
        p.run([node, plugin / "hooks/check-plan.cjs"], input=json.dumps(event))
    except sp.CalledProcessError as e:
        require(e.returncode == 2, f"Claude hook exit {e.returncode}. Check the binding_mismatch fixture.")
        require_binding_refusal(e.stderr, "Claude")
        p.performed_by["observe binding refusal from hook"] = "harness"
        return (
            "Claude Code validated and added the marketplace, installed the plugin, "
            "and listed it as enabled; the harness checked the installed PostToolUse "
            "registration, invoked its command directly with a fixture Edit event, "
            "and observed the binding refusal returned by the hook via critx-runners"
        )
    raise Diagnostic("Claude hook: wrong binding passed; check the runner and binding_mismatch fixture.")


def hook_python(p: Profile, receipt: dict) -> str:
    version = None
    for name in (("python", "python3") if os.name == "nt" else ("python3",)):
        try:
            executable, version = installed(name, p, receipt, absolute_path_only=True)
        except Unavailable:
            continue
        if semver(version) >= semver("3.11.0"):
            return executable
        receipt["products"].pop(name)
    found = f"; found {version}" if version else ""
    raise Diagnostic("Plan hook needs Python >=3.11 on PATH" + found)


def require_binding_refusal(message: str, host: str) -> None:
    prefix = "Plan check: could not be examined: "
    try:
        report = json.loads(message[len(prefix):]) if message.startswith(prefix) else {}
        rows = report["detail"]["refusals"] if report["exit"] == 2 and not report["detail"].get("omitted") else []
    except (ValueError, KeyError, TypeError, AttributeError):
        rows = []
    refusal = rows[0] if isinstance(rows, list) and len(rows) == 1 else None
    require(isinstance(refusal, dict) and refusal.get("code") == "binding_mismatch"
            and refusal.get("key") == "repo/src/lib.rs" and refusal.get("pointer") == "/scope/subjects/0",
            f"Wrong {host} refusal. Check the runner version and binding_mismatch fixture.")


def codex_registration(p: Profile, exe: str, manifest: Path, command: str) -> None:
    requests = [
        {"id": 0, "method": "initialize", "params": {"clientInfo": {"name": "critx", "version": "0.2.0"},
                                                       "capabilities": {"experimentalApi": True}}},
        {"method": "initialized", "params": {}},
        {"id": 1, "method": "hooks/list", "params": {"cwds": []}},
    ]
    # The app server cancels outstanding RPCs on EOF. Keep stdin open until
    # hooks/list replies, without persisting server notifications or logs.
    with service([exe, "app-server"], p.root, p.env, capture=True) as server:
        server.stdin.write(b"".join(json.dumps(r).encode() + b"\n" for r in requests))
        timer = threading.Timer(15, server.kill)
        timer.start()
        try:
            home = manifest.parent.resolve()
            initialized = False
            remaining = 1024 * 1024
            for _ in range(64):
                line = server.stdout.readline(remaining + 1)
                remaining -= len(line)
                if not line or remaining < 0:
                    break
                frame = json.loads(line)
                if frame.get("id") == 0:
                    initialized = Path(frame["result"]["codexHome"]).resolve() == home
                if frame.get("id") == 1:
                    row, = frame["result"]["data"]
                    hook, = [h for h in row["hooks"] if h["matcher"] == "^apply_patch$"]
                    require(any(h["eventName"] == "preToolUse" and h["enabled"] and "--pre" in h["command"]
                                for h in row["hooks"]), "Missing Codex pre-tool fence")
                    require(initialized and not row["errors"] and hook["enabled"] is True
                            and hook["eventName"] == "postToolUse" and hook["matcher"] == "^apply_patch$"
                            and hook["command"] == command and Path(hook["sourcePath"]).resolve() == manifest,
                            "Check Codex home and PostToolUse registration.")
                    p.performed_by["list hooks"] = "host"
                    return
        finally:
            timer.cancel()
    raise Diagnostic("Codex did not list the staged hook. Check app-server and hooks/list support.")


def stage_codex(p: Profile, interpreter: str) -> tuple[Path, str]:
    unit = ROOT / "plugins/codex"
    manifest = Path(p.env["CODEX_HOME"]) / "hooks.json"
    shutil.copytree(unit / "hooks", manifest.parent / "hooks")
    spec = read(unit / "hooks.json")
    handler = spec["hooks"]["PostToolUse"][0]["hooks"][0]
    if os.name == "nt":
        handler["commandWindows"] = handler["commandWindows"].replace("python ", Path(interpreter).stem + " ", 1)
    manifest.write_text(json.dumps(spec), encoding="utf-8")
    return manifest, handler["commandWindows" if os.name == "nt" else "command"]


def codex(p: Profile, exe: str, interpreter: str) -> str:
    manifest, command = stage_codex(p, interpreter)
    p.performed_by.update({"stage hook": "harness", "session": "not_observed", "refusal display": "not_observed"})
    codex_registration(p, exe, manifest, command)
    p.guard = p.hook = [interpreter, "-I", "-B", manifest.parent / "hooks/check_plan.py"]
    fixture = p.root / "fixture"
    shutil.copytree(ROOT / "plugins/codex/fixtures/wrong-binding", fixture)
    event = {"hook_event_name": "PostToolUse", "cwd": str(fixture), "tool_name": "apply_patch",
             "tool_input": {"command": "*** Begin Patch\n*** Update File: plan.json\n*** End Patch"}}
    output = json.loads(p.run([interpreter, "-I", "-B", manifest.parent / "hooks/check_plan.py"],
                              input=json.dumps(event), cwd=fixture))
    require(isinstance(output, dict) and set(output) == {"systemMessage"}, "Check Codex advisory output.")
    require_binding_refusal(output["systemMessage"], "Codex")
    p.performed_by["post-tool-use-plan-binding"] = "harness"
    return "Codex listed the staged PostToolUse hook. The harness supplied an apply_patch event directly and observed the binding refusal."

def rpc_session(p, host, argv):
    """Use the command-list reply as a boundary between startup and inspection."""
    project = p.root / "project"
    digest = current_manifest(p, project)
    with service(argv, project, p.env, rpc=True) as child:
        timer = threading.Timer(30, child.kill)
        timer.start()
        try:
            with io.BufferedReader(child.stdout) as stream:
                remaining = 4 << 20

                def receive():
                    nonlocal remaining
                    line = stream.readline(remaining + 1)
                    remaining -= len(line)
                    require(remaining >= 0, f"{host}: RPC output exceeded 4 MiB.")
                    if not line:
                        return None
                    frame = json.loads(line.decode("utf-8"), object_pairs_hook=pairs)
                    require(isinstance(frame, dict) and frame.get("type") not in ("extension_error", "agent_start"),
                            f"{host}: invalid RPC frame, extension failure or unexpected model turn.")
                    return frame

                def send(request):
                    data = json.dumps(request).encode() + b"\n"
                    require(child.stdin.write(data) == len(data), f"{host}: incomplete RPC request.")

                orientation_messages(p, host, digest, receive, send)
                child.stdin.close()
                while (frame := receive()) is not None:
                    require(frame.get("type") not in ("response", "prompt_result") and frame.get("method") != "notify",
                            f"{host}: unexpected trailing RPC observation.")
                require(child.wait(timeout=5) == 0, f"{host}: RPC session did not finish normally.")
        finally:
            timer.cancel()


def orientation_messages(p, host, digest, receive, send):
    expected = rf"Snapshot {digest} current\. Checks: [0-9]+\. Retrieve with critx_repo_graph action=brief\."
    listing = "get_commands" if host == "pi" else "get_available_commands"
    brief = "/critx-context brief" if host == "pi" else "/critx-check brief"

    def next_event():
        while True:
            frame = receive()
            require(frame is not None, f"{host}: missing RPC observation.")
            if frame.get("type") in ("response", "prompt_result") or frame.get("method") == "notify":
                return frame

    def notice(pattern):
        frame = next_event()
        require(frame.get("method") == "notify" and re.fullmatch(pattern, frame.get("message", "")),
                f"{host}: missing or out-of-order fixture notice.")

    def response(identifier, command):
        frame = next_event()
        require(frame.get("type") == "response" and frame.get("id") == identifier
                and frame.get("command") == command and frame.get("success") is True,
                f"{host}: missing or mismatched {identifier} response.")
        return frame

    def prompt(identifier, message, pattern):
        send({"type": "prompt", "message": message, "id": identifier})
        notice(pattern)
        response(identifier, "prompt")
        if host == "omp":
            done = next_event()
            require(done.get("type") == "prompt_result" and done.get("id") == identifier
                    and done.get("agentInvoked") is False and done.get("status") == "completed",
                    "OMP did not complete the matching command without a model turn.")

    notice(expected)
    send({"type": listing, "id": "list"})
    commands = response("list", listing)["data"]["commands"]
    if host == "pi":
        matches = [c for c in commands if c["name"] == "critx-context"]
        require(len(matches) == 1 and matches[0]["source"] == "extension"
                and Path(matches[0]["sourceInfo"]["path"]).resolve() == p.root / "extension/index.js",
                "Pi did not advertise /critx-context from the staged extension.")
    else:
        require({"critx", "critx-check", "codex", "reasoning", "critx-context"} <= {c["name"] for c in commands},
                "OMP did not advertise standalone commands.")
    p.performed_by["list-commands"] = "host"
    p.observe("startup", "host", "RPC session displayed the current fixture manifest and brief handle before inspection")
    prompt("inspect", brief, expected)
    p.observe("inspection", "host", "RPC brief command returned the same session snapshot without a model turn")
    if host == "omp":
        prompt("affected", "/critx-check affected",
               rf"Snapshot {digest}\. [0-9]+ changed keys, [0-9]+ affected cells\. Preview only\. Inspect critx_workflow_verify action=plan\.")
        require(not (p.root / "project/.critx/verify").exists(), "OMP dispatched work during the preview.")
        p.observe("affected_checks", "host", "/critx-check affected previewed the fixture without dispatch")


def current_manifest(p, root):
    brief = json.loads(p.run([p.workflow, "repo-graph", "brief", "--root", root], cwd=root))
    require(brief["format"] == "critx.repo-brief/1" and re.fullmatch("[0-9a-f]{64}", brief["manifest_sha256"]),
            "Check the Workflow RepoBrief reader.")
    return brief["manifest_sha256"]


def caller_mcp(p, root, *, plan=False):
    """Call the workspace surface directly. No native session credit."""
    requests = [
        {"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25",
         "capabilities": {}, "clientInfo": {"name": "qualification", "version": "1"}}},
        {"method": "notifications/initialized"},
        {"id": 2, "method": "tools/call", "params": {"name": "critx_workflow_verify" if plan else "critx_repo_graph",
         "arguments": {"action": "plan" if plan else "brief"}}},
    ]
    wire = "".join(json.dumps(dict(r, jsonrpc="2.0")) + "\n" for r in requests)
    frames = [json.loads(line) for line in p.run([p.workflow_mcp, "--root", root], input=wire, cwd=root).splitlines()]
    result, = [f["result"] for f in frames if f.get("id") == 2]
    require(not result["isError"], "Workflow refused the calling client's workspace request")
    data = result["structuredContent"]
    if plan:
        require(data["incremental"] is True and data["snapshot"] == current_manifest(p, root)
                and not (root / ".critx/verify").exists(), "MCP preview and current snapshot disagree")
        p.observe("affected_checks", "harness", "calling client previewed the changed snapshot via Workflow MCP without dispatch")
    else:
        brief = data["result"]
        require(brief["format"] == "critx.repo-brief/1" and brief["manifest_sha256"] == current_manifest(p, root),
                "MCP brief and current snapshot disagree")
        p.observe("startup", "harness", "calling client retrieved the current brief directly via Workflow MCP")


def assignment(p, root):
    # Same canonical worker row as repo-graph partition. Pin it outside the subject.
    row = dict(wave=1, task_ids=["edit"], worktree_id="worker-edit", base="1"*40,
               write_allowed=["source.txt"], read_only=["other.txt"], finalizer_only=["Cargo.lock"],
               inputs_sha256="2"*64, required_checks=[])
    digest = hashlib.sha256(json.dumps(row, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    file = p.root / "assignment.json"
    file.write_text(json.dumps(dict(row, fence_sha256=digest)), encoding="utf-8")
    p.env.update(CRITX_WRITE_FENCE=str(file), CRITX_WRITE_FENCE_SHA256=digest, CRITX_WORKTREE_ROOT=str(root))


def mutation_event(p, host, root, stage, key):
    pre = stage == "PreToolUse"
    if host in ("pi", "omp"):
        # Invoke the same editor adapter as the extension, outside the host.
        module = "worktree.ts" if host == "pi" else "critx/worktree.ts"
        script = p.root / "extension/extensions" / module
        name = "mutation" if host == "pi" else "fileEvent"
        body = f"""import {{ {name} as edit }} from {json.dumps(script.as_uri())};
        try {{ edit({{toolName:'write', input:{{path:{json.dumps(key)}}}}}, process.cwd(), {json.dumps(pre)});
          console.log('accepted'); }} catch {{ console.log('refused'); }}"""
        command = ["node", "--input-type=module"] if host == "pi" else ["bun", "--no-install"]
        result = p.run([*command, "-e", body], cwd=root).strip()
        require(result in ("accepted", "refused"), f"{host}: unexpected editor response")
        return result == "accepted"
    if host == "agy":
        event = {"hookEventName": stage, "cwd": str(root),
                 "toolCall": {"name": "write_file", "args": {"Path": str(root / key)}}}
        argv = p.hook + (["--pre"] if pre else [])
    else:
        event = {"hook_event_name": stage, "cwd": str(root), "tool_name": "Write", "tool_input": {"file_path": key}}
        if host == "codex":
            event.update(tool_name="apply_patch", tool_input={"command": f"*** Begin Patch\n*** Update File: {key}\n*** End Patch"})
        argv = (p.guard if pre else p.hook) + (["--pre"] if pre else [])
    try:
        output = p.run(argv, input=json.dumps(event), cwd=root)
    except sp.CalledProcessError as e:
        if pre and host == "claude-code" and e.returncode == 2 and "Write refused." in e.stderr:
            return False
        raise
    if host == "claude-code":
        require(not output, "Unexpected Claude file hook output")
        return True
    result = json.loads(output)
    if not result:
        return True
    require(pre and (result.get("decision") == "block" if host == "agy"
                     else result["hookSpecificOutput"]["permissionDecision"] == "deny"),
            "Unexpected file hook response")
    return False


def exercise_lifecycle(p, host):
    if host == "herdr":
        return
    root = p.root / "lifecycle"
    root.mkdir()
    source = root / "source.txt"
    source.write_bytes(b"before")
    other = root / "other.txt"
    other.write_bytes(b"unchanged")
    before = current_manifest(p, root)
    source.write_bytes(b"current")
    if host in ("codex", "vibe"):
        caller_mcp(p, root)
    if host in ("agy", "claude-code"):
        argv = p.hook if host == "agy" else p.guard
        field = "hookEventName" if host == "agy" else "hook_event_name"
        event = {field: "SessionStart", "cwd": str(root)}
        result = json.loads(p.run([*argv, "--start"], input=json.dumps(event), cwd=root))
        message = (result["injectSteps"][0]["systemMessage"]["systemMessage"] if host == "agy"
                   else result["hookSpecificOutput"]["additionalContext"])
        current = current_manifest(p, root)
        require(current != before and message == f"Snapshot {current} current. Retrieve with critx_repo_graph action=brief.",
                "Startup reused a stale brief or exposed non-envelope text")
        p.observe("startup", "harness", "installed SessionStart command replaced a stale snapshot with a digest and retrieval handle")
    if host == "vibe":
        source.write_bytes(b"changed")
        caller_mcp(p, root, plan=True)
        return
    assignment(p, root)
    require(mutation_event(p, host, root, "PreToolUse", source.name)
            and not mutation_event(p, host, root, "PreToolUse", other.name)
            and other.read_bytes() == b"unchanged" and source.read_bytes() == b"current",
            f"{host}: an assigned or forbidden destination was misclassified")
    p.observe("write_prevention", "harness", "adapter admitted the assigned key and refused a read-only key before mutation")
    source.write_bytes(b"changed")
    for _ in range(2):
        require(mutation_event(p, host, root, "PostToolUse", source.name), "Post-tool request failed")
    queue = read(root / ".critx/cache/affected.json")
    require(queue["snapshot"] == current_manifest(p, root) and queue["keys"] == [source.name]
            and queue["status"] == "pending" and queue["request"] == {"action": "run", "incremental": True},
            f"{host}: duplicate events did not yield one pending incremental request")
    if host != "omp":
        p.observe("affected_checks", "harness", "one changed key and one pending incremental request after duplicate editor notifications")
