import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import register from "../critx.ts";
import { captureTool } from "./recall.ts";
import { assertProtectedMemoryEnvironment, assertProtectedMemoryOff, protectedMemoryProfile, nativeMemoryAdmitted, assertNoInheritedMemory, assertNativeMemoryBackendOff } from "./memory-policy.ts";

test("protected profiles reject environment memory and alternate settings inputs", () => {
  for (const profile of ["critx-critic", "critx-discovery", "critx-specialist"]) {
    const env = { OMP_PROFILE: profile };
    assert.equal(protectedMemoryProfile(env), true);
    assert.doesNotThrow(() => assertProtectedMemoryEnvironment({ ...env, OMP_MEMORY_BACKEND: "off" }));
    for (const name of ["OMP_MEMORY_BACKEND", "PI_MEMORY_BACKEND", "PI_CONFIG_FILES"]) {
      assert.throws(() => assertProtectedMemoryEnvironment({ ...env, [name]: "hindsight" }));
    }
  }
  assert.equal(protectedMemoryProfile({ OMP_PROFILE: "constructor" }), false);
  assert.doesNotThrow(() => assertProtectedMemoryEnvironment({ OMP_PROFILE: "personal", PI_CONFIG_FILES: "/private/settings.yml" }));
  assert.equal(protectedMemoryProfile({}, "critx-critic"), true);
  assert.throws(() => assertProtectedMemoryEnvironment({ PI_CONFIG_FILES: "/private/settings.yml" }, "critx-critic"), /PI_CONFIG_FILES/u);
  assert.throws(() => assertProtectedMemoryEnvironment({ OMP_MEMORY_BACKEND: "hindsight" }, "critx-critic"), /OMP_MEMORY_BACKEND/u);
});

test("protected tool calls stop namespaced archive tools before dispatch without a fence", async t => {
  const prior = process.env.OMP_PROFILE;
  t.after(() => { if (prior === undefined) delete process.env.OMP_PROFILE; else process.env.OMP_PROFILE = prior; });
  process.env.OMP_PROFILE = "critx-critic";
  const hooks = new Map();
  register({ pi: { getAgentDir: () => "." }, registerCommand() {},
    on(name: string, handler: unknown) { hooks.set(name, handler); } } as unknown as ExtensionAPI);
  let calls = 0;
  const invoke = () => { calls++; };
  for (const toolName of ["mcp__critx_lcm_critx_context", "mcp__archive__critx_memory", "mcp__server_recall"]) {
    if (!(await hooks.get("tool_call")({ toolName }, {}))?.block) invoke();
    assert.throws(() => assertNoInheritedMemory([{ role: "toolResult", toolName }]));
    assert.ok(!captureTool(toolName));
  }
  assert.equal(calls, 0);
  assert.equal(await hooks.get("tool_call")({ toolName: "read" }, {}), undefined);
});

test("protected sessions require a confirmed effective off backend", async () => {
  const previous = process.env.OMP_PROFILE;
  process.env.OMP_PROFILE = "critx-critic";
  const context = (backend: string | undefined) => ({ memory: { status: async () => ({ backend }) } }) as unknown as ExtensionContext;
  try {
    await assertProtectedMemoryOff(context("off"));
    await assert.rejects(assertProtectedMemoryOff(context("hindsight")), /confirmed off/u);
    await assert.rejects(assertProtectedMemoryOff(context(undefined)), /confirmed off/u);
  } finally {
    if (previous === undefined) delete process.env.OMP_PROFILE;
    else process.env.OMP_PROFILE = previous;
  }
});

