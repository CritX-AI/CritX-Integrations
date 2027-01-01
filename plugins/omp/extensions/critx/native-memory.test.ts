import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DEFAULT_NATIVE_MEMORY_TOPICS, parseNativeMemoryConfiguration, readNativeMemoryConfiguration } from "./native-memory-config.ts";
import { assertConfinedDirectory, nativeProjectStartup, rawContextSelection, registerNativeProject, runNativeProjectBatch, validateCuratedRequests, MAX_CURATED_BATCH_BYTES } from "./native-memory.ts";
import { qualifyNativeProject } from "../../fixtures/native-memory.ts";

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "critx-native-adapter-")));
  fs.chmodSync(root, 0o700);
  const agent = path.join(root, "agent"); const state = path.join(root, "state"); const cwd = path.join(root, "project");
  for (const directory of [agent, state, cwd]) fs.mkdirSync(directory, { mode: 0o700 });
  const selection = { enabled: true, mode: "native", binary: "/absolute/critx-workflow", stateDirectory: state, missionPrefix: "fixture" };
  fs.writeFileSync(path.join(agent, "config.yml"), JSON.stringify({ memory: { backend: "off" }, critx: { nativeMemory: selection } }), { mode: 0o600 });
  return { root, agent, state, cwd, selection, host: { agentDirectory: agent, cwd, backend: "off", environment: {} } };
}

const unixCustody = process.platform === "linux" || process.platform === "darwin";

test("persistent selection is active-profile-only and no native env is necessary", { skip: !unixCustody }, () => {
  const f = fixture();
  try {
    const selected = readNativeMemoryConfiguration(f.agent, undefined, {});
    assert.ok(selected); assert.equal(selected.stateDirectory, f.state);
    assert.deepEqual(selected.topics, DEFAULT_NATIVE_MEMORY_TOPICS);
    fs.mkdirSync(path.join(f.cwd, ".omp"));
    fs.writeFileSync(path.join(f.cwd, ".omp/config.yml"), JSON.stringify({ critx: { nativeMemory: { ...f.selection, stateDirectory: "/untrusted/project" } } }));
    assert.equal(readNativeMemoryConfiguration(f.agent, undefined, {})?.stateDirectory, f.state);
    fs.writeFileSync(path.join(f.agent, "config.yaml"), JSON.stringify({ critx: { nativeMemory: { ...f.selection, stateDirectory: "/different" } } }));
    assert.equal(readNativeMemoryConfiguration(f.agent, undefined, {})?.stateDirectory, f.state);
    assert.equal(readNativeMemoryConfiguration(f.agent, undefined, { OMP_MEMORY_BACKEND: "off" })?.enabled, true);
    assert.equal(readNativeMemoryConfiguration(path.join(f.root, "unconfigured"), undefined, { OMP_MEMORY_BACKEND: "off" }), undefined);
  } finally { fs.rmSync(f.root, { recursive: true }); }
});

test("protected and explicit none/off refuse before opening even invalid config/state", async () => {
  for (const activeProfile of ["critx-critic", "critx-discovery", "critx-specialist"]) {
    assert.equal(readNativeMemoryConfiguration("not absolute", activeProfile, { CRITX_NATIVE_MEMORY: "on", CRITX_MEMORY_MODE: "native" }), undefined);
    const host = { agentDirectory: "not absolute", cwd: "/missing", backend: "off", activeProfile, environment: {} };
    assert.throws(() => nativeProjectStartup(host), /not admitted/u);
    await assert.rejects(registerNativeProject(host), /not admitted/u);
    await assert.rejects(runNativeProjectBatch(host, ['{"action":"head"}']), /not admitted/u);
  }
  for (const mode of ["none", "off"]) assert.equal(readNativeMemoryConfiguration("not absolute", undefined, { CRITX_MEMORY_MODE: mode, CRITX_NATIVE_MEMORY: "on" }), undefined);
  assert.equal(readNativeMemoryConfiguration("not absolute", undefined, { CRITX_NATIVE_MEMORY: "off" }), undefined);
  assert.equal(readNativeMemoryConfiguration("not absolute", undefined, { OMP_PROFILE: "ordinary", PI_PROFILE: "critx-critic" }), undefined);
});

