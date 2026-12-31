import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { preserveBranch, projection } from "../critx-context.ts";
import { memoryObject } from "./native-memory-config.ts";

const workflow = process.env.CRITX_QUALIFICATION_WORKFLOW;
const omp = Bun.which("omp");
const options = { skip: (process.platform !== "linux" && process.platform !== "darwin") || !omp || !workflow, timeout: 60_000 };
const extensions = path.resolve(import.meta.dir, "..");
const invalidSettings = ["missing-prefix", "relative", "unknown-key", "linked", "flow-yaml"] as const;
type Mode = "registered" | "outgoing" | "ephemeral" | "unconfigured" | "off" | "critx-critic" | typeof invalidSettings[number];

// Exercise OMP's actual command resolver and UI notifications, never a provider.
async function session(mode: Mode, check: (command: (message: string) => Promise<string>, state: string, config: string) => Promise<void>) {
  assert.ok(omp && workflow && path.isAbsolute(workflow));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "critx-rpc-")));
  try {
    const agent = path.join(home, mode === "critx-critic" ? `.omp/profiles/${mode}/agent` : "agent");
    const state = path.join(home, "state"), cwd = path.join(home, "project");
    for (const dir of [agent, state, cwd]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const env = { HOME: home, PI_CODING_AGENT_DIR: agent, PATH: process.env.PATH, TMPDIR: home, DISABLE_AUTOUPDATER: "1",
      ...(mode === "off" ? { CRITX_MEMORY_MODE: "off" } : {}), ...(mode === "critx-critic" ? { OMP_PROFILE: mode } : {}) };
    const nativeMemory = { enabled: true, mode: "native", binary: mode === "relative" ? "./workflow" : workflow, stateDirectory: state,
      missionPrefix: mode === "missing-prefix" ? undefined : "fixture", ...(mode === "unknown-key" ? { extra: true } : {}) };
    const config = path.join(agent, "config.yml");
    const settings = JSON.stringify({ memory: { backend: "off" }, ...(mode === "unconfigured" ? {} : { critx: { nativeMemory } }) });
    if (mode === "linked") fs.symlinkSync("operator.yml", config);
    fs.writeFileSync(config, mode === "flow-yaml" ? settings.replace('"memory":', 'memory: ') : settings, { mode: 0o600 });
    fs.writeFileSync(path.join(agent, "models.yml"), JSON.stringify({ providers: { fixture: {
      baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "unused", models: [{ id: "local", name: "Local fixture", contextWindow: 100_000 }],
    } } }));
    const args = ["--mode", "rpc", "--offline", "--model", "fixture/local", "--no-context-files", "--no-skills"];
    if (mode === "registered") {
      const setup = spawnSync(process.execPath, ["--no-env-file", path.join(extensions, "critx/sync-settings.ts"), "--register"], { cwd, env, encoding: "utf8", timeout: 5000 });
      assert.equal(setup.status, 0, setup.stderr);
      args.push("-e", path.resolve(extensions, "../fixtures/omp-native-context.ts"));
    } else {
      const observe = mode === "outgoing" || mode === "missing-prefix";
      args.push("--no-extensions", "-e", path.resolve(extensions, observe ? "../fixtures/omp-outgoing-context.ts" : "critx-context.ts"));
      if (mode === "ephemeral") args.push("--no-session");
    }
    const host = spawn(omp, args, { cwd, env, timeout: 30_000 });
    const closed = once(host, "close");
    const lines = createInterface({ input: host.stdout })[Symbol.asyncIterator]();
    let diagnostic = "";
    host.stderr.setEncoding("utf8").on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-4096); });
    async function frame() {
      const line = await lines.next();
      assert.ok(!line.done, `OMP exited: ${diagnostic}`);
      const value: unknown = JSON.parse(line.value);
      assert.ok(memoryObject(value) && value.type !== "extension_error" && value.type !== "agent_start", line.value);
      return value;
    }
    try {
      host.stdin.write('{"type":"get_available_commands","id":"list"}\n');
      let list = await frame();
      while (list.id !== "list") list = await frame();
      assert.ok(memoryObject(list.data) && Array.isArray(list.data.commands));
      const names = list.data.commands.map(command => command.name);
      assert.ok(names.includes("critx") && !names.includes("context-status") && !names.includes("context-fold"));
      if (mode === "registered") assert.ok(names.includes("critx-context") && names.includes("native-memory-qualify-context"));
      assert.deepEqual(fs.readdirSync(state), [], "startup must not bind an archive");
      let seq = 0;
      await check(async message => {
        const id = String(++seq);
        host.stdin.write(JSON.stringify({ type: "prompt", message, id }) + "\n");
        const notices: string[] = [];
        for (;;) {
          const event = await frame();
          if (event.method === "notify" && typeof event.message === "string") notices.push(event.message);
          if (event.id !== id) continue;
          if (event.type === "response") assert.equal(event.success, true, JSON.stringify(event));
          if (event.type === "prompt_result") {
            assert.equal(event.agentInvoked, false, message);
            assert.equal(event.status, "completed", JSON.stringify(event));
            return notices.join("\n");
          }
        }
      }, state, config);
    } finally { host.stdin.end(); await closed; }
    assert.equal(host.exitCode, 0, diagnostic);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}

