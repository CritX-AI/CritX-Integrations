#!/usr/bin/env python3
"""Check all plugin cases. Only --live-models sends prompts to providers."""

import base64
from contextlib import nullcontext
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import subprocess as sp
import sys
import tempfile
import time

from cli import Diagnostic, Parser, capture, catalog_bytes, emit, failure, run
from contracts import (ROOT, OPERATIONS, catalog_digest, declaration, harness_digest,
                       read, receipt_matches, unit_digest)
from hosts import Profile, Unavailable, hook_python, platform_id, service, stage_codex
from plugins.agy.install import stage as stage_agy

sys.path.insert(0, str(ROOT / "plugins/claude-code/scripts"))
from with_gpt_proxy import MODEL, binary, claude_args, proxy, terminate

MODELS = {"agy": "gemini-4-neon-high", "codex": MODEL, "vibe": "mistral-5-0-flash",
          "claude-code": MODEL, "pi": f"openai-codex/{MODEL}", "omp": f"openai-codex/{MODEL}"}


def private_file(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with path.open("xb") as target:
        if os.name == "posix":
            os.fchmod(target.fileno(), 0o600)
        target.write(data)


def codex_access(auth: dict) -> dict:
    # Only the existing access credential crosses into a different client.
    # The expiration hint avoids asking that client to rotate the login.
    tokens = auth["tokens"]
    access, account = tokens["access_token"], tokens["account_id"]
    if not isinstance(access, str) or not isinstance(account, str) or not account:
        raise Diagnostic("Check the signed-in Codex account.")
    expiry = json.loads(base64.urlsafe_b64decode(access.split(".")[1] + "==="))["exp"]
    if type(expiry) is not int or expiry <= time.time() + 180:
        raise Diagnostic("Codex access expires before the turn deadline. Check the Codex login.")
    return {"access": access, "accountId": account, "expires": expiry * 1000, "refresh": ""}


def stage_auth(host: str, p: Profile) -> None:
    if host in ("agy", "vibe"):
        # Native account keyrings are addressed through the existing desktop bus.
        if "DBUS_SESSION_BUS_ADDRESS" in os.environ:
            p.env["DBUS_SESSION_BUS_ADDRESS"] = os.environ["DBUS_SESSION_BUS_ADDRESS"]
        if host == "vibe":
            if "MISTRAL_API_KEY" in os.environ:
                p.env["MISTRAL_API_KEY"] = os.environ["MISTRAL_API_KEY"]
            else:
                home = Path(os.environ.get("VIBE_HOME", Path.home() / ".vibe"))
                private_file(Path(p.env["VIBE_HOME"]) / "auth_mechanism.json", catalog_bytes(home / "auth_mechanism.json"))
        else:
            config = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
            scope = Path("antigravity/credential-user-scope")
            if (config / scope).is_file():
                private_file(Path(p.env["XDG_CONFIG_HOME"]) / scope, catalog_bytes(config / scope))
        return
    home = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
    auth = json.loads(catalog_bytes(home / "auth.json"))
    credential = codex_access(auth)
    if host == "codex":
        auth["tokens"]["refresh_token"] = ""
        private_file(Path(p.env["CODEX_HOME"]) / "auth.json", json.dumps(auth).encode())
    elif host == "pi":
        record = {"openai-codex": {"type": "oauth", **credential}}
        private_file(Path(p.env["PI_CODING_AGENT_DIR"]) / "auth.json", json.dumps(record).encode())
    elif host == "omp":
        record = {"version": 1, "credentials": [{"provider": "openai-codex", "credential": {"type": "oauth", **credential}}]}
        p.run([binary("omp", p.env), "auth", "import", "-"], input=json.dumps(record))
    elif host == "claude-code":
        private_file(Path(p.env["XDG_CONFIG_HOME"]) / "claude-code-proxy/codex/auth.json", json.dumps(credential).encode())


def turn_args(host: str, exe: str, prompt: str) -> list[str]:
    model = MODELS[host]
    if host == "codex":
        return [exe, "exec", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only",
                "--color", "never", "--model", model, "-c", "project_doc_max_bytes=0", prompt]
    if host == "agy":
        return [exe, "--no-server", "--model", model, "--mode", "plan", "--disable-slash-commands", "-p", prompt]
    if host == "vibe":
        return [exe, "--model", model, "--max-turns", "1", "--enabled-tools", "read_file", "--output", "text", "-p", prompt]
    if host == "claude-code":
        return claude_args(exe, prompt, model)
    common = [exe, "-p", "--no-session", "--offline", "--model", model, "--no-context-files",
              "--no-skills", "--no-extensions"]
    if host == "pi":
        return [*common, "--no-mcp", "--no-tools", "--no-prompt-templates", "-e", str(ROOT / "plugins/pi/index.js"), prompt]
    extensions = ROOT / "plugins/omp/extensions"
    return [*common, "--tools", "read", "-e", str(extensions / "critx-context.ts"),
            "-e", str(extensions / "critx.ts"), prompt]


def verify_reply(output: str, expected: str) -> None:
    if output.strip() != expected:
        raise Diagnostic("Unexpected model reply. Check the requested model and print mode.")


def live(host: str, work: Path) -> None:
    with tempfile.TemporaryDirectory(dir=work, prefix="turn-") as tmp:
        p = Profile(Path(tmp))
        p.verify()
        cwd = p.root / "project"
        cwd.mkdir(mode=0o700)
        p.env.update(CRITX_NATIVE_MEMORY="off", CRITX_MEMORY_MODE="none", CRITX_HOOKS="off",
                     OMP_MEMORY_BACKEND="off", GIT_CEILING_DIRECTORIES=str(p.root),
                     AGY_CLI_DISABLE_AUTO_UPDATE="1", PI_AUTH_NO_BORROW="1")
        exe = binary("claude" if host == "claude-code" else host, p.env)
        if host in ("codex", "agy"):
            interpreter = hook_python(p, {"products": {}})
            if host == "codex":
                stage_codex(p, interpreter)
            else:
                plugin = p.root / "plugin"
                stage_agy(plugin, Path(interpreter).stem.lower())
                p.run([exe, "plugin", "install", plugin])
        elif host == "vibe":
            shutil.copytree(ROOT / "plugins/vibe", Path(p.env["VIBE_HOME"]) / "plugins/vibe-review")
        elif host == "omp":
            private_file(Path(p.env["OMP_AGENT_DIR"]) / "config.yml", b"memory:\n  backend: off\n")
        stage_auth(host, p)
        expected = "CRITX_OK_" + secrets.token_hex(5)
        command = turn_args(host, exe, f"Use no tools. Reply with exactly {expected} and nothing else.")
        with proxy(cwd, p.env) if host == "claude-code" else nullcontext(p.env) as env:
            with service(command, cwd, env, capture=True) as child:
                output, _ = capture(child, 180)
            verify_reply(output, expected)


def compat(unit: str, catalog: Path, work: Path) -> bool:
    receipts = work / "receipts"
    receipts.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=receipts) as tmp:
        command = [sys.executable, ROOT / "ci/compat", unit, "--catalog", catalog,
                   "--work", work, "--receipts", tmp]
        try:
            with service(command, ROOT, dict(os.environ), capture=True) as child:
                output, _ = capture(child, 180)
            emit(sys.stdout, output.strip().replace(tmp + os.sep, ""))
            rows = [read(path) for path in Path(tmp).glob("*.json")]
        finally:
            for path in Path(tmp).glob("*.json"):
                path.rename(receipts / path.name)
    d = declaration(unit)
    digests = unit_digest(unit), harness_digest(), catalog_digest(catalog)
    expected = [(h, op) for h in d["hosts"] for op in h["operations"]]
    return len(rows) == len(expected) and all(
        sum(receipt_matches(r, unit, d, h, op, platform_id(), *digests) for r in rows) == 1
        for h, op in expected
    )


def main() -> int:
    parser = Parser(description=__doc__)
    parser.add_argument("--catalog", type=Path, default=os.environ.get(
        "CRITX_CASE_CATALOG", ROOT.parent / "critx-workflow/crates/critx-runners/catalog/cases"))
    parser.add_argument("--live-models", action="store_true", help="send a short exact-reply prompt to each model host")
    parser.add_argument("--host", choices=[key for key, _ in OPERATIONS.values()])
    options = parser.parse_args()
    work = ROOT / ".scratch/live"
    work.mkdir(parents=True, mode=0o700, exist_ok=True)
    failures = 0
    for unit, (host, _) in OPERATIONS.items():
        if options.host and options.host != host:
            continue
        try:
            if not compat(unit, options.catalog.resolve(), work):
                failures += 1
                continue
            if options.live_models and host in MODELS:
                live(host, work)
                emit(sys.stdout, f"live passed: {host} {MODELS[host]} exact reply")
        except (Unavailable, OSError, ValueError, KeyError, TypeError, IndexError, RecursionError, sp.SubprocessError) as error:
            failures += 1
            emit(sys.stderr, f"failed: {host} — {failure(error)}")
    return int(bool(failures))


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, terminate)
    sys.exit(run("Live harnesses", main))
