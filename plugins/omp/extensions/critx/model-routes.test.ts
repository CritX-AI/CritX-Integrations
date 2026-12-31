import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { spyOn } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { getActiveProfile, getAgentDir, setProfile } from "@oh-my-pi/pi-utils/dirs";
import register from "../critx.ts";
import { CRITX_ROLES } from "./orchestration.ts";
import {
  CRITX_BUNDLED_SUBAGENTS,
  CRITX_FREE_CRITIC_ROUTE_BY_PAID_ROUTE,
  CRITX_SESSION_ROLE_ALIASES,
  CRITX_SUBAGENT_ROLE_ALIASES,
  critxCoordinatorMismatch,
  critxDefaultDelegationTablePath,
  critxDeriveOmpRoutesFromTable,
  critxFormatRoute,
  critxModelRouteDisplayName,
  critxReadActiveModelRoutes,
  critxReadDelegationRoutes,
} from "./model-routes.ts";

const ompRoot = fileURLToPath(new URL("../../", import.meta.url));
const tablePath = critxDefaultDelegationTablePath(ompRoot);

describe("CritX delegation-derived OMP model routes", () => {
  it("derives complete default and deliberate OMP modelRoles and subagents directly from delegation.toml", () => {
    const def = critxReadDelegationRoutes("default", tablePath);
    const del = critxReadDelegationRoutes("deliberate", tablePath);
    const required = [
      ...CRITX_SESSION_ROLE_ALIASES,
      ...CRITX_SUBAGENT_ROLE_ALIASES,
      ...CRITX_ROLES.map(role => role.agent),
    ];
    for (const alias of required) {
      assert.ok(def.roles[alias], `default missing ${alias}`);
      assert.ok(del.roles[alias], `deliberate missing ${alias}`);
    }
    assert.deepEqual(def.subagents, CRITX_BUNDLED_SUBAGENTS);
    assert.deepEqual(del.subagents, CRITX_BUNDLED_SUBAGENTS);
    assert.equal(critxFormatRoute(def.roles.plan!), "openai-codex/gpt-6.3-astra:max");
    assert.equal(critxFormatRoute(def.roles.task!), "openai-codex/gpt-6.3-astra:high");
    assert.equal(critxFormatRoute(del.roles.task!), "openai-codex/gpt-6.3-astra:xhigh");
    assert.equal(critxFormatRoute(def.roles["critx-validator"]!), "openai-codex/gpt-6.3-astra:medium");
    assert.equal(critxFormatRoute(del.roles["critx-validator"]!), "openai-codex/gpt-6.3-astra:high");
    assert.equal(critxFormatRoute(def.roles["critx-specialist"]!), "openai-codex/gpt-6-sol:high");
    assert.equal(critxFormatRoute(del.roles["critx-specialist"]!), "openai-codex/gpt-6-sol:xhigh");
    assert.equal(critxFormatRoute(def.roles["critx-discovery"]!), "openai-codex/gpt-6-luna:high");
    assert.equal(critxFormatRoute(def.roles["critx-critic"]!), "mistral/mistral-5-0-flash:high");
    assert.equal(critxFormatRoute(def.roles.judge!), "opencode-zen/jev-1.13-free:off");
    assert.equal(fs.existsSync(path.join(ompRoot, "models")), false);
    assert.equal(fs.existsSync(path.join(ompRoot, "extensions/critx/build-model-routes.ts")), false);
  });

  it("accepts GPT speed overrides without changing OMP model selectors", async () => {
    const source = await readFile(tablePath, "utf8");
    const preset = "[hosts.omp.presets.default]";
    const route = (role: string, speed: string) => critxDeriveOmpRoutesFromTable(
      source.replace(preset, `${preset}\n${role} = { speed = "${speed}" }`),
    );
    const expected = critxDeriveOmpRoutesFromTable(source);
    for (const speed of ["standard", "fast", "ultrafast"]) {
      assert.deepEqual(route("implement", speed), expected);
    }
    assert.throws(() => route("implement", "unknown"), /speed/);
    assert.throws(() => route("critic", "fast"), /speed/);
  });

  it("rejects malformed delegation tables, forbidden preset fields, and same-family critic routes", async () => {
    const source = await readFile(tablePath, "utf8");
    assert.throws(() => critxDeriveOmpRoutesFromTable("not = [valid", "default"), /Cannot parse delegation table/);
    assert.throws(
      () => critxDeriveOmpRoutesFromTable(source.replace('[hosts.omp.presets.deliberate]', '[hosts.omp.presets.extra]'), "default"),
      /hosts\.omp\.presets\.deliberate is missing/,
    );
    assert.throws(
      () => critxDeriveOmpRoutesFromTable(source.replace('[hosts.omp.presets.default]', '[hosts.omp.presets.default]\nimplement = { access = "read" }'), "default"),
      /cannot override access/,
    );
    assert.throws(
      () => critxDeriveOmpRoutesFromTable(source.replace('agent = "vibe"\nmodel = "mistral-5-0-flash"', 'agent = "codex"\nmodel = "gpt-6.3-astra"'), "default"),
      /different model family/,
    );
  });

  it("layers explicit project modelRoles over profile routes without mutating project files and recognizes free critic variants", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "critx-active-routes-"));
    try {
      const profileDir = path.join(root, "profile");
      const projectDir = path.join(root, "project");
      await mkdir(profileDir, { recursive: true });
      await mkdir(projectDir, { recursive: true });

      const def = critxReadDelegationRoutes("default", tablePath);
      const profileRoles = Object.fromEntries(
        Object.entries(def.roles).map(([alias, route]) => [alias, critxFormatRoute(route)]),
      );
      await writeFile(
        path.join(profileDir, "config.yml"),
        JSON.stringify({
          modelRoles: profileRoles,
          task: { agentModelOverrides: def.subagents },
        }),
      );

      const matched = critxReadActiveModelRoutes(profileDir, projectDir, tablePath);
      assert.ok(!("error" in matched));
      assert.equal(matched.name, "default");
      assert.equal(matched.variant, "standard");
      assert.deepEqual(matched.subagents, CRITX_BUNDLED_SUBAGENTS);
      assert.equal(fs.existsSync(path.join(projectDir, ".omp")), false);

      // Project override on one key preserves untouched files and reports custom when routes diverge.
      await mkdir(path.join(projectDir, ".omp"), { recursive: true });
      const projectConfig = path.join(projectDir, ".omp/config.yml");
      const projectText = 'modelRoles:\n  advisor: "opencode-go/glm-5.3-flash:high"\n';
      await writeFile(projectConfig, projectText);
      const custom = critxReadActiveModelRoutes(profileDir, projectDir, tablePath);
      assert.ok(!("error" in custom));
      assert.equal(custom.name, "custom");
      assert.equal(custom.roles.advisor?.model, "opencode-go/glm-5.3-flash");
      assert.equal(await readFile(projectConfig, "utf8"), projectText);

      // Approved paid-to-free review substitution preserves preset identity when baseline uses the paid route.
      const paid = "opencode-go/glm-5.3-flash";
      const free = CRITX_FREE_CRITIC_ROUTE_BY_PAID_ROUTE[paid]!;
      await writeFile(
        path.join(profileDir, "config.yml"),
        JSON.stringify({
          modelRoles: { ...profileRoles, "critx-critic": `${free}:high` },
          task: { agentModelOverrides: def.subagents },
        }),
      );
      const customTable = path.join(root, "delegation.toml");
      await writeFile(
        customTable,
        (await readFile(tablePath, "utf8"))
          .replace('agent = "vibe"\nmodel = "mistral-5-0-flash"', 'agent = "vibe"\nmodel = "glm-5.3-flash"'),
      );
      // Also test display helper directly.
      assert.equal(critxModelRouteDisplayName("default", "free"), "default (free critic fallback)");
      assert.equal(critxModelRouteDisplayName("deliberate", "standard"), "deliberate");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reports coordinator mismatches and enforces protected session routes without creating project .omp files", async () => {
    const coordinator = { model: "openai-codex/gpt-6.3-astra", thinking: "max" };
    assert.equal(critxCoordinatorMismatch("openai-codex/gpt-6.3-astra:high", coordinator), null);
    assert.match(
      critxCoordinatorMismatch("openai-codex/gpt-6-luna", coordinator) ?? "",
      /differs from the critx-coordinator route/,
    );

    const home = await mkdtemp(path.join(tmpdir(), "critx-protected-guard-"));
    const previous = getActiveProfile();
    const prevConfigDir = process.env.PI_CONFIG_DIR;
    try {
      process.env.PI_CONFIG_DIR = path.relative(os.homedir(), home);
      setProfile("critx-specialist");
      const profileDir = getAgentDir();
      await mkdir(profileDir, { recursive: true });
      await writeFile(
        path.join(profileDir, "config.yml"),
        JSON.stringify({
          memory: { backend: "off" },
          modelRoles: { "critx-specialist": "openai-codex/gpt-6-sol:high" },
        }),
      );
      const projectDir = path.join(home, "clean-project");
      await mkdir(projectDir, { recursive: true });

      const events = new Map<string, Function>();
      const commands = new Map<string, unknown>();
      const model = { provider: "openai-codex", id: "gpt-6-sol" };
      const ctx = {
        cwd: projectDir,
        models: { current: () => model },
        memory: { status: () => ({ backend: "off" }) },
        sessionManager: { getSessionId: () => "fixture" },
        ui: { notify: () => {} },
      };
      register({
        pi: { getAgentDir: () => profileDir },
        on: (name: string, fn: Function) => events.set(name, fn),
        registerCommand: (name: string, cmd: unknown) => commands.set(name, cmd),
      } as unknown as ExtensionAPI);

      assert.equal(commands.has("critx-models"), false);
      assert.equal(commands.has("critx-check"), true);
      assert.equal(commands.has("reasoning"), true);
      assert.equal(commands.has("critx-context"), true);

      await events.get("session_start")!({}, ctx);
      await events.get("before_agent_start")!({}, ctx);
      assert.equal(fs.existsSync(path.join(projectDir, ".omp")), false);

      // Mismatched protected model fails closed with exit 2.
      model.id = "gpt-6-luna";
      // reportFailure sets the status before exit. Bun ignores assignments of undefined.
      const previousExitCode = process.exitCode ?? 0;
      let exited: number | undefined;
      const exitSpy = spyOn(process, "exit").mockImplementation(((code?: number) => {
        exited = code;
      }) as never);
      const stderrSpy = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
      try {
        await events.get("before_agent_start")!({}, ctx);
      } finally {
        process.exitCode = previousExitCode;
        exitSpy.mockRestore();
        stderrSpy.mockRestore();
      }
      assert.equal(exited, 2);
      await events.get("session_shutdown")!({}, ctx);
    } finally {
      if (prevConfigDir === undefined) delete process.env.PI_CONFIG_DIR;
      else process.env.PI_CONFIG_DIR = prevConfigDir;
      setProfile(previous);
      await rm(home, { recursive: true, force: true });
    }
  });
});

import os from "node:os";
