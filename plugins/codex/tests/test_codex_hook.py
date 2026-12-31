"""Exercise the installed hook protocol without a host or network."""

import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

UNIT = Path(__file__).resolve().parents[1]
SCRIPT = UNIT / "hooks/check_plan.py"
HOOK = runpy.run_path(str(SCRIPT))
FIXTURE = UNIT / "fixtures/wrong-binding"
EVENT = dict(cwd=str(FIXTURE), hook_event_name="PostToolUse", tool_name="apply_patch",
             tool_input={"command": "*** Begin Patch\n*** Update File: plan.json\n*** End Patch"})


class CodexHook(unittest.TestCase):
    def test_registered_command_selects_profile(self) -> None:
        manifest = json.loads((UNIT / "hooks.json").read_text(encoding="utf-8"))
        handler = manifest["hooks"]["PostToolUse"][0]["hooks"][0]
        if os.name == "nt":
            command = [shutil.which("pwsh") or "powershell", "-NoProfile", "-NonInteractive",
                       "-Command", handler["commandWindows"]]
        else:
            command = ["sh", "-c", handler["command"]]
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "user home"
            custom = home / "other profile"
            for root in (home / ".codex", custom):
                (root / "hooks").mkdir(parents=True)
                (root / "hooks/check_plan.py").write_text(f"print({root.name!r})\n", encoding="utf-8")
            env = dict(os.environ, HOME=str(home), USERPROFILE=str(home))
            env.pop("CODEX_HOME", None)
            for value in (None, "", str(custom)):
                with self.subTest(home=value):
                    if value is not None:
                        env["CODEX_HOME"] = value
                    result = subprocess.run(command, env=env, capture_output=True, timeout=5, check=True)
                    expected = custom if value else home / ".codex"
                    self.assertEqual(result.stdout.strip(), expected.name.encode())

    def invoke(self, event, **env):
        data = event if isinstance(event, bytes) else json.dumps(event).encode()
        proc = subprocess.run([sys.executable, "-I", "-B", SCRIPT], input=data, capture_output=True,
                              env={**os.environ, "PATH": ".", "CRITX_HOOKS": "", **env}, timeout=15, check=True)
        self.assertFalse(proc.stderr)
        self.assertLessEqual(len(proc.stdout), 8192)
        return json.loads(proc.stdout)

    def test_patch_paths_and_skip(self):
        names = HOOK["edited"]({**EVENT, "tool_input": {"command":
            "*** Add File: a b.json\n*** Update File: x.txt\n*** Move to: plan.json\n+*** Add File: bad.json"}})
        self.assertEqual(names, [FIXTURE / "a b.json", FIXTURE / "plan.json"])
        for event in (dict(EVENT, tool_name="Bash"), dict(EVENT, error=True),
                      dict(EVENT, hook_event_name="PreToolUse"), dict(EVENT, cwd="."),
                      dict(EVENT, tool_input={"command": "*** Update File: policy.json"})):
            self.assertEqual(self.invoke(event), {})
        self.assertEqual(self.invoke(b"invalid", CRITX_HOOKS="off"), {})
        self.assertIn("1 MiB", self.invoke(b"x" * 1048577)["systemMessage"])

    def test_missing_and_relative_runner_are_advisory(self):
        original = (FIXTURE / "plan.json").read_bytes()
        self.assertIn("absolute PATH", self.invoke(EVENT)["systemMessage"])
        self.assertEqual((FIXTURE / "plan.json").read_bytes(), original)
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp).resolve()
            exe = directory / ("critx-runners.exe" if os.name == "nt" else "critx-runners")
            exe.write_bytes(b"")
            exe.chmod(0o755)
            with patch.dict(os.environ, PATH=os.pathsep.join(["", ".", "bin", str(directory)])):
                self.assertEqual(HOOK["runner"](), exe)

    def test_runner_streams_and_refusal(self):
        with tempfile.TemporaryDirectory() as tmp:
            script = Path(tmp) / "check"
            with contextlib.chdir(tmp):
                for program, expected in [
                    ("pass", None), ("import sys; sys.stdout.write('x'*65536)", None),
                    ("print('private'); exit(1)", "does not hold"),
                    ("""print('{"detail":{"refusals":[{"code":"binding_mismatch","pointer":"/scope/subjects/0","key":"repo/src/lib.rs","message":"private"}]}}'); exit(2)""",
                     "binding_mismatch"),
                ]:
                    script.write_text(program, encoding="utf-8")
                    result = HOOK["check"](Path(sys.executable), FIXTURE / "plan.json", time.monotonic() + 5)
                    if expected:
                        self.assertIn(expected, result)
                        self.assertNotIn("private", result)
                    else:
                        self.assertIsNone(result)

    def test_timeout_and_overflow_stop_a_running_child(self) -> None:
        with tempfile.TemporaryDirectory() as tmp, contextlib.chdir(tmp):
            for stream in (None, "stdout", "stderr"):
                with self.subTest(stream=stream):
                    write = f"sys.{stream}.buffer.write(b'x'*65537)\nsys.{stream}.flush()\n" if stream else ""
                    Path("check").write_text("import sys, time\n" + write + "time.sleep(10)\n", encoding="utf-8")
                    start = time.monotonic()
                    result = HOOK["check"](Path(sys.executable), FIXTURE / "plan.json", start + (5 if stream else .1))
                    self.assertIn("64 KiB" if stream else "deadline", result)
                    self.assertLess(time.monotonic() - start, 3)

    def test_windows_exit_race_and_bounded_reap(self) -> None:
        with patch.object(subprocess, "Popen") as popen, patch.object(os, "name", "nt"):
            child = popen.return_value
            child.stdout, child.stderr = io.BytesIO(), io.BytesIO()
            child.wait.side_effect = subprocess.TimeoutExpired("check", 10)
            child.kill.side_effect = PermissionError()
            result = HOOK["check"](SCRIPT, FIXTURE, time.monotonic())
            self.assertIn("deadline", result)
            child.kill.assert_called_once()
            self.assertEqual(child.wait.call_count, 2)
            self.assertLessEqual(child.wait.call_args.kwargs["timeout"], 1.0)
            self.assertTrue(child.stdout.closed and child.stderr.closed)

    def test_closed_pipe_cannot_report_success(self) -> None:
        with (patch.object(subprocess, "Popen") as popen, patch.object(os, "name", "nt"),
              patch("threading.excepthook") as unhandled):
            child = popen.return_value
            child.stdout, child.stderr = io.BytesIO(), io.BytesIO()
            child.stdout.close()
            child.wait.return_value = 0
            child.kill.side_effect = PermissionError()
            self.assertIn("incomplete output", HOOK["check"](SCRIPT, FIXTURE, time.monotonic() + 1))
            child.kill.assert_called_once()
            unhandled.assert_not_called()

