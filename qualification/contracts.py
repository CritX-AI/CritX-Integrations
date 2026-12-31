"""Trusted unit operations and native metadata; declarations never select an argv."""

import hashlib
import json
import os
import re
import sys
import tomllib
from pathlib import Path
from cli import Diagnostic, catalog_bytes

ROOT = Path(__file__).resolve().parents[1]
# The runner selects a case by its native entry point. Its lifecycle operations
# are fixed here, never supplied by a case file or a plugin declaration.
READ = ("startup", "affected_checks", "inspection")
EDIT = (*READ, "write_prevention")
OPERATIONS = {
    "plugins/agy": ("agy", {"agy": EDIT}),
    "plugins/claude-code": ("claude-code", {"claude-code": EDIT}),
    "plugins/codex": ("codex", {"codex": EDIT}),
    "plugins/herdr": ("herdr", {"herdr": READ}),
    "plugins/vibe": ("vibe", {"vibe": READ}),
    "plugins/omp": ("omp", {"omp": EDIT}),
    "plugins/pi": ("pi", {"pi": EDIT}),
}
ENTRY_POINTS = {"agy": "PostToolUse", "claude-code": "PostToolUse",
                "codex": "post-tool-use-plan-binding", "herdr": "status-pane",
                "vibe": "list-tools", "omp": "list-commands", "pi": "list-commands"}

# Only these operations run inside the host. The remaining declared operations
# are direct harness calls, even when the host installed or listed the plugin.
HOST_OPERATIONS = {
    "plugins/herdr": ("affected_checks", "inspection"),
    "plugins/omp": READ,
    "plugins/pi": ("startup", "inspection"),
}
MCP_OPERATIONS = {"plugins/codex": ("startup",), "plugins/vibe": ("startup", "affected_checks")}


# The independently installable herdr plugin ships the SemVer comparator.
sys.path.insert(0, str(ROOT))
from plugins.herdr.ranges import in_range, read, semver


def require(ok: object, message: str) -> None:
    if not ok:
        raise Diagnostic(message)


def native(unit, d):
    base = ROOT / unit

    def ident(m, key="name"):
        require(
            (m[key], m["version"]) == (d["id"], d["version"]),
            f"{unit}: native ID/version disagree",
        )

    hosts = {h["id"]: h for h in d["hosts"]}
    _, operations = OPERATIONS[unit]
    require(
        len(hosts) == len(d["hosts"]) and hosts.keys() == operations.keys(),
        f"{unit}: native hosts disagree",
    )
    for host, operations_for_host in operations.items():
        require(set(hosts[host]["operations"]) == set(operations_for_host),
                f"{unit}: lifecycle operation mismatch")
    require(d["kind"] == "plugin", f"{unit}: wrong kind")
    expected_api = {
        "plugins/omp": "ExtensionAPI",
        "plugins/pi": "ExtensionAPI",
        "plugins/codex": "codex.hooks/1",
        "plugins/herdr": "herdr-plugin.toml",
    }
    if unit in expected_api:
        require(
            all(h["api"] == expected_api[unit] for h in hosts.values()),
            f"{unit}: host API mismatch",
        )
    if unit == "plugins/agy":
        ident(read(base / "plugin.json"))
        hooks = read(base / "hooks.json")
        require(
            hosts["agy"]["api"] == "PostToolUse" and isinstance(hooks, dict)
            and {"SessionStart", "PreToolUse", "PostToolUse"} <= hooks["critx-plan-check"].keys()
            and any(
                isinstance(spec, dict) and hosts["agy"]["api"] in spec
                for spec in hooks.values()
            ),
            "Antigravity hook API mismatch",
        )
    elif unit == "plugins/codex":
        registrations = read(base / "hooks.json")["hooks"]
        hook, shell = registrations["PostToolUse"]
        require("apply_patch" in registrations["PreToolUse"][0]["matcher"] and "Bash" in shell["matcher"],
                "Codex fence or shell registration mismatch")
        handler, = hook["hooks"]
        require(d["id"] == "critx-codex-hooks" and hook["matcher"] == "^apply_patch$"
                and handler["type"] == "command" and (base / "hooks/check_plan.py").is_file()
                and all("hooks/check_plan.py" in handler[key] for key in ("command", "commandWindows")),
                "Codex PostToolUse registration mismatch")
    elif unit == "plugins/claude-code":
        market = read(base / ".claude-plugin/marketplace.json")["plugins"]
        require(len(market) == 1, "expected one Claude plugin")
        ident(market[0])
        ident(read(base / "plugins/critx-hephaestus/.claude-plugin/plugin.json"))
        registered = read(base / "plugins/critx-hephaestus/hooks/hooks.json")["hooks"]
        require(
            hosts["claude-code"]["api"] == "PostToolUse"
            and {"SessionStart", "PreToolUse", "PostToolUse", "PreCompact"} <= registered.keys(),
            "Claude hook API mismatch",
        )
    elif unit == "plugins/herdr":
        m = tomllib.loads((base / "herdr-plugin.toml").read_text())
        require(
            m["id"] == d["id"]
            and m["version"] == "{{version}}"
            and any(p["id"] == "brief" for p in m["panes"])
            and any(e["on"] == "worktree.created" for e in m["events"])
            and hosts["herdr"]["range"]["lower"] == m["min_herdr_version"]
            and hosts["herdr"]["range"]["lower_inclusive"],
            "herdr template ID/version/minimum mismatch",
        )
        # The native manifest names the host operating systems, not test targets.
        platforms = hosts["herdr"].get("platforms")
        expected = {p.split("-")[0] for p in platforms} if platforms else {"linux", "macos", "windows"}
        require(set(m["platforms"]) == expected, "herdr native platform declaration mismatch")
    elif unit == "plugins/vibe":
        m = read(base / "plugin.json")
        ident(m)
        require(
            hosts["vibe"]["api"]
            == "ai.mistral.vibe/"
            + str(m["extensions"]["ai.mistral.vibe"]["schemaVersion"]),
            "Vibe API mismatch",
        )
    elif unit == "plugins/omp":
        ident(read(base / "extensions/package.json"))
    elif unit == "plugins/pi":
        manifest = read(base / "package.json")
        ident(manifest)
        require(manifest["pi"]["extensions"] == ["./index.js"] and (base / "index.js").is_file(),
                "Pi extension entry point mismatch")


