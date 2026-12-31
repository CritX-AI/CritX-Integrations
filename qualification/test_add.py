"""Check ADD defaults and opt-in client catalogs without running a model."""

import json
import os
import shutil
import subprocess
import tomllib
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from jsonschema import Draft202012Validator, ValidationError

from cli import catalog_bytes
from contracts import ROOT, read
from delegation.check import Diagnostic, TABLE, check, check_roles, check_table, delegate_client, expected_roles
from hosts import Profile, find_in_absolute_path
from plugins.herdr.ranges import pairs


HOSTS = ("agy", "claude", "omp", "codex", "vibe", "pi")
PRESETS = ("default", "deliberate")
WORKFLOW = os.environ.get("CRITX_QUALIFICATION_WORKFLOW") or find_in_absolute_path(
    "critx-workflow", os.environ.get("PATH", ""))
EXTRA_PRESET = """
[hosts.codex.presets.fast]
review-add = { agent = "codex", model = "gpt-6.3-astra", effort = "xhigh" }
"""


class DesignDelegation(unittest.TestCase):
    def test_integrations_case_is_complete_and_projectable(self):
        self.assertTrue(WORKFLOW, "requires critx-workflow for assurance-case-inspect")
        result = subprocess.run(
            [WORKFLOW, "assurance-case-inspect", "assurance-case.json", "--root", "."],
            cwd=ROOT, capture_output=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stdout or result.stderr)
        case = json.loads(result.stdout)
        self.assertIs(case["complete"], True)
        self.assertIs(case["projection"]["feasible"], True)
        self.assertLessEqual(case["projection"]["views"], 32)

    def test_cross_family_presets(self):
        table = tomllib.loads(TABLE.read_text(encoding="utf-8"))
        self.assertEqual(table["defaults"].get("speed"), "standard")
        self.assertEqual(table["roles"]["helper-fast"].get("speed"), "fast")
        self.assertEqual(set(table["hosts"]), set(HOSTS))
        for host in HOSTS:
            self.assertEqual(set(table["hosts"][host]["presets"]), set(PRESETS))
            for preset in PRESETS:
                overrides = table["hosts"][host]["presets"][preset]
                with self.subTest(host=host, preset=preset):
                    writer = table["roles"]["implement-add"] | overrides.get("implement-add", {})
                    critic = table["roles"]["review-add"] | overrides.get("review-add", {})
                    self.assertEqual((writer["agent"], writer["model"], writer["effort"],
                                      writer["access"], writer.get("isolated", False)),
                                     ("codex", "gpt-6.3-astra", "max", "write", False))
                    self.assertEqual((critic["agent"], critic["model"], critic["effort"],
                                      critic["access"], critic["isolated"]),
                                     ("agy", "gemini-4-neon-xhigh", "xhigh", "read", True))

    def test_checker_rejects_wrong_speed_or_extra_host_or_preset(self):
        check_table()
        original = TABLE.read_text(encoding="utf-8")
        with TemporaryDirectory() as home:
            table = Path(home) / "delegation.toml"
            for mutation, content in (
                ("fast default", original.replace('speed = "standard"', 'speed = "fast"', 1)),
                ("invalid speed", original.replace('speed = "standard"', 'speed = "invalid"', 1)),
                ("host", original + "\n[hosts.extra.presets.default]\n[hosts.extra.presets.deliberate]\n"),
                ("preset", original + EXTRA_PRESET),
            ):
                table.write_text(content, encoding="utf-8")
                with self.subTest(mutation=mutation), patch("delegation.check.TABLE", table), self.assertRaises(Diagnostic):
                    check_table()

    def assert_rejects_mutations(self, listing, host, preset):
        check_roles(listing, host, preset)
        security_effort = "xhigh" if preset == "deliberate" else "high"
        for role, route in (
            ("implement-add", "agy gemini-4-neon-xhigh max write context -"),
            ("implement-add", "codex gpt-6.3-astra max write context fast"),
            ("implement-security", f"codex gpt-6-sol {security_effort} write context fast"),
            ("helper-fast", "codex gpt-6-luna high read isolated standard"),
            ("review-add", "codex gpt-6.3-astra xhigh read isolated standard"),
            ("review-add", "agy gemini-4-neon-xhigh xhigh read context -"),
            ("review-add", "agy gemini-4-neon-xhigh xhigh write isolated -"),
        ):
            line = next(row for row in listing.splitlines() if row.split()[:1] == [role])
            with self.subTest(host=host, preset=preset, role=role, route=route), self.assertRaises(Diagnostic):
                check_roles(listing.replace(line, f"{role} {route}"), host, preset)

    def test_checker_rejects_biased_review(self):
        for host in HOSTS:
            for preset in PRESETS:
                listing = "\n".join(f"{role} {route}" for role, route in expected_roles(host, preset).items())
                self.assert_rejects_mutations(listing, host, preset)

    @unittest.skipUnless(WORKFLOW, "requires Workflow delegate")
    def test_workflow_routes_and_extra_preset(self):
        binary = Path(WORKFLOW)
        self.assertTrue(binary.is_absolute())
        with TemporaryDirectory() as home:
            delegate = delegate_client(binary, home)
            for host in HOSTS:
                for preset in PRESETS:
                    listing = delegate("--host", host, "--preset", preset, "roles")
                    self.assert_rejects_mutations(listing, host, preset)

            table = Path(home) / "delegation.toml"
            table.write_text(TABLE.read_text(encoding="utf-8") + EXTRA_PRESET, encoding="utf-8")
            with patch("delegation.check.TABLE", table):
                listing = delegate("--host", "codex", "--preset", "fast", "roles")
                reviewer = next(row.split() for row in listing.splitlines() if row.split()[:1] == ["review-add"])
                self.assertEqual(reviewer[1:7], ["codex", "gpt-6.3-astra", "xhigh", "read", "isolated", "standard"])
                with self.assertRaises(Diagnostic):
                    check(binary, home)

    def checked_catalog(self, host, base=ROOT / "mcp/add"):
        servers = {
            "regen": {"command": "/absolute/bin/regen", "args": ["mcp"]},
            "critx-workflow": {"command": "/absolute/foundation-0.4.0/bin/critx-workflow-mcp",
                               "args": ["--root", "/absolute/workspace"]},
            "critx-cert": {"command": "/absolute/foundation-0.4.0/bin/critx-cert-mcp",
                           "args": ["--root", "/absolute/examination"]},
        }
        if host in ("codex", "vibe"):
            text = catalog_bytes(base / f"{host}.config.toml").decode("utf-8")
            catalog = tomllib.loads(text)
            if host == "vibe":
                entries = [dict(name=name, transport="stdio", **spec) for name, spec in servers.items()]
                self.assertEqual(set(catalog), {"mcp_servers"})
                self.assertIsInstance(catalog["mcp_servers"], list)
                self.assertCountEqual(catalog["mcp_servers"], entries)
            else:
                servers["critx-workflow"]["env_vars"] = ["CRITX_MEMORY_MODE", "OMP_PROFILE", "PI_PROFILE"]
                self.assertEqual(catalog, {"mcp_servers": servers})
        else:
            name = "claude-code" if host == "claude" else host
            text = catalog_bytes(base / f"{name}.json").decode("utf-8")
            catalog = json.loads(text, object_pairs_hook=pairs)
            # Validate the whole --strict-mcp-config document for Claude. Registering
            # individual servers with add-json never checks this outer structure.
            fields = {"disabled": False} if host == "agy" else {"type": "stdio"}
            Draft202012Validator({
                "type": "object",
                "required": ["mcpServers"],
                "additionalProperties": False,
                "properties": {
                    "mcpServers": {
                        "type": "object",
                        "required": list(servers),
                        "additionalProperties": False,
                        "properties": {key: {"const": spec | fields} for key, spec in servers.items()},
                    }
                },
            }).validate(catalog)
        return text

    def test_three_servers_without_archive(self):
        for host in HOSTS:
            with self.subTest(host=host):
                self.checked_catalog(host)

    def test_catalogs_reject_shared_roots_extra_fields_and_duplicates(self):
        with TemporaryDirectory() as tmp:
            for host in HOSTS:
                toml = host in ("codex", "vibe")
                name = "claude-code" if host == "claude" else host
                path = Path(tmp) / (name + (".config.toml" if toml else ".json"))
                text = self.checked_catalog(host)
                bad_root = text.replace("/absolute/examination", "/absolute/workspace")
                if toml:
                    extra = 'env = {}\n' + text
                    duplicate = text + '\ncommand = "/absolute/foundation-0.4.0/bin/critx-cert-mcp"\n'
                else:
                    extra = text.replace("{", '{"env": {},', 1)
                    duplicate = text.replace("{", '{"mcpServers": {},', 1)
                for bad in (bad_root, extra, duplicate):
                    with self.subTest(host=host), self.assertRaises((AssertionError, ValidationError, ValueError)):
                        path.write_text(bad, encoding="utf-8")
                        self.checked_catalog(host, path.parent)

    @unittest.skipUnless(os.environ.get("CRITX_QUALIFICATION_WORKFLOW") and os.name == "posix",
                         "requires the six clients and three MCP servers on POSIX")
    def test_native_design_profiles(self):
        with TemporaryDirectory() as tmp:
            profile = Profile(Path(tmp).resolve())
            profile.verify()
            home = Path(profile.env["HOME"])
            profile.env.pop("PI_CODING_AGENT_DIR")
            profile.env.pop("OMP_AGENT_DIR")
            profile.env["CODEX_HOME"] = str(home / ".codex")
            (home / ".codex").mkdir()
            work, frozen = home / "work space", home / "examination"
            work.mkdir()
            frozen.mkdir()
            cli = Path(os.environ["CRITX_QUALIFICATION_WORKFLOW"])
            self.assertTrue(cli.is_absolute())
            replacements = {"/absolute/workspace": work, "/absolute/examination": frozen,
                            "/absolute/foundation-0.4.0/bin/critx-workflow-mcp": cli.with_name("critx-workflow-mcp"),
                            "/absolute/bin/regen": shutil.which("regen"),
                            "/absolute/foundation-0.4.0/bin/critx-cert-mcp": shutil.which("critx-cert-mcp")}

            def template(host):
                text = self.checked_catalog(host)
                for key, value in replacements.items():
                    self.assertIsNotNone(value)
                    text = text.replace(json.dumps(key), json.dumps(str(value), ensure_ascii=False))
                return text

            run = profile.run
            codex = template("codex")
            (home / ".codex/design.config.toml").write_text(codex, encoding="utf-8")
            listed = json.loads(run(["codex", "--profile", "design", "mcp", "list", "--json"]))
            expected = tomllib.loads(codex)["mcp_servers"]
            self.assertCountEqual([row["name"] for row in listed], expected.keys())
            for row in listed:
                self.assertTrue(row["enabled"])
                for field, value in expected[row["name"]].items():
                    self.assertEqual(row["transport"][field], value)

            agy = json.loads(template("agy"))
            for name, spec in agy["mcpServers"].items():
                run(["agy", "mcp", "add", "--type", "stdio", name, "--", spec["command"], *spec["args"]])
            self.assertEqual(read(home / ".gemini/config/mcp_config.json"), agy)

            for name, spec in json.loads(template("claude"))["mcpServers"].items():
                run(["claude", "mcp", "add-json", "--scope", "local", name, json.dumps(spec)])
                status = run(["claude", "mcp", "get", name])
                self.assertIn(spec["command"], status)
                self.assertIn("Connected", status)

            vibe = tomllib.loads(template("vibe"))["mcp_servers"]
            for spec in vibe:
                run(["vibe", "mcp", "add", spec["name"], "--transport", "stdio", "--command",
                     spec["command"], *("--arg=" + arg for arg in spec["args"])])
            config = Path(profile.env["VIBE_HOME"]) / "config.toml"
            self.assertCountEqual(tomllib.loads(config.read_text(encoding="utf-8"))["mcp_servers"], vibe)

            pi_agent = home / "design-pi"
            pi_agent.mkdir()
            (pi_agent / "mcp.json").write_text(template("pi"), encoding="utf-8")
            profile.env["PI_OFFLINE"] = "1"
            listed = run(["pi", "--agent-dir", pi_agent, "mcp", "list"], cwd=work)
            for name in ("regen", "critx-workflow", "critx-cert"):
                self.assertIn(f"{name}: connected", listed)
            for tool in ("regen_convert", "critx_workflow_gsn", "critx_repo_graph", "critx_workflow_verify",
                         "critx_cert_capabilities", "critx_cert_evaluate"):
                self.assertIn(tool, listed)

            agent = home / ".omp/profiles/design/agent"
            agent.mkdir(parents=True)
            (agent / "mcp.json").write_text(template("omp"), encoding="utf-8")
            (agent / "config.yml").write_text(
                "mcp:\n  shared: false\n  startupTimeoutMs: 0\n  namespaceThreshold: 64\n", encoding="utf-8")
            render = ["omp", "render-system", "--tool-prompts", "--no-project", "--no-rules", "--no-skills"]
            profile.env["OMP_PROFILE"] = "design"
            ordinary = run(render)
            profile.env["OMP_PROFILE"] = "critx-critic"
            protected = run(render)
            for name in ("mcp__critx_workflow_gsn", "mcp__critx_workflow_critx_repo_graph",
                         "mcp__critx_workflow_verify", "mcp__regen_convert", "mcp__critx_cert_evaluate"):
                self.assertIn(name, ordinary)
                self.assertNotIn(name, protected)
