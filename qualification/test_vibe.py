from pathlib import Path
import io
import os
import sys
import json
import subprocess
import time
import tomllib
import unittest
from tempfile import TemporaryDirectory
from unittest.mock import call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "plugins/vibe/server"))
import review_server

VALID_REPORT = "\n".join([
    "## Scope reviewed",
    "- plan.json",
    "## Findings",
    "- None",
    "## Unresolved questions",
    "- None",
    "## Explicitly out of scope",
    "- Runtime checks",
])


def _process_alive(pid: int) -> bool:
    if os.name == "nt":
        # Signal zero sends CTRL_C_EVENT on Windows. Query the exit code instead.
        import ctypes
        from ctypes.wintypes import BOOL, DWORD, HANDLE, LPDWORD

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel = ctypes.windll.kernel32
        kernel.OpenProcess.argtypes = [DWORD, BOOL, DWORD]
        kernel.OpenProcess.restype = HANDLE
        kernel.GetExitCodeProcess.argtypes = [HANDLE, LPDWORD]
        kernel.CloseHandle.argtypes = [HANDLE]
        handle = kernel.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
        if not handle:
            return False
        try:
            exit_code = DWORD()
            queried = kernel.GetExitCodeProcess(handle, ctypes.byref(exit_code))
            return bool(queried) and exit_code.value == STILL_ACTIVE
        finally:
            kernel.CloseHandle(handle)

    try:
        os.kill(pid, 0)
        # Signal zero also finds zombies when container PID 1 delays reaping.
        if Path("/proc").is_dir():
            status = Path(f"/proc/{pid}/status").read_bytes()
            return not any(line.split()[:2] == [b"State:", b"Z"] for line in status.splitlines())
    except (FileNotFoundError, ProcessLookupError):
        return False
    except PermissionError:
        return True
    return True