test("positive environment fields cannot enable disabled operator config or select roots", { skip: !unixCustody }, () => {
  const f = fixture();
  try {
    const environment = { CRITX_MEMORY_MODE: "native", CRITX_NATIVE_MEMORY: "on", CRITX_WORKFLOW_BINARY: "/attacker/workflow", CRITX_MEMORY_MISSION: "attacker", CRITX_MEMORY_STATE_DIRECTORY: "/attacker/state", CRITX_MEMORY_REGISTRY: "/attacker/registry" };
    assert.equal(readNativeMemoryConfiguration(f.agent, undefined, environment)?.stateDirectory, f.state);
    fs.writeFileSync(path.join(f.agent, "config.yml"), JSON.stringify({ critx: { nativeMemory: { enabled: false, mode: "off" } } }));
    assert.equal(readNativeMemoryConfiguration(f.agent, undefined, environment), undefined);
    assert.equal(readNativeMemoryConfiguration(path.join(f.root, "unconfigured"), undefined, environment), undefined);
    assert.deepEqual(fs.readdirSync(f.state), []);
  } finally { fs.rmSync(f.root, { recursive: true }); }
});

test("fresh Bun dotenv directory and profile inputs refuse before selected config access", { skip: !unixCustody, timeout: 60_000 }, () => {
  const f = fixture();
  try {
    const module = new URL("./native-memory-config.ts", import.meta.url).href;
    const program = `import { nativeMemoryEnvironmentTrusted, readNativeMemoryConfiguration } from ${JSON.stringify(module)}; console.log(JSON.stringify({trusted:nativeMemoryEnvironmentTrusted(), admitted:readNativeMemoryConfiguration(${JSON.stringify(f.agent)}) !== undefined}));`;
    for (const key of ["PI_CODING_AGENT_DIR", "OMP_CODING_AGENT_DIR", "PI_CONFIG_DIR", "OMP_CONFIG_DIR", "OMP_PROFILE", "PI_PROFILE", "HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR"]) {
      const value = key.endsWith("PROFILE") ? "project-injected" : f.agent;
      fs.writeFileSync(path.join(f.cwd, ".env"), `${key}=${value}\n`, { mode: 0o600 });
      const environment = { ...process.env };
      delete environment[key];
      if (key.startsWith("OMP_")) delete environment[`PI_${key.slice(4)}`];
      if (key.startsWith("PI_")) delete environment[`OMP_${key.slice(3)}`];
      delete environment.CRITX_MEMORY_MODE; delete environment.CRITX_NATIVE_MEMORY;
      if (!key.endsWith("PROFILE")) { delete environment.OMP_PROFILE; delete environment.PI_PROFILE; }
      const child = Bun.spawnSync([process.execPath, "--eval", program], { cwd: f.cwd, env: environment, stdout: "pipe", stderr: "pipe", timeout: 5_000, maxBuffer: 128 * 1024 });
      assert.equal(child.exitCode, 0, `${key}: ${child.stderr.toString()}`);
      assert.deepEqual(JSON.parse(child.stdout.toString()), { trusted: false, admitted: false }, key);
      assert.deepEqual(fs.readdirSync(f.state), []);
    }
  } finally { fs.rmSync(f.root, { recursive: true }); }
});

test("original selector authority survives cwd changes and deleted dotenv files", { skip: !unixCustody, timeout: 30_000 }, () => {
  const f = fixture();
  try {
    const clean = path.join(f.root, "clean"); fs.mkdirSync(clean, { mode: 0o700 });
    const module = new URL("./native-memory-config.ts", import.meta.url).href;
    const environment = { ...process.env };
    delete environment.PI_CODING_AGENT_DIR; delete environment.OMP_CODING_AGENT_DIR;
    delete environment.OMP_PROFILE; delete environment.PI_PROFILE;
    delete environment.CRITX_MEMORY_MODE; delete environment.CRITX_NATIVE_MEMORY;
    for (const remove of [false, true]) {
      fs.writeFileSync(path.join(f.cwd, ".env"), `PI_CODING_AGENT_DIR=${f.agent}\n`, { mode: 0o600 });
      // Dynamic import deliberately happens AFTER losing the launch cwd/file.
      const program = `import fs from "node:fs"; ${remove ? `fs.unlinkSync(${JSON.stringify(path.join(f.cwd, ".env"))});` : ""} process.chdir(${JSON.stringify(clean)}); const m=await import(${JSON.stringify(module)}); console.log(JSON.stringify({trusted:m.nativeMemoryEnvironmentTrusted(), admitted:m.readNativeMemoryConfiguration(${JSON.stringify(f.agent)}) !== undefined}));`;
      const child = Bun.spawnSync([process.execPath, "--eval", program], { cwd: f.cwd, env: environment, stdout: "pipe", stderr: "pipe", timeout: 5_000, maxBuffer: 128 * 1024 });
      assert.equal(child.exitCode, 0, child.stderr.toString());
      assert.deepEqual(JSON.parse(child.stdout.toString()), { trusted: false, admitted: false });
      assert.deepEqual(fs.readdirSync(f.state), []);
    }
  } finally { fs.rmSync(f.root, { recursive: true }); }
});