for (const mode of ["unconfigured", "ephemeral", "off", "critx-critic", ...invalidSettings] as const) {
  test(`/critx refuses ${mode} without creating an archive`, options, async () => {
    await session(mode, async (command, state) => {
      const reason = mode === "ephemeral" ? /persisted OMP session/ : mode === "unconfigured" ? /critx\.nativeMemory/
        : mode === "off" || mode === "critx-critic" ? /off for this profile/ : /refused.*critx\.nativeMemory.*fresh session/;
      for (const suffix of ["", " context fold", " context status", ` context peek ${"a".repeat(64)} 0 1`, " context verify"]) {
        assert.match(await command(`/critx${suffix}`), reason);
      }
      if (mode === "missing-prefix") assert.match(await command("/outgoing inactive"), /original/);
      assert.deepEqual(fs.readdirSync(state), []);
    });
  });
}

test("large namespaced recall results stay outside capture", options, async () => {
  await session("outgoing", async command => {
    assert.equal(await command("/outgoing recall"), "recall retained");
    const status = await command("/critx context status");
    assert.equal(status.match(/^[a-f0-9]{64} /gm)?.length, 1, status);
  });
});

test("/critx consumes force once in the outgoing hook and preserves messages on binding failure", options, async () => {
  await session("outgoing", async (command, _state, config) => {
    await command("/outgoing disable");
    for (const summary of ["/critx", "/critx context"]) assert.match(await command(summary), /Fold: disabled \(enable critx_context\)/);
    assert.match(await command("/critx context fold"), /Fold unavailable/);
    await command("/outgoing enable");
    assert.match(await command("/critx"), /Fold: automatic/);
    assert.match(await command("/critx context fold"), /Fold armed/);
    assert.match(await command("/outgoing"), /projected/);
    assert.match(await command("/critx context"), /Fold: automatic/);
    assert.match(await command("/outgoing"), /original/);
    const page = await command("/critx context status");
    assert.match(page, /^[a-f0-9]{64}  \d+ messages, \d+ bytes/m);

    assert.match(await command("/critx context fold"), /Fold armed/);
    const settings = fs.readFileSync(config, "utf8");
    fs.writeFileSync(config, settings.replace('"fixture"', '"different"'));
    assert.match(await command("/critx context status"), /Resident native binding differs/);
    const degraded = await command("/outgoing");
    assert.match(degraded, /original/);
    assert.match(degraded, /could not project context/);
    assert.doesNotMatch(await command("/outgoing"), /could not project context/);
    fs.writeFileSync(config, settings);
    assert.match(await command("/critx"), /Fold: automatic/);
    assert.match(await command("/outgoing"), /original/);
    assert.equal(await command("/critx context status"), page);

    assert.match(await command("/critx context fold"), /Fold armed/);
    assert.match(await command("/outgoing single"), /No eligible fold.*\noriginal/);
    const summary = await command("/critx");
    assert.match(summary, /Fold: automatic/);
    assert.match(summary, /OMP estimate: .*100,000 tokens/);
    assert.match(summary, /4 UTF-8 bytes per token/);
    assert.equal(await command("/critx context status"), page);

    const noisy = await command("/outgoing noisy");
    const id = noisy.match(/projected: ([a-f0-9]{64})/)?.[1];
    assert.ok(id, noisy);
    assert.equal(await command("/outgoing noisy"), noisy);
    const captures = await command("/critx context status");
    assert.equal(captures.match(/^[a-f0-9]{64} /gm)?.length, 2, captures);
    assert.ok(captures.includes(id));
    const offset = Buffer.byteLength('[{"content":[{"text":"');
    const split = await command(`/critx context peek ${id} ${offset} 1`);
    assert.match(split, /Hex: c3\n/);
    const next = split.match(/Next: (.*)/)?.[1];
    assert.ok(next, split);
    assert.match(await command(next), /Hex: a9\n/);
    const text = await command(`/critx context peek ${id} ${offset} 5`);
    assert.match(text, /é\\u202e/);
    assert.doesNotMatch(text, /\u202e/);
    const controls = await command(`/critx context peek ${id} ${offset + 5} 7`);
    assert.match(controls, /"\\ufeff\\udb40\\udc01"/);
    assert.match(controls, /Hex: efbbbff3a08081/);

    fs.writeFileSync(config, settings.replace('"missionPrefix"', '"unknown"'));
    assert.match(await command("/critx"), /refused.*critx\.nativeMemory/);
    assert.match(await command("/outgoing"), /original/);
  });
});