class ReviewBounds(unittest.TestCase):
    @unittest.skipIf(os.name == "nt", "requires directory symlinks")
    def test_freeze_rejects_a_destination_below_an_aliased_source(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root / "source").mkdir()
            (root / "alias").symlink_to(root, target_is_directory=True)
            destination = root / "source/originals"
            with self.assertRaisesRegex(review_server.InvalidArguments, "outside"):
                review_server.freeze(root / "alias/source", destination)
            self.assertFalse(destination.exists())

    def test_duplicate_members_are_rejected_before_tool_selection(self):
        frames = [
            '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"' + tool +
            '","arguments":{"path":"first","pa\\u0074h":"second"}}}'
            for tool in ("review_artifacts", "read_file")
        ]
        frames.append('{"jsonrpc":"2.0","id":1,"id":2,"method":"ping"}')
        result = subprocess.run([sys.executable, "-I", review_server.__file__], input="\n".join(frames).encode(),
                                capture_output=True, timeout=5, check=True)
        self.assertEqual([json.loads(line)["error"]["code"] for line in result.stdout.splitlines()], [-32700]*3)

    def test_reports_require_nonempty_sections_in_order(self):
        headings = review_server.REQUIRED_HEADINGS
        for report in ("\n".join(headings), VALID_REPORT.replace("- plan.json", "  "),
                       "\n".join(h + "\nNone" for h in reversed(headings)), VALID_REPORT + "\n" + headings[-1]):
            with self.subTest(report=report), self.assertRaisesRegex(RuntimeError, "incomplete report"):
                review_server.run_review([sys.executable, "-I", "-c", f"print({report!r})"], {}, 5)

    def test_invalid_limits_never_start_a_child(self):
        with TemporaryDirectory() as directory, patch.object(review_server, "run_review") as run:
            for key, values in [("max_turns", [0, 201, True, 1.5, "30"]),
                                ("timeout_seconds", [59, 3601, False, None])]:
                for value in values:
                    with self.subTest(key=key, value=value), self.assertRaisesRegex(ValueError, key):
                        review_server.review_artifacts({"path": directory, key: value})
            run.assert_not_called()

    def test_limits_reach_child_without_granting_project_trust(self):
        with TemporaryDirectory() as directory, patch.object(review_server, "run_review") as run:
            run.return_value = "observed"
            for turns, seconds in [(1, 60), (200, 3600)]:
                result = review_server.review_artifacts({"path": directory, "max_turns": turns, "timeout_seconds": seconds})
                self.assertEqual(result, "observed")
                argv, _, timeout = run.call_args.args
                self.assertNotIn("--trust", argv)
                self.assertEqual(argv[argv.index("--max-turns") + 1], str(turns))
                self.assertEqual(timeout, seconds)

    def test_single_file_review_has_only_the_requested_copy_and_no_writer_authority(self):
        with TemporaryDirectory() as root:
            artifact = Path(root) / "plan.json"
            artifact.write_bytes(b"frozen")
            (Path(root) / "private").write_bytes(b"other")
            def inspect(argv, env, seconds):
                cwd = Path(env["VIBE_CWD"])
                self.assertEqual(list(cwd.iterdir()), [cwd / artifact.name])
                self.assertEqual((cwd / artifact.name).read_bytes(), b"frozen")
                self.assertNotEqual(cwd, artifact.parent)
                self.assertEqual(argv[argv.index("--enabled-tools") + 1], "read_file")
                self.assertNotIn("--auto-approve", argv)
                self.assertEqual(env["OMP_MEMORY_BACKEND"], "off")
                self.assertNotIn("CRITX_WORKSPACE", env)
                self.assertEqual(env["CRITX_HOOKS"], "off")
                config = tomllib.loads((Path(env["VIBE_HOME"]) / "config.toml").read_text())
                self.assertEqual(config["outside_workdir"], "deny")
                self.assertEqual(config["enabled_tools"], ["read_file"])
                for tool in ("write_file", "edit", "bash", "powershell", "git_bash", "skill"):
                    self.assertEqual(config["tools"][tool]["permission"], "never")
                return VALID_REPORT + "\n"
            with patch.object(review_server, "run_review", inspect):
                self.assertEqual(review_server.review_artifacts({"path": str(artifact)}), VALID_REPORT + "\n")
                with self.assertRaises(review_server.InvalidArguments):
                    review_server.review_artifacts({"path": str(artifact), "verify": True})
            self.assertEqual(artifact.read_bytes(), b"frozen")

    def test_child_failure_is_not_a_report(self):
        for program, reason in [
            ("import sys; print('private'); sys.stderr.write('private'); sys.exit(7)", "exit 7"),
            ("pass", "no report"), ("print('x' * 4194305)", "4 MiB"),
            ("import sys; sys.stdout.buffer.write(bytes([255]))", "UTF-8"),
        ]:
            with self.subTest(program=program), self.assertRaisesRegex(RuntimeError, reason) as failure:
                review_server.run_review([sys.executable, "-I", "-c", program], {}, 5)
            self.assertNotIn("private", str(failure.exception))

    def test_dispatch_preserves_error_and_warning_in_tool_channel(self):
        with TemporaryDirectory() as root, patch.object(review_server, "reply") as reply, \
                patch.object(review_server, "run_review") as run, patch.object(review_server, "load_knowledge", return_value=None):
            request = {"jsonrpc": "2.0", "method": "tools/call", "params": {"name": "review_artifacts", "arguments": {"path": root}}}
            review_server.dispatch(request)
            run.assert_not_called()
            request["id"] = 1
            run.return_value = "observed"
            review_server.dispatch(request)
            self.assertIn("Warning:", reply.call_args.args[1]["content"][0]["text"])
            run.side_effect = RuntimeError("Vibe failed (exit 7)")
            review_server.dispatch(request)
            self.assertTrue(reply.call_args.args[1]["isError"])

    def test_no_report_and_timeout_preserve_session_guidance(self):
        run = review_server.run_review
        with TemporaryDirectory() as root, patch.object(review_server, "reply") as reply:
            request = {"jsonrpc":"2.0", "id":1, "method":"tools/call",
                       "params":{"name":"review_artifacts", "arguments":{"path":root}}}
            for program, reason in [("pass", "no report"), ("import time; time.sleep(3)", "exceeded")]:
                def child(command, env, seconds):
                    return run([sys.executable, "-I", "-c", program], env, 1)
                with self.subTest(reason=reason), patch.object(review_server, "run_review", child):
                    review_server.dispatch(request)
                    result = reply.call_args.args[1]
                    self.assertTrue(result["isError"])
                    self.assertRegex(result["content"][0]["text"], reason + ".*session")

    @unittest.skipUnless(Path("/dev/full").exists(), "requires a failing output device")
    def test_failed_protocol_and_diagnostic_writes_keep_failure_status(self):
        with open("/dev/full", "wb") as full:
            for err in (subprocess.PIPE, full):
                result = subprocess.run([sys.executable, "-I", review_server.__file__],
                                        input=b'{"jsonrpc":"2.0","method":"ping","id":1}\n',
                                        stdout=full, stderr=err, timeout=5)
                self.assertEqual(result.returncode, 1)
                if err == subprocess.PIPE:
                    self.assertIn(b"MCP I/O failed", result.stderr)
                    self.assertNotIn(b"Traceback", result.stderr)

    def test_protocol_recovers_after_bad_and_oversized_frames(self):
        wire = [b'{', b'[]', b'x' * (review_server.MAX_REQUEST + 1),
                b'{"jsonrpc":"2.0","method":"notifications/initialized"}',
                b'{"jsonrpc":"2.0","method":"private","id":1}',
                b'{"jsonrpc":"2.0","method":"tools/call","id":2,"params":[]}',
                b'{"jsonrpc":"2.0","method":"ping","id":3}']
        result = subprocess.run([sys.executable, "-I", review_server.__file__], input=b'\n'.join(wire),
                                capture_output=True, timeout=5, check=True)
        self.assertEqual(result.stderr, b'')
        self.assertNotIn(b'private', result.stdout)
        frames = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual([frame['error']['code'] for frame in frames[:-1]], [-32700,-32600,-32600,-32601,-32602])
        self.assertEqual(frames[-1], {"jsonrpc":"2.0", "id":3, "result":{}})

    def test_model_validation_uses_vibe_home_and_rejects_bad_or_unknown_aliases(self):
        with TemporaryDirectory() as root, patch.object(review_server, "run_review") as run:
            vibe_home = Path(root) / "vibe"
            vibe_home.mkdir()
            config = vibe_home / "config.toml"
            config.write_text(
                '[[models]]\nname = "mistral-5-0-flash"\nprovider = "mistral"\nalias = "mistral-5-0-flash"\n'
                '[[models]]\nname = "mistral-5-0-flash"\nprovider = "mistral"\nalias = "critx-reviewer-model"\n',
                encoding="utf-8",
            )
            run.return_value = VALID_REPORT
            with patch.dict(os.environ, {"VIBE_HOME": str(vibe_home)}, clear=False):
                # Valid declared alias reaches child env.
                result = review_server.review_artifacts({"path": root, "model": "critx-reviewer-model"})
                self.assertEqual(result, VALID_REPORT)
                _, child_env, _ = run.call_args.args
                self.assertEqual(child_env["VIBE_ACTIVE_MODEL"], "critx-reviewer-model")
                run.reset_mock()

                # Empty, whitespace, and control-char model values are rejected before launching child.
                for bad in ("", "   ", " critx-reviewer-model ", "bad alias", "bad\nalias", "bad\talias", "bad\x1balias", "bad\x00alias"):
                    with self.subTest(bad_model=bad), self.assertRaisesRegex(review_server.InvalidArguments, "model"):
                        review_server.review_artifacts({"path": root, "model": bad})

                # Unknown alias is rejected without echoing the unknown value.
                with self.assertRaisesRegex(review_server.InvalidArguments, r"\[\[models\]\] alias") as failure:
                    review_server.review_artifacts({"path": root, "model": "secret-unknown-alias"})
                self.assertNotIn("secret-unknown-alias", str(failure.exception))

                # Oversized config.toml (> 1 MiB) fails closed.
                config.write_bytes(b"#" * (review_server.MAX_CONFIG_BYTES + 1))
                with self.assertRaisesRegex(RuntimeError, "1 MiB"):
                    review_server.review_artifacts({"path": root, "model": "mistral-5-0-flash"})

                # Malformed TOML fails closed.
                config.write_text("[[models]\nbroken = [", encoding="utf-8")
                with self.assertRaisesRegex(RuntimeError, "invalid UTF-8 or TOML"):
                    review_server.review_artifacts({"path": root, "model": "mistral-5-0-flash"})

                # Missing config.toml fails closed.
                config.unlink()
                with self.assertRaisesRegex(RuntimeError, "Cannot read Vibe config.toml"):
                    review_server.review_artifacts({"path": root, "model": "mistral-5-0-flash"})
            run.assert_not_called()

            # Fallback to ~/.vibe/config.toml when VIBE_HOME is unset.
            fake_home = Path(root) / "home"
            (fake_home / ".vibe").mkdir(parents=True)
            (fake_home / ".vibe/config.toml").write_text(
                '[[models]]\nname = "mistral-5-0-flash"\nprovider = "mistral"\nalias = "home-alias"\n',
                encoding="utf-8",
            )
            env_without_vibe = {k: v for k, v in os.environ.items() if k != "VIBE_HOME"}
            env_without_vibe["HOME"] = env_without_vibe["USERPROFILE"] = str(fake_home)
            with patch.dict(os.environ, env_without_vibe, clear=True):
                packet = Path(root) / "frozen"
                packet.mkdir()
                result = review_server.review_artifacts({"path": str(packet), "model": "home-alias"})
                self.assertEqual(result, VALID_REPORT)
                self.assertEqual(run.call_args.args[1]["VIBE_ACTIVE_MODEL"], "home-alias")

    def test_exit_zero_requires_complete_headings_and_rejects_turn_limit(self):
        # Preserve the complete report, including original line endings.
        crlf = VALID_REPORT.replace("\n", "\r\n").encode("utf-8")
        report = review_server.run_review(
            [sys.executable, "-I", "-c", f"import sys; sys.stdout.buffer.write({crlf!r})"], {}, 5
        )
        self.assertEqual(report, crlf.decode())

        # Turn-limit marker is rejected even when all four headings appear.
        with self.assertRaisesRegex(RuntimeError, "turn limit"):
            review_server.run_review(
                [sys.executable, "-I", "-c", f"print({(VALID_REPORT + chr(10) + 'Stopped: turn_limit')!r})"],
                {},
                5,
            )

        # Missing any single required heading is rejected and becomes isError=True on dispatch.
        for heading in review_server.REQUIRED_HEADINGS:
            incomplete = "\n".join(line for line in VALID_REPORT.splitlines() if line.strip() != heading)
            with self.subTest(missing=heading), TemporaryDirectory() as root, patch.object(review_server, "reply") as reply:
                request = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                           "params": {"name": "review_artifacts", "arguments": {"path": root}}}
                orig_run = review_server.run_review
                with patch.object(
                    review_server,
                    "run_review",
                    lambda cmd, env, sec, body=incomplete: orig_run([sys.executable, "-I", "-c", f"print({body!r})"], env, 5),
                ):
                    review_server.dispatch(request)
                result = reply.call_args.args[1]
                self.assertTrue(result["isError"])
                self.assertIn("missing required review sections", result["content"][0]["text"])

    def test_timeout_kills_process_group_including_grandchildren(self):
        with TemporaryDirectory() as root:
            pid_file = Path(root) / "grandchild.pid"
            program = (
                "import pathlib, subprocess, sys, time\n"
                "gc = subprocess.Popen([sys.executable, '-I', '-c', 'import time; time.sleep(30)'])\n"
                f"pathlib.Path({str(pid_file)!r}).write_text(str(gc.pid))\n"
                "time.sleep(30)\n"
            )
            start = time.monotonic()
            with self.assertRaisesRegex(RuntimeError, "exceeded"):
                review_server.run_review([sys.executable, "-I", "-c", program], {}, 1)
            elapsed = time.monotonic() - start
            self.assertLess(elapsed, 8.0 if os.name == "nt" else 4.0)
            self.assertTrue(pid_file.is_file(), "child did not record a grandchild PID before timeout")
            gc_pid = int(pid_file.read_text().strip())
            deadline = time.monotonic() + (2.0 if os.name == "nt" else 1.0)
            alive = _process_alive(gc_pid)
            while alive and time.monotonic() < deadline:
                time.sleep(0.05)
                alive = _process_alive(gc_pid)
            self.assertFalse(alive, f"grandchild {gc_pid} survived review timeout")

    @unittest.skipIf(os.name == "nt", "requires POSIX executable mock vibe script")
    def test_child_env_enforces_memory_and_hook_isolation(self):
        with TemporaryDirectory() as root:
            bin_dir = Path(root) / "bin"
            bin_dir.mkdir()
            stub = bin_dir / "vibe_stub.py"
            stub.write_text(
                "import os\n"
                "print('## Scope reviewed')\n"
                "print('CRITX_MEMORY_MODE=' + os.environ.get('CRITX_MEMORY_MODE', '<unset>'))\n"
                "print('CRITX_NATIVE_MEMORY=' + os.environ.get('CRITX_NATIVE_MEMORY', '<unset>'))\n"
                "print('CRITX_HOOKS=' + os.environ.get('CRITX_HOOKS', '<unset>'))\n"
                "print('## Findings')\n"
                "print('- None')\n"
                "print('## Unresolved questions')\n"
                "print('- None')\n"
                "print('## Explicitly out of scope')\n"
                "print('- Runtime checks')\n",
                encoding="utf-8",
            )
            mock_vibe = bin_dir / "vibe"
            mock_vibe.write_text(
                f'#!/bin/sh\nexec "{sys.executable}" -I "{stub}" "$@"\n',
                encoding="utf-8",
            )
            mock_vibe.chmod(0o755)
            path_env = str(bin_dir) + os.pathsep + os.environ.get("PATH", "")
            with patch.dict(
                os.environ,
                {
                    "PATH": path_env,
                    "CRITX_MEMORY_MODE": "native",
                    "CRITX_NATIVE_MEMORY": "on",
                    "CRITX_HOOKS": "on",
                },
                clear=False,
            ):
                report = review_server.review_artifacts({"path": root})
                self.assertEqual(os.environ["CRITX_MEMORY_MODE"], "native")
                self.assertEqual(os.environ["CRITX_NATIVE_MEMORY"], "on")
                self.assertEqual(os.environ["CRITX_HOOKS"], "on")
            lines = {line.strip() for line in report.splitlines()}
            self.assertIn("CRITX_MEMORY_MODE=none", lines)
            self.assertIn("CRITX_NATIVE_MEMORY=off", lines)
            self.assertIn("CRITX_HOOKS=off", lines)


