import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  criticFreeRoute,
  handleCriticQuotaFallback,
  isCriticQuotaError,
  parseCriticStandingFallback,
  readCriticStandingFallback,
} from "./critic-fallback.ts";

import registerExtension from "../critx.ts";
import { getActiveProfile, getAgentDir, setProfile } from "@oh-my-pi/pi-utils/dirs";

type TestModel = { provider: string; id: string };
type Harness = {
  ctx: ExtensionContext;
  pi: ExtensionAPI;
  selected: () => TestModel;
  setCalls: () => number;
  confirmations: () => number;
};

function testModel(provider: string, id: string): TestModel {
  return { provider, id };
}

function harness(
  current: TestModel,
  catalog: TestModel[],
  options: { hasUI?: boolean; confirm?: boolean; wrongSelection?: TestModel } = {},
): Harness {
  let selected = current;
  let setCount = 0;
  let confirmCount = 0;
  const hasUI = options.hasUI ?? true;
  const ctx = {
    hasUI,
    mode: hasUI ? "tui" : "rpc",
    model: current,
    models: {
      current: () => selected,
      list: () => catalog,
    },
    ui: {
      confirm: async () => {
        confirmCount++;
        return options.confirm ?? true;
      },
    },
  } as unknown as ExtensionContext;
  const pi = {
    setModel: async (candidate: unknown) => {
      setCount++;
      selected = setCount === 1 && options.wrongSelection ? options.wrongSelection : candidate as TestModel;
      return true;
    },
  } as unknown as ExtensionAPI;
  return {
    ctx,
    pi,
    selected: () => selected,
    setCalls: () => setCount,
    confirmations: () => confirmCount,
  };
}

// Drive the registered stop handler without starting a host or a model turn.
async function stop(test: Harness, order?: string[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "critx-quota-session-"));
  const previous = getActiveProfile();
  const configDir = process.env.PI_CONFIG_DIR;
  let notice = "";
  try {
    process.env.PI_CONFIG_DIR = path.relative(os.homedir(), root);
    setProfile("critx-critic");
    const dir = getAgentDir();
    assert.ok(dir.startsWith(root + path.sep));
    if (order) {
      fs.mkdirSync(dir, {recursive: true});
      fs.writeFileSync(path.join(dir, "config.yml"), JSON.stringify({
        modelRoles: {
          default: "openai-codex/gpt-6-sol:high",
          plan: "openai-codex/gpt-6.3-astra:max",
          slow: "openai-codex/gpt-6.3-astra:max",
          task: "openai-codex/gpt-6.3-astra:high",
          "critx-critic": "opencode-go/deepseek-v4.1-flash:high",
        },
        critx: {criticFallback: {order}},
      }));
    }
    let handler;
    registerExtension(Object.assign(test.pi, {
      pi: {getAgentDir: () => dir}, registerCommand() {}, on(name, fn) { if (name === "session_stop") handler = fn; },
    }));
    Object.assign(test.ctx, {cwd: root, sessionManager: {getSessionId: () => "test"}});
    test.ctx.ui.notify = message => {notice = message;};
    const retry = await handler({last_assistant_message: quotaError}, test.ctx);
    return {notice, retry};
  } finally {
    if (configDir === undefined) delete process.env.PI_CONFIG_DIR; else process.env.PI_CONFIG_DIR = configDir;
    setProfile(previous);
    fs.rmSync(root, {recursive: true, force: true});
  }
}

const quotaError = {
  provider: "opencode-go",
  model: "deepseek-v4.1-flash",
  status: 429,
  errorMessage: "5-hour usage limit reached. Resets in 2 hours.",
};

const glmQuotaError = { ...quotaError, model: "glm-5.3-flash" };

describe("Critic quota evidence", () => {
  it("recognizes explicit OpenCode Go usage exhaustion", () => {
    assert.equal(isCriticQuotaError(quotaError), true);
    assert.equal(isCriticQuotaError({ status: 429, message: "Weekly usage limit reached" }), true);
    assert.equal(isCriticQuotaError({ status: 429, message: "Your 5-hour rolling limit has been exceeded" }), true);
    assert.equal(isCriticQuotaError({ status: 429, message: "Too many requests; retry after 30 seconds" }), false);
    assert.equal(isCriticQuotaError({ status: 429 }), false);
    assert.equal(isCriticQuotaError({ status: 401, message: "usage limit reached" }), false);
    assert.equal(isCriticQuotaError({ status: 403, message: "quota exhausted" }), false);
    assert.equal(isCriticQuotaError({ status: 429, message: "Authentication failed: usage limit reached" }), false);
    assert.equal(isCriticQuotaError({ status: 429, message: "Fetch failed: network error after quota exceeded" }), false);
    assert.equal(isCriticQuotaError({ status: 429, message: "context window limit reached" }), false);
    assert.equal(isCriticQuotaError({ status: 429, message: "concurrent quota exceeded" }), false);
  });
});

