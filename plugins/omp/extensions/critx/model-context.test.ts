import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { CritxModelContextController } from "./model-context.ts";

const configured = 100_000;
const maximum = 500_000;

function harness() {
  const registry: Model = {
    ...getBundledModel("openai-codex", "gpt-6-astra"),
    id: "critx-context-test",
    contextWindow: configured,
    maxContextWindow: maximum,
    thinking: { mode: "effort", efforts: ["low", "high"], defaultLevel: "low" },
  };
  Object.freeze(registry.thinking);
  Object.freeze(registry);
  const state = {
    selected: registry as Model | undefined,
    sessionId: "first",
    thinking: "high",
    reject: false,
    replace: undefined as Model | undefined,
    selections: 0,
  };
  const api = {
    setModel: async (model: Model) => {
      state.selections++;
      if (state.reject) return false;
      // OMP 18.9.2 fits known standard/extended tiers to session settings
      // during binding, replacing an extended clone when extendedContext is off.
      state.selected = state.replace ?? (model.contextWindow === model.maxContextWindow
        ? { ...model, contextWindow: configured }
        : model);
      if (model.thinking?.defaultLevel) state.thinking = model.thinking.defaultLevel;
      return true;
    },
  } satisfies Pick<ExtensionAPI, "setModel">;
  // This controller consumes only these in-process extension capabilities.
  const ctx = {
    models: { current: () => state.selected },
    sessionManager: { getSessionId: () => state.sessionId },
  } as unknown as ExtensionContext;
  const controller = new CritxModelContextController(api as ExtensionAPI);
  return { controller, ctx, state, registry };
}

describe("CritX session context policy", () => {
  it("lifts an isolated bound model despite native tier fitting and restores the original cap", async () => {
    const { controller, ctx, state, registry } = harness();
    const on = await controller.sync(ctx, true);
    assert.equal(on.state, "maximum");
    assert.equal(on.effectiveContextWindow, maximum);
    assert.equal(on.configuredContextWindow, configured);
    assert.notEqual(state.selected, registry);
    assert.equal(registry.contextWindow, configured);
    assert.equal(state.selected?.maxTokens, registry.maxTokens);
    assert.equal(state.selected?.thinking, registry.thinking);
    assert.equal(state.thinking, "high");

    await controller.sync(ctx, true);
    assert.equal(state.selections, 1);
    const off = await controller.sync(ctx, false);
    assert.equal(off.state, "off");
    assert.equal(state.selected?.contextWindow, configured);
    assert.equal(state.thinking, "high");
    assert.equal(registry.contextWindow, configured);
  });

  it("retains the original cap when a live maximum increases", async () => {
    const { controller, ctx, state } = harness();
    await controller.sync(ctx, true);
    assert.ok(state.selected);
    state.selected.maxContextWindow = maximum + 100_000;
    const on = await controller.sync(ctx, true);
    assert.equal(on.effectiveContextWindow, maximum + 100_000);
    assert.equal(on.configuredContextWindow, configured);
    await controller.restore(ctx);
    assert.equal(state.selected?.contextWindow, configured);
  });

  it("never restores over a user's different model selection", async () => {
    const { controller, ctx, state, registry } = harness();
    await controller.sync(ctx, true);
    const other = { ...registry, provider: "other-provider", contextWindow: 200_000 };
    state.selected = other;
    assert.equal((await controller.sync(ctx, true)).state, "other-provider");
    await controller.restore(ctx);
    assert.equal(state.selected, other);
    assert.equal(other.contextWindow, 200_000);
    assert.equal(state.selections, 1);
  });

  it("restores an owned model before lifting it for a replacement session", async () => {
    const { controller, ctx, state } = harness();
    await controller.sync(ctx, true);
    state.sessionId = "replacement";
    const on = await controller.sync(ctx, true);
    assert.equal(on.state, "maximum");
    assert.equal(on.configuredContextWindow, configured);
    await controller.restore(ctx);
    assert.equal(state.selected?.contextWindow, configured);
  });

  it("leaves the selected model unchanged when binding is refused and can recover", async () => {
    const { controller, ctx, state, registry } = harness();
    state.reject = true;
    assert.equal((await controller.sync(ctx, true)).state, "error");
    assert.equal(state.selected, registry);
    assert.equal(registry.contextWindow, configured);
    state.reject = false;
    assert.equal((await controller.sync(ctx, true)).state, "maximum");
    await controller.restore(ctx);
    assert.equal(state.selected?.contextWindow, configured);
  });

  it("does not lift a substituted model or claim ownership of it", async () => {
    const { controller, ctx, state, registry } = harness();
    const replacement = { ...registry, id: "replacement", contextWindow: 200_000 };
    state.replace = replacement;
    assert.equal((await controller.sync(ctx, true)).state, "error");
    await controller.restore(ctx);
    assert.equal(state.selected, replacement);
    assert.equal(replacement.contextWindow, 200_000);
    assert.equal(registry.contextWindow, configured);
  });
});
