import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CRITX_BUNDLED_SUBAGENTS, critxFormatRoute, critxReadDelegationRoutes } from "./model-routes.ts";

const script = fileURLToPath(new URL("./sync-settings.ts", import.meta.url));
const root = path.resolve(path.dirname(script), "../..");

test("register fences memory-on dispatch, syncs delegation.toml routes into the profile, and leaves project directories untouched", {
  skip: process.platform === "win32" && "The settings utility requires Linux or macOS",
}, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "critx-registration-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agent = path.join(home, "primary");
  const config = path.join(agent, "config.yml");
  const critic = path.join(home, ".omp/profiles/critx-critic/agent/config.yml");
  const project = path.join(home, "project");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ["--no-env-file", script, ...args], {
      cwd: project,
      env: { PATH: process.env.PATH, HOME: home, PI_CODING_AGENT_DIR: agent },
      encoding: "utf8",
    });
  const ok = (...args: string[]) => {
    const r = run(...args);
    assert.equal(r.status, 0, r.stderr);
  };
  const old = path.join(home, "old/omp");
  const link = path.join(agent, "agents/critx-critic.md");
  const release = { root: path.join(home, "old") };
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.mkdirSync(project);
  const localAgents = { "my-agent": "@my-role" };
  const localRole = "local/model:high";
  fs.writeFileSync(
    config,
    JSON.stringify({
      memory: { backend: "native" },
      modelRoles: { "my-role": localRole },
      task: { disabledAgents: ["custom"], agentModelOverrides: localAgents },
      extensions: [path.join(old, "extensions/critx.ts")],
      critx: { workflowRelease: release },
    }),
  );
  fs.symlinkSync(path.join(old, "agents/critx-critic.md"), link);
  const previous = run("--register");
  assert.equal(previous.status, 2);
  assert.ok(previous.stderr.includes(`points to ${path.join(old, "agents/critx-critic.md")}`));
  assert.equal(fs.readlinkSync(link), path.join(old, "agents/critx-critic.md"));
  fs.unlinkSync(link);
  ok("--register");
  const registered = () => Bun.YAML.parse(fs.readFileSync(config, "utf8"));
  assert.deepEqual(registered().task.disabledAgents.sort(), [
    "critx-critic",
    "critx-discovery",
    "critx-specialist",
    "custom",
    "sonic",
  ]);
  assert.deepEqual(registered().critx.workflowRelease, release);
  assert.equal(fs.realpathSync(link), path.join(root, "agents/critx-critic.md"));
  ok("--register");
  assert.equal(run("--check").status, 1);
  ok("--apply");
  ok("--check");
  assert.equal(fs.existsSync(path.join(project, ".omp")), false);
  const defaultDerived = critxReadDelegationRoutes("default");
  assert.equal(registered().modelRoles["my-role"], localRole);
  assert.equal(registered().modelRoles.task, critxFormatRoute(defaultDerived.roles.task!));
  assert.equal(registered().modelRoles["critx-critic"], critxFormatRoute(defaultDerived.roles["critx-critic"]!));
  assert.deepEqual(registered().task.agentModelOverrides, {
    ...localAgents,
    ...CRITX_BUNDLED_SUBAGENTS,
  });
  assert.equal(registered().critx.delegationPreset, "default");

  ok("--apply", "--preset", "deliberate");
  ok("--check");
  const deliberateDerived = critxReadDelegationRoutes("deliberate");
  assert.equal(registered().modelRoles.task, critxFormatRoute(deliberateDerived.roles.task!));
  assert.equal(registered().critx.delegationPreset, "deliberate");

  const refusal = run("--apply", "--preset", "unknown");
  assert.equal(refusal.status, 2);
  assert.match(refusal.stderr, /Select --preset default or deliberate/);

  ok("--register", "--profile", "critx-critic");
  const protectedConfig = Bun.YAML.parse(fs.readFileSync(critic, "utf8"));
  assert.equal(protectedConfig.memory.backend, "off");
  assert.equal(protectedConfig.retry.modelFallback, false);
  assert.equal(protectedConfig.task?.disabledAgents, undefined);
  assert.equal(protectedConfig.critx?.workflowRelease, undefined);
  assert.equal(protectedConfig.skills, undefined);
  fs.unlinkSync(link);
  fs.symlinkSync(path.join(home, "custom.md"), link);
  const badLink = run("--register");
  assert.equal(badLink.status, 2);
  assert.ok(badLink.stderr.includes(`points to ${path.join(home, "custom.md")}`));
  assert.equal(fs.readlinkSync(link), path.join(home, "custom.md"));
});