describe("Critic quota fallback", () => {
  it("maps only the approved same-model Console alternatives", () => {
    assert.deepEqual(criticFreeRoute("opencode-go", "deepseek-v4.1-flash"), {
      provider: "opencode-zen",
      id: "deepseek-v4.1-flash-free",
      route: "opencode-zen/deepseek-v4.1-flash-free",
    });
    assert.deepEqual(criticFreeRoute("opencode-go", "glm-5.3-flash"), {
      provider: "opencode-zen",
      id: "glm-5.3-flash-free",
      route: "opencode-zen/glm-5.3-flash-free",
    });
    assert.equal(criticFreeRoute("openrouter", "deepseek-v4.1-flash"), null);
    assert.equal(criticFreeRoute("opencode-go", "deepseek-v4.1-flash-free"), null);
  });

  it("requires confirmation before switching and retries the approved actual route", async () => {
    const source = testModel("opencode-go", "deepseek-v4.1-flash");
    const target = testModel("opencode-zen", "deepseek-v4.1-flash-free");
    const test = harness(source, [source, target], { confirm: true });
    const {notice, retry} = await stop(test);
    assert.match(notice, /selected actual route opencode-zen\/deepseek-v4\.1-flash-free/u);
    assert.equal(retry.continue, true);
    assert.match(retry.additionalContext, /user-approved route opencode-zen\/deepseek-v4\.1-flash-free/u);
    assert.equal(test.confirmations(), 1);
    assert.equal(test.setCalls(), 1);
    assert.deepEqual(test.selected(), target);
  });

  it("restores the original model when the host selects an unapproved route", async () => {
    const source = testModel("opencode-go", "deepseek-v4.1-flash");
    const target = testModel("opencode-zen", "deepseek-v4.1-flash-free");
    const test = harness(source, [source, target], {
      wrongSelection: testModel("unapproved", "different-model"),
    });
    const result = await handleCriticQuotaFallback({
      profile: "critx-critic", pi: test.pi, ctx: test.ctx, error: quotaError,
    });
    assert.equal(result.status, "unavailable");
    assert.equal(result.continuation, undefined);
    assert.deepEqual(test.selected(), source);
  });

  it("keeps the selected route when consent is declined", async () => {
    const source = testModel("opencode-go", "glm-5.3-flash");
    const target = testModel("opencode-zen", "glm-5.3-flash-free");
    const test = harness(source, [source, target], { confirm: false });
    const result = await handleCriticQuotaFallback({
      profile: "critx-critic",
      pi: test.pi,
      ctx: test.ctx,
      error: glmQuotaError,
    });
    assert.equal(result.status, "declined");
    assert.equal(test.confirmations(), 1);
    assert.equal(test.setCalls(), 0);
    assert.deepEqual(test.selected(), source);
    assert.equal(result.to, "opencode-zen/glm-5.3-flash-free");
  });

  it("fails closed without UI or when the exact target is absent", async () => {
    const source = testModel("opencode-go", "deepseek-v4.1-flash");
    const headless = harness(source, [source, testModel("opencode-zen", "deepseek-v4.1-flash-free")], { hasUI: false });
    const {notice, retry} = await stop(headless);
    assert.match(notice, /no fallback applied/u);
    assert.equal(retry, undefined);
    assert.equal(headless.confirmations(), 0);
    assert.equal(headless.setCalls(), 0);

    const unavailable = harness(source, [source]);
    const unavailableResult = await handleCriticQuotaFallback({
      profile: "critx-critic",
      pi: unavailable.pi,
      ctx: unavailable.ctx,
      error: quotaError,
    });
    assert.equal(unavailableResult.status, "unavailable");
    assert.match(unavailableResult.notice ?? "", /opencode-zen\/deepseek-v4\.1-flash-free is unavailable/u);
    assert.equal(unavailable.confirmations(), 0);
    assert.equal(unavailable.setCalls(), 0);
  });

  it("does not loop after switching to a free route or outside the critic profile", async () => {
    const free = testModel("opencode-zen", "deepseek-v4.1-flash-free");
    const freeTest = harness(free, [free]);
    const freeResult = await handleCriticQuotaFallback({
      profile: "critx-critic",
      pi: freeTest.pi,
      ctx: freeTest.ctx,
      error: { ...quotaError, provider: "opencode-zen", model: "deepseek-v4.1-flash-free" },
    });
    assert.equal(freeResult.status, "not-eligible");
    assert.equal(freeTest.setCalls(), 0);

    const source = testModel("opencode-go", "deepseek-v4.1-flash");
    const wrongProfile = harness(source, [source, free]);
    const profileResult = await handleCriticQuotaFallback({
      profile: "default",
      pi: wrongProfile.pi,
      ctx: wrongProfile.ctx,
      error: quotaError,
    });
    assert.equal(profileResult.status, "not-eligible");
    assert.equal(wrongProfile.confirmations(), 0);
    assert.equal(wrongProfile.setCalls(), 0);
  });

  it("rejects a quota error from a stale provider/model route", async () => {
    const source = testModel("opencode-go", "deepseek-v4.1-flash");
    const test = harness(source, [source, testModel("opencode-zen", "deepseek-v4.1-flash-free")]);
    const result = await handleCriticQuotaFallback({
      profile: "critx-critic",
      pi: test.pi,
      ctx: test.ctx,
      error: { ...quotaError, model: "glm-5.3-flash" },
    });
    assert.equal(result.status, "not-eligible");
    assert.equal(test.confirmations(), 0);
    assert.equal(test.setCalls(), 0);
  });

  it("applies a standing order headlessly when the author is another provider family", async () => {
    const source = testModel("opencode-go", "deepseek-v4.1-flash");
    const target = testModel("opencode-zen", "deepseek-v4.1-flash-free");
    const test = harness(source, [source, target], { hasUI: false });
    const {notice, retry} = await stop(test, [target.provider + "/" + target.id]);
    assert.match(notice, /standing order/u);
    assert.equal(retry.continue, true);
    assert.match(retry.additionalContext, /standing-order route opencode-zen\/deepseek-v4\.1-flash-free/u);
    assert.equal(test.confirmations(), 0);
    assert.equal(test.setCalls(), 1);
    assert.deepEqual(test.selected(), target);
  });

  it("does not prompt when a standing order is configured but cannot be applied", async () => {
    const source = testModel("opencode-go", "deepseek-v4.1-flash");
    const target = testModel("opencode-zen", "deepseek-v4.1-flash-free");
    for (const [standingOrder, authorRoutes, pattern] of [
      [["opencode-zen/glm-5.3-flash-free"], ["openai-codex/gpt-6-sol"], /not in the standing fallback order/u],
      [["opencode-zen/deepseek-v4.1-flash-free"], ["opencode-zen/deepseek-v4.1-flash-free"], /another provider family/u],
      [["opencode-zen/deepseek-v4.1-flash-free"], [], /another provider family/u],
    ] as const) {
      const test = harness(source, [source, target]);
      const result = await handleCriticQuotaFallback({
        profile: "critx-critic",
        pi: test.pi,
        ctx: test.ctx,
        error: quotaError,
        standingOrder,
        authorRoutes,
      });
      assert.equal(result.status, "unavailable");
      assert.match(result.notice ?? "", pattern);
      assert.equal(test.confirmations(), 0);
      assert.equal(test.setCalls(), 0);
      assert.deepEqual(test.selected(), source);
    }
  });

  it("reads only an allowlisted standing order from the profile config", () => {
    assert.deepEqual(
      parseCriticStandingFallback({ criticFallback: { order: ["opencode-zen/glm-5.3-flash-free"] } }),
      ["opencode-zen/glm-5.3-flash-free"],
    );
    assert.equal(parseCriticStandingFallback({ criticFallback: { order: ["openrouter/anything"] } }), undefined);
    assert.equal(parseCriticStandingFallback({ criticFallback: { order: [] } }), undefined);
    assert.equal(parseCriticStandingFallback({ criticFallback: true }), undefined);
    assert.equal(parseCriticStandingFallback(undefined), undefined);

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "critx-critic-fallback-"));
    try {
      assert.equal(readCriticStandingFallback(directory), undefined);
      fs.writeFileSync(
        path.join(directory, "config.yml"),
        "critx:\n  criticFallback:\n    order:\n      - opencode-zen/deepseek-v4.1-flash-free\n",
      );
      assert.deepEqual(readCriticStandingFallback(directory), ["opencode-zen/deepseek-v4.1-flash-free"]);
      fs.writeFileSync(path.join(directory, "config.yml"), "critx: [unterminated\n");
      assert.equal(readCriticStandingFallback(directory), undefined);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