@unittest.skipUnless(os.environ.get("CRITX_QUALIFICATION_WORKFLOW"), "requires Workflow host hooks")
class PatchFence(unittest.TestCase):
    def test_saved_record_advisory_does_not_drop_later_keys(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            files = {"assurance-case.json": b'{"format":"critx.assurance-case/2"}', "README.md": b"changed"}
            for key, data in files.items():
                (root / key).write_bytes(data)
            queue = root / ".critx/cache/affected.json"
            for keys in (list(files), list(reversed(files))):
                patch_text = "\n".join(f"*** Update File: {key}" for key in keys)
                event = dict(EVENT, cwd=str(root), tool_input={"command": f"*** Begin Patch\n{patch_text}\n*** End Patch"})
                child = subprocess.run([sys.executable, "-I", "-B", SCRIPT], cwd=root,
                                       input=json.dumps(event).encode(), capture_output=True, timeout=6, check=True,
                                       env=dict(os.environ, HOME=tmp, CRITX_HOOKS="on",
                                                PATH=str(Path(os.environ["CRITX_QUALIFICATION_WORKFLOW"]).parent)
                                                + os.pathsep + os.environ["PATH"]))
                self.assertIn("assurance-case.json", json.loads(child.stdout)["systemMessage"])
                self.assertEqual(json.loads(queue.read_bytes())["keys"], sorted(files))
                self.assertEqual({key: (root / key).read_bytes() for key in files}, files)
                queue.unlink()

    def test_move_delete_create_and_shell(self):
        import hashlib
        with tempfile.TemporaryDirectory() as tmp:
            profile = Path(tmp).resolve()
            work = profile / "project"
            work.mkdir()
            (work / "src").mkdir()
            (work / "src/old").write_bytes(b"before")
            row = dict(wave=1, task_ids=["edit"], worktree_id="worker-edit", base="1"*40,
                       write_allowed=["src/"], read_only=[], finalizer_only=["src/shared"],
                       inputs_sha256="2"*64, required_checks=[])
            digest = hashlib.sha256(json.dumps(row, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
            fence = profile / "assignment"
            fence.write_text(json.dumps(dict(row, fence_sha256=digest)))
            env = dict(os.environ, HOME=tmp, CRITX_WORKTREE_ROOT=str(work), CRITX_WRITE_FENCE=str(fence),
                       CRITX_WRITE_FENCE_SHA256=digest, CRITX_HOOKS="on",
                       PATH=str(Path(os.environ["CRITX_QUALIFICATION_WORKFLOW"]).parent) + os.pathsep + os.environ["PATH"])
            def invoke(headers, tool="apply_patch", cwd=work, **overrides):
                event = dict(cwd=str(cwd), tool_name=tool, hook_event_name="PreToolUse",
                             tool_input={"command": f"*** Begin Patch\n{headers}\n*** End Patch"})
                child = subprocess.run([sys.executable, "-I", "-B", SCRIPT, "--pre"], cwd=work, env=env | overrides,
                                       input=json.dumps(event), text=True, capture_output=True, timeout=6, check=True)
                return json.loads(child.stdout)
            move = "*** Update File: src/old\n*** Move to: src/new"
            self.assertEqual(invoke(move), {})
            self.assertEqual(invoke("*** Update File: src/old\n@@\n ***note***\n-old\n+new"), {})
            if os.name != "nt":
                alias = profile / "alias"
                alias.symlink_to(work, target_is_directory=True)
                self.assertEqual(invoke(move, cwd=alias), {})
                self.assertEqual(invoke(f"*** Update File: {alias / 'src/old'}", cwd=alias), {})
                (work / "src/link").symlink_to(work / "src/old")
                self.assertEqual(invoke("*** Update File: src/link", cwd=alias), HOOK["DENY"])
            self.assertEqual(invoke("*** Delete File: src/old\n*** Add File: src/new"), {})
            for denied in [invoke(move.replace("src/new", "other")), invoke(move.replace("src/old", "other")),
                           invoke("*** Add File: src/new\n*** Delete File: other"), invoke("*** Add File: src/shared"),
                           invoke("*** Add File: src/../other"), invoke("touch other", "Bash"), invoke(move, cwd=profile),
                           invoke(move, CRITX_WRITE_FENCE_SHA256="0"*64), invoke(move, CRITX_WRITE_FENCE_SHA256=""),
                           invoke(move, CRITX_HOOKS="off"), invoke(move, PI_PROFILE="critx-critic")]:
                self.assertEqual(denied["hookSpecificOutput"]["permissionDecision"], "deny")
            self.assertEqual((work / "src/old").read_bytes(), b"before")
            self.assertFalse((work / "other").exists())
            self.assertFalse((work / "src/new").exists())
