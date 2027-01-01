"""Unit tests for the Antigravity critx.plan/1 PostToolUse hook."""

from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path, PureWindowsPath
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

PLUGIN_ROOT = Path(__file__).resolve().parents[1]
FIXTURE_PLAN = PLUGIN_ROOT / "fixtures/wrong-binding/plan.json"
HOOK_SCRIPT = PLUGIN_ROOT / "hooks/check_plan.py"


def load_hook_module():
    spec = importlib.util.spec_from_file_location("agy_check_plan_test", HOOK_SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def make_event(
    path: str | None,
    *,
    tool_name: str = "edit_file",
    hook_event_name: str = "PostToolUse",
    cwd: str | None = None,
    error: str | None = None,
) -> str:
    args: dict[str, object] = {}
    if path is not None:
        args["Path"] = path
    payload: dict[str, object] = {
        "hookEventName": hook_event_name,
        "cwd": cwd or str(FIXTURE_PLAN.parent),
        "toolCall": {
            "id": "toolu_01",
            "name": tool_name,
            "args": args,
        },
    }
    if error is not None:
        payload["error"] = error
    return json.dumps(payload)


def write_stub_runner(bin_dir: Path, body: str, *, cwd_dir: Path | None = None) -> Path:
    script = bin_dir / "stub_runner.py"
    script.write_text(body, encoding="utf-8")
    if os.name == "nt":
        base_dir = Path(sys.base_prefix)
        exe_src = base_dir / "python.exe"
        if not exe_src.is_file():
            exe_src = Path(sys.executable)
        # Launch Python directly, without cmd.exe echo or site startup output
        # that would count toward the runner's stdout and stderr byte limits.
        wrapper = bin_dir / "critx-runners.exe"
        shutil.copyfile(exe_src, wrapper)
        wrapper.with_suffix("._pth").write_text(
            f"{base_dir / 'Lib'}\n{base_dir / 'DLLs'}\n", encoding="utf-8"
        )
        for dll in list(base_dir.glob("python*.dll")) + list(base_dir.glob("vcruntime*.dll")):
            shutil.copyfile(dll, bin_dir / dll.name)
        target_cwd = cwd_dir if cwd_dir is not None else bin_dir
        (target_cwd / "check").write_text(
            "import runpy, sys\n"
            f"sys.argv = [{str(script)!r}, 'check', *sys.argv[1:]]\n"
            f"runpy.run_path({str(script)!r}, run_name='__main__')\n",
            encoding="utf-8",
        )
        return wrapper
    wrapper = bin_dir / "critx-runners"
    wrapper.write_text(
        f'#!/bin/sh\nexec "{sys.executable}" -I -B "{script}" "$@"\n',
        encoding="utf-8",
    )
    wrapper.chmod(wrapper.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return wrapper


class TestAgyHook(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.bin_dir = self.tmp / "bin"
        self.bin_dir.mkdir()
        self.hook_cwd = PLUGIN_ROOT
        if os.name == "nt":
            staged_plugin = self.tmp / "plugin"
            (staged_plugin / "hooks").mkdir(parents=True)
            shutil.copyfile(HOOK_SCRIPT, staged_plugin / "hooks/check_plan.py")
            self.hook_cwd = staged_plugin

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def install_stub(self, body: str) -> Path:
        return write_stub_runner(self.bin_dir, body, cwd_dir=self.hook_cwd)

    @unittest.skipUnless(os.environ.get("CRITX_QUALIFICATION_WORKFLOW"), "requires Workflow host hooks")
    def test_assignment_uses_only_the_rebased_destination(self):
        project = self.tmp / "project"
        project.mkdir()
        row = dict(wave=1, task_ids=["edit"], worktree_id="worker-edit", base="1"*40,
                   write_allowed=["ok"], read_only=["other"], finalizer_only=[],
                   inputs_sha256="2"*64, required_checks=[])
        digest = hashlib.sha256(json.dumps(row, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        fence = self.tmp / "assignment"
        fence.write_text(json.dumps(dict(row, fence_sha256=digest)))
        binary = Path(os.environ["CRITX_QUALIFICATION_WORKFLOW"])
        env = dict(os.environ, HOME=str(self.tmp), CRITX_WORKTREE_ROOT=str(project), CRITX_HOOKS="on",
                   CRITX_WRITE_FENCE_SHA256=digest, PATH=str(binary.parent) + os.pathsep + os.environ["PATH"])
        cwd = project
        if os.name != "nt":
            alias = self.tmp / "alias"
            alias.symlink_to(self.tmp, target_is_directory=True)
            cwd = alias / "project"
            (project / "link").symlink_to(project / "ok")
        for size in (1, 180_000):
            for key, assignment, allowed in [("ok", fence, True), ("other", fence, False),
                                             ("ok", self.tmp / "missing", False), ("link", fence, False)]:
                event = json.loads(make_event(str(cwd / key), hook_event_name="PreToolUse", cwd=str(cwd)))
                event["toolCall"]["args"]["Content"] = "é" * size
                result = subprocess.run([sys.executable, "-I", "-B", HOOK_SCRIPT, "--pre"], cwd=project,
                                        input=json.dumps(event, ensure_ascii=False).encode(), timeout=6,
                                        env=dict(env, CRITX_WRITE_FENCE=str(assignment)), capture_output=True, check=True)
                self.assertEqual(json.loads(result.stdout), {} if allowed else load_hook_module().BLOCK, (key, size))

    def test_fence_requires_a_bounded_json_acknowledgement(self):
        hook = load_hook_module()
        event = json.loads(make_event("ok", hook_event_name="PreToolUse", cwd=str(self.tmp)))
        with (patch.dict(os.environ, CRITX_WORKTREE_ROOT=str(self.tmp), CRITX_HOOKS="on",
                         CRITX_WRITE_FENCE="assignment", CRITX_WRITE_FENCE_SHA256="1"*64),
              patch.object(hook, "read_event", return_value=event), patch.object(hook, "find_runner", return_value="wf"),
              patch.object(hook, "run_runner_bounded") as run, patch.object(hook, "emit") as emit):
            for output, overflow in [(b"", False), (b"{}", True), (b"null", False)]:
                run.return_value = (0, output, b"", overflow, False)
                hook.run()
                emit.assert_called_with(hook.BLOCK)

    def run_hook(
        self,
        stdin_text: str,
        *,
        path_dirs: list[Path | str] | None = None,
        extra_env: dict[str, str] | None = None,
        cwd: Path | None = None,
    ) -> dict[str, object]:
        env = {
            k: os.environ[k]
            for k in ("SystemRoot", "WINDIR", "COMSPEC", "PATHEXT")
            if k in os.environ
        }
        dirs: list[Path | str] = [self.bin_dir] if path_dirs is None else path_dirs
        env["PATH"] = os.pathsep.join(str(d) for d in dirs)
        if extra_env:
            env.update(extra_env)
        run_cwd = self.hook_cwd if cwd is None else cwd
        hook_arg = "./hooks/check_plan.py" if (run_cwd / "hooks/check_plan.py").is_file() else str(HOOK_SCRIPT)
        proc = subprocess.run(
            [sys.executable, "-I", "-B", hook_arg],
            cwd=run_cwd,
            env=env,
            input=stdin_text,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=15,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, f"hook failed: stderr={proc.stderr!r}")
        self.assertEqual(proc.stderr, "", f"unexpected stderr: {proc.stderr!r}")
        out = json.loads(proc.stdout)
        self.assertIsInstance(out, dict)
        self.assertLessEqual(set(out.keys()), {"overwriteResult"})
        if "overwriteResult" in out:
            self.assertIsInstance(out["overwriteResult"], str)
            self.assertLessEqual(len(out["overwriteResult"]), 4000)
        return out

    def test_hooks_manifest_registration(self) -> None:
        hooks = json.loads((PLUGIN_ROOT / "hooks.json").read_text(encoding="utf-8"))
        spec = hooks["critx-plan-check"]["PostToolUse"][0]
        self.assertEqual(set(spec["matcher"].split("|")), {"write_file", "edit_file"})
        handler = spec["hooks"][0]
        self.assertEqual(handler["type"], "command")
        self.assertEqual(handler["command"], "python3 -I -B ./hooks/check_plan.py")
        self.assertIsInstance(handler["timeout"], int)
        self.assertGreater(handler["timeout"], 0)

    def test_installer_reports_missing_agy(self) -> None:
        result = subprocess.run(
            [sys.executable, "-I", "-B", PLUGIN_ROOT / "install.py"],
            cwd=self.tmp, env={**os.environ, "PATH": str(self.bin_dir)},
            capture_output=True, timeout=5,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(result.stdout)
        self.assertIn(b"agy on PATH", result.stderr)
        self.assertNotIn(b"Traceback", result.stderr)

    def build_valid_bound_plan(self) -> Path:
        workspace = self.tmp / "valid-plan-workspace"
        if workspace.exists():
            shutil.rmtree(workspace)
        shutil.copytree(FIXTURE_PLAN.parent, workspace)
        subject_bytes = (workspace / "repo/src/lib.rs").read_bytes()
        plan_path = workspace / "plan.json"
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        subject = plan["scope"]["subjects"][0]
        subject["byte_len"] = len(subject_bytes)
        subject["sha256"] = hashlib.sha256(subject_bytes).hexdigest()
        plan_path.write_text(json.dumps(plan, indent=2) + "\n", encoding="utf-8")
        return plan_path

    def test_valid_plan_returns_empty_object(self) -> None:
        valid_plan = self.build_valid_bound_plan()
        for tool_name in ("write_file", "edit_file"):
            with self.subTest(tool_name=tool_name):
                record_file = self.tmp / f"invocations-{tool_name}.jsonl"
                self.install_stub(
                    (
                        "import json, pathlib, sys\n"
                        f"with pathlib.Path({str(record_file)!r}).open('a', encoding='utf-8') as f:\n"
                        "    f.write(json.dumps(sys.argv[1:]) + '\\n')\n"
                        "print('{\"exit\":0,\"ok\":true}')\n"
                        "raise SystemExit(0)\n"
                    )
                )
                out = self.run_hook(
                    make_event(
                        str(valid_plan),
                        tool_name=tool_name,
                        cwd=str(valid_plan.parent),
                    )
                )
                self.assertEqual(out, {})
                self.assertTrue(record_file.is_file(), f"runner was not invoked for {tool_name}")
                lines = record_file.read_text(encoding="utf-8").splitlines()
                self.assertEqual(len(lines), 1)
                self.assertEqual(json.loads(lines[0]), ["check", str(valid_plan)])

        skipped_record = self.tmp / "invocations-read_file.jsonl"
        self.install_stub(
            (
                "import json, pathlib, sys\n"
                f"with pathlib.Path({str(skipped_record)!r}).open('a', encoding='utf-8') as f:\n"
                "    f.write(json.dumps(sys.argv[1:]) + '\\n')\n"
                "raise SystemExit(0)\n"
            )
        )
        out = self.run_hook(
            make_event(str(valid_plan), tool_name="read_file", cwd=str(valid_plan.parent))
        )
        self.assertEqual(out, {})
        self.assertFalse(skipped_record.exists())

    def test_wrong_binding_reports_refusal_json(self) -> None:
        refusal_record = {
            "exit": 2,
            "detail": {
                "refusals": [
                    {
                        "code": "binding_mismatch",
                        "key": "repo/src/lib.rs",
                        "pointer": "/scope/subjects/0",
                        "where": "repo/src/lib.rs",
                        "next": "restore the bound bytes or correct the reference",
                    }
                ]
            },
        }
        self.install_stub(
            (
                "import json, sys\n"
                f"print(json.dumps({refusal_record!r}))\n"
                "raise SystemExit(2)\n"
            )
        )
        out = self.run_hook(make_event(str(FIXTURE_PLAN)))
        prefix = "Plan check: could not be examined: "
        self.assertIn("overwriteResult", out)
        msg = out["overwriteResult"]
        self.assertTrue(msg.startswith(prefix), msg)
        parsed = json.loads(msg[len(prefix):])
        self.assertEqual(parsed["exit"], 2)
        refusal = parsed["detail"]["refusals"][0]
        self.assertEqual(refusal["code"], "binding_mismatch")
        self.assertEqual(refusal["key"], "repo/src/lib.rs")
        self.assertEqual(refusal["pointer"], "/scope/subjects/0")

    def test_exit_1_reports_does_not_hold(self) -> None:
        self.install_stub(
            (
                "print('{\"violations\":[{\"key\":\"repo/src/lib.rs\",\"pointer\":\"/scope/subjects/0\"}]}')\n"
                "raise SystemExit(1)\n"
            )
        )
        out = self.run_hook(make_event(str(FIXTURE_PLAN)))
        self.assertIn("overwriteResult", out)
        msg = out["overwriteResult"]
        self.assertTrue(msg.startswith("Plan check: does not hold: "), msg)
        self.assertIn("repo/src/lib.rs", msg)
        self.assertIn("/scope/subjects/0", msg)

    def test_non_json_and_empty_runner_diagnostics(self) -> None:
        for body, expected in [
            (
                "import sys\nsys.stderr.buffer.write(b'private\\n')\nraise SystemExit(2)\n",
                "runner detail unavailable",
            ),
            (
                "import sys\n"
                "sys.stderr.buffer.write(b'   \\n')\n"
                "sys.stdout.buffer.write(b'stdout-detail\\n')\n"
                "raise SystemExit(2)\n",
                "runner detail unavailable",
            ),
            ("raise SystemExit(2)\n", "runner returned no diagnostic"),
        ]:
            with self.subTest(expected=expected):
                self.install_stub(body)
                out = self.run_hook(make_event(str(FIXTURE_PLAN)))
                msg = out["overwriteResult"]
                self.assertTrue(msg.startswith("Plan check: could not be examined: "), msg)
                self.assertIn(expected, msg)
                self.assertNotRegex(msg, "private|stdout-detail")

    def test_missing_runner_reports_unchecked_notice(self) -> None:
        out = self.run_hook(make_event(str(FIXTURE_PLAN)), path_dirs=[])
        self.assertEqual(
            out,
            {
                "overwriteResult": (
                    "Plan check: could not be examined: "
                    "critx-runners not found on PATH; edit was saved unchecked. Install it in an absolute PATH directory."
                )
            },
        )

    def test_find_runner_rejects_cwd_and_relative_path_entries(self) -> None:
        check_plan = load_hook_module()
        cwd_dir = self.tmp / "untrusted-cwd"
        cwd_dir.mkdir()
        abs_bin = self.tmp / "trusted-bin"
        abs_bin.mkdir()
        for directory in (cwd_dir, abs_bin):
            for name in ("critx-runners", "critx-runners.exe"):
                candidate = directory / name
                candidate.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                candidate.chmod(0o755)

        with contextlib.chdir(cwd_dir):
            for raw_path in ("", ".", f".{os.pathsep}relative"):
                with patch.dict(os.environ, {"PATH": raw_path}, clear=False):
                    self.assertIsNone(check_plan.find_runner(os_name="nt"))
            with patch.dict(
                os.environ,
                {"PATH": f".{os.pathsep}{abs_bin}"},
                clear=False,
            ):
                self.assertEqual(
                    check_plan.find_runner(os_name="nt"),
                    str(abs_bin / "critx-runners.exe"),
                )

            with patch.dict(os.environ, {"PATH": "."}, clear=False):
                self.assertIsNone(check_plan.find_runner(os_name="posix"))
            with patch.dict(
                os.environ,
                {"PATH": f".{os.pathsep}{abs_bin}"},
                clear=False,
            ):
                self.assertEqual(
                    check_plan.find_runner(os_name="posix"),
                    str(abs_bin / "critx-runners"),
                )

        # Simulated Windows path syntax: reject empty, ".", relative, and drive-relative entries.
        checked_paths: list[str] = []

        def fake_isfile(candidate: object) -> bool:
            checked_paths.append(str(candidate))
            return str(candidate) == r"C:\Program Files\CritX\critx-runners.exe"

        with (
            patch.object(check_plan, "Path", PureWindowsPath),
            patch.object(check_plan.os, "pathsep", ";"),
            patch.object(check_plan.os.path, "isfile", side_effect=fake_isfile),
            patch.object(check_plan.os, "access", return_value=True),
            patch.dict(
                os.environ,
                {"PATH": r'.;.\bin;\drive-rel;C:drive-cwd;"C:\Program Files\CritX"'},
                clear=False,
            ),
        ):
            found = check_plan.find_runner(os_name="nt")
            self.assertEqual(found, r"C:\Program Files\CritX\critx-runners.exe")
            self.assertEqual(checked_paths, [r"C:\Program Files\CritX\critx-runners.exe"])

        # Reject directory named like the runner on all platforms.
        non_regular_dir = self.tmp / "dir-runner-bin"
        (non_regular_dir / "critx-runners").mkdir(parents=True)
        (non_regular_dir / "critx-runners.exe").mkdir(parents=True)

        with patch.dict(
            os.environ,
            {"PATH": os.pathsep.join([str(non_regular_dir), str(abs_bin)])},
            clear=False,
        ):
            self.assertEqual(
                check_plan.find_runner(os_name="posix"),
                str(abs_bin / "critx-runners"),
            )
            self.assertEqual(
                check_plan.find_runner(os_name="nt"),
                str(abs_bin / "critx-runners.exe"),
            )

        with patch.dict(os.environ, {"PATH": str(non_regular_dir)}, clear=False):
            self.assertIsNone(check_plan.find_runner(os_name="posix"))
            self.assertIsNone(check_plan.find_runner(os_name="nt"))

        # Subprocess check: a runner in cwd with PATH="." is never selected.
        out = self.run_hook(
            make_event(str(FIXTURE_PLAN)),
            path_dirs=["."],
            cwd=cwd_dir,
        )
        self.assertEqual(
            out,
            {
                "overwriteResult": (
                    "Plan check: could not be examined: "
                    "critx-runners not found on PATH; edit was saved unchecked. Install it in an absolute PATH directory."
                )
            },
        )

    @unittest.skipIf(os.name == "nt", "POSIX execute permission bits do not apply on Windows")
    def test_find_runner_rejects_non_executable_file_on_posix(self) -> None:
        check_plan = load_hook_module()
        non_exec_dir = self.tmp / "non-exec-bin"
        non_exec_dir.mkdir()
        non_exec_bin = non_exec_dir / "critx-runners"
        non_exec_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        non_exec_bin.chmod(0o644)

        abs_bin = self.tmp / "exec-bin"
        abs_bin.mkdir()
        exec_bin = abs_bin / "critx-runners"
        exec_bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        exec_bin.chmod(0o755)

        with patch.dict(os.environ, {"PATH": str(non_exec_dir)}, clear=False):
            self.assertIsNone(check_plan.find_runner(os_name="posix"))
        with patch.dict(
            os.environ,
            {"PATH": os.pathsep.join([str(non_exec_dir), str(abs_bin)])},
            clear=False,
        ):
            self.assertEqual(
                check_plan.find_runner(os_name="posix"),
                str(exec_bin),
            )

    def test_deeply_nested_json_handled_at_all_decode_boundaries(self) -> None:
        deep_list = "[" * 2500 + "]" * 2500
        deep_dict = '{"a":' * 2500 + "1" + "}" * 2500
        bad_utf8 = b'\xff\xfe\x80{"format":"critx.plan/1"}'
        check_plan = load_hook_module()

        for label, raw in (
            ("list_depth", deep_list.encode("utf-8")),
            ("invalid_utf8", bad_utf8),
        ):
            with self.subTest(direct_read_event=label):
                fake_stdin = io.TextIOWrapper(io.BytesIO(raw), encoding="utf-8")
                with patch.object(check_plan.sys, "stdin", fake_stdin):
                    self.assertIsNone(check_plan.read_event())

        for label, raw in (
            ("list_depth", deep_list.encode("utf-8")),
            ("dict_depth", deep_dict.encode("utf-8")),
            ("invalid_utf8", bad_utf8),
        ):
            with self.subTest(direct_resolve_plan_path=label):
                target = self.tmp / f"direct-{label}.json"
                target.write_bytes(raw)
                event = json.loads(make_event(str(target)))
                self.assertIsNone(check_plan.resolve_plan_path(event))

        with self.subTest(direct_read_event="dict_depth"):
            fake_stdin = io.TextIOWrapper(
                io.BytesIO(deep_dict.encode("utf-8")), encoding="utf-8"
            )
            with patch.object(check_plan.sys, "stdin", fake_stdin):
                parsed = check_plan.read_event()
            if parsed is not None:
                # Python 3.14+ parses 2,500 nested objects without hitting RecursionError;
                # confirm the parsed non-event object is still rejected locally.
                self.assertIsNone(check_plan.resolve_plan_path(parsed))

        with self.subTest(direct_recursion_error="read_event"):
            fake_stdin = io.TextIOWrapper(
                io.BytesIO(b'{"a":1}'), encoding="utf-8"
            )
            with (
                patch.object(check_plan.sys, "stdin", fake_stdin),
                patch.object(
                    check_plan.json,
                    "loads",
                    side_effect=RecursionError("maximum recursion depth exceeded"),
                ),
            ):
                self.assertIsNone(check_plan.read_event())

        with self.subTest(direct_recursion_error="resolve_plan_path"):
            event = json.loads(make_event(str(FIXTURE_PLAN)))
            with patch.object(
                check_plan.json,
                "loads",
                side_effect=RecursionError("maximum recursion depth exceeded"),
            ):
                self.assertIsNone(check_plan.resolve_plan_path(event))

        with self.subTest(direct_recursion_error="format_detail"):
            with patch.object(
                check_plan.json,
                "loads",
                side_effect=RecursionError("maximum recursion depth exceeded"),
            ):
                self.assertNotIn("raw-", check_plan.format_detail("raw-stdout", "raw-stderr", 2))

        with self.subTest(boundary="stdin"):
            out = self.run_hook(deep_list, path_dirs=[])
            self.assertEqual(out, {})

        with self.subTest(boundary="target_file"):
            deep_file = self.tmp / "deep.json"
            deep_file.write_text(deep_list, encoding="utf-8")
            out = self.run_hook(make_event(str(deep_file)), path_dirs=[])
            self.assertEqual(out, {})

        with self.subTest(boundary="runner_stdout"):
            self.install_stub(
                "import sys\n"
                "sys.stdout.write('[' * 2500 + ']' * 2500)\n"
                "raise SystemExit(2)\n"
            )
            out = self.run_hook(make_event(str(FIXTURE_PLAN)))
            self.assertIn("overwriteResult", out)
            msg = out["overwriteResult"]
            self.assertTrue(msg.startswith("Plan check: could not be examined: "), msg)
            self.assertLessEqual(len(msg), 4000)

        for stream in ("stderr", "stdout"):
            with self.subTest(boundary=f"runner_invalid_utf8_{stream}"):
                self.install_stub(
                    "import sys\n"
                    f"sys.{stream}.buffer.write(b'\\xff\\xfe\\x80bad utf8 diagnostic\\n')\n"
                    f"sys.{stream}.buffer.flush()\n"
                    "raise SystemExit(2)\n"
                )
                out = self.run_hook(make_event(str(FIXTURE_PLAN)))
                self.assertIn("overwriteResult", out)
                msg = out["overwriteResult"]
                self.assertTrue(msg.startswith("Plan check: could not be examined: "), msg)
                self.assertNotIn("bad utf8 diagnostic", msg)

        with self.subTest(boundary="failed_output"):
            with patch.object(check_plan, "run", side_effect=BrokenPipeError()), patch.object(os, "dup2"):
                self.assertEqual(check_plan.main(), 1)

    def test_runner_overflow_stdout_and_stderr_bounded(self) -> None:
        check_plan = load_hook_module()
        expected_msg = check_plan.OVERFLOW_RUNNER_MESSAGE

        # The final LF counts as one byte even on Windows.
        for stream in ("stdout", "stderr"):
            with self.subTest(exact_limit_stream=stream):
                self.install_stub(
                    "import sys\n"
                    f"sys.{stream}.buffer.write(b'A' * 65535 + b'\\n')\n"
                    f"sys.{stream}.buffer.flush()\n"
                    "raise SystemExit(0)\n"
                )
                out = self.run_hook(make_event(str(FIXTURE_PLAN)))
                self.assertEqual(out, {})

        # 64 KiB + 1 byte (65537 bytes) flushed while the child stays alive triggers
        # immediate overflow detection and OVERFLOW_RUNNER_MESSAGE.
        for stream in ("stdout", "stderr"):
            with self.subTest(over_limit_stream=stream):
                self.install_stub(
                    "import sys, time\n"
                    f"sys.{stream}.buffer.write(b'B' * 65536 + b'\\n')\n"
                    f"sys.{stream}.buffer.flush()\n"
                    "time.sleep(30)\n"
                )
                start = time.monotonic()
                out = self.run_hook(make_event(str(FIXTURE_PLAN)))
                elapsed = time.monotonic() - start
                self.assertEqual(out, {"overwriteResult": expected_msg})
                self.assertLess(elapsed, 3.0)

    def test_runner_timeout_reports_unchecked_within_deadline(self) -> None:
        check_plan = load_hook_module()
        self.install_stub("import time\ntime.sleep(30)\n")
        with (
            contextlib.chdir(self.hook_cwd),
            patch.dict(os.environ, {"PATH": str(self.bin_dir)}, clear=False),
            patch.object(check_plan, "RUNNER_TIMEOUT_SECONDS", 0.5),
        ):
            start = time.monotonic()
            out = check_plan.check_plan(FIXTURE_PLAN)
            elapsed = time.monotonic() - start

        self.assertEqual(out, {"overwriteResult": check_plan.TIMEOUT_RUNNER_MESSAGE})
        self.assertLess(elapsed, 2.5)

    @unittest.skipIf(os.name == "nt", "POSIX process group termination")
    def test_runner_timeout_kills_process_group_including_grandchildren(self) -> None:
        check_plan = load_hook_module()
        pid_file = self.tmp / "grandchild.pid"
        self.install_stub(
            "import pathlib, subprocess, sys, time\n"
            "gc = subprocess.Popen([sys.executable, '-I', '-c', 'import time; time.sleep(30)'])\n"
            f"pathlib.Path({str(pid_file)!r}).write_text(str(gc.pid), encoding='utf-8')\n"
            "time.sleep(30)\n"
        )
        with (
            contextlib.chdir(self.hook_cwd),
            patch.dict(os.environ, {"PATH": str(self.bin_dir)}, clear=False),
            patch.object(check_plan, "RUNNER_TIMEOUT_SECONDS", 0.5),
        ):
            start = time.monotonic()
            out = check_plan.check_plan(FIXTURE_PLAN)
            elapsed = time.monotonic() - start
        self.assertEqual(out, {"overwriteResult": check_plan.TIMEOUT_RUNNER_MESSAGE})
        self.assertLess(elapsed, 3.0)
        if pid_file.exists():
            gc_pid = int(pid_file.read_text(encoding="utf-8").strip())
            deadline = time.monotonic() + 1.0
            alive = True
            while time.monotonic() < deadline:
                try:
                    os.kill(gc_pid, 0)
                    # Signal zero also finds zombies when container PID 1 delays reaping.
                    if Path("/proc").is_dir():
                        status = Path(f"/proc/{gc_pid}/status").read_bytes()
                        if any(line.split()[:2] == [b"State:", b"Z"] for line in status.splitlines()):
                            alive = False
                            break
                except (FileNotFoundError, ProcessLookupError):
                    alive = False
                    break
                except PermissionError:
                    pass
                time.sleep(0.05)
            self.assertFalse(alive, f"grandchild {gc_pid} survived timeout killpg")

    def test_oversized_structured_refusal_and_text_bounded_to_4000_chars(self) -> None:
        with self.subTest(kind="structured_json"):
            self.install_stub(
                "import json\n"
                "print(json.dumps({'exit': 2, 'detail': 'x' * 10000}))\n"
                "raise SystemExit(2)\n"
            )
            out = self.run_hook(make_event(str(FIXTURE_PLAN)))
            msg = out["overwriteResult"]
            self.assertLessEqual(len(msg), 4000)
            self.assertTrue(msg.startswith("Plan check: could not be examined: "), msg[:80])
            self.assertIn("critx-runners check RECORD", msg)
            self.assertNotRegex(msg, "x{100}|y{100}")

        with self.subTest(kind="plain_text"):
            self.install_stub(
                "import sys\n"
                "sys.stderr.write('y' * 10000)\n"
                "raise SystemExit(1)\n"
            )
            out = self.run_hook(make_event(str(FIXTURE_PLAN)))
            msg = out["overwriteResult"]
            self.assertLessEqual(len(msg), 4000)
            self.assertTrue(msg.startswith("Plan check: does not hold: "), msg[:80])
            self.assertIn("critx-runners check RECORD", msg)
            self.assertNotRegex(msg, "x{100}|y{100}")

    def test_refusal_exposes_only_the_logical_location(self) -> None:
        record = {"exit": 2, "token": "private", "detail": {"refusals": [
            {"code": "binding_mismatch", "pointer": "/scope/subjects/0",
             "key": "/private", "message": "private\n\x1b[31m", "next": "private"},
            {"key": "private"},
        ]}}
        self.install_stub(f"import json; print(json.dumps({record!r})); raise SystemExit(2)")
        text = self.run_hook(make_event(str(FIXTURE_PLAN)))["overwriteResult"]
        self.assertNotIn("private", text)
        self.assertNotIn("\x1b", text)
        detail = json.loads(text.split(": ", 2)[2])["detail"]
        self.assertEqual(detail["refusals"][0]["pointer"], "/scope/subjects/0")
        self.assertEqual(detail["omitted"], 1)

    def test_ignores_non_plan_json(self) -> None:
        other = self.tmp / "other.json"
        other.write_text('{"format": "other/1"}\n', encoding="utf-8")
        out = self.run_hook(make_event(str(other)), path_dirs=[])
        self.assertEqual(out, {})

    def test_ignores_malformed_json_file(self) -> None:
        broken = self.tmp / "broken.json"
        broken.write_text("{/* JSONC */", encoding="utf-8")
        out = self.run_hook(make_event(str(broken)), path_dirs=[])
        self.assertEqual(out, {})

    def test_ignores_non_json_files(self) -> None:
        readme = self.tmp / "README.md"
        readme.write_text("# readme\n", encoding="utf-8")
        out = self.run_hook(make_event(str(readme)), path_dirs=[])
        self.assertEqual(out, {})

    def test_ignores_missing_file(self) -> None:
        out = self.run_hook(make_event(str(self.tmp / "missing.json")), path_dirs=[])
        self.assertEqual(out, {})

    def test_ignores_malformed_stdin_and_missing_path(self) -> None:
        for stdin_text in ("", "{bad json", "[]", make_event(None)):
            with self.subTest(stdin_text=stdin_text):
                out = self.run_hook(stdin_text, path_dirs=[])
                self.assertEqual(out, {})

    def test_ignores_oversized_stdin_and_plan_file(self) -> None:
        check_plan = load_hook_module()
        oversized_event = json.dumps(
            {
                "hookEventName": "PostToolUse",
                "cwd": str(FIXTURE_PLAN.parent),
                "toolCall": {
                    "id": "toolu_big",
                    "name": "write_file",
                    "args": {
                        "Path": str(FIXTURE_PLAN),
                        "Content": "x" * (check_plan.MAX_STDIN_BYTES + 1),
                    },
                },
            }
        )
        self.assertEqual(self.run_hook(oversized_event, path_dirs=[]), {})

        event = json.loads(make_event(str(FIXTURE_PLAN)))
        with patch.object(check_plan, "MAX_PLAN_BYTES", 64):
            self.assertIsNone(check_plan.resolve_plan_path(event))

    def test_ignores_failed_tool_call(self) -> None:
        out = self.run_hook(
            make_event(str(FIXTURE_PLAN), error="permission denied"),
            path_dirs=[],
        )
        self.assertEqual(out, {})

    def test_critx_hooks_off_skips_check(self) -> None:
        check_plan = load_hook_module()
        marker = self.tmp / "off-invocations.txt"
        self.install_stub(
            "import pathlib\n"
            f"pathlib.Path({str(marker)!r}).write_text('called', encoding='utf-8')\n"
            "raise SystemExit(2)\n"
        )
        out = self.run_hook(
            make_event(str(FIXTURE_PLAN)),
            extra_env={"CRITX_HOOKS": "off"},
        )
        self.assertEqual(out, {})
        self.assertFalse(marker.exists())

        # Direct run() exits immediately before reading stdin, target files, or invoking runner.
        buf = io.StringIO()
        with (
            patch.dict(os.environ, {"CRITX_HOOKS": "off"}, clear=False),
            patch.object(check_plan.sys, "stdout", buf),
            patch.object(check_plan, "read_event", side_effect=AssertionError("read_event called")),
            patch.object(check_plan, "resolve_plan_path", side_effect=AssertionError("resolve_plan_path called")),
            patch.object(check_plan, "check_plan", side_effect=AssertionError("check_plan called")),
        ):
            self.assertEqual(check_plan.run(), 0)
        self.assertEqual(json.loads(buf.getvalue()), {})

        # Exits immediately even while stdin remains open.
        proc = subprocess.Popen(
            [sys.executable, "-I", "-B", str(HOOK_SCRIPT)],
            cwd=self.hook_cwd,
            env={**os.environ, "CRITX_HOOKS": "off", "PATH": str(self.bin_dir)},
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )
        try:
            proc.wait(timeout=5)
            stdout_text = proc.stdout.read() if proc.stdout is not None else ""
            stderr_text = proc.stderr.read() if proc.stderr is not None else ""
        finally:
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream is not None:
                    stream.close()
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(stderr_text, "")
        self.assertEqual(json.loads(stdout_text), {})
        self.assertFalse(marker.exists())

        # Case-sensitive: only exact "off" disables the hook.
        for non_off in ("OFF", "Off", " off ", "0", "false"):
            with self.subTest(critx_hooks=non_off):
                out = self.run_hook(
                    make_event(str(FIXTURE_PLAN)),
                    path_dirs=[],
                    extra_env={"CRITX_HOOKS": non_off},
                )
                self.assertEqual(
                    out,
                    {"overwriteResult": check_plan.MISSING_RUNNER_MESSAGE},
                )


if __name__ == "__main__":
    unittest.main()
