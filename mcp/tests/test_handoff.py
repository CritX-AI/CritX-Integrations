"""Linux and macOS. Exercise local host configuration and real MCP, without model turns."""

import hashlib
import json
import os
import select
import shutil
import subprocess
import tempfile
import time
import tomllib
import unittest
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator
from unittest.mock import patch


TEMPLATES = Path(__file__).resolve().parents[1]
HOSTS = ("codex", "claude-code", "agy", "omp", "vibe", "pi")
NAME = "critx-lcm"
CONTEXT, MEMORY = "critx_context", "critx_memory"
PROTOCOL = "2025-11-25"
# Hosted CI runs unoptimized binaries, including first-call schema compilation.
RPC_TIMEOUT = 30
CMD_TIMEOUT = 30
SHUTDOWN_TIMEOUT = 15
MAX_REPLY_BYTES = 2 << 20


def frame(method: str, params: dict, seq: int | None = None) -> bytes:
    data = {"jsonrpc": "2.0", "method": method, "params": params}
    if seq is not None:
        data["id"] = seq
    return (json.dumps(data, separators=(",", ":")) + "\n").encode()


class Handoff(unittest.TestCase):
    def setUp(self) -> None:
        self.cli = Path(os.environ["CRITX_QUALIFICATION_WORKFLOW"])
        self.assertTrue(self.cli.is_absolute())
        self.server = str(self.cli.with_name("critx-workflow-mcp"))
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.workspace = self.home / "work space"
        self.workspace.mkdir()
        self.root = self.home / "private-session"
        # Codex keeps helper binaries outside its temporary directory.
        self.config = self.home / ".codex"
        self.config.mkdir()
        scratch = self.home / "tmp"
        scratch.mkdir()
        self.env = {"HOME": str(self.home), "TMPDIR": str(scratch), "PATH": os.defpath,
                    "CODEX_HOME": str(self.config), "DISABLE_AUTOUPDATER": "1"}
        self.options = ["--native", "--root", str(self.root), "--mission", "atlas",
                        "--session", "sprint1", "--backend", "file", "--store", "notes"]
        self.workspace_args = ["--root", str(self.workspace)]
        self.initialize = frame("initialize", {"protocolVersion": PROTOCOL, "capabilities": {},
                               "clientInfo": {"name": "handoff-test", "version": "1"}}, 1)

    def command(self, *args: str | Path, **env: str) -> str:
        return subprocess.run(args, cwd=self.workspace, env=self.env | env, check=True,
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              text=True, timeout=CMD_TIMEOUT).stdout

    def template(self, host: str) -> tuple[str, list[str]]:
        if host == "vibe":
            path = TEMPLATES / "vibe.config.toml"
            text = path.read_text(encoding="utf-8")
            for example, actual in [("/absolute/bin/critx-workflow-mcp", self.server),
                                    ("/absolute/workspace", str(self.workspace)),
                                    ("/absolute/private/atlas/sprint1", str(self.root))]:
                text = text.replace(json.dumps(example), json.dumps(actual, ensure_ascii=False))
            parsed = tomllib.loads(text)
            expected = {"name": NAME, "transport": "stdio", "command": self.server,
                        "args": self.workspace_args + ["--memory", *self.options]}
            self.assertEqual(parsed, {"mcp_servers": [expected]})
            return text, expected["args"]
        codex = host == "codex"
        path = TEMPLATES / ("codex.config.toml" if codex else f"{host}.json")
        text = path.read_text(encoding="utf-8")
        for example, actual in [("/absolute/bin/critx-workflow-mcp", self.server),
                                ("/absolute/workspace", str(self.workspace)),
                                ("/absolute/private/atlas/sprint1", str(self.root))]:
            text = text.replace(json.dumps(example), json.dumps(actual, ensure_ascii=False))
        parsed = tomllib.loads(text) if codex else json.loads(text)
        fields = {"codex": {"env_vars": ["CRITX_MEMORY_MODE", "CRITX_NATIVE_MEMORY", "OMP_PROFILE", "PI_PROFILE"]},
                  "claude-code": {"type": "stdio"}, "pi": {"type": "stdio"}, "agy": {"disabled": False},
                  "omp": {"type": "stdio", "platforms": ["linux", "darwin"]}}
        key = "mcp_servers" if codex else "mcpServers"
        server = parsed[key][NAME]
        # Never let a template select an executable, extra env, or a real state directory.
        expected = dict(fields[host], command=self.server, args=self.workspace_args + ["--memory", *self.options])
        self.assertEqual(parsed, {key: {NAME: expected}})
        return text, server["args"]

    @unittest.skipUnless(shutil.which("pi"), "Pi client unavailable for native registration")
    def test_pi_configuration(self) -> None:
        self.command(self.cli, "memory", "init", *self.options)
        pi = shutil.which("pi")
        self.assertIsNotNone(pi)
        agent = self.home / "pi-agent"
        agent.mkdir()
        text, args = self.template("pi")
        command = (pi, "--agent-dir", agent, "mcp")
        self.command(*command, "add", NAME, "--", self.server, *args, PI_OFFLINE="1")
        registered = agent / "mcp.json"
        # Pi infers stdio from command and omits the optional type on add.
        added = json.loads(registered.read_text(encoding="utf-8"))
        added["mcpServers"][NAME].setdefault("type", "stdio")
        self.assertEqual(added, json.loads(text))
        registered.write_text(text, encoding="utf-8")
        listed = self.command(*command, "list", PI_OFFLINE="1")
        self.assertIn(f"{NAME}: connected", listed)
        for name in (CONTEXT, MEMORY):
            self.assertIn(name, listed)

    @unittest.skipUnless(all(shutil.which(name) for name in ("codex", "agy", "omp")),
                         "Codex, Antigravity and OMP clients required for native registration")
    def test_native_configuration(self) -> None:
        self.command(self.cli, "memory", "init", *self.options)
        codex, agy, omp = (shutil.which(name) for name in ("codex", "agy", "omp"))
        for tool in (codex, agy, omp):
            self.assertIsNotNone(tool)
            print(Path(tool).name, self.command(tool, "--version").strip())
        text, args = self.template("codex")
        (self.config / "atlas.config.toml").write_text(text, encoding="utf-8")
        self.assertEqual(json.loads(self.command(codex, "mcp", "list", "--json")), [])
        result = json.loads(self.command(codex, "--profile", "atlas", "mcp", "get", NAME, "--json"))
        self.assertTrue(result["enabled"])
        transport = result["transport"]
        self.assertEqual((transport["type"], transport["command"], transport["args"]), ("stdio", self.server, args))
        self.assertCountEqual(transport["env_vars"], ["CRITX_MEMORY_MODE", "CRITX_NATIVE_MEMORY", "OMP_PROFILE", "PI_PROFILE"])

        text, args = self.template("agy")
        self.command(agy, "mcp", "add", "--type", "stdio", NAME, "--", self.server, *args)
        registered = self.home / ".gemini/config/mcp_config.json"
        self.assertEqual(json.loads(registered.read_text(encoding="utf-8")), json.loads(text))
        self.assertRegex(self.command(agy, "mcp", "list"), r"critx-lcm\s+stdio\s+enabled")
        self.command(agy, "mcp", "disable", NAME)
        self.assertRegex(self.command(agy, "mcp", "list"), r"critx-lcm\s+stdio\s+disabled")

        profile = self.home / ".omp/profiles/atlas/agent"
        profile.mkdir(parents=True)
        (profile / "config.yml").write_text(
            "mcp:\n  shared: false\n  startupTimeoutMs: 0\n  namespaceThreshold: 64\n",
            encoding="utf-8",
        )
        (profile / "mcp.json").write_text(self.template("omp")[0], encoding="utf-8")
        render = (omp, "render-system", "--tool-prompts", "--no-project", "--no-rules", "--no-skills")
        tools = self.command(*render, OMP_PROFILE="atlas")
        protected = self.command(*render, OMP_PROFILE="critx-critic")
        for name in (CONTEXT, MEMORY):
            self.assertIn(f"mcp__critx_lcm_{name}", tools)
            self.assertNotIn(f"mcp__critx_lcm_{name}", protected)

    @contextmanager
    def server_tools(self, command: str, args: list[str]) -> Iterator[dict]:
        with subprocess.Popen([command, *args], cwd=self.workspace, env=self.env,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
            self.child = child
            self.pending = bytearray()
            self.seq = 1
            try:
                info = self.exchange(self.initialize)
                self.assertEqual(info["protocolVersion"], PROTOCOL)
                if command == self.server:
                    self.assertEqual(info["serverInfo"], {"name": "critx-workflow", "version": "0.2.0"})
                child.stdin.write(frame("notifications/initialized", {}))
                yield {t["name"]: t for t in self.rpc("tools/list", {})["tools"]}
            finally:
                child.stdin.close()
                try:
                    child.wait(timeout=SHUTDOWN_TIMEOUT)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
                    raise
            self.assertEqual(child.returncode, 0)

    @contextmanager
    def connect(self, args: list[str]) -> Iterator[None]:
        with self.server_tools(self.server, args) as tools:
            for name in (CONTEXT, MEMORY):
                schema = tools[name]["inputSchema"]
                self.assertEqual(schema["required"], ["request"])
                self.assertEqual(set(schema["properties"]), {"request"})
                self.assertEqual(schema["properties"]["request"]["type"], "string")
                self.assertIn("Duplicate keys are refused", schema["properties"]["request"]["description"])
                self.assertFalse(schema["additionalProperties"])
            yield

    def exchange(self, line: bytes) -> dict:
        self.child.stdin.write(line)
        self.child.stdin.flush()
        # Read the fd directly so select never misses a buffered reply.
        fd = self.child.stdout.fileno()
        deadline = time.monotonic() + RPC_TIMEOUT
        end = self.pending.find(b"\n")
        while end < 0:
            size = len(self.pending)
            self.assertLess(size, MAX_REPLY_BYTES, "MCP reply exceeds size limit")
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
                self.fail("MCP reply timed out")
            chunk = os.read(fd, min(65536, MAX_REPLY_BYTES - size))
            self.assertTrue(chunk, "MCP server closed stdout before completing reply")
            self.pending.extend(chunk)
            end = self.pending.find(b"\n", size)
        reply = json.loads(self.pending[:end])
        del self.pending[:end + 1]
        self.assertEqual(reply["id"], self.seq)
        return reply["result"]

    def rpc(self, method: str, params: dict) -> dict:
        self.seq += 1
        return self.exchange(frame(method, params, self.seq))

    def test_design_examination(self) -> None:
        # All six catalogs use the same commands and roots (qualification/test_add.py).
        # Select executables independently of the files under test.
        regen = shutil.which("regen")
        cert = shutil.which("critx-cert-mcp")
        self.assertIsNotNone(regen)
        self.assertIsNotNone(cert)
        frozen = self.home / "examination"
        frozen.mkdir()
        self.assertFalse(frozen.resolve().is_relative_to(self.workspace.resolve()))
        self.assertFalse(self.workspace.resolve().is_relative_to(frozen.resolve()))
        catalog = tomllib.loads((TEMPLATES / "add/codex.config.toml").read_text(encoding="utf-8"))
        roots = {"/absolute/workspace": str(self.workspace), "/absolute/examination": str(frozen)}

        def server(name, binary, expected):
            entry = catalog["mcp_servers"][name]
            args = [roots.get(arg, arg) for arg in entry["args"]]
            self.assertEqual(args, expected)
            if name != "regen":
                self.assertEqual(entry["command"], f"/absolute/foundation-0.4.0/bin/{name}-mcp")
            return self.server_tools(binary, args)

        def invoke(name, **arguments):
            reply = self.rpc("tools/call", {"name": name, "arguments": arguments})
            self.assertFalse(reply["isError"], reply["content"][0]["text"][:300])
            return reply["structuredContent"]

        with server("regen", regen, ["mcp"]) as tools:
            self.assertIn("regen_convert", tools)
            params = {"from": "json", "to": "toml", "source": {"content": '{"limit":3}'}, "evidence": "none"}
            output = invoke("regen_convert", **params)["record"]["output"]
            self.assertEqual(output, invoke("regen_convert", **params)["record"]["output"])
            self.assertEqual(tomllib.loads(output["content"]), {"limit": 3})
            (self.workspace / "limits.toml").write_bytes(output["content"].encode())

        key = "assurance-case.json"
        case = self.workspace / key
        with server("critx-workflow", self.server, self.workspace_args) as tools:
            self.assertIn("critx_workflow_gsn", tools)
            self.assertIn("critx_repo_graph", tools)
            self.assertIn("critx_workflow_verify", tools)
            self.assertNotIn("critx_cert_evaluate", tools)
            self.call("bindings", MEMORY, error="memory_unavailable")
            draft = invoke("critx_workflow_gsn", action="new", id="limits", title="Limits",
                           subject="Generated configuration", goal="The retry limit is three.")
            design = json.loads(draft["case_json"])
            design["case"]["revision"] = {"number": 2, "predecessor_sha256": draft["case_sha256"]}
            design["nodes"][0].update(status="supported", undeveloped=False)
            design["nodes"].append({
                "id": "Sn1", "kind": "solution", "statement": "The TOML file sets limit to three.",
                "status": "supported", "undeveloped": False, "uninstantiated": False,
                "evidence": {"path": "limits.toml", "sha256": "sha256:" + output["sha256"],
                             "kind": "design", "dimension": "evidence_linked", "class": "design_record"},
            })
            design["links"].append({"id": "L1", "kind": "supported_by", "from": "G1", "to": "Sn1"})
            original = json.dumps(design).encode()
            case.write_bytes(original)
            proposal = invoke("critx_workflow_gsn", action="challenge", input=key, target="G1",
                              id="CG1", statement="The runtime can override the file.",
                              expected_sha256="sha256:" + hashlib.sha256(original).hexdigest())
            self.assertEqual(case.read_bytes(), original)
            self.assertEqual(proposal["challenges"][0]["status"], "open")
            case.write_bytes(proposal["case_json"].encode())
            graph = invoke("critx_repo_graph", action="overview")
            self.assertEqual(graph["result"]["stats"]["gsn_goals"], 2)
            built = invoke("critx_repo_graph", action="build")["result"]
            self.assertEqual(built["format"], "critx.repo-graph/2")
            invoke("critx_repo_graph", action="overlay", op={
                "kind": "add_subsystem", "id": "limits", "title": "Limits",
                "summary": "Runtime configuration", "members": ["limits.toml"]})
            overlay = (self.workspace / ".critx/repo-graph.overlay.json").read_bytes()
            self.assertEqual(json.loads(overlay)["format"], "critx.repo-graph-overlay/1")
            brief = invoke("critx_repo_graph", action="brief")["result"]
            self.assertEqual(brief["format"], "critx.repo-brief/1")
            self.assertEqual(brief["overlay_sha256"], hashlib.sha256(overlay).hexdigest())
            plan = invoke("critx_workflow_verify", action="plan", incremental=True)
            self.assertEqual(plan["snapshot"], brief["manifest_sha256"])
            self.assertFalse((self.workspace / ".critx/verify").exists())
            inventory = invoke("critx_workflow_gsn", action="inventory", input=key)
            self.assertEqual(inventory["format"], "critx.inventory/1")
            self.assertCountEqual([row["key"] for row in inventory["entries"]], [key, "limits.toml"])

        for path in (case, self.workspace / "limits.toml"):
            shutil.copyfile(path, frozen / path.name)
        (frozen / "inventory.json").write_bytes(json.dumps(inventory).encode())
        with server("critx-cert", cert, ["--root", str(frozen)]) as tools:
            self.assertIn("critx_cert_evaluate", tools)
            self.assertNotIn("critx_workflow_verify", tools)
            capabilities = invoke("critx_cert_capabilities")
            self.assertEqual(capabilities["version"], "0.3.0")
            self.assertIn("critx.add-bundle/2", capabilities["supported_formats"])
            audit = invoke("critx_cert_evaluate", operation="audit", entry="inventory.json")
            self.assertEqual([o["outcome"] for o in audit["obligations"]], ["pass", "pass"])
            result = invoke("critx_cert_evaluate", operation="analyze", entry=key,
                            options={"input": "inventory.json", "assurance_case_check": True})
            outcomes = {o["criterion"]: o["outcome"] for o in result["obligations"]}
            self.assertEqual(outcomes["evidence-binding"], "pass")
            self.assertEqual(outcomes["challenge"], "unknown")
            self.assertEqual(outcomes["completeness"], "unknown")

            # A same-size edit must invalidate only the changed inventory member.
            limits = frozen / "limits.toml"
            limits.write_bytes(limits.read_bytes().replace(b"3", b"4"))
            changed = invoke("critx_cert_evaluate", operation="audit", entry="inventory.json")
            rows = {o["target"]: o for o in changed["obligations"]}
            self.assertEqual(rows[key]["outcome"], "pass")
            self.assertEqual(rows["limits.toml"]["outcome"], "fail")
            self.assertEqual(rows["limits.toml"]["reason"], "binding_mismatch")

    def call(self, action: str, tool: str = CONTEXT, error: str | None = None, **fields: object) -> dict:
        request = json.dumps(dict(action=action, **fields))
        result = self.rpc("tools/call", {"name": tool, "arguments": {"request": request}})
        self.assertEqual(result["isError"], error is not None, result["content"][0]["text"][:300])
        value = result["structuredContent"]
        if error:
            self.assertEqual(value["error"]["code"] if tool == CONTEXT else value["error"], error)
            return value
        return value["value"] if tool == CONTEXT else value

    def verify(self, **target: str) -> dict:
        begin = self.call("verify" if target else "verify_archive", **target)
        self.assertIsNone(begin["evidence"])
        for _ in range(64):
            step = self.call("verify_step", handle=begin["handle"], units=16)
            if step["evidence"]:
                return step["evidence"]
        self.fail("verification did not finish within the fixture budget")

    def read_capture(self, capture: dict) -> bytes:
        raw = bytearray()
        for _ in range(16):
            page = self.call("peek", fold_id=capture["manifest"], offset=len(raw), limit=16384)
            self.assertEqual(page["evidence"]["kind"], "authenticated_range")
            raw.extend(page["bytes"])
            if page["next_offset"] is None:
                break
            self.assertEqual(page["next_offset"], len(raw))
        self.assertEqual(len(raw), capture["bytes"])
        self.assertEqual(hashlib.sha256(raw).hexdigest(), capture["raw_sha256"])
        return bytes(raw)

    def test_handoff(self) -> None:
        binding = json.loads(self.command(self.cli, "memory", "init", *self.options))["value"]
        previous = None
        for host in (*HOSTS, HOSTS[0]):
            _, args = self.template(host)
            if previous:
                reopened = json.loads(self.command(self.cli, "memory", "open", *self.options))
                self.assertEqual(reopened["value"]["archive"], binding["archive"])
            with self.connect(args):
                self.assertEqual(self.call("bindings", MEMORY), binding)
                status = self.call("status", limit=1)
                self.assertEqual(status["binding"], binding["archive"])
                self.assertFalse(status["whole_archive_verified"])
                if previous:
                    self.call("verify_step", handle=pending, units=1, error="context_request_failed")
                    self.call("status", cursor=cursor, limit=1, error="context_request_failed")
                    self.assertEqual(status["captures"], [span])
                    older = self.call("status", limit=1, cursor=status["cursor"])
                    self.assertEqual(older["captures"], [previous])
                    resumed = self.call("checkpoint", limit=1, resume=checkpoint)
                    self.assertEqual(resumed["captures"], [previous])
                    self.assertEqual(self.read_capture(previous), original)
                    source = self.verify(fold_id=previous["manifest"])
                    self.assertEqual(source["kind"], "whole_source")
                    self.assertEqual(source["capture"], previous)
                    if host == HOSTS[0]:
                        self.assertEqual(self.verify()["kind"], "whole_archive")
                        break
                messages = []
                for i in range(8):
                    text = f"{host} case {i}: " + "parser " * 1400
                    messages.append({"role": "user", "timestamp": 2 * i, "content": text})
                    messages.append({"role": "assistant", "timestamp": 2 * i + 1,
                                     "content": [{"type": "text", "text": text}], "stopReason": "stop"})
                original = json.dumps(messages, sort_keys=True, separators=(",", ":")).encode()
                previous = self.call("capture", messages=messages)["capture"]
                folded = self.call("fold", fold_id=previous["manifest"], capacity=100000, force=True)
                self.assertTrue(folded["changed"])
                span = folded["folds"][0]
                marker = next(m for m in folded["messages"] if m["role"] == "custom")
                self.assertEqual(marker["details"]["fold_id"], span["manifest"])
                self.assertIn(self.read_capture(span)[1:-1], original)
                cursor = self.call("status", limit=1)["cursor"]
                self.assertIsInstance(cursor, str)
                checkpoint = self.call("checkpoint", limit=1)["next_checkpoint"]
                pending = self.call("verify_archive")["handle"]
                self.assertIsNone(self.call("verify_step", handle=pending, units=1)["evidence"])

    def test_portable_batch_handoff(self) -> None:
        messages = [{"role": "user", "content": "Δ"}]
        args = [*self.workspace_args, "--portable"]
        with self.connect(args):
            first = self.call("inspect", messages=messages, offset=0, limit=14)
        with self.connect(args):
            more = {"offset": first["next_offset"], "limit": 512, "expected_sha256": first["raw_sha256"]}
            self.call("inspect", messages=[{"content": "changed"}], error="context_integrity", **more)
            last = self.call("inspect", messages=messages, **more)
            self.assertEqual(bytes(first["bytes"] + last["bytes"]), '[{"content":"Δ","role":"user"}]'.encode())
            self.call("capture", messages=messages, error="context_request_failed")
        self.assertFalse(self.root.exists())

    def test_uninherited_native_off_leaves_server_environment_unchanged(self) -> None:
        self.command(self.cli, "memory", "init", *self.options)
        _, args = self.template("pi")
        # A host may build the child environment separately from its own.
        with patch.dict(os.environ, CRITX_NATIVE_MEMORY="off"):
            self.assertNotIn("CRITX_NATIVE_MEMORY", self.env)
            with self.connect(args):
                self.assertEqual(self.call("status", limit=1)["captures"], [])

    def test_inherited_native_off_and_pi_profiles_refuse_startup(self) -> None:
        self.command(self.cli, "memory", "init", *self.options)
        for host in HOSTS:
            _, args = self.template(host)
            with self.subTest(host=host):
                self.refused(args, CRITX_NATIVE_MEMORY="off")
                for role in ("critx-critic", "critx-discovery", "critx-specialist"):
                    self.refused(args, PI_PROFILE=role)

    def test_admission_and_limits(self) -> None:
        with self.connect(self.workspace_args):
            self.call("status", limit=1, error="context_unavailable")
            self.call("bindings", MEMORY, error="memory_unavailable")
        for host in HOSTS:
            _, args = self.template(host)
            self.refused(args)
            self.assertFalse(self.root.exists())
        self.command(self.cli, "memory", "init", *self.options)
        for host in HOSTS:
            _, args = self.template(host)
            for field in ("--mission", "--session", "--store"):
                wrong = args.copy()
                wrong[wrong.index(field) + 1] = "other"
                self.refused(wrong)
            for mode in ("off", "none"):
                self.refused(args, CRITX_MEMORY_MODE=mode)
            for role in ("critx-critic", "critx-discovery", "critx-specialist"):
                self.refused(args, OMP_PROFILE=role)
        with self.connect(args):
            self.assertEqual(self.call("status", limit=200)["captures"], [])
            self.call("status", limit=201, error="limit_exceeded")
            cap = self.call("capture", messages=[{"role": "user", "content": "sprint one"}])["capture"]
            self.call("peek", fold_id=cap["manifest"], offset=0, limit=16385, error="limit_exceeded")
            handle = self.call("verify_archive")["handle"]
            self.call("verify_step", handle=handle, units=17, error="limit_exceeded")
            self.assertTrue(self.call("cancel", handle=handle)["cancelled"])
            self.call("verify_step", handle=handle, units=1, error="context_request_failed")

        other = ["--native", "--root", str(self.home / "second"), "--mission", "atlas",
                 "--session", "sprint2", "--backend", "file", "--store", "notes", "--entry", "handoff"]
        self.command(self.cli, "memory", "init", *other)
        second = [*self.workspace_args, "--memory", *other]
        with self.connect(second):
            bindings = self.call("bindings", MEMORY)
            self.assertEqual(bindings["selected"]["allowed_entries"], ["handoff"])
            self.assertEqual(self.call("status", limit=1)["captures"], [])
            self.call("peek", fold_id=cap["manifest"], offset=0, limit=1, error="context_integrity")
            note = "parser case 42"
            entry = {
                "id": "handoff", "revision": 1, "parents": [], "kind": "observation",
                "title": "Checkpoint", "author": bindings["owner"], "created": 1, "changed": 1,
                "sources": [], "sensitivity": "repository", "supersedes": None, "restored_from": None,
                "validity": {"not_before": 0, "expires": 4102444800, "revoked": False},
                "body": {"kind": "held", "digest": "sha256:" + hashlib.sha256(note.encode()).hexdigest()},
            }
            head = self.call("head", MEMORY)["head"]
            added = self.call("add", MEMORY, request="checkpoint-1", expected=head, entry=entry, content=note)
            self.assertEqual(added["disposition"], "published")
        with self.connect(second):
            found = self.call("search", MEMORY, literal="parser", offset=0, limit=10)
            self.assertEqual(found["entries"], [entry])
            inspected = self.call("inspect", MEMORY, entry="handoff")
            self.assertEqual(inspected["disposition"], "ready")
            self.assertEqual(inspected["value"], [entry, note])
        with self.connect(args):
            self.assertEqual(self.call("search", MEMORY, literal="parser", offset=0, limit=10)["disposition"], "empty")
            self.assertEqual(self.call("status", limit=1)["captures"], [cap])

    def refused(self, args: list[str], **env: str) -> None:
        result = subprocess.run([self.server, *args], cwd=self.workspace, env=self.env | env,
                                input=self.initialize, capture_output=True, timeout=CMD_TIMEOUT)
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, b"")
