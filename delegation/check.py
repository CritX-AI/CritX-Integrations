"""Check the shipped delegation routes with Workflow, without starting workers."""

import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import tomllib


TABLE = Path(__file__).resolve().with_name("delegation.toml")
sys.path.insert(0, str(TABLE.parents[1] / "qualification"))
from cli import Diagnostic, Parser, capture, emit, failure, run
from hosts import find_in_absolute_path

CODEX = "codex gpt-6.3-astra"
LUNA = "codex gpt-6-luna"
NEON_REVIEW = "agy gemini-4-neon-xhigh xhigh read isolated"

# General, small, and GPT review effort for each host and preset.
PROFILES = {
    ("pi", "default"): ("high", "medium", "high"),
    ("pi", "deliberate"): ("xhigh", "high", "xhigh"),
    ("omp", "default"): ("high", "medium", "high"),
    ("omp", "deliberate"): ("xhigh", "high", "xhigh"),
    ("codex", "default"): ("high", "medium", "high"),
    ("codex", "deliberate"): ("xhigh", "high", "xhigh"),
    ("agy", "default"): ("high", "medium", "xhigh"),
    ("agy", "deliberate"): ("xhigh", "high", "xhigh"),
    ("claude", "default"): ("high", "high", "high"),
    ("claude", "deliberate"): ("xhigh", "high", "xhigh"),
    ("vibe", "default"): ("high", "medium", "high"),
    ("vibe", "deliberate"): ("xhigh", "high", "xhigh"),
}
HOSTS = {host for host, _ in PROFILES}


def check_table():
    with TABLE.open("rb") as source:
        table = tomllib.load(source)
    defaults = table.get("defaults")
    if not isinstance(defaults, dict) or defaults.get("speed") != "standard":
        raise Diagnostic('Set speed = "standard" in delegation.toml [defaults].')
    hosts = table.get("hosts")
    if not isinstance(hosts, dict) or set(hosts) != HOSTS:
        raise Diagnostic(f"Check delegation.toml hosts. Expected exactly {', '.join(sorted(HOSTS))}.")
    for host, config in hosts.items():
        presets = config.get("presets") if isinstance(config, dict) else None
        expected = {preset for name, preset in PROFILES if name == host}
        if not isinstance(presets, dict) or set(presets) != expected:
            raise Diagnostic(f"Check delegation.toml presets for {host}. Expected exactly {', '.join(sorted(expected))}.")


def expected_roles(host, preset):
    general, small, review = PROFILES[host, preset]
    deliberate = preset == "deliberate"
    writing = "agy gemini-4-neon-xhigh xhigh" if deliberate else "agy gemini-4-neon-high high"
    return {
        "implement": f"{CODEX} {general} write context standard",
        "implement-add": f"{CODEX} max write context standard",
        "implement-visual": f"{CODEX} {general} write context standard",
        "implement-small": f"{CODEX} {small} write context standard",
        "implement-codex": f"{CODEX} {general} write context standard",
        "implement-security": f"codex gpt-6-sol {general} write context standard",
        "implement-kernel": f"{CODEX} max write context standard",
        "formal": f"{CODEX} max write context standard",
        "implement-writing": f"{writing} write context -",
        "review": f"{NEON_REVIEW} -",
        "review-add": f"{NEON_REVIEW} -",
        "review-gpt": f"{CODEX} {review} read isolated standard",
        "review-mistral": f"vibe mistral-5-0-flash {'max' if deliberate else 'high'} read isolated -",
        "critic": "omp profile critx-critic high read isolated -",
        "helper-fast": f"{LUNA} high read isolated fast",
    }


def check_roles(output, host, preset):
    expected = expected_roles(host, preset)
    # Compare columns, not padding, order, or explanatory summaries.
    for line in output.splitlines():
        fields = line.split()
        if not fields or fields[0].startswith("#"):
            continue
        role = fields[0]
        if role not in expected:
            if len(fields) >= 6 and fields[1] in HOSTS:
                raise Diagnostic(f"{host}/{preset}: duplicate or unexpected role. Check delegation.toml against the shipped role list.")
            continue
        want = expected.pop(role).split()
        if fields[1 : 1 + len(want)] != want:
            raise Diagnostic(f"{host}/{preset}: check {role} in delegation.toml; expected {' '.join(want)}.")
    if expected:
        raise Diagnostic(f"{host}/{preset}: missing {', '.join(expected)}. Check the shipped table and Workflow version.")


def delegate_client(binary, root):
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "WINDIR") if k in os.environ}
    env.update(HOME=root, USERPROFILE=root, XDG_STATE_HOME=root, CRITX_WORKSPACE=root,
               APPDATA=root, LOCALAPPDATA=root)

    def delegate(*args):
        try:
            with subprocess.Popen([binary, "delegate", "--config", TABLE, *args], cwd=root, env=env,
                                  stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  bufsize=0) as child:
                return capture(child, 10)[0]
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            operation = "roles" if "roles" in args else "models"
            raise Diagnostic(f"delegate {operation}: {failure(error)}") from error

    return delegate


def check(binary, root):
    check_table()
    delegate = delegate_client(binary, root)
    for host, preset in PROFILES:
        check_roles(delegate("--host", host, "--preset", preset, "roles"), host, preset)
        if preset == "default":
            check_roles(delegate("--host", host, "roles"), host, preset)

    # No host marker: use the table fallback. A one-shot choice must not edit a pin.
    check_roles(delegate("roles"), "omp", "default")
    delegate("--host", "omp", "models", "deliberate")
    check_roles(delegate("roles", "--host", "agy"), "agy", "default")
    check_roles(delegate("roles", "--preset", "auto"), "omp", "default")
    check_roles(delegate("roles", "--preset", "default"), "omp", "default")
    check_roles(delegate("roles"), "omp", "deliberate")
    delegate("models", "auto")
    check_roles(delegate("roles"), "omp", "default")


def main() -> None:
    parser = Parser(description=__doc__)
    parser.add_argument("workflow", nargs="?", type=Path, default=os.environ.get("CRITX_QUALIFICATION_WORKFLOW"),
                        help="Workflow executable (default: CRITX_QUALIFICATION_WORKFLOW or an absolute PATH entry)")
    args = parser.parse_args()
    workflow = args.workflow or find_in_absolute_path("critx-workflow", os.environ.get("PATH", ""))
    if not workflow:
        raise Diagnostic("Pass the critx-workflow executable or put its absolute directory on PATH.")
    with TemporaryDirectory() as root:
        check(Path(workflow).resolve(), root)
    emit(sys.stdout, "Delegation routes and preset pins passed for the shipped table.")


if __name__ == "__main__":
    sys.exit(run("Delegation check", main))