test("generated YAML profiles and provider model settings survive registration and sync across layout variations", {
  skip: process.platform === "win32",
  timeout: 120000,
}, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "critx-profile-layout-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agent = path.join(home, "agent");
  const config = path.join(agent, "config.yml");
  const models = path.join(agent, "models.yml");
  fs.mkdirSync(agent);
  const ext = ["critx-context.ts", "critx.ts"].map(name => path.join(root, "extensions", name));
  const disabled = ["critx-specialist", "critx-discovery", "critx-critic", "sonic"];
  const judge = "opencode-zen/jev-1.13-free:off";
  const deliberate = critxReadDelegationRoutes("deliberate");
  const critic = critxFormatRoute(deliberate.roles["critx-critic"]!);

  for (let seed = 0; seed < 120; seed++) {
    const eol = seed % 2 ? "\r\n" : "\n";
    const p = " ".repeat([2, 3, 4, 8][(seed >> 1) % 4]!);
    const head = (seed % 3 ? "" : `%YAML 1.2${eol}`) + `---${eol}# header ${seed}${eol}`;
    const tail = `# tail ${seed}  ` + (seed % 5 ? eol : "");
    const old = `local-${seed}`;
    const indent = seed % 2 ? p : "";
    const lines = (s: string[]) => s.join(eol) + eol;
    const beforeConfig =
      head
      + lines([
        "extensions: # paths",
        `${indent}- ${old}`,
        "task:",
        `${p}'disabledAgents':`,
        `${p + p}- ${old}`,
        `${p}maxConcurrency: 3 # preserve`,
        "modelRoles:",
        `${p}critx-critic: old`,
        `${p}judge: old`,
        `${p}custom: ${old}`,
        "retry:",
        `${p}fallbackChains:`,
        `${p + p}judge: # no provider fallback`,
        `${p + p + p}- old`,
        `${p + p}local: [custom]`,
      ])
      + tail;
    const prefix =
      head
      + lines([
        "providers:",
        `${p}opencode-zen:`,
        `${p + p}auth: oauth`,
        `${p + p}baseUrl: https://opencode.ai/inference/systemone`,
        `${p + p}models: # keep this header`,
      ]);
    const suffix = eol + `${p + p}api: typesafe # custom provider setting${eol}` + tail;
    const beforeModels = prefix + `${p + p + p}- id: ${old}${eol}${p + p + p}  api: typesafe` + suffix;
    fs.writeFileSync(config, beforeConfig);
    fs.writeFileSync(models, beforeModels);
    const run = (...args: string[]) => {
      const result = spawnSync(process.execPath, ["--no-env-file", script, ...args], {
        cwd: home,
        env: { HOME: home, PI_CODING_AGENT_DIR: agent, PATH: process.env.PATH },
        encoding: "utf8",
        timeout: 10000,
      });
      assert.equal(result.status, 0, `seed ${seed}: ${result.stderr}`);
    };
    run("--register");
    assert.equal(fs.readFileSync(models, "utf8"), beforeModels);
    run("--apply", "--preset", "deliberate");
    const parsedConfig = Bun.YAML.parse(fs.readFileSync(config, "utf8"));
    assert.deepEqual(parsedConfig.extensions, [old, ...ext]);
    assert.deepEqual(parsedConfig.task.disabledAgents, [old, ...disabled]);
    assert.equal(parsedConfig.task.maxConcurrency, 3);
    assert.equal(parsedConfig.modelRoles.custom, old);
    assert.equal(parsedConfig.modelRoles["critx-critic"], critic);
    assert.equal(parsedConfig.modelRoles.judge, judge);
    assert.equal(parsedConfig.modelRoles.task, critxFormatRoute(deliberate.roles.task!));
    assert.deepEqual(parsedConfig.task.agentModelOverrides, CRITX_BUNDLED_SUBAGENTS);
    assert.equal(parsedConfig.critx.delegationPreset, "deliberate");
    assert.deepEqual(parsedConfig.retry.fallbackChains.judge, []);
    assert.deepEqual(parsedConfig.retry.fallbackChains.local, ["custom"]);

    const afterModels = fs.readFileSync(models, "utf8");
    assert.ok(afterModels.startsWith(prefix + p + p + p + "- ") && afterModels.endsWith(suffix), `model bytes seed ${seed}`);
    assert.deepEqual(
      Bun.YAML.parse(afterModels).providers["opencode-zen"].models,
      [
        { id: old, api: "typesafe" },
        {
          id: "jev-1.13-free",
          name: "Jev 1.13 Free (OpenCode Console)",
          api: "typesafe",
          reasoning: false,
          input: ["text"],
          supportsTools: false,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      ],
      `models seed ${seed}`,
    );
  }
});

