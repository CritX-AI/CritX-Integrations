"""Test live orchestration without opening a socket or sending a prompt."""

import base64
import contextlib
import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock, patch

import live_harnesses as live
import with_gpt_proxy as launcher
from cli import Diagnostic


class LiveHarnesses(unittest.TestCase):
    def test_compat_only_by_default(self):
        with patch.object(sys, "argv", ["live_harnesses", "--catalog", "."]), \
                patch.object(live, "compat", return_value=True) as compat, patch.object(live, "live") as turn:
            self.assertEqual(live.main(), 0)
            self.assertCountEqual([c.args[0] for c in compat.call_args_list], live.OPERATIONS)
            turn.assert_not_called()

    def test_failed_checks_do_not_earn_live_credit(self):
        with patch.object(sys, "argv", ["live_harnesses", "--live-models"]), \
                patch.object(live, "compat", side_effect=lambda u, *_: u != "plugins/agy"), \
                patch.object(live, "live") as turn, contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(live.main(), 1)
            self.assertCountEqual([c.args[0] for c in turn.call_args_list], set(live.MODELS) - {"agy"})

    def test_turn_arguments_and_outputs(self):
        for host, model in live.MODELS.items():
            command = live.turn_args(host, "binary", "fixed prompt")
            self.assertEqual(command[-1], "fixed prompt")
            self.assertEqual(command[command.index("--model") + 1], model)
            self.assertIn("exec" if host == "codex" else "-p", command)
            flag = {"pi": "--no-session", "omp": "--no-session", "codex": "--ephemeral",
                    "claude-code": "--no-session-persistence", "agy": "--no-server", "vibe": "--max-turns"}[host]
            self.assertIn(flag, command)
        live.verify_reply("answer\n", "answer")
        for value in ("", "echo answer", "answer\nprivate", "Answer"):
            with self.assertRaises(Diagnostic) as error:
                live.verify_reply(value, "answer")
            self.assertNotIn("private", str(error.exception))

    def test_no_refresh_credential_forwarded(self):
        claims = base64.urlsafe_b64encode(json.dumps({"exp": 2040000000}).encode()).decode()
        auth = {"tokens": {"access_token": "a." + claims + ".b", "account_id": "test", "refresh_token": "private"}}
        with patch("time.time", return_value=2000000000):
            self.assertNotIn("private", json.dumps(live.codex_access(auth)))
        with patch("time.time", return_value=2040000000):
            with self.assertRaises(Diagnostic):
                live.codex_access(auth)

    def test_proxy_speed_and_teardown_on_turn_and_startup_failures(self):
        for options, tier, early_exit in (
            ({}, "fast", False),
            ({}, "fast", True),
            ({"speed": "ultrafast"}, "ultrafast", False),
            ({"speed": "standard"}, None, False),
        ):
            with self.subTest(options=options, early_exit=early_exit), patch.object(launcher, "binary", return_value="proxy"), \
                    patch.object(launcher, "service") as service, patch.object(launcher.socket, "socket") as sock, \
                    patch.object(launcher.socket, "create_connection") as connect:
                listener = sock.return_value.__enter__.return_value
                listener.getsockname.return_value = ("127.0.0.1", 50721)
                child = MagicMock()
                service.return_value.__enter__.return_value = child
                child.poll.return_value = 1 if early_exit else None
                original = {"PATH": "fixture", "CCP_CODEX_SERVICE_TIER": "inherited"}
                with self.assertRaisesRegex(Diagnostic, "did not start" if early_exit else "turn failed"):
                    with launcher.proxy(Path("."), original, **options) as local:
                        self.assertEqual(local["ANTHROPIC_BASE_URL"], "http://127.0.0.1:50721")
                        self.assertEqual(local["ANTHROPIC_AUTH_TOKEN"], "critx-proxy")
                        self.assertEqual(local["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"], "1")
                        self.assertNotIn("CCP_CODEX_SERVICE_TIER", local)
                        raise Diagnostic("turn failed")
                self.assertEqual(original, {"PATH": "fixture", "CCP_CODEX_SERVICE_TIER": "inherited"})
                listener.bind.assert_called_once_with(("127.0.0.1", 0))
                expected = {"PATH": "fixture"}
                if tier is not None:
                    expected["CCP_CODEX_SERVICE_TIER"] = tier
                service.assert_called_once_with(["proxy", "serve", "--port", "50721", "--no-monitor"], Path("."), expected)
                self.assertEqual(connect.called, not early_exit)
                service.return_value.__exit__.assert_called_once()