test("only operator configuration admits native memory and environment can narrow only", () => {
  assert.equal(nativeMemoryAdmitted({ OMP_MEMORY_BACKEND: "off" }), false);
  assert.equal(nativeMemoryAdmitted({ CRITX_NATIVE_MEMORY: "on" }), false);
  const positive = { CRITX_NATIVE_MEMORY: "on", CRITX_MEMORY_MODE: "native" };
  assert.equal(nativeMemoryAdmitted(positive), false);
  assert.equal(nativeMemoryAdmitted(positive, undefined, true), true);
  assert.equal(nativeMemoryAdmitted({}, undefined, true), true);
  assert.equal(nativeMemoryAdmitted({ CRITX_NATIVE_MEMORY: "off" }, undefined, true), false);
  assert.equal(nativeMemoryAdmitted({ OMP_PROFILE: "ordinary", PI_PROFILE: "critx-critic" }, undefined, true), false);
  for (const profile of ["critx-critic", "critx-discovery", "critx-specialist"]) assert.equal(nativeMemoryAdmitted({}, profile, true), false);
  for (const mode of ["none", "off"]) assert.equal(nativeMemoryAdmitted({ CRITX_MEMORY_MODE: mode }, undefined, true), false);
  for (const profile of ["critx-critic", "critx-discovery", "critx-specialist"]) assert.equal(nativeMemoryAdmitted(positive, profile), false);
  for (const mode of ["none", "off"]) assert.equal(nativeMemoryAdmitted({ ...positive, CRITX_MEMORY_MODE: mode }), false);
  assert.throws(() => assertNoInheritedMemory([{ role: "custom", customType: "critx-context-fold" }]));
  assert.throws(() => assertNoInheritedMemory([{ role: "toolResult", toolName: "critx_memory" }]));
  assert.throws(() => assertNoInheritedMemory([{ role: "toolResult", toolName: "reflect" }]));
  assert.throws(() => assertNoInheritedMemory([{ role: "assistant", content: [{ type: "toolCall", name: "recall" }] }]));
  for (const tool of [
    "context_search", "context_expand", "mcp__workflow__context_expand",
    "mcp__critx_lcm_critx_context",
    "mcp__critx_lcm_critx_memory",
    "mcp__critx_lcm__critx_context",
    "mcp__critx_lcm__critx_memory",
    "mcp__workflow-server_critx_context",
    "mcp__workflow-server__critx_memory",
  ]) {
    assert.throws(() => assertNoInheritedMemory([{ role: "toolResult", toolName: tool }]), /Inherited memory content/u, tool);
    assert.throws(() => assertNoInheritedMemory([{ role: "assistant", content: [{ type: "toolCall", name: tool }] }]), /Inherited memory tool calls/u, tool);
  }
  for (const allowed of [
    "mcp__critx_lcm_other_tool",
    "mcp__critx_lcm_critx_context_v2",
    "other_critx_context",
    "read_file",
  ]) {
    assert.doesNotThrow(() => assertNoInheritedMemory([{ role: "toolResult", toolName: allowed }]), allowed);
    assert.doesNotThrow(() => assertNoInheritedMemory([{ role: "assistant", content: [{ type: "toolCall", name: allowed }] }]), allowed);
  }
  assert.doesNotThrow(() => assertNoInheritedMemory([{ role: "user", content: "bounded supplied subject" }]));
});

test("ordinary native candidates reject dual or unknown host injection", async () => {
  const environment = { CRITX_NATIVE_MEMORY: "on", CRITX_MEMORY_MODE: "native" };
  const context = (backend?: string) => ({ memory: { status: async () => ({ backend }) } }) as unknown as ExtensionContext;
  await assertNativeMemoryBackendOff(context("off"), undefined, environment, true);
  await assert.rejects(assertNativeMemoryBackendOff(context("hindsight"), undefined, environment, true), /confirmed effective/u);
  await assert.rejects(assertNativeMemoryBackendOff(context(), undefined, environment, true), /confirmed effective/u);
  await assertNativeMemoryBackendOff(context("hindsight"), undefined, {});
  await assertNativeMemoryBackendOff(context("off"), undefined, {}, true);
  await assert.rejects(assertNativeMemoryBackendOff(context("hindsight"), undefined, {}, true), /confirmed effective/u);
  await assert.rejects(assertNativeMemoryBackendOff(context(), undefined, {}, true), /confirmed effective/u);
  for (const environment of [{ CRITX_NATIVE_MEMORY: "off" }, { CRITX_MEMORY_MODE: "none" }, { CRITX_MEMORY_MODE: "off" }]) {
    await assertNativeMemoryBackendOff(context("off"), undefined, environment);
    await assert.rejects(assertNativeMemoryBackendOff(context("hindsight"), undefined, environment), /confirmed effective/u);
    await assert.rejects(assertNativeMemoryBackendOff(context(), undefined, environment), /confirmed effective/u);
  }
});

test("native off flag also fences the effective builtin backend", async () => {
  const previous = process.env.CRITX_NATIVE_MEMORY;
  process.env.CRITX_NATIVE_MEMORY = "off";
  const context = (backend?: string) => ({ memory: { status: async () => ({ backend }) } }) as unknown as ExtensionContext;
  try {
    await assertProtectedMemoryOff(context("off"));
    await assert.rejects(assertProtectedMemoryOff(context("hindsight")), /confirmed off/u);
    await assert.rejects(assertProtectedMemoryOff(context()), /confirmed off/u);
  } finally {
    if (previous === undefined) delete process.env.CRITX_NATIVE_MEMORY;
    else process.env.CRITX_NATIVE_MEMORY = previous;
  }
});