class WindowsReviewJob(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(review_server.os, "name", "nt"))
        self.enterContext(patch.object(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x200, create=True))
        windows = self.enterContext(patch.object(review_server.ct, "windll", create=True))
        self.kernel = windows.kernel32
        self.kernel.CreateJobObjectW.return_value = 123
        self.kernel.SetInformationJobObject.return_value = 1
        self.kernel.AssignProcessToJobObject.return_value = 1
        self.kernel.TerminateJobObject.return_value = 1
        self.resume = windows.ntdll.NtResumeProcess
        self.resume.return_value = 0
        self.launch = self.enterContext(patch.object(subprocess, "Popen"))
        self.child = self.launch.return_value
        self.child.pid = 4242
        self.child._handle = 456
        self.child.stdout = io.BytesIO(VALID_REPORT.encode())
        self.child.wait.return_value = 0
        self.taskkill = self.enterContext(patch.object(subprocess, "run"))

    def test_timeout_terminates_job_then_closes_after_reaping(self):
        def resume(process):
            self.kernel.AssignProcessToJobObject.assert_called_once_with(123, process)
            return 0

        def close(job):
            self.kernel.TerminateJobObject.assert_called_once_with(job, 1)
            self.assertEqual(self.child.wait.call_args_list, [call(timeout=2), call()])

        self.resume.side_effect = resume
        self.kernel.CloseHandle.side_effect = close
        self.child.wait.side_effect = [subprocess.TimeoutExpired("vibe", 2), 1]
        with self.assertRaisesRegex(RuntimeError, "exceeded 2 s"):
            review_server.run_review(["vibe"], {}, 2)
        self.kernel.CreateJobObjectW.assert_called_once_with(None, None)
        job, kind, limits, size = self.kernel.SetInformationJobObject.call_args.args
        self.assertEqual((job, kind, size), (123, 9, review_server.ct.sizeof(review_server._ExtendedLimits)))
        self.assertEqual(limits._obj.BasicLimitInformation.LimitFlags, 0x2000)
        self.assertEqual(self.launch.call_args.kwargs["creationflags"], 0x204)
        self.resume.assert_called_once_with(456)
        self.kernel.CloseHandle.assert_called_once_with(123)
        self.taskkill.assert_not_called()
        self.child.kill.assert_not_called()

    def test_overflow_terminates_job_and_preserves_report_limit(self):
        with patch.object(review_server, "MAX_REPORT", 8), self.assertRaisesRegex(RuntimeError, "4 MiB"):
            review_server.run_review(["vibe"], {}, 2)
        self.kernel.TerminateJobObject.assert_called_once_with(123, 1)
        self.kernel.CloseHandle.assert_called_once_with(123)
        self.taskkill.assert_not_called()
        self.child.kill.assert_not_called()

    def test_normal_exit_closes_job(self):
        self.assertEqual(review_server.run_review(["vibe"], {}, 2), VALID_REPORT)
        self.kernel.CloseHandle.assert_called_once_with(123)
        self.taskkill.assert_not_called()

    def test_launch_failure_closes_job(self):
        self.launch.side_effect = OSError("missing vibe")
        with self.assertRaisesRegex(RuntimeError, "Cannot launch Vibe"):
            review_server.run_review(["vibe"], {}, 2)
        self.kernel.CloseHandle.assert_called_once_with(123)

    def test_resume_failure_kills_and_reaps_suspended_child(self):
        self.resume.return_value = -1
        with self.assertRaisesRegex(RuntimeError, "Cannot launch Vibe"):
            review_server.run_review(["vibe"], {}, 2)
        self.child.kill.assert_called_once_with()
        self.child.wait.assert_called_once_with()
        self.assertTrue(self.child.stdout.closed)
        self.kernel.CloseHandle.assert_called_once_with(123)
        self.taskkill.assert_not_called()

    def _assert_windows_termination(self, *, returncode=0, taskkill_error=None, kill_error=None):
        self.child.wait.side_effect = [subprocess.TimeoutExpired("vibe", 2), 1]
        self.child.kill.side_effect = kill_error

        def taskkill(command, **kwargs):
            self.child.kill.assert_not_called()
            if taskkill_error is not None:
                raise taskkill_error
            return subprocess.CompletedProcess(command, returncode)

        self.taskkill.side_effect = taskkill
        with self.assertRaisesRegex(RuntimeError, "exceeded 2 s"):
            review_server.run_review(["vibe"], {}, 2)
        self.taskkill.assert_called_once_with(
            ["taskkill", "/F", "/T", "/PID", "4242"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=5, check=False,
        )
        self.child.kill.assert_called_once_with()

    def test_missing_job_launches_without_suspension(self):
        self.kernel.CreateJobObjectW.return_value = 0
        self._assert_windows_termination()
        self.assertEqual(self.launch.call_args.kwargs["creationflags"], 0x200)
        self.resume.assert_not_called()
        self.kernel.CloseHandle.assert_not_called()

    def test_failed_job_limits_close_handle_and_launch_without_suspension(self):
        self.kernel.SetInformationJobObject.return_value = 0
        self._assert_windows_termination(taskkill_error=OSError("missing taskkill"))
        self.assertEqual(self.launch.call_args.kwargs["creationflags"], 0x200)
        self.resume.assert_not_called()
        self.kernel.CloseHandle.assert_called_once_with(123)

    def test_failed_assignment_resumes_without_job(self):
        self.kernel.AssignProcessToJobObject.return_value = 0
        self._assert_windows_termination(returncode=1)
        self.resume.assert_called_once_with(456)
        self.kernel.TerminateJobObject.assert_not_called()
        self.kernel.CloseHandle.assert_called_once_with(123)

    def test_denied_assignment_and_taskkill_fall_back_to_child_kill(self):
        self.kernel.AssignProcessToJobObject.side_effect = PermissionError("nested job denied")
        self._assert_windows_termination(taskkill_error=PermissionError("access denied"))
        self.resume.assert_called_once_with(456)
        self.kernel.CloseHandle.assert_called_once_with(123)

    def test_failed_termination_and_taskkill_timeout_fall_back_to_child_kill(self):
        self.kernel.TerminateJobObject.return_value = 0
        self._assert_windows_termination(
            taskkill_error=subprocess.TimeoutExpired("taskkill", 5),
            kill_error=PermissionError("child already exited"),
        )
        self.kernel.TerminateJobObject.assert_called_once_with(123, 1)
        self.kernel.CloseHandle.assert_called_once_with(123)
