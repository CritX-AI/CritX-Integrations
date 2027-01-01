import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, delimiter } from "node:path";
import test from "node:test";

const unit = dirname(import.meta.dirname);
const entry = join(unit, "index.js");
const inspect = join(unit, "tests/inspect.ts");
const workflow = process.env.CRITX_QUALIFICATION_WORKFLOW;

function profile(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-test-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const agent = join(home, "agent");
  const cwd = join(home, "project");
  for (const dir of [agent, cwd]) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { fixture: {
    baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "unused",
    models: [{ id: "local", name: "Local fixture", contextWindow: 16_384, maxTokens: 4096 }],
  } } }));
  const path = workflow ? dirname(workflow) + delimiter + process.env.PATH : process.env.PATH;
  const env = { HOME: home, PI_CODING_AGENT_DIR: agent, PATH: path, TMPDIR: home };
  function run(args, settings = {}, prompts = []) {
    const result = spawnSync("pi", [
      "--agent-dir", agent, "--mode", "rpc", "--offline", "--model", "fixture/local",
      "--no-context-files", "--no-mcp", "--no-skills", "--no-prompt-templates", ...args,
    ], {
      env: { ...env, ...settings }, cwd, timeout: 15_000, maxBuffer: 1024 * 1024, encoding: "utf8",
      input: prompts.map(message => JSON.stringify({ type: "prompt", message }) + "\n").join("")
        + '{"type":"get_commands","id":"list"}\n',
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    const frames = result.stdout.trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(frames.filter(f => ["agent_start", "extension_error"].includes(f.type)), []);
    const list = frames.find(f => f.id === "list");
    assert.equal(list?.success, true, result.stderr);
    return { commands: list.data.commands, notices: frames.filter(f => f.method === "notify").map(f => f.message) };
  }
  return { agent, cwd, run };
}

test("Pi RPC discovers the package and loads an explicit standalone entry without a model turn", t => {
  const { agent, run } = profile(t);
  cpSync(unit, join(agent, "extensions/critx-pi"), { recursive: true });
  for (const args of [["--no-extensions", "-e", entry], []]) {
    const { commands, notices } = run(["--no-session", ...args, "-e", inspect]);
    assert.equal(commands.filter(c => c.name === "critx-context" && c.source === "extension").length, 1);
    assert.match(notices.find(n => n.startsWith("Snapshot")), /^Snapshot [0-9a-f]{64} current\..*critx_repo_graph action=brief/);
    assert.deepEqual(JSON.parse(notices.find(n => n.startsWith("["))).filter(name => name.startsWith("context_")).sort(), ["context_expand", "context_search"]);
    assert.ok(!existsSync(join(agent, "critx-context")));
  }
});

test("ephemeral Pi sessions distinguish invalid commands from unavailable archives", t => {
  const { agent, run } = profile(t);
  const invalid = ["unknown", "status extra", "verify extra", "check", "search", "expand", "expand bad", "search " + "é".repeat(513)];
  const valid = ["status", "verify", "search two words", "expand " + "a".repeat(64)];
  const { notices } = run(["--no-session", "--no-extensions", "-e", entry], { CRITX_HOOKS: "off" },
    [...invalid, ...valid, "check saved plan.json"].map(args => "/critx-context " + args));
  assert.equal(notices.length, invalid.length + valid.length + 1);
  for (const notice of notices.slice(0, invalid.length)) assert.match(notice, /^Use \/critx-context /);
  for (const notice of notices.slice(invalid.length, -1)) assert.match(notice, /^critx_context_unavailable:/);
  assert.match(notices.at(-1), /CRITX_HOOKS=off/);
  assert.ok(!existsSync(join(agent, "critx-context")));
});

test("Pi warns once about an invalid GPT speed without echoing the value or enabling memory", t => {
  const { run } = profile(t);
  const { commands, notices } = run(["--no-session", "--no-extensions", "-e", entry],
    { CRITX_MEMORY_MODE: "none", CRITX_GPT_SPEED: "private".repeat(100) });
  assert.ok(!commands.some(c => c.name === "critx-context"));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /CRITX_GPT_SPEED/);
  assert.doesNotMatch(notices[0], /private/);
});

