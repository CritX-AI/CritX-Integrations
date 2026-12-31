#!/usr/bin/env python3
"""Run a Claude Code print turn through a temporary local Codex proxy."""

from collections.abc import Iterator
from contextlib import contextmanager
import os
from pathlib import Path
import signal
import socket
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "qualification"))
from cli import Diagnostic, Parser, capture, emit, run
from hosts import find_in_absolute_path, service

MODEL = "gpt-6-luna"
SPEEDS = ("standard", "fast", "ultrafast")


def binary(name: str, env: dict[str, str]) -> str:
    path = find_in_absolute_path(name, env.get("PATH", ""))
    if not path:
        raise Diagnostic(f"Install {name} on an absolute PATH entry.")
    return path


@contextmanager
def proxy(cwd: Path, env: dict[str, str], speed: str = "fast") -> Iterator[dict[str, str]]:
    if speed not in SPEEDS:
        raise Diagnostic("Choose standard, fast or ultrafast for GPT speed.")
    proxy_env = dict(env)
    if speed == "standard":
        proxy_env.pop("CCP_CODEX_SERVICE_TIER", None)
    else:
        proxy_env["CCP_CODEX_SERVICE_TIER"] = speed
    address = "127.0.0.1"
    with socket.socket() as reservation:
        reservation.bind((address, 0))
        port = reservation.getsockname()[1]
    command = [binary("claude-code-proxy", env), "serve", "--port", str(port), "--no-monitor"]
    with service(command, cwd, proxy_env) as child:
        deadline = time.monotonic() + 15
        while child.poll() is None and time.monotonic() < deadline:
            try:
                with socket.create_connection((address, port), timeout=.25):
                    break
            except OSError:
                time.sleep(.1)
        else:
            raise Diagnostic("GPT proxy did not start on loopback. Check claude-code-proxy serve.")
        if child.poll() is not None:
            raise Diagnostic("GPT proxy exited during startup. Check its installation.")
        client_env = {**env, "ANTHROPIC_BASE_URL": f"http://{address}:{port}",
                      "ANTHROPIC_AUTH_TOKEN": "critx-proxy", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"}
        client_env.pop("CCP_CODEX_SERVICE_TIER", None)
        yield client_env


def claude_args(exe: str, prompt: str, model: str) -> list[str]:
    return [exe, "-p", "--no-session-persistence", "--model", model, "--tools", "",
            "--strict-mcp-config", "--plugin-dir", str(Path(__file__).resolve().parents[1] / "plugins/critx-hephaestus"),
            "--", prompt]


def terminate(_signum: int, _frame: object) -> None:
    raise SystemExit(143)


def main() -> int:
    parser = Parser(description=__doc__)
    parser.add_argument("--model", default=MODEL, choices=[MODEL, "gpt-6.3-astra"])
    parser.add_argument("--speed", choices=SPEEDS, default="fast", help="GPT service tier (default: fast)")
    parser.add_argument("prompt")
    args = parser.parse_args()
    env = dict(os.environ)
    for key in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"):
        env.pop(key, None)
    command = claude_args(binary("claude", env), args.prompt, args.model)
    with proxy(Path.cwd(), env, args.speed) as local:
        with service(command, Path.cwd(), local, capture=True) as child:
            output, _ = capture(child, 180)
    emit(sys.stdout, output, end="")
    return 0


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, terminate)
    sys.exit(run("Claude GPT turn", main))