test("pre-compaction refuses incomplete evidence and a different verified source", async () => {
  const branch = [{ id: "original", type: "message", message: { role: "user", content: "exact source" } }];
  const capture = { manifest: "a".repeat(64), raw_sha256: "b".repeat(64), messages: 1, bytes: 42 };
  for (const evidence of [
    { kind: "authenticated_range", capture },
    { kind: "whole_source", capture: { ...capture, raw_sha256: "c".repeat(64) } },
  ]) {
    await assert.rejects(preserveBranch(branch, async op => {
      if (op.action === "capture") { assert.equal(op.messages, branch); return { capture }; }
      if (op.action === "verify_source") { assert.equal(op.capture, capture); return { handle: "d".repeat(64) }; }
      return { evidence };
    }), /verification mismatch/);
  }
});

test("compaction verifies the raw branch, commits lineage and vetoes a changed binding", options, async () => {
  await session("outgoing", async (command, _state, config) => {
    const saved = await command("/outgoing compact");
    const manifest = saved.match(/verified: ([a-f0-9]{64})/)?.[1];
    assert.ok(manifest, saved);
    assert.ok((await command("/critx context status")).includes(manifest));
    assert.match(await command(`/critx context expand ${manifest} 1 1 4 6`), /authenticated_range/);
    assert.ok((await command("/critx context status")).includes(manifest));
    const settings = fs.readFileSync(config, "utf8");
    fs.writeFileSync(config, settings.replace('"fixture"', '"changed"'));
    const refused = await command("/outgoing compact");
    assert.match(refused, /critx_capture_failed/);
    assert.match(refused, /vetoed/);
    assert.doesNotMatch(refused, /verified:/);
  });
});