test("Pi excludes competing interception and protected or disabled sessions before registration", t => {
  const { run } = profile(t);
  for (const env of [
    { NECRO_PI_CONTEXT_MODE: "" }, { NECRO_PI_CONTEXT_MODE: "enabled" },
    { PI_PROFILE: "critx-critic" }, { PI_PROFILE: "critx-discovery" }, { PI_PROFILE: "critx-specialist" },
    { OMP_PROFILE: "critx-critic" }, { CRITX_MEMORY_MODE: "none" }, { CRITX_MEMORY_MODE: " NONE " },
  ]) {
    const { commands, notices } = run(["--no-session", "--no-extensions", "-e", entry, "-e", inspect], env);
    assert.ok(!commands.some(c => c.name === "critx-context"));
    assert.ok(!JSON.parse(notices[0]).some(name => name.startsWith("context_")));
  }
});

test("archive opt-out preserves orientation, assigned writes, changed keys and plan checks", {
  skip: !workflow && "requires Workflow host hooks",
}, t => {
  const { agent, cwd, run } = profile(t);
  const row = { base: "1".repeat(40), finalizer_only: [], inputs_sha256: "2".repeat(64), read_only: ["other"],
    required_checks: [], task_ids: ["edit"], wave: 1, worktree_id: "worker-edit", write_allowed: ["plan.json"] };
  const digest = createHash("sha256").update(JSON.stringify(row)).digest("hex");
  const fence = join(agent, "assignment");
  writeFileSync(fence, JSON.stringify({ ...row, fence_sha256: digest }));
  writeFileSync(join(cwd, "plan.json"), '{"format":"critx.plan/1"}');
  const env = { CRITX_NATIVE_MEMORY: "off", CRITX_HOOKS: "on", CRITX_WORKTREE_ROOT: cwd,
    CRITX_WRITE_FENCE: fence, CRITX_WRITE_FENCE_SHA256: digest };
  const args = ["--no-extensions", "-e", join(unit, "tests/exercise.ts")];
  const { notices } = run(args, env);
  assert.match(notices[0], /^Snapshot [0-9a-f]{64} current/);
  assert.match(notices.join("\n"), /Plan check: could not be examined/);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, ".critx/cache/affected.json"))).keys, ["plan.json"]);
  for (const mode of ["NONE", " none "]) {
    assert.deepEqual(run(args, { ...env, CRITX_MEMORY_MODE: mode }).notices, ["isolated write refused"]);
  }
  assert.ok(!existsSync(join(agent, "critx-context")));
});

test("real Pi session binds, captures, verifies, expands, folds, vetoes and reopens without replacement", {
  skip: !workflow && "set CRITX_QUALIFICATION_WORKFLOW for the native Workflow fixture",
}, t => {
  const { agent, cwd, run } = profile(t);
  const file = join(cwd, "fixture.jsonl");
  const header = { type: "session", version: 3, id: "fixture", timestamp: new Date().toISOString(), cwd };
  writeFileSync(file, JSON.stringify(header) + "\n");
  const args = ["--session", file, "--no-extensions", "-e"];
  const { notices } = run([...args, join(unit, "tests/exercise.ts")]);
  assert.ok(notices.includes("verified workflow hooks"), JSON.stringify(notices));
  assert.deepEqual(notices.filter(n => n.startsWith("critx_context_")).map(n => n.split(":")[0]), [
    "critx_context_refused", "critx_context_unavailable", "critx_context_unavailable", "critx_context_unavailable",
  ]);
  const saved = readFileSync(file, "utf8");
  assert.ok(saved.includes("critx-context-compaction"));
  assert.match(run([...args, entry]).notices.join(" "), /^Snapshot [0-9a-f]{64} current/);
  const reopened = readFileSync(file, "utf8");
  assert.ok(reopened.startsWith(saved));
  assert.doesNotMatch(reopened.slice(saved.length), /critx-pi-binding/);
  const root = join(agent, "critx-context/fixture");
  rmSync(root, { recursive: true });
  assert.match(run([...args, entry]).notices.join(" "), /critx_context_unavailable/);
  assert.ok(!existsSync(root));
});