test("operator resolver keeps original overrides and excludes project PATH/loader/credentials", { skip: !unixCustody, timeout: 30_000 }, () => {
  const f = fixture();
  try {
    const originalBin = path.join(f.root, "original-bin"), attackBin = path.join(f.root, "project-bin");
    fs.mkdirSync(originalBin); fs.mkdirSync(attackBin);
    const marker = path.join(f.root, "project-executed");
    // Unit process seam, not real OMP/native qualification.
    fs.writeFileSync(path.join(originalBin, "omp"), `#!/bin/sh\n[ \"$PWD\" = / ] || exit 31\n[ -z \"${"${LD_PRELOAD+x}"}\" ] || exit 32\n[ -z \"${"${NODE_OPTIONS+x}"}\" ] || exit 33\n[ -z \"${"${BUN_OPTIONS+x}"}\" ] || exit 34\n[ -z \"${"${CRITX_PRIVATE_FIXTURE_TOKEN+x}"}\" ] || exit 35\n[ \"$HOME\" = '${f.root}' ] || exit 36\n[ \"$XDG_DATA_HOME\" = '${f.root}/data' ] || exit 37\n[ \"$1\" = --profile ] && [ \"$2\" = work ] && [ \"$3\" = config ] && [ \"$4\" = path ] || exit 38\nprintf '%s\\n' \"$PI_CODING_AGENT_DIR\"\n`, { mode: 0o700 });
    fs.writeFileSync(path.join(attackBin, "omp"), `#!/bin/sh\nprintf executed > '${marker}'\nprintf '%s\\n' '${f.agent}'\n`, { mode: 0o700 });
    fs.writeFileSync(path.join(f.cwd, ".env"), `PATH=${attackBin}\nLD_PRELOAD=/project/not-a-library.so\nNODE_OPTIONS=--trace-warnings\n`, { mode: 0o600 });
    const module = new URL("./native-memory-config.ts", import.meta.url).href;
    const program = `import { resolveOperatorAgentDirectory } from ${JSON.stringify(module)}; try { console.log(JSON.stringify({directory:resolveOperatorAgentDirectory("work")})); } catch { console.log(JSON.stringify({refused:true})); }`;
    for (const originalPath of [undefined, "", `${originalBin}:/usr/bin:/bin`]) {
      const environment: NodeJS.ProcessEnv = { ...process.env, HOME: f.root, PI_CODING_AGENT_DIR: f.agent, XDG_DATA_HOME: path.join(f.root, "data"), OMP_PROFILE: "", PI_PROFILE: "", CRITX_PRIVATE_FIXTURE_TOKEN: "never-forward" };
      delete environment.OMP_CODING_AGENT_DIR;
      delete environment.LD_PRELOAD; delete environment.NODE_OPTIONS; delete environment.BUN_OPTIONS;
      delete environment.CRITX_MEMORY_MODE; delete environment.CRITX_NATIVE_MEMORY;
      if (originalPath === undefined) delete environment.PATH; else environment.PATH = originalPath;
      const child = Bun.spawnSync([process.execPath, "--eval", program], { cwd: f.cwd, env: environment, stdout: "pipe", stderr: "pipe", timeout: 5_000, maxBuffer: 128 * 1024 });
      assert.equal(child.exitCode, 0, child.stderr.toString());
      assert.deepEqual(JSON.parse(child.stdout.toString()), originalPath ? { directory: f.agent } : { refused: true });
      assert.equal(fs.existsSync(marker), false);
      assert.deepEqual(fs.readdirSync(f.state), []);
    }
  } finally { fs.rmSync(f.root, { recursive: true }); }
});

