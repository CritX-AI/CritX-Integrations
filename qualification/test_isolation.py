"""Verifies disposable profiles, job assignment and teardown on failure."""

import ctypes
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import hosts


class Isolation(unittest.TestCase):
    def test_windows_home_pair_and_environment(self):
        with tempfile.TemporaryDirectory() as tmp:
            # Exercise the split Windows prefix on POSIX without changing pathlib.
            env = dict(PATH="bin", COMSPEC="C:/Windows/System32/cmd.exe",
                       SYSTEMDRIVE="C:", HOME="original", PRIVATE_TOKEN="private")
            platform = Mock(name="windows", environ=env)
            platform.name = "nt"
            platform.path.splitdrive.return_value = ("C:", r"\scratch\home")
            platform.path.isabs.return_value = True
            with patch.object(hosts, "os", platform):
                profile = hosts.Profile(Path(tmp))
                profile.verify()
                self.assertNotIn("SHELL", profile.env)
                self.assertNotIn("PRIVATE_TOKEN", profile.env)
                self.assertEqual(profile.env["COMSPEC"], env["COMSPEC"])
                self.assertEqual(profile.env["CODEX_HOME"], str(profile.root / "codex"))
                for key in ("HOMEDRIVE", "HOMEPATH", "TEMP", "USERPROFILE", "OMP_AGENT_DIR"):
                    with self.subTest(key=key), patch.dict(profile.env, {key: "original"}):
                        with self.assertRaises(hosts.Unavailable):
                            profile.verify()

    def test_windows_hook_python_uses_the_first_suitable_absolute_interpreter(self):
        platform = Mock()
        platform.name = "nt"
        receipt = {"products": {"python": {}}}
        with patch.object(hosts, "os", platform), patch.object(hosts, "installed", side_effect=[
            ("C:/old/python.exe", "3.10.1"), ("C:/new/python3.exe", "3.13.9"),
        ]) as installed:
            self.assertEqual(hosts.hook_python(Mock(), receipt), "C:/new/python3.exe")
        self.assertEqual([c.args[0] for c in installed.call_args_list], ["python", "python3"])
        self.assertTrue(all(c.kwargs["absolute_path_only"] for c in installed.call_args_list))

    def test_job_lifetime_and_fallback(self):
        for assign, terminate in [(True, True), (False, False), (True, False)]:
            with self.subTest(assign=assign, terminate=terminate):
                dll = Mock()
                kernel = dll.kernel32
                kernel.CreateJobObjectW.return_value = 2**40
                kernel.AssignProcessToJobObject.return_value = assign
                kernel.TerminateJobObject.return_value = terminate
                dll.ntdll.NtResumeProcess.return_value = 0
                child = Mock(pid=13, _handle=2**42)
                child.poll.return_value = None
                with (patch.object(ctypes, "windll", dll, create=True),
                      patch.object(hosts, "os", Mock()) as platform,
                      patch.object(subprocess, "CREATE_NEW_PROCESS_GROUP", 512, create=True),
                      patch("subprocess.Popen", return_value=child) as popen,
                      patch("subprocess.run") as fallback):
                    platform.name = "nt"
                    with self.assertRaisesRegex(ValueError, "interrupted" if assign else "nested job"):
                        with hosts.service(["host"], ".", {}, capture=True):
                            kernel.AssignProcessToJobObject.assert_called_once_with(2**40, 2**42)
                            dll.ntdll.NtResumeProcess.assert_called_once_with(2**42)
                            raise ValueError("interrupted")
                    self.assertEqual(popen.call_args.kwargs["creationflags"], 512 | 4)
                    limits = kernel.SetInformationJobObject.call_args.args
                    self.assertEqual(limits[1], 9)
                    self.assertEqual(limits[2]._obj.BasicLimitInformation.LimitFlags, 0x2000)
                    self.assertEqual(kernel.TerminateJobObject.called, assign)
                    self.assertEqual(dll.ntdll.NtResumeProcess.called, assign)
                    kernel.CloseHandle.assert_called_once_with(2**40)
                    if terminate:
                        fallback.assert_not_called()
                    else:
                        self.assertEqual(fallback.call_args.args[0], ["taskkill", "/T", "/F", "/PID", "13"])
                    for pipe in (child.stdin, child.stdout, child.stderr):
                        pipe.close.assert_called_once()

    def test_native_service_closes_pipes(self):
        with tempfile.TemporaryDirectory() as tmp:
            profile = hosts.Profile(Path(tmp))
            profile.verify()
            with hosts.service([sys.executable, "-I", "-c", "import time; time.sleep(20)"],
                               tmp, profile.env, capture=True) as child:
                if os.name == "posix":
                    self.assertEqual(os.getpgid(child.pid), child.pid)
            self.assertIsNotNone(child.poll())
            self.assertTrue(all(pipe.closed for pipe in (child.stdin, child.stdout, child.stderr)))
