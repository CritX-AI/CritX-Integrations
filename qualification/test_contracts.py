import contextlib
import hashlib
import importlib.util
import io
import json
import os
import runpy
import shutil
import sys
import unittest
from tempfile import TemporaryDirectory
from pathlib import Path
from unittest.mock import patch
from jsonschema import Draft202012Validator
from hosts import (
    Profile,
    Unavailable,
    agy,
    agy_entries,
    claude_entries,
    herdr,
    installed,
    orientation_messages,
    service,
)
import subprocess
import cli
from contracts import (
    ROOT,
    in_range,
    cases,
    catalog_digest,
    declaration,
    harness_digest,
    native,
    read,
    receipt_matches,
    products_match,
    unit_digest,
)


class Contracts(unittest.TestCase):
    def test_validate_unit_maintainers(self):
        unit = "plugins/agy"
        validate = runpy.run_path(str(ROOT / "ci/compat"))["main"]
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            shutil.copytree(ROOT / unit, root / unit)
            (root / "qualification").mkdir()
            shutil.copy(ROOT / "qualification/compat.schema.json", root / "qualification")
            (root / "case.toml").write_text('id="agy-plan-binding"\nunit="agy"\nhost="agy"\noperation="PostToolUse"\n')
            path = root / unit / "compat.json"
            d = read(path)
            first = {"name": "Hook maintainer", "contact": "hook@example.invalid", "scope": ["hooks/"]}
            with patch("contracts.ROOT", root), patch.object(sys, "argv", ["compat", unit, "--validate", "--catalog", tmp]):
                d["maintainers"] = [first, dict(first, name="Guide maintainer", scope=["README.md"])]
                path.write_text(json.dumps(d))
                self.assertEqual(validate(), 0)
                del d["maintainers"]
                for value in (None, [], [{}], [dict(first, contact=" ")], [dict(first, scope=[])], [dict(first, github="@not a username")]):
                    with self.subTest(maintainers=value):
                        if value is not None:
                            d["maintainers"] = value
                        path.write_text(json.dumps(d))
                        with self.assertRaisesRegex(ValueError, "maintainers"):
                            validate()

    def test_mit_only_declarations_refuse_a_licence_override(self):
        unit = "plugins/vibe"
        with TemporaryDirectory() as tmp, patch("contracts.ROOT", Path(tmp)):
            root = Path(tmp)
            shutil.copytree(ROOT / unit, root / unit)
            (root / "qualification").mkdir()
            shutil.copy(ROOT / "qualification/compat.schema.json", root / "qualification")
            path = root / unit / "compat.json"
            d = read(path)
            d["license"] = "Apache-2.0"
            path.write_text(json.dumps(d))
            with self.assertRaisesRegex(ValueError, "compat.json.*additionalProperties"):
                declaration(unit)

    def test_unit_digest_tracks_host_range_but_not_maintainers(self):
        unit = "plugins/omp"
        with TemporaryDirectory() as tmp, patch("contracts.ROOT", Path(tmp)):
            path = Path(tmp) / unit / "compat.json"
            path.parent.mkdir(parents=True)
            shutil.copy(ROOT / unit / "compat.json", path)
            digest = unit_digest(unit)
            d = read(path)
            d["maintainers"][0]["scope"] = ["agents/"]
            path.write_text(json.dumps(d))
            self.assertEqual(unit_digest(unit), digest)
            bounds = d["hosts"][0]["range"]
            bounds["upper_inclusive"] = not bounds["upper_inclusive"]
            path.write_text(json.dumps(d))
            self.assertNotEqual(unit_digest(unit), digest)

    def test_products_cannot_select_executables(self):
        schema = Draft202012Validator(read(ROOT / "qualification/compat.schema.json"))
        for unit, kind in [("plugins/omp", "optional"), ("plugins/claude-code", "required")]:
            d = read(ROOT / unit / "compat.json")
            for name in ("sh", "plugins/x/tool"):
                d[kind][0]["product"] = name
                self.assertTrue(any(e.absolute_path[-1] == "product" for e in schema.iter_errors(d)))

    def test_platform_restrictions_need_a_reason(self):
        schema = Draft202012Validator(read(ROOT / "qualification/compat.schema.json"))
        d = read(ROOT / "plugins/omp/compat.json")
        h = d["hosts"][0]
        self.assertNotIn("platforms", h)
        schema.validate(d)
        h["platforms"] = ["linux-x86_64-native"]
        self.assertFalse(schema.is_valid(d))
        h["platform_reason"] = "Fixture requires a native x86_64 Linux library"
        schema.validate(d)

    def test_unproven_state_is_not_available(self):
        with TemporaryDirectory() as tmp:
            p = Profile(Path(tmp).resolve())
            p.verify()
            for key in (*p.directories, "XDG_OTHER"):
                with self.subTest(key=key), patch.dict(p.env, {key: str(p.root.parent)}):
                    with self.assertRaisesRegex(Unavailable, "test isolation not established"):
                        p.verify()

    def test_missing_product_version_interface(self):
        with TemporaryDirectory() as tmp:
            profile = Profile(Path(tmp).resolve())
            with patch("hosts.shutil.which", return_value="/fixture/critx-runners"), patch.object(
                profile, "run", side_effect=subprocess.CalledProcessError(2, ["critx-runners", "--version"])
            ), self.assertRaisesRegex(ValueError, r"critx-runners --version: version interface unavailable \(exit 2\)"):
                installed("critx-runners", profile, {})

    def test_broken_host_version_is_a_failed_receipt(self):
        unit = "plugins/omp"
        d = read(ROOT / unit / "compat.json")
        run_unit = runpy.run_path(str(ROOT / "ci/compat"))["run_unit"]
        with TemporaryDirectory() as tmp, patch.object(Profile, "verify"), patch("hosts.shutil.which", return_value="omp"):
            for response, message in [(subprocess.CalledProcessError(3, ["omp", "--version"], stderr="private\n\x1b[2J"), "exit 3"),
                                      ("no version here", "no package version")]:
                with self.subTest(response=response), patch.object(Profile, "run", side_effect=[response]):
                    receipt = run_unit(unit, d, d["hosts"][0], Path(tmp))[0]
                    self.assertEqual(receipt["result"], "failed")
                    self.assertIn(message, receipt["detail"])
                    self.assertNotIn("private", json.dumps(receipt))

    def test_interface_and_runtime_mismatches_reach_the_receipt(self):
        run_unit = runpy.run_path(str(ROOT / "ci/compat"))["run_unit"]
        for unit, versions, message in [
            ("plugins/agy", ["1.5.27", "0.1.0"], "critx-runners outside interface range"),
            ("plugins/agy", ["1.5.27", "0.2.0", "3.10.0", "3.10.0"], "Python >=3.11 on PATH; found 3.10.0"),
            ("plugins/claude-code", ["2.1.304", "0.2.0", "21.0.0"], "Node.js >=22 on PATH; found 21.0.0"),
        ]:
            d = read(ROOT / unit / "compat.json")
            with (self.subTest(unit=unit, versions=versions), TemporaryDirectory() as tmp,
                  patch.object(Profile, "verify"), patch.object(Profile, "run", side_effect=versions),
                  patch("hosts.shutil.which", return_value=sys.executable),
                  patch("hosts.find_in_absolute_path", return_value=sys.executable)):
                receipt = run_unit(unit, d, d["hosts"][0], Path(tmp))[0]
                self.assertEqual(receipt["result"], "failed")
                self.assertIn(message, receipt["detail"])

    def test_duplicate_catalog_id_reaches_stderr_without_source_text(self):
        with TemporaryDirectory() as tmp:
            for name in ("first", "second"):
                (Path(tmp) / (name + ".toml")).write_text('id="shared"\nnotes="private"\n')
            result = subprocess.run([sys.executable, "-B", ROOT / "ci/affected", "--catalog", tmp],
                                    text=True, capture_output=True, timeout=5)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(result.stdout, "")
            self.assertIn("duplicate case shared", result.stderr)
            self.assertNotIn("private", result.stderr)

    def test_affected_runs_report_absence_and_propagate_check_errors(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "case.toml").write_text(
                'id="agy-plan-binding"\nunit="agy"\nhost="agy"\noperation="PostToolUse"\n'
            )
            command = [sys.executable, "-B", str(ROOT / "ci/affected"),
                       "--catalog", tmp, "--host", "agy", "--run"]
            result = subprocess.run(command, env=dict(os.environ, PATH=tmp, COMPAT_WORK=tmp),
                                    text=True, capture_output=True, timeout=10)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout), {"unit": "plugins/agy", "cases": ["agy-plan-binding"],
                "operations": ["startup", "affected_checks", "inspection", "write_prevention"]})
            self.assertIn("not_run", result.stderr)
            self.assertNotIn("passed", result.stderr)
            receipts = [read(f) for f in (root / "receipts").glob("*.json")]
            self.assertEqual(len(receipts), 4)
            self.assertTrue(all(r["result"] == "not_run" and r["actor"] == "not_observed" for r in receipts))

            affected = runpy.run_path(command[2])
            with (patch.object(sys, "argv", command[2:]),
                  patch("subprocess.run", return_value=subprocess.CompletedProcess([], 2)),
                  contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as err):
                self.assertEqual(affected["main"](), 1)
                self.assertIn("status 2", err.getvalue())

    def test_failed_process_never_reaches_console_or_receipt_verbatim(self):
        run_unit = runpy.run_path(str(ROOT / "ci/compat"))["run_unit"]
        unit = "plugins/omp"
        d = read(ROOT / unit / "compat.json")
        command = ["/private/tool", "--token", "private"]
        for error, expected in [(subprocess.TimeoutExpired(command, 5), "timed out"),
                                (subprocess.CalledProcessError(7, command, "private", "private\n\x1b[31m"), "exit 7"),
                                (FileNotFoundError(2, "private", command[0]), "I/O failed")]:
            log = io.StringIO()
            with TemporaryDirectory() as tmp, patch.object(Profile, "verify", side_effect=error), contextlib.redirect_stderr(log):
                receipt = run_unit(unit, d, d["hosts"][0], Path(tmp))[0]
            self.assertEqual(receipt["result"], "failed")
            self.assertIn(expected, receipt["detail"])
            self.assertNotIn("private", json.dumps(receipt) + log.getvalue())
            self.assertEqual(log.getvalue(), "")

    @unittest.skipUnless(os.name == "posix", "requires the isolated POSIX process group")
    def test_host_output_is_bounded_even_for_successful_children(self):
        with TemporaryDirectory() as tmp:
            profile = Profile(Path(tmp))
            for stream in ("stdout", "stderr"):
                with self.assertRaisesRegex(ValueError, "4 MiB"):
                    profile.run([sys.executable, "-I", "-c", f"import sys; sys.{stream}.write('x'*4194305)"])
            self.assertEqual(profile.run([sys.executable, "-I", "-c", "print(input())"], input="ready"), "ready\n")

    @unittest.skipUnless(os.name == "posix", "requires the isolated POSIX process group")
    def test_host_input_handles_short_writes_early_refusal_and_stalled_reader(self):
        with TemporaryDirectory() as tmp:
            profile = Profile(Path(tmp))
            python = [sys.executable, "-I", "-c"]
            with service(python + ["print(input())"], tmp, profile.env, capture=True) as child:
                write = child.stdin.write
                with patch.object(child.stdin, "write", lambda data: write(data[:3])):
                    self.assertEqual(cli.capture(child, 5, "abcdéfg\n")[0], "abcdéfg\n")
            payload = "x" * (2 * 1024 * 1024)
            with self.assertRaises(subprocess.CalledProcessError) as refusal:
                profile.run(python + ["import sys; print('refused', file=sys.stderr); sys.exit(7)"], input=payload)
            self.assertEqual((refusal.exception.returncode, refusal.exception.stderr), (7, "refused\n"))
            with self.assertRaises(subprocess.TimeoutExpired):
                profile.run(python + ["import time; time.sleep(3)"], input=payload, timeout=0.2)

    def test_only_dropped_result_consumers_are_silent(self):
        def broken():
            raise BrokenPipeError(32, "private")

        log = io.StringIO()
        with contextlib.redirect_stderr(log):
            self.assertEqual(cli.run("Probe", broken), 1)
            self.assertIn("Probe: I/O failed", log.getvalue())
            self.assertNotIn("private", log.getvalue())
        with contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()) as err:
            with patch.object(out, "write", side_effect=BrokenPipeError):
                self.assertEqual(cli.run("Probe", lambda: cli.emit(out, "result")), 1)
                self.assertEqual(err.getvalue(), "")
            with patch.object(out, "write", return_value=2):
                self.assertEqual(cli.run("Probe", lambda: cli.emit(out, "result")), 1)
                self.assertIn("Incomplete console output", err.getvalue())
            with patch.object(err, "write", side_effect=OSError):
                self.assertEqual(cli.run("Probe", broken), 1)
                self.assertEqual(out.getvalue(), "")

    def test_herdr_distinguishes_queued_keys_from_verification_results(self):
        with patch.object(sys, "path", sys.path.copy()):
            status = runpy.run_path(str(ROOT / "plugins/herdr/brief.py"))["status"]
        current, previous, run = "a"*64, "b"*64, "c"*64
        with TemporaryDirectory() as tmp, patch.dict(status.__globals__) as module:
            root = Path(tmp)
            queue = root / ".critx/cache/affected.json"
            queue.parent.mkdir(parents=True)
            journal = root / ".critx/verify"
            request = dict(status="pending", snapshot=current, request=dict(action="run", incremental=True))
            def pane(snapshot=current):
                return status("workflow", root, snapshot)
            self.assertEqual(pane(), "unknown")
            for record in [request, *(dict(request, keys=k) for k in ([], "", [None], [""], ["../x"], ["a", "a"]))]:
                queue.write_text(json.dumps(record))
                self.assertEqual(pane(), "unknown")
            queue.write_text(json.dumps(dict(request, keys=["src/lib.rs"])))
            self.assertEqual(pane(), "pending")
            self.assertEqual(pane(previous), "stale")
            (journal / run).mkdir(parents=True)
            (journal / "latest.json").write_text(json.dumps(run))
            (journal / run / "campaign.json").write_text(json.dumps(dict(run_id=run, snapshot=previous)))
            def probe(argv, name, allowed):
                self.assertEqual(argv, ["workflow", "verify", "status", "latest", "--json", "--root", str(root)])
                return json.dumps(outcome)
            module["probe"] = probe
            outcome = dict(state="pending", run_id=run)
            self.assertEqual(pane(), "pending")
            queue.unlink()
            self.assertEqual(pane(), "stale")
            self.assertEqual(pane(previous), "pending")
            for result in ("incremental_passed", "release_passed", "incomplete", "no_changes"):
                outcome = dict(run_id=run, result=result, snapshot=current, release_authorized=False, domain_acceptance=False)
                self.assertEqual(pane(), result)
                self.assertEqual(pane(previous), "stale")
            for outcome in ({"state": "pending"}, {"result": "complete", "snapshot": current},
                            {"result": "incomplete", "snapshot": "bad"}):
                self.assertEqual(pane(), "unknown")

    def test_herdr_probe_bounds_and_encoding_name_the_tool(self):
        directory = ROOT / "plugins/herdr"
        with patch.object(sys, "path", [str(directory), *sys.path]):
            installer = runpy.run_path(str(directory / "install.py"))
        for size, byte, reason in [(65537, 97, "64 KiB"), (1, 255, "invalid UTF-8")]:
            command = [sys.executable, "-I", "-c", f"import sys; sys.stdout.buffer.write(bytes([{byte}])*{size})"]
            with self.subTest(reason=reason), self.assertRaisesRegex(installer["InstallError"], f"herdr --version.*{reason}"):
                installer["probe"](command, "herdr --version")

    def test_ranges(self):
        r = {
            "lower": "1.0.0-alpha.2",
            "upper": "1.0.0",
            "lower_inclusive": True,
            "upper_inclusive": False,
        }
        self.assertTrue(in_range(r, "1.0.0-alpha.10"))
        self.assertFalse(in_range(r, "1.0.0+build"))

    def test_plugin_host_version_bounds(self):
        for unit, versions in [
            ("plugins/codex", [("0.176.9", False), ("0.177.0", True), ("0.180.0", True), ("1.0.0", False)]),
            ("plugins/omp", [("18.12.1", False), ("18.12.2", True), ("19.8.9", True), ("20.0.0", False)]),
            ("plugins/pi", [("1.11.9", False), ("1.12.0", True), ("1.13.0", True), ("2.0.0", False)]),
            ("plugins/vibe", [("3.1.1", False), ("3.1.2", True), ("3.2.9", True), ("4.0.0", False)]),
        ]:
            bounds = declaration(unit)["hosts"][0]["range"]
            for version, expected in versions:
                with self.subTest(unit=unit, version=version):
                    self.assertEqual(in_range(bounds, version), expected)

    def test_herdr_minimum_must_match_native_manifest(self):
        unit = "plugins/herdr"
        d = declaration(unit)
        host = d["hosts"][0]
        for changes in ({"lower": "0.9.1"}, {"lower_inclusive": False}):
            changed = dict(host, range=dict(host["range"], **changes))
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, "minimum mismatch"):
                native(unit, dict(d, hosts=[changed]))

    def test_renderer_preserves_plugin_range_endpoints(self):
        label = runpy.run_path(str(ROOT / "ci/render-compat"))["label"]
        self.assertEqual(label(declaration("plugins/vibe")["hosts"][0]["range"]), "[3.1.2, 4.0.0)")
        bounds = declaration("plugins/claude-code")["hosts"][0]["range"]
        for changes, expected in (({}, "[2.1.304, 2.2.0)"),
                                  ({"upper_inclusive": True}, "[2.1.304, 2.2.0]"),
                                  ({"lower_inclusive": False}, "(2.1.304, 2.2.0)")):
            with self.subTest(changes=changes):
                self.assertEqual(label(dict(bounds, **changes)), expected)

    def test_operation_credit_requires_actor_target_and_all_inputs(self):
        unit = "plugins/pi"
        d = declaration(unit)
        h, = d["hosts"]
        target = "linux-x86_64-native"
        r = dict(unit=unit, host="pi", version=d["version"], host_version=h["range"]["lower"],
                 target=target, platform=target, needed=h["range"], cases=d["cases"], catalog_checked=True,
                 actor="host", performed_by={"startup": "host", "list-commands": "host"}, result="passed", operation="startup",
                 products={"critx-workflow": {"version": "0.2.0", "sha256": "f"*64}},
                 unit_sha256="a"*64, harness_sha256="b"*64, catalog_sha256="c"*64)

        def matches(**changes):
            return receipt_matches(dict(r, **changes), unit, d, h, "startup", target, "a"*64, "b"*64, "c"*64)

        self.assertTrue(matches())
        self.assertFalse(matches(actor="harness", performed_by={"startup": "harness"}, result="observed_with_harness"))
        cell = runpy.run_path(str(ROOT / "ci/render-compat"))["current_cell"]
        digests = "a"*64, "b"*64, "c"*64
        self.assertEqual(cell(r, unit, d, h, digests), ("startup", target))
        relabeled = dict(r, operation="write_prevention", performed_by={"write_prevention": "host", "list-commands": "host"})
        for bad in [relabeled, dict(r, products={}), dict(r, products={"critx-workflow": {"version": "0.2.0"}})]:
            self.assertFalse(receipt_matches(bad, unit, d, h, bad["operation"], target, *digests))
            self.assertIsNone(cell(bad, unit, d, h, digests))
        vibe = declaration("plugins/vibe")
        for operation in ("startup", "affected_checks"):
            self.assertFalse(products_match(r["products"], "plugins/vibe", vibe, operation))
            with_server = dict(r["products"], **{"critx-workflow-mcp": {"version": "0.2.0", "sha256": "e"*64}})
            self.assertTrue(products_match(with_server, "plugins/vibe", vibe, operation))
        for key in ("unit", "host", "target", "platform", "operation", "unit_sha256", "harness_sha256",
                    "catalog_sha256", "actor", "result"):
            with self.subTest(field=key):
                self.assertFalse(matches(**{key: "not_run"}))
        self.assertFalse(matches(performed_by={"list-commands": "host"}))
        self.assertFalse(matches(performed_by={"startup": "harness"}))
        self.assertFalse(matches(catalog_checked=False))

    def test_renderer_distinguishes_harness_and_host_session_receipts(self):
        renderer = runpy.run_path(str(ROOT / "ci/render-compat"))
        base = {"host": "claude-code", "operation": "PostToolUse", "platform": "linux-x86_64-native"}
        exercise = {"validate marketplace": "host", "PostToolUse": "harness", "refusal display": "not_observed"}
        harness = dict(base, result="observed_with_harness", performed_by=exercise)
        legacy = dict(base, result="passed")
        session = dict(base, result="passed", performed_by={"session": "host", "PostToolUse": "host", "refusal display": "host"})
        label = renderer["result_label"]
        self.assertEqual(label(harness, True), "Harness-invoked")
        self.assertEqual(label(legacy, True), "Historical observation (step actors not recorded)")
        self.assertEqual(label(dict(harness, result="passed"), True), "Harness-invoked")
        self.assertEqual(label(dict(session, result="failed"), True), "failed")
        self.assertEqual(label(dict(session, result="not_run"), True), "not_run")
        self.assertEqual(label(session, True), "Host-verified (current unit)")
        for receipt in (session, legacy, harness):
            self.assertIn("earlier unit bytes", label(receipt, False))
            self.assertNotIn("Host-verified", label(receipt, False))
        self.assertIn("on Linux x86_64, macOS", renderer["session_coverage"]([harness]))
        self.assertIn("no Claude Code session on macOS", renderer["session_coverage"]([harness, session]))

    def test_claude_list_rejects_nonprivate_paths_and_unnamed_builtins(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            private = root / "private"
            private.mkdir()
            p = Profile(private)
            install = p.root / "claude"
            outside = root / "outside"
            outside.mkdir()
            link = outside
            if os.name == "posix":
                link = p.root / "escape"
                link.symlink_to(outside, target_is_directory=True)
            entries = [
                {"id": "cc-plugin-flag-gate@builtin"},
                {"id": "cc-plugin-flag@builtin"},
                {"id": "cc-plugin-privacy@builtin"},
                {"id": "cc-plugin-verbs@builtin"},
                {"id": "critx@local", "installPath": str(install)},
            ]
            with patch.object(p, "run", return_value=json.dumps(entries)):
                self.assertEqual(claude_entries(p, "claude"), entries)
            invalid = [
                {"id": "unrecognized@builtin"},
                {"id": "linked@external", "installPath": str(link)},
                {"id": "sourced@external", "installPath": str(install), "readFromFolder": str(outside)},
                {"id": "cc-plugin-agents-md@builtin", "installPath": str(outside)},
                {"id": "cc-plugin-flag-gate@builtin", "installPath": str(outside)},
                {"id": "cc-plugin-flag@builtin", "readFromFolder": str(outside)},
                {"id": "cc-plugin-verbs@builtin", "installPath": str(outside)},
                {"id": "relative@external", "installPath": "claude/plugins/relative"},
            ]
            for entry in invalid:
                with patch.object(p, "run", return_value=json.dumps([entry])):
                    with self.assertRaisesRegex(ValueError, "outside disposable profile") as error:
                        claude_entries(p, "claude")
                self.assertNotIn(str(root), str(error.exception))
                self.assertNotIn(entry["id"], str(error.exception))

    def test_native_manifest_disagreement(self):
        d = read(ROOT / "plugins/claude-code/compat.json")
        d["version"] = "9.0.0"
        with self.assertRaises(ValueError) as error:
            native("plugins/claude-code", d)
        self.assertIn("native ID/version disagree", cli.failure(error.exception))

    def test_pi_catalog_requires_its_own_extension_and_command(self):
        unit = "plugins/pi"
        d = declaration(unit)
        row = {"unit": "pi", "host": "pi", "operation": "list-commands"}
        self.assertEqual(cases(unit, d, {"pi-command": row}), {"pi-command": row})
        with self.assertRaisesRegex(ValueError, "expected pi/pi/list-commands"):
            cases(unit, d, {"pi-command": dict(row, host="omp")})
        with self.assertRaisesRegex(ValueError, "native ID/version disagree"):
            native(unit, dict(d, version="1.0.0"))

    def test_rpc_credit_requires_startup_then_distinct_command_responses(self):
        digest = "a"*64
        notice = dict(method="notify", message=f"Snapshot {digest} current. Checks: 0. Retrieve with critx_repo_graph action=brief.")
        reply = dict(type="response", id="inspect", command="prompt", success=True)
        done = dict(type="prompt_result", id="inspect", agentInvoked=False, status="completed")
        for host in ("pi", "omp"):
            with self.subTest(host=host), TemporaryDirectory() as tmp:
                p = Profile(Path(tmp))
                if host == "pi":
                    commands = [dict(name="critx-context", source="extension",
                                     sourceInfo={"path": str(p.root / "extension/index.js")})]
                    listing = "get_commands"
                else:
                    commands = [dict(name=n) for n in ("critx", "critx-check", "codex", "reasoning", "critx-context")]
                    listing = "get_available_commands"
                listed = dict(reply, id="list", command=listing, data={"commands": commands})
                def replay(frames):
                    p.performed_by.clear()
                    p.observed.clear()
                    sent.clear()
                    stream = iter(frames)
                    orientation_messages(p, host, digest, lambda: next(stream, None), sent.append)

                sent = []
                for early in ([reply, notice, notice], [notice, notice, listed, reply], [notice, dict(listed, data={"commands": []})]):
                    with self.assertRaises(ValueError):
                        replay(early)
                    self.assertFalse(any(f["type"] == "prompt" for f in sent))
                    self.assertFalse(p.observed)
                for late in ([], [notice], [reply, notice], [notice, dict(reply, id="unrelated")],
                             [notice, dict(reply, command="get_commands")], [dict(type="agent_start")]):
                    with self.assertRaises(ValueError):
                        replay([notice, listed, *late])
                    self.assertEqual(set(p.observed), {"startup"})
                frames = [notice, listed, notice, reply]
                if host == "omp":
                    with self.assertRaises(ValueError):
                        replay([*frames, dict(done, agentInvoked=True)])
                    self.assertNotIn("inspection", p.observed)
                    preview = f"Snapshot {digest}. 1 changed keys, 0 affected cells. Preview only. Inspect critx_workflow_verify action=plan."
                    frames.extend([done, dict(notice, message=preview), dict(reply, id="affected"), dict(done, id="affected")])
                replay(frames)
                self.assertEqual([f["id"] for f in sent][:2], ["list", "inspect"])
                self.assertEqual(set(p.observed), {"startup", "inspection"} | ({"affected_checks"} if host == "omp" else set()))

    def test_omp_command_cannot_replace_claude_hook(self):
        d = read(ROOT / "plugins/claude-code/compat.json")
        d["cases"] = ["omp-command"]
        rows = {
            "omp-command": {
                "unit": "omp",
                "host": "omp",
                "operation": "list-commands",
            },
            "claude-plan-binding": {
                "unit": "claude-code",
                "host": "claude-code",
                "operation": "PostToolUse",
            },
        }
        with self.assertRaisesRegex(
            ValueError,
            "(?s)required catalog case omitted.*unit/host/operation omp/omp/list-commands; expected claude-code/claude-code/PostToolUse",
        ):
            cases("plugins/claude-code", d, rows)

    def test_agy_declaration_and_native_disagreement(self):
        d = declaration("plugins/agy")
        self.assertEqual(d["id"], "critx-plan-check")
        self.assertEqual(d["cases"], ["agy-plan-binding"])
        self.assertTrue(in_range(d["hosts"][0]["range"], "1.5.27"))
        self.assertFalse(in_range(d["hosts"][0]["range"], "2.0.0"))
        bad = dict(d, version="9.0.0")
        with self.assertRaisesRegex(ValueError, "native ID/version disagree"):
            native("plugins/agy", bad)
        bad_api = dict(d, hosts=[dict(d["hosts"][0], api="PreToolUse")])
        with self.assertRaisesRegex(ValueError, "Antigravity hook API mismatch"):
            native("plugins/agy", bad_api)

    def test_agy_catalog_mapping(self):
        d = declaration("plugins/agy")
        rows = {
            "agy-plan-binding": {
                "unit": "agy",
                "host": "agy",
                "operation": "PostToolUse",
            },
        }
        self.assertEqual(list(cases("plugins/agy", d, rows)), ["agy-plan-binding"])
        wrong = dict(d, cases=["claude-plan-binding"])
        rows["claude-plan-binding"] = {
            "unit": "claude-code",
            "host": "claude-code",
            "operation": "PostToolUse",
        }
        with self.assertRaisesRegex(
            ValueError,
            "(?s)agy-plan-binding: required catalog case omitted.*expected agy/agy/PostToolUse",
        ):
            cases("plugins/agy", wrong, rows)

    def test_agy_list_rejects_nonprivate_paths(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            private = root / "private"
            private.mkdir()
            p = Profile(private)
            install = p.root / "home/.gemini/config/plugins/critx-plan-check"
            install.mkdir(parents=True)
            outside = root / "outside"
            outside.mkdir()
            link = outside
            if os.name == "posix":
                link = p.root / "escape"
                link.symlink_to(outside, target_is_directory=True)
            entries = [{"name": "critx-plan-check", "path": str(install)}]
            with patch.object(p, "run", return_value=json.dumps(entries)):
                self.assertEqual(agy_entries(p, "agy"), entries)
            bad = entries + [
                {"name": "external", "path": str(outside)},
                {"name": "linked", "path": str(link)},
                {"name": "relative", "path": "plugins/relative"},
                {"name": "missing-path"},
            ]
            for entry in bad[1:]:
                with patch.object(p, "run", return_value=json.dumps([entry])):
                    with self.assertRaisesRegex(ValueError, "outside disposable profile") as error:
                        agy_entries(p, "agy")
                self.assertNotIn(str(root), str(error.exception))
                self.assertNotIn(entry["name"], str(error.exception))

    def test_agy_run_unit_missing_host_and_missing_runner(self):
        unit = "plugins/agy"
        d = declaration(unit)
        run_unit = runpy.run_path(str(ROOT / "ci/compat"))["run_unit"]
        with TemporaryDirectory() as tmp, patch.object(Profile, "verify"):
            with patch("hosts.shutil.which", return_value=None):
                receipt = run_unit(unit, d, d["hosts"][0], Path(tmp))[0]
                self.assertEqual(receipt["result"], "not_run")
                self.assertIn("agy not installed", receipt["detail"])
            with (
                patch("hosts.shutil.which", side_effect=lambda name, path=None: "/bin/agy" if name == "agy" else None),
                patch("hosts.find_in_absolute_path", return_value=None),
                patch.object(Profile, "run", return_value="1.5.27\n"),
            ):
                receipt = run_unit(unit, d, d["hosts"][0], Path(tmp))[0]
                self.assertEqual(receipt["result"], "failed")
                self.assertIn("critx-runners not installed", receipt["detail"])

    def test_agy_verifies_redirected_home_before_host_calls(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            private = root / "private"
            private.mkdir()
            outside = root / "outside"
            outside.mkdir()
            p = Profile(private)
            p.env["HOME"] = str(outside)
            with patch.object(p, "run") as mock_run:
                with self.assertRaisesRegex(Unavailable, "redirected HOME is not inside disposable profile"):
                    agy(p, "agy", sys.executable)
                mock_run.assert_not_called()

    def test_agy_runner_probe_and_hook_skip_relative_path_entries(self):
        spec = importlib.util.spec_from_file_location(
            "agy_check_plan_contract_test", ROOT / "plugins/agy/hooks/check_plan.py"
        )
        assert spec is not None and spec.loader is not None
        check_plan = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(check_plan)

        exe_name = "critx-runners.exe" if os.name == "nt" else "critx-runners"
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            cwd_dir = root / "checkout"
            rel_bin = cwd_dir / "rel_bin"
            abs_bin = root / "abs_bin"
            profile_root = root / "profile"
            for directory in (cwd_dir, rel_bin, abs_bin, profile_root):
                directory.mkdir(parents=True, exist_ok=True)

            for label, directory in (("cwd", cwd_dir), ("rel", rel_bin), ("abs", abs_bin)):
                candidate = directory / exe_name
                candidate.write_bytes(f"#!/bin/sh\n# {label}\n".encode("utf-8"))
                candidate.chmod(0o755)

            expected_exe = abs_bin / exe_name
            expected_sha = hashlib.sha256(expected_exe.read_bytes()).hexdigest()
            p = Profile(profile_root)

            with contextlib.chdir(cwd_dir):
                p.env["PATH"] = os.pathsep.join([".", "rel_bin", str(abs_bin)])
                receipt = {"products": {}}
                with (
                    patch.dict(os.environ, {"PATH": p.env["PATH"]}, clear=False),
                    patch.object(p, "run", return_value="critx-runners 0.2.0\n"),
                ):
                    probed_exe, probed_version = installed(
                        "critx-runners", p, receipt, absolute_path_only=True
                    )
                    hook_exe = check_plan.find_runner()

                self.assertEqual(probed_exe, str(expected_exe))
                self.assertEqual(hook_exe, str(expected_exe))
                self.assertEqual(probed_version, "0.2.0")
                self.assertEqual(
                    receipt["products"]["critx-runners"],
                    {"version": "0.2.0", "sha256": expected_sha},
                )

                p.env["PATH"] = os.pathsep.join([".", "rel_bin"])
                with patch.dict(os.environ, {"PATH": p.env["PATH"]}, clear=False):
                    self.assertIsNone(check_plan.find_runner())
                    with self.assertRaisesRegex(Unavailable, "critx-runners not installed"):
                        installed("critx-runners", p, {"products": {}}, absolute_path_only=True)

    def test_herdr_opens_from_other_cwd_and_checks_workspace_root(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            p = Profile(root)
            p.workflow = str(root / "workflow")
            calls = []

            class FakeServer:
                def poll(self):
                    return None

            @contextlib.contextmanager
            def fake_service(argv, cwd, env, *args, **kwargs):
                calls.append(("service", argv, Path(cwd).resolve()))
                yield FakeServer()

            def fake_run(argv, input=None, cwd=None, *, timeout=30):
                calls.append(("run", [str(a) for a in argv], Path(cwd).resolve() if cwd else None))
                if argv[-1] == "--help":
                    return f"Config: {Path(p.env['XDG_CONFIG_HOME']) / 'herdr/config.toml'}\n"
                if ROOT / "plugins/herdr/install.py" in argv:
                    command = [sys.executable, "-I", "-B", str(ROOT / "plugins/herdr/brief.py"),
                               p.workflow, str(root / "workspace"), "created"]
                    (root / "expanded").mkdir()
                    (root / "expanded/herdr-plugin.toml").write_text(
                        '[[events]]\non="worktree.created"\ncommand=' + json.dumps(command))
                    return ""
                if argv[-1] == "created":
                    return "Snapshot " + "a"*64
                if "open" in argv and "brief" in argv:
                    return json.dumps({"result": {"plugin_pane": {"pane": {"pane_id": "brief"}}}})
                if "snapshot" in argv:
                    return "{}"
                if "create" in argv:
                    return json.dumps({"result": {"root_pane": {"pane_id": "pane-1"}}})
                if "open" in argv and "status" in argv:
                    return json.dumps({"ok": True, "result": {"plugin_pane": {"plugin_id": "critx.suite", "entrypoint": "status", "pane": {"pane_id": "pane-status"}}}})
                if "open" in argv and "docs-workflow" in argv:
                    raise subprocess.CalledProcessError(1, argv, stderr=json.dumps({"error": {"code": "plugin_pane_not_found"}}))
                return ""

            # The fake server opens no socket. Keep its config path short even
            # when the test runner's temporary directory exceeds AF_UNIX limits.
            p.env["XDG_CONFIG_HOME"] = os.path.relpath(p.env["XDG_CONFIG_HOME"], root)
            with (contextlib.chdir(root), patch("hosts.service", fake_service),
                  patch.object(p, "run", side_effect=fake_run)):
                detail = herdr(p, "/usr/bin/herdr")
            self.assertIn("another working directory", detail)
            workspace = (root / "workspace").resolve()
            other_cwd = (root / "other-cwd").resolve()
            self.assertNotEqual(other_cwd, root)
            self.assertNotEqual(other_cwd, workspace)
            install_call = next(c for c in calls if c[0] == "run" and any("install.py" in a for a in c[1]))
            self.assertEqual(Path(install_call[1][install_call[1].index("--root") + 1]).resolve(), workspace)
            create_call = next(c for c in calls if c[0] == "run" and "create" in c[1])
            self.assertEqual(Path(create_call[1][create_call[1].index("--cwd") + 1]).resolve(), other_cwd)
            self.assertEqual(create_call[2], other_cwd)
            wait_matches = [
                c[1][c[1].index("--match") + 1]
                for c in calls
                if c[0] == "run" and "wait-output" in c[1]
            ]
            self.assertEqual(wait_matches, ["CritX suite", str(workspace), "Affected checks unknown"])

    def test_receipts_record_harness_and_catalog_digests_and_keep_committed_receipts_valid(self):
        schema_doc = read(ROOT / "qualification/compat.schema.json")
        receipt_schema = {"$schema": schema_doc["$schema"], "$defs": schema_doc["$defs"], "$ref": "#/$defs/receipt"}
        validator = Draft202012Validator(receipt_schema)

        committed = sorted((ROOT / "qualification/receipts").glob("*.json"))
        self.assertGreater(len(committed), 0)
        for path in committed:
            with self.subTest(receipt=path.name):
                validator.validate(read(path))

        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / "ci").mkdir()
            ranges = root / "plugins/herdr/ranges.py"
            ranges.parent.mkdir(parents=True)
            ranges.write_text("# ranges\n", encoding="utf-8")
            (root / "qualification/receipts").mkdir(parents=True)
            (root / "ci/compat").write_text("# compat\n", encoding="utf-8")
            (root / "qualification/hosts.py").write_text("# hosts\n", encoding="utf-8")
            (root / "qualification/test_dummy.py").write_text("# ignored test\n", encoding="utf-8")
            (root / "qualification/README.md").write_text("# ignored readme\n", encoding="utf-8")
            with patch("contracts.ROOT", root):
                base_harness = harness_digest()
                self.assertRegex(base_harness, r"^[0-9a-f]{64}$")
                # Receipts, tests, and docs do not change harness_digest.
                (root / "qualification/receipts/old.json").write_text("{}", encoding="utf-8")
                (root / "qualification/test_dummy.py").write_text("# changed test\n", encoding="utf-8")
                (root / "qualification/README.md").write_text("# changed readme\n", encoding="utf-8")
                self.assertEqual(harness_digest(), base_harness)
                # Harness code changes do change harness_digest.
                (root / "qualification/hosts.py").write_text("# hosts v2\n", encoding="utf-8")
                updated_harness = harness_digest()
                self.assertNotEqual(updated_harness, base_harness)
                ranges.write_text("# ranges v2\n", encoding="utf-8")
                self.assertNotEqual(harness_digest(), updated_harness)

            cat_dir = root / "catalog"
            cat_dir.mkdir()
            (cat_dir / "omp-command.toml").write_text(
                'id="omp-command"\nunit="omp"\nhost="omp"\noperation="list-commands"\n',
                encoding="utf-8",
            )
            cat_sha_1 = catalog_digest(cat_dir)
            self.assertRegex(cat_sha_1, r"^[0-9a-f]{64}$")
            self.assertIsNone(catalog_digest(None))
            (cat_dir / "omp-command.toml").write_text(
                'id="omp-command"\nunit="omp"\nhost="omp"\noperation="list-commands"\n# v2\n',
                encoding="utf-8",
            )
            self.assertNotEqual(catalog_digest(cat_dir), cat_sha_1)

            # End-to-end receipt emission via ci/compat with and without --catalog.
            compat_mod = runpy.run_path(str(ROOT / "ci/compat"))
            receipts_dir = root / "out-receipts"
            for extra_args, expect_catalog in (([], None), (["--catalog", str(cat_dir)], catalog_digest(cat_dir))):
                with (
                    self.subTest(catalog=bool(extra_args)),
                    patch.object(sys, "argv", ["compat", "plugins/omp", "--work", str(root / "work"), "--receipts", str(receipts_dir), *extra_args]),
                    patch.dict(os.environ, {"PATH": str(root / "empty-bin")}, clear=False),
                    contextlib.redirect_stdout(io.StringIO()),
                    contextlib.redirect_stderr(io.StringIO()),
                ):
                    os.environ.pop("CRITX_CASE_CATALOG", None)
                    (root / "empty-bin").mkdir(exist_ok=True)
                    self.assertEqual(compat_mod["main"](), 0)
            emitted = sorted(receipts_dir.glob("*.json"))
            self.assertEqual(len(emitted), 8)
            for path in emitted:
                rec = read(path)
                validator.validate(rec)
                self.assertEqual(rec["harness_sha256"], harness_digest())
            self.assertCountEqual([read(f)["catalog_sha256"] for f in emitted],
                                  [None, catalog_digest(cat_dir)] * 4)

    def test_herdr_bounded_json_read_and_non_symlink_html_walk(self):
        directory = ROOT / "plugins/herdr"
        with patch.object(sys, "path", [str(directory), *sys.path]):
            installer = runpy.run_path(str(directory / "install.py"))
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            small = root / "small.json"
            small.write_text('{"ok": true}\n', encoding="utf-8")
            self.assertEqual(read(small), {"ok": True})
            oversized = root / "oversized.json"
            oversized.write_bytes(b'{"a":"' + b"x" * (1024 * 1024) + b'"}')
            with self.assertRaisesRegex(ValueError, "exceeds"):
                read(oversized)

            critx_dir = root / ".critx"
            critx_dir.mkdir()
            outside = root / "outside"
            outside.mkdir()
            (outside / "review.html").write_text("<h1>outside</h1>", encoding="utf-8")
            if os.name == "posix":
                (critx_dir / "linked-dir").symlink_to(outside)
                (critx_dir / "linked.html").symlink_to(outside / "review.html")
                self.assertEqual(installer["scan_critx_html"](critx_dir), (False, False))

            nested = critx_dir / "a/b"
            nested.mkdir(parents=True)
            (nested / "page.html").write_text("<h1>page</h1>", encoding="utf-8")
            self.assertEqual(installer["scan_critx_html"](critx_dir), (True, False))
            self.assertEqual(installer["scan_critx_html"](critx_dir, max_depth=1), (False, False))
            (nested / "review.html").write_text("<h1>review</h1>", encoding="utf-8")
            self.assertEqual(installer["scan_critx_html"](critx_dir), (True, True))
            self.assertEqual(installer["scan_critx_html"](critx_dir, max_entries=1), (False, False))
