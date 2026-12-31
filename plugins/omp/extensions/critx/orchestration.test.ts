import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { critxProtectedRouteError, critxRole } from "./orchestration.ts";

describe("protected review route admission", () => {
  const roles = {
    "critx-critic": { model: "mistral/mistral-5-0-flash", thinking: "high" },
    "critx-specialist": { model: "openai-codex/gpt-6-sol", thinking: "xhigh" },
  };

  it("rejects startup substitution, missing routes and model switches", () => {
    assert.match(critxProtectedRouteError("critx-critic", "opencode-zen/claude-opus-5-5", roles)!, /requires mistral\/mistral-5-0-flash/u);
    assert.match(critxProtectedRouteError("critx-critic", "mistral/mistral-5-0-flash", {})!, /configured role route/u);
    assert.match(critxProtectedRouteError("critx-specialist", "mistral/mistral-5-0-flash", roles)!, /requires openai-codex\/gpt-6-sol/u);
    assert.match(critxProtectedRouteError("critx-critic", null, roles)!, /selected no model/u);
  });

  it("admits the selected protected routes without constraining ordinary sessions", () => {
    assert.equal(critxProtectedRouteError("critx-critic", "mistral/mistral-5-0-flash", roles), null);
    assert.equal(critxProtectedRouteError("critx-specialist", "openai-codex/gpt-6-sol", roles), null);
    assert.equal(critxProtectedRouteError(undefined, "openai-codex/gpt-6.3-astra", roles), null);
  });
});

describe("CritX role registry", () => {
  it("resolves governed role names without model-specific naming", () => {
    assert.equal(critxRole("critx-validator")?.dispatch, "in-process");
    assert.equal(critxRole("critx-critic")?.dispatch, "memory-off-session");
    assert.equal(critxRole("critx-discovery")?.dispatch, "memory-off-session");
    assert.equal(critxRole("critx-specialist")?.dispatch, "memory-off-session");
    assert.equal(critxRole("critx-terra-discovery"), undefined);
    assert.equal(critxRole("critx-planner-anthropic"), undefined);
    assert.equal(critxRole("constructor"), undefined);
    assert.equal(critxRole("__proto__"), undefined);
  });
});