test("registered /critx pages real Workflow folds, ranges and bounded evidence", options, async () => {
  await session("registered", async (command, state) => {
    const hash = "a".repeat(64);
    for (const bad of ["other", "fold now", "status 201", "status 1 bad", "peek", `peek ${hash} 0`, `peek ${hash} -1 1`,
      `peek ${hash} 1e2 2`, `peek ${hash} 9007199254740992 1`, `peek ${hash} 0 16385`, "verify archive 0", "verify archive 17",
      `verify cancel ${hash} 1`, "verify continue", "x".repeat(257)]) assert.match(await command(`/critx context ${bad}`), /Usage:/, bad);
    assert.match(await command(`/critx context peek ${hash} 0 1`), /Unknown fold ID/);
    assert.deepEqual(fs.readdirSync(state), []);
    assert.match(await command("/critx"), /Fold: automatic/);
    assert.match(await command("/critx context status"), /No captures/);
    assert.match(await command("/critx context fold"), /Fold armed/);
    assert.match(await command("/critx context"), /Fold: armed/);
    await command("/native-memory-qualify-context");
    const page = await command("/critx context status 1");
    const id = page.match(/^([a-f0-9]{64}) /m)?.[1];
    const more = page.match(/Next: (.*)/)?.[1];
    assert.ok(id && more, page);
    assert.doesNotMatch(page, /qualification/);
    const second = await command(more);
    assert.match(second, /^[a-f0-9]{64} /m);
    assert.ok(!second.includes(id));
    const first = await command(`/critx context peek ${id} 0 32`);
    const next = first.match(/Next: (.*)/)?.[1];
    assert.equal(next, `/critx context peek ${id} 32 32`, first);
    const start = first.match(/Hex: ([a-f0-9]{64})\n/)?.[1];
    const end = (await command(next)).match(/Hex: ([a-f0-9]{64})\n/)?.[1];
    const larger = await command(`/critx context peek ${id} 0 512`);
    assert.match(larger, /qualification/);
    assert.ok(start && end && larger.includes(`Hex: ${start}${end}`));
    for (const target of [id, "archive"]) {
      let output = await command(`/critx context verify ${target} 1`);
      for (let step = 0; step < 32; step++) {
        const continuation = output.match(/Next: (.*)/)?.[1];
        if (!continuation) break;
        assert.match(output, /Verification in progress: \d+ bytes checked/);
        output = await command(continuation.replace(/ 1$/, " 16"));
      }
      assert.match(output, /verification complete/);
      const evidence: unknown = JSON.parse(output.slice(output.indexOf("{")));
      assert.ok(memoryObject(evidence));
      if (target === "archive") {
        assert.equal(evidence.kind, "whole_archive");
        assert.ok(typeof evidence.captures === "number" && evidence.captures >= 2);
      } else {
        assert.equal(evidence.kind, "whole_source");
        assert.ok(memoryObject(evidence.capture));
        assert.equal(evidence.capture.manifest, id);
        const digest = createHash("sha256");
        let range = `/critx context peek ${id} 0 16384`;
        for (let part = 0; range && part < 16; part++) {
          const chunk = await command(range);
          const hex = chunk.match(/Hex: ([a-f0-9]+)/)?.[1];
          assert.ok(hex, chunk.slice(0, 100));
          digest.update(Buffer.from(hex, "hex"));
          range = chunk.match(/Next: (.*)/)?.[1] ?? "";
        }
        assert.equal(range, "");
        assert.equal(evidence.capture.raw_sha256, digest.digest("hex"));
      }
    }
    const progress = await command("/critx context verify");
    const cursor = progress.match(/continue ([a-f0-9]{64}) /)?.[1];
    assert.ok(cursor, progress);
    const abandoned = await command("/critx context status 1");
    const stop = abandoned.match(/Stop: (.*)/)?.[1];
    const resume = abandoned.match(/Next: (.*)/)?.[1];
    assert.ok(stop && resume, abandoned);
    assert.match(await command(stop), /cursor cancelled/);
    assert.match(await command(resume), /stale cursor/);
    assert.match(await command(`/critx context verify cancel ${cursor}`), /cursor cancelled/);
    assert.match(await command(`/critx context verify continue ${cursor}`), /stale cursor/);
    assert.ok((await command("/critx context status")).includes(id), "a refused cursor must not disable capture");
  });
});

test("projection preserves pre-existing pass-through fold markers before new folds", () => {
  const existingId = "a".repeat(64);
  const newId = "b".repeat(64);
  const existingMarker = {
    role: "custom",
    customType: "critx-context-fold",
    content: "prior fold",
    details: { fold_id: existingId },
    hostOnly: "retained-marker",
  } as unknown as AgentMessage;
  const msg1 = { role: "user", content: "first", hostOnly: 1 } as unknown as AgentMessage;
  const msg2 = { role: "assistant", content: "second", hostOnly: 2 } as unknown as AgentMessage;
  const tail = { role: "user", content: "tail", hostOnly: 3 } as unknown as AgentMessage;
  const originals = [existingMarker, msg1, msg2, tail];

  const projected = projection(
    {
      changed: true,
      folds: [{ manifest: newId, messages: 2 }],
      messages: [
        { role: "custom", customType: "critx-context-fold", content: "prior fold", details: { fold_id: existingId } },
        { role: "custom", customType: "critx-context-fold", content: "new fold", details: { fold_id: newId } },
        { role: "user", content: "tail" },
      ],
    },
    originals,
  );

  assert.equal(projected.length, 3);
  assert.strictEqual(projected[0], existingMarker);
  assert.equal((projected[1] as { details?: { fold_id?: string } }).details?.fold_id, newId);
  assert.strictEqual(projected[2], tail);

  assert.throws(
    () =>
      projection(
        {
          changed: true,
          folds: [{ manifest: newId, messages: 2 }],
          messages: [
            { role: "custom", customType: "critx-context-fold", content: "spoofed", details: { fold_id: "c".repeat(64) } },
            { role: "custom", customType: "critx-context-fold", content: "new fold", details: { fold_id: newId } },
            { role: "user", content: "tail" },
          ],
        },
        originals,
      ),
    /Invalid Workflow fold marker/,
  );
});