test("sync writes critic profile first, primary second, skips current files and reports partial write failures", {
  skip: process.platform === "win32",
}, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "critx-sync-order-"));
  const agent = path.join(home, "primary");
  fs.mkdirSync(agent, { recursive: true });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const probe = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import path from "node:path";
    import { syncOmpSettings } from ${JSON.stringify(script)};

    const home = process.env.HOME;
    const agent = process.env.PI_CODING_AGENT_DIR;
    const criticConfig = path.join(home, ".omp/profiles/critx-critic/agent/config.yml");
    const primaryConfig = path.join(agent, "config.yml");

    assert.equal(await syncOmpSettings(["--register"]), 0);

    const origLink = fs.linkSync;
    const origRename = fs.renameSync;
    const writes = [];
    fs.linkSync = (from, to) => { writes.push(String(to)); return origLink(from, to); };
    fs.renameSync = (from, to) => { writes.push(String(to)); return origRename(from, to); };
    try {
      assert.equal(await syncOmpSettings(["--apply", "--preset", "default"]), 0);
    } finally {
      fs.linkSync = origLink;
      fs.renameSync = origRename;
    }
    const criticIdx = writes.indexOf(criticConfig);
    const primaryIdx = writes.indexOf(primaryConfig);
    assert.ok(criticIdx !== -1 && primaryIdx !== -1, "expected critic and primary writes: " + writes.join(", "));
    assert.ok(criticIdx < primaryIdx, "wrong write order: " + writes.join(", "));

    // Second --apply with no drift writes nothing.
    const secondWrites = [];
    fs.linkSync = (from, to) => { secondWrites.push(String(to)); return origLink(from, to); };
    fs.renameSync = (from, to) => { secondWrites.push(String(to)); return origRename(from, to); };
    try {
      assert.equal(await syncOmpSettings(["--apply"]), 0);
    } finally {
      fs.linkSync = origLink;
      fs.renameSync = origRename;
    }
    assert.deepEqual(secondWrites, []);

    // Partial write failure on primaryConfig after criticConfig succeeds.
    fs.writeFileSync(criticConfig, fs.readFileSync(criticConfig, "utf8").replace(/mistral\\/mistral-5-0-flash:high/g, "stale/model:low"));
    fs.writeFileSync(primaryConfig, fs.readFileSync(primaryConfig, "utf8").replace(/mistral\\/mistral-5-0-flash:high/g, "stale/model:low"));
    const primaryBefore = fs.readFileSync(primaryConfig, "utf8");
    fs.renameSync = (from, to) => {
      if (String(to) === primaryConfig) throw Object.assign(new Error("simulated disk error"), {code: "EIO"});
      return origRename(from, to);
    };
    try {
      await assert.rejects(
        syncOmpSettings(["--apply", "--preset", "deliberate"]),
        error => error.message.includes("Already written:")
          && error.message.includes(criticConfig)
          && error.message.includes("Failed writing " + primaryConfig),
      );
    } finally {
      fs.renameSync = origRename;
    }
    assert.equal(fs.readFileSync(primaryConfig, "utf8"), primaryBefore);
    assert.ok(fs.readFileSync(criticConfig, "utf8").includes("mistral/mistral-5-0-flash:high"));

    // Failure on the very first write reports nothing written.
    fs.writeFileSync(criticConfig, fs.readFileSync(criticConfig, "utf8").replace(/mistral\\/mistral-5-0-flash:high/g, "stale/model:low"));
    fs.renameSync = (from, to) => {
      if (String(to) === criticConfig) throw Object.assign(new Error("simulated disk error"), {code: "EIO"});
      return origRename(from, to);
    };
    try {
      await assert.rejects(
        syncOmpSettings(["--apply", "--preset", "deliberate"]),
        error => error.message.includes("Nothing was written.")
          && error.message.includes("Failed writing " + criticConfig),
      );
    } finally {
      fs.renameSync = origRename;
    }
  `;
  const result = spawnSync(process.execPath, ["--no-env-file", "-e", probe], {
    cwd: home,
    env: { HOME: home, PI_CODING_AGENT_DIR: agent, PATH: process.env.PATH },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
});
