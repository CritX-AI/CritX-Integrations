import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import register from "../critx.ts";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

test("/reasoning reports the effective level, without starting a turn", async () => {
  const commands = new Map();
  const requests: string[] = [], notices: string[] = [];
  register({pi: {getAgentDir: () => "."}, on() {}, registerCommand: (name, cmd) => commands.set(name, cmd),
    setThinkingLevel: level => requests.push(level), getThinkingLevel: () => "high"} as unknown as ExtensionAPI);
  const ctx = {models:{current: () => ({provider:"fixture", id:"local"})}, ui:{notify: msg => notices.push(msg)}};
  const reasoning = commands.get("reasoning");
  await reasoning.handler("max", ctx);
  assert.match(notices.pop()!, /Reasoning: high .*requested max/);
  await reasoning.handler("", ctx);
  assert.match(notices.pop()!, /Reasoning: high/);
  await reasoning.handler("other", ctx);
  assert.match(notices.pop()!, /Usage: \/reasoning/);
  assert.deepEqual(requests, ["max"]);
});

test("/critx-check separates failed checks from unavailable or inconsistent results", {skip: process.platform === "win32"}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "critx-check-"));
  const prior = process.env.PATH;
  t.after(() => { process.env.PATH = prior; fs.rmSync(root, {recursive:true,force:true}); });
  const commands = new Map();
  register({pi: {getAgentDir: () => root}, on() {}, registerCommand: (name, cmd) => commands.set(name, cmd)} as unknown as ExtensionAPI);
  process.env.PATH = root;
  for (const [status, response, expected, stderr = "private"] of [
    [0, '{"exit":0,"ok":true}', /holds/],
    [1, '{"exit":1,"violations":[{"pointer":"/scope/0","message":"private"}]}', /does not hold.*\/scope\/0/],
    [2, '{"exit":2,"detail":{"refusals":[{"code":"binding_mismatch","key":"repo/a","token":"private"}]}}', /could not be examined.*binding_mismatch.*repo\/a/],
    [2, '{"exit":2,"error":{"code":"malformed_input","pointer":"/context/risk_class","where":"/private"}}', /malformed_input.*risk_class/],
    [1, 'private', /does not hold.*missing.*repo\/b.*\/scope\/1/,
      '{"exit":1,"detail":{"refusals":[],"violations":[{"code":"missing","key":"repo/b","pointer":"/scope/1"}]}}'],
    [2, '{"exit":2,"detail":{"refusals":[]},"error":{"code":"malformed_input","key":"repo/../private","pointer":"/field"}}', /malformed_input \/field/],
    [2, '{"exit":2,"detail":{"violations":[{"code":"private"}],"refusals":[{"key":""}]}}', /\(exit 2\)\. Run/],
    [2, '{"exit":0,"ok":true}', /inconsistent/],
    [0, 'private', /no usable/],
  ] as const) {
    fs.writeFileSync(path.join(root, "critx-runners"), `#!/bin/sh\necho '${response}'\necho '${stderr}' >&2\nexit ${status}\n`, {mode:0o700});
    const notices: string[] = [];
    await commands.get("critx-check").handler("record", {cwd:root, ui:{notify:(text:string, level:string) => notices.push(level + ":" + text)}});
    assert.equal(notices.length, 1);
    assert.ok(notices[0]!.includes(path.resolve(root, "record")), notices[0]);
    assert.match(notices[0]!, expected);
    assert.match(notices[0]!, status === 0 && response.startsWith("{") ? /^info:/ : /^error:/);
    assert.doesNotMatch(notices[0]!, /private/);
  }
});

test("/critx-check requires absolute cwd and absolute PATH entries and reports resolved path", {skip: process.platform === "win32"}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "critx-check-cg7-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "critx-check-other-"));
  const priorPath = process.env.PATH;
  const priorCwd = process.cwd();
  t.after(() => {
    process.chdir(priorCwd);
    process.env.PATH = priorPath;
    fs.rmSync(root, {recursive:true,force:true});
    fs.rmSync(other, {recursive:true,force:true});
  });
  const commands = new Map();
  register({pi: {getAgentDir: () => root}, on() {}, registerCommand: (name, cmd) => commands.set(name, cmd)} as unknown as ExtensionAPI);
  fs.writeFileSync(path.join(root, "critx-runners"), '#!/bin/sh\necho \'{"exit":0,"ok":true}\'\nexit 0\n', {mode:0o700});
  const notices: string[] = [];
  const notify = (text: string, level: string) => notices.push(level + ":" + text);

  // Relative ctx.cwd is rejected without invoking any runner.
  process.env.PATH = root;
  await commands.get("critx-check").handler("plan.json", {cwd:"relative/project", ui:{notify}});
  assert.match(notices.pop()!, /^error:Record check: invalid workspace path\./);

  // Relative PATH entries (including ".") are skipped even when cwd contains critx-runners.
  process.chdir(root);
  process.env.PATH = ".";
  await commands.get("critx-check").handler("plan.json", {cwd:root, ui:{notify}});
  const missing = notices.pop()!;
  assert.match(missing, /^error:Record check \(.*plan\.json\): critx-runners not found in an absolute PATH directory\./);
  assert.ok(missing.includes(path.resolve(root, "plan.json")));

  // Switching cwd updates the resolved path shown in the notification.
  process.env.PATH = root;
  await commands.get("critx-check").handler("plan.json", {cwd:other, ui:{notify}});
  const switched = notices.pop()!;
  assert.match(switched, /^info:Record check \(.*\) holds\. No dispatch\.$/);
  assert.ok(switched.includes(path.resolve(other, "plan.json")));
  assert.ok(!switched.includes(path.resolve(root, "plan.json")));
});

test("session_switch resets session cap overrides and refreshes without writing project .omp files", async t => {
  const first = fs.mkdtempSync(path.join(os.tmpdir(), "critx-switch-a-"));
  const second = fs.mkdtempSync(path.join(os.tmpdir(), "critx-switch-b-"));
  t.after(() => {
    fs.rmSync(first, {recursive:true,force:true});
    fs.rmSync(second, {recursive:true,force:true});
  });
  const events = new Map();
  register({
    pi: {getAgentDir: () => first},
    on: (name, fn) => events.set(name, fn),
    registerCommand() {},
  } as unknown as ExtensionAPI);
  const model = {provider: "unknown", id: "fixture"};
  const ctx = {
    cwd: first,
    models: {current: () => model},
    memory: {status: () => ({backend: "off"})},
    sessionManager: {getSessionId: () => "session-1"},
    ui: {notify() {}},
  };
  try {
    await events.get("session_start")({}, ctx);
    assert.equal(fs.existsSync(path.join(first, ".omp")), false);
    ctx.cwd = second;
    await events.get("session_switch")({}, ctx);
    assert.equal(fs.existsSync(path.join(second, ".omp")), false);
  } finally {
    await events.get("session_shutdown")({}, ctx);
  }
});