def declaration(unit):
    try:
        from jsonschema import Draft202012Validator
    except ImportError as error:
        raise Diagnostic("The declaration checker needs jsonschema. Use the environment from qualification/requirements.txt.") from error

    d = read(ROOT / unit / "compat.json")
    validator = Draft202012Validator(read(ROOT / "qualification/compat.schema.json"))
    error = next(validator.iter_errors(d), None)
    if error:
        field = error.json_path
        if error.validator == "required":
            missing = next(key for key in error.validator_value if key not in error.instance)
            field += "." + missing
        raise Diagnostic(f"{unit}/compat.json {field}: check {error.validator} in compat.schema.json.")
    semver(d["version"])
    native(unit, d)
    for row in d["hosts"] + d["required"] + d["optional"]:
        r = row["range"]
        in_range(r, r.get("exact", r.get("lower")))
    return d


def case_directory(path):
    root = Path(path)
    return root / "cases" if (root / "cases").is_dir() else root


def catalog_rows(path):
    path = case_directory(path)
    rows = {}
    for file in sorted(path.glob("*.toml")):
        row = tomllib.loads(catalog_bytes(file).decode("utf-8"))
        key = row["id"]
        require(key not in rows, f"duplicate case {key}; use unique IDs in the runner catalog.")
        rows[key] = row
    if not rows:
        raise Diagnostic("No runner cases found. Set --catalog to the directory containing the case TOML files.")
    return rows


def cases(unit, d, rows):
    key, operations = OPERATIONS[unit]
    ops = {host: ENTRY_POINTS[host] for host in operations}
    selected = {i: r for i, r in rows.items() if r["unit"] == key}
    expected = ", ".join(f"{key}/{h}/{op}" for h, op in ops.items())
    faults = []
    for i in sorted(set(d["cases"]) | selected.keys()):
        r = rows.get(i)
        if not r:
            faults.append(
                f"{i}: absent from runner catalog (expected unit/host/operation {expected})"
            )
        elif r["unit"] != key or ops.get(r["host"]) != r["operation"]:
            faults.append(
                f"{i}: unit/host/operation {r['unit']}/{r['host']}/{r['operation']}; expected {expected}"
            )
        elif i not in d["cases"]:
            faults.append(f"{i}: required catalog case omitted")
    for host, op in ops.items():
        if not any(
            r["host"] == host and r["operation"] == op for r in selected.values()
        ):
            faults.append(f"missing catalog operation {key}/{host}/{op}")
    if faults:
        raise Diagnostic("Check compat.json against the runner catalog: " + "; ".join(faults[:4]) +
                         (f"; {len(faults) - 4} more discrepancies" if len(faults) > 4 else ""))
    return selected