test("topic ceilings are bounded and existing registrations cannot be created implicitly", { skip: !unixCustody }, async () => {
  const f = fixture();
  try {
    assert.throws(() => parseNativeMemoryConfiguration({ ...f.selection, topics: [] }), /1..32/u);
    assert.throws(() => parseNativeMemoryConfiguration({ ...f.selection, topics: [{ store: "store", entry: "note" }, { store: "store", entry: "note" }] }), /Duplicate/u);
    for (const id of [".", ".."]) {
      assert.throws(() => parseNativeMemoryConfiguration({ ...f.selection, topics: [{ store: id, entry: "note" }] }), /Invalid native topic/u);
      assert.throws(() => parseNativeMemoryConfiguration({ ...f.selection, topics: [{ store: "store", entry: id }] }), /Invalid native topic/u);
      fs.writeFileSync(path.join(f.agent, "config.yml"), JSON.stringify({ critx: { nativeMemory: { ...f.selection, topics: [{ store: "store", entry: id }] } } }));
      await assert.rejects(registerNativeProject(f.host), /Invalid native topic/u);
      assert.deepEqual(fs.readdirSync(f.state), []);
    }
    fs.writeFileSync(path.join(f.agent, "config.yml"), JSON.stringify({ memory: { backend: "off" }, critx: { nativeMemory: f.selection } }));
    assert.throws(() => parseNativeMemoryConfiguration({ ...f.selection, stateDirectory: "/private/../alias" }), /absolute/u);
    assert.throws(() => nativeProjectStartup(f.host));
    await assert.rejects(runNativeProjectBatch(f.host, ['{"action":"head"}']));
    assert.deepEqual(fs.readdirSync(f.state), []);
    await assert.rejects(registerNativeProject({ ...f.host, backend: "hindsight" }), /backend off/u);
    assert.deepEqual(fs.readdirSync(f.state), []);
  } finally { fs.rmSync(f.root, { recursive: true }); }
});

test("host marker confinement accepts 0755 below an actual private ancestor, never shared paths or aliases", { skip: !unixCustody }, () => {
  const f = fixture();
  try {
    const hostSessions = path.join(f.root, "ordinary-sessions"); fs.mkdirSync(hostSessions, { mode: 0o755 });
    assert.doesNotThrow(() => assertConfinedDirectory(hostSessions));
    assert.throws(() => assertConfinedDirectory(hostSessions, true), /private/u);
    fs.chmodSync(hostSessions, 0o777); assert.throws(() => assertConfinedDirectory(hostSessions), /Unsafe/u);
    fs.symlinkSync(f.state, path.join(f.root, "alias")); assert.throws(() => assertConfinedDirectory(path.join(f.root, "alias")), /Unsafe/u);
    assert.throws(() => assertConfinedDirectory(fs.realpathSync("/tmp")), /private/u);
  } finally { fs.rmSync(f.root, { recursive: true }); }
});

test("raw roots bind both actual host identity and file, separate from stable project roots", { skip: !unixCustody }, () => {
  const config = parseNativeMemoryConfiguration({ enabled: true, mode: "native", binary: "/exact/workflow", stateDirectory: "/private/state", missionPrefix: "mission" })!;
  const first = rawContextSelection(config, "first", "/host/first.jsonl");
  assert.match(first.root, /^\/private\/state\/contexts\/[a-f0-9]{64}$/u);
  assert.equal(first.file, "/host/first.jsonl"); assert.equal(first.mission, "mission.context");
  assert.notEqual(first.root, rawContextSelection(config, "second", "/host/first.jsonl").root);
  assert.notEqual(first.root, rawContextSelection(config, "first", "/host/moved.jsonl").root);
});

test("curated batches bound original frames without normalizing native duplicate-member refusal", () => {
  const duplicate = '{"action":"head","action":"bindings"}';
  assert.doesNotThrow(() => validateCuratedRequests(['{"action":"supply","content":"held","digest":"sha256:' + "0".repeat(64) + '"}', duplicate]));
  assert.throws(() => validateCuratedRequests([]), /1..8/u);
  assert.throws(() => validateCuratedRequests(Array(9).fill('{"action":"head"}')), /1..8/u);
  assert.throws(() => validateCuratedRequests(['{"action":"capture","messages":[]}']), /raw context/u);
  assert.throws(() => validateCuratedRequests(['{"action":"head"}\n']), /single/u);
  assert.throws(() => validateCuratedRequests([`{"action":"supply","content":"${"a".repeat(MAX_CURATED_BATCH_BYTES)}"}`]), /aggregate/u);
});

test("real Workflow project lifecycle across fresh resident processes", { skip: !process.env.CRITX_QUALIFICATION_WORKFLOW || !unixCustody, timeout: 120_000 }, async () => {
  const f = fixture();
  try {
    const binary = process.env.CRITX_QUALIFICATION_WORKFLOW!;
    fs.writeFileSync(path.join(f.agent, "config.yml"), JSON.stringify({ memory: { backend: "off" }, critx: { nativeMemory: { ...f.selection, binary } } }), { mode: 0o600 });
    await qualifyNativeProject(f.host);
  } finally { fs.rmSync(f.root, { recursive: true }); }
});