def unit_digest(unit):
    tree = hashlib.sha256()
    for directory, dirs, files in os.walk(ROOT / unit):
        dirs[:] = sorted(
            n for n in dirs if n not in ("node_modules", "__pycache__", "target")
        )
        for name in sorted(files):
            if name.endswith(".pyc"):
                continue
            file = Path(directory) / name
            if file == ROOT / unit / "compat.json":
                declaration = read(file)
                declaration.pop("maintainers")
                content = json.dumps(declaration, sort_keys=True, separators=(",", ":")).encode()
            else:
                content = file.read_bytes()
            tree.update(
                file.relative_to(ROOT / unit).as_posix().encode()
                + b"\0"
                + hashlib.sha256(content).digest()
            )
    return tree.hexdigest()


def harness_digest():
    """SHA-256 over the compatibility harness scripts, adapters and schema."""
    tree = hashlib.sha256()
    entries = [ROOT / "plugins/herdr/ranges.py"]
    ci_dir = ROOT / "ci"
    if ci_dir.is_dir():
        for file in sorted(ci_dir.iterdir()):
            if file.is_file() and not file.name.endswith(".pyc"):
                entries.append(file)
    for shared in ("mcp", "delegation"):
        entries.extend(p for p in (ROOT / shared).rglob("*") if p.is_file()
                       and "__pycache__" not in p.parts and "tests" not in p.parts
                       and p.suffix in (".py", ".json", ".toml"))
    qual_dir = ROOT / "qualification"
    if qual_dir.is_dir():
        for directory, dirs, files in os.walk(qual_dir):
            dirs[:] = sorted(
                n for n in dirs if n not in ("receipts", "__pycache__", "node_modules")
            )
            for name in sorted(files):
                if name.endswith((".pyc", ".md", ".tmpl")) or name.startswith("test_"):
                    continue
                entries.append(Path(directory) / name)
    for file in sorted(entries, key=lambda p: p.relative_to(ROOT).as_posix()):
        rel = file.relative_to(ROOT).as_posix()
        tree.update(rel.encode() + b"\0" + hashlib.sha256(file.read_bytes()).digest())
    return tree.hexdigest()


def catalog_digest(path):
    """SHA-256 over the sorted runner case catalog TOML files, or None if unchecked."""
    if path is None:
        return None
    files = sorted(case_directory(path).glob("*.toml"))
    if not files:
        raise Diagnostic("No runner cases found. Set --catalog to the directory containing the case TOML files.")
    tree = hashlib.sha256()
    for file in files:
        tree.update(file.name.encode() + b"\0" + hashlib.sha256(catalog_bytes(file)).digest())
    return tree.hexdigest()


def products_match(products, unit, declaration, operation):
    if not isinstance(products, dict) or "critx-workflow" not in products:
        return False
    try:
        for product in products.values():
            if not isinstance(product, dict) or not re.fullmatch("[0-9a-f]{64}", product["sha256"]):
                return False
            semver(product["version"])
        if unit in ("plugins/agy", "plugins/claude-code", "plugins/codex"):
            if "critx-runners" not in products:
                return False
            if unit == "plugins/claude-code":
                if semver(products["node"]["version"]) < semver("22.0.0"):
                    return False
            elif not any(name in products and semver(products[name]["version"]) >= semver("3.11.0")
                         for name in ("python", "python3")):
                return False
        if operation in MCP_OPERATIONS.get(unit, ()):
            if products["critx-workflow-mcp"]["version"] != products["critx-workflow"]["version"]:
                return False
        return all(in_range(row["range"], products[row["product"]]["version"])
                   for row in declaration["required"] + declaration["optional"] if row["product"] in products)
    except (KeyError, TypeError, ValueError):
        return False


def receipt_matches(r, unit, declaration, host, operation, target, unit_sha, harness_sha, catalog_sha):
    """Accept an observation only for its exact actor, operation and inputs."""
    if unit not in OPERATIONS or operation not in OPERATIONS[unit][1].get(host["id"], ()):
        return False
    native = operation in HOST_OPERATIONS.get(unit, ())
    actor = "host" if native else "harness"
    steps = r.get("performed_by")
    return bool(
        r.get("result") == ("passed" if native else "observed_with_harness")
        and r.get("actor") == actor and isinstance(steps, dict) and steps.get(operation) == actor
        and (not native or steps.get(ENTRY_POINTS[host["id"]]) == "host")
        and products_match(r.get("products"), unit, declaration, operation)
        and r["unit"] == unit and r["version"] == declaration["version"]
        and r["host"] == host["id"] and r["needed"] == host["range"]
        and r["host_version"] and in_range(host["range"], r["host_version"])
        and operation in host["operations"] and r["operation"] == operation
        and r.get("target") == target == r["platform"]
        and ("platforms" not in host or target in host["platforms"])
        and r["unit_sha256"] == unit_sha and r.get("harness_sha256") == harness_sha
        and catalog_sha and r.get("catalog_checked") is True and r.get("catalog_sha256") == catalog_sha
        and sorted(r["cases"]) == sorted(declaration["cases"])
    )
