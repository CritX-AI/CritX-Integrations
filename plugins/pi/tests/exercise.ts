import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import context from "../extensions/critx-context.ts";
import { object, reference } from "../extensions/resident.ts";

// Borrow the registered hooks and Pi's real session. No model turn, compaction
// service or producer-side tool execution is needed for these synthetic events.
export default function exercise(pi: ExtensionAPI) {
  type Hook = (event: object, ctx: ExtensionContext) => unknown;
  type Command = (args: string, ctx: ExtensionContext) => unknown;
  type Execute = (id: string, params: object, signal: undefined, update: undefined, ctx: ExtensionContext) => Promise<unknown>;
  const hooks = new Map<string, Hook>();
  const tools = new Map<string, Execute>();
  let command: Command;
  context(Object.create(pi, {
    on: { value(name: string, handler: Hook) {
      hooks.set(name, handler);
      return Reflect.apply(pi.on, pi, [name, handler]);
    } },
    registerTool: { value(tool: { name: string; execute: Execute }) {
      tools.set(tool.name, tool.execute);
      return Reflect.apply(pi.registerTool, pi, [tool]);
    } },
    registerCommand: { value(name: string, definition: { handler: Command }) {
      if (name === "critx-context") command = definition.handler;
      return Reflect.apply(pi.registerCommand, pi, [name, definition]);
    } },
  }));
  pi.on("session_start", async (_event, ctx) => {
    const run = (name: string, payload = {}) => hooks.get(name)!({ type: name, ...payload }, ctx);
    if (process.env.CRITX_NATIVE_MEMORY === "off") {
      assert.equal(tools.size, 0);
      assert.ok(!hooks.has("session_before_compact") && !hooks.has("context"));
      const call = { toolName: "write", input: { path: "plan.json" } };
      const decision = await run("tool_call", call);
      if (process.env.CRITX_MEMORY_MODE?.trim().toLowerCase() === "none") {
        assert.ok(object(decision) && decision.block && !hooks.has("tool_result"));
        return ctx.ui.notify("isolated write refused", "info");
      }
      assert.equal(decision, undefined);
      const other = await run("tool_call", { toolName: "edit", input: { path: "other" } });
      assert.ok(object(other) && other.block);
      assert.equal(await run("tool_result", { ...call, isError: false }), undefined);
      return;
    }
    const expand = async (chunk: string) => {
      const result = await tools.get("context_expand")!("test", { chunk, max_bytes: 8192 }, undefined, undefined, ctx);
      assert.ok(object(result) && !result.isError && object(result.details) && typeof result.details.text === "string");
      return JSON.parse(result.details.text);
    };
    const call = { toolName: "bash", toolCallId: "test", input: { command: "fixture" } };
    assert.equal(await run("tool_call", call), undefined);
    const content = [{ type: "text", text: "é".repeat(2200) + "tail" }];
    const result = await run("tool_result", { ...call, content, isError: false });
    assert.ok(object(result) && !result.isError && Array.isArray(result.content) && Buffer.byteLength(result.content[0].text) <= 2048);
    const preview = JSON.parse(result.content[0].text);
    assert.deepEqual((await expand(preview.manifest))[0].content, content);
    const branchEntries = [{ type: "message", id: "kept", message: { role: "user", content: "exact source" } }];
    const before = { branchEntries, signal: new AbortController().signal };
    const after = { compactionEntry: { firstKeptEntryId: "kept" } };
    const lineage = () => ctx.sessionManager.getEntries().filter(e => e.type === "custom" && e.customType === "critx-context-compaction");
    assert.equal(await run("session_before_compact", before), undefined);
    await run("session_compact_failed");
    await run("session_compact", after);
    assert.equal(lineage().length, 0);
    assert.equal(await run("session_before_compact", before), undefined);
    await run("session_compact", after);
    const saved = lineage().at(-1);
    assert.ok(saved?.type === "custom");
    const data = saved.data;
    assert.ok(object(data) && reference(data.capture));
    assert.equal(data.firstKeptEntryId, "kept");
    assert.deepEqual(await expand(data.capture.manifest), branchEntries);
    // An actual resident fold with enough complete turns to exceed the fixture window.
    const turns = (start: number, length: number, size: number) => Array.from({ length }, (_, i) => [
      { role: "user", timestamp: start + i * 2, content: "source".repeat(size) },
      { role: "assistant", timestamp: start + i * 2 + 1, content: [{ type: "text", text: "reply".repeat(size) }], stopReason: "stop" },
    ]).flat();
    const messages = turns(0, 10, 1200);
    const folded = await run("context", { messages });
    assert.ok(object(folded) && Array.isArray(folded.messages) && folded.messages.some(m => m.customType === "critx-context-fold"));
    assert.deepEqual(await run("context", { messages }), folded);
    // The suffix alone is below Workflow's fold threshold for the 16,384-token
    // window. The retained first turn and marker put it over the threshold.
    const appended = await run("context", { messages: [...messages, ...turns(messages.length, 3, 460)] });
    assert.ok(object(appended) && Array.isArray(appended.messages));
    assert.deepEqual(appended.messages.slice(0, 3), folded.messages.slice(0, 3));
    assert.equal(appended.messages.filter(m => m.customType === "critx-context-fold").length, 2);
    const oversized = [{ type: "text", text: "x".repeat(8 * 1024 * 1024 + 1) }];
    const error = await run("tool_result", { ...call, content: oversized });
    assert.ok(object(error) && error.isError && Array.isArray(error.content) && error.content[0].text.length < 512);
    assert.deepEqual(await run("session_before_compact", { ...before, branchEntries: oversized }), { cancel: true });
    await run("session_compact", after);
    assert.equal(lineage().length, 1);
    // Workflow refuses an unknown capture. A missing session file makes the
    // command unavailable, and a failed turn-end check retires that session.
    await command("expand " + "0".repeat(64), ctx);
    const missing = Object.create(ctx, { sessionManager: { value: {
      getSessionId: () => ctx.sessionManager.getSessionId(), getSessionFile: () => undefined,
    } } });
    await command("status", missing);
    await hooks.get("turn_end")!({}, missing);
    await command("status", ctx);
    ctx.ui.notify("verified workflow hooks", "info");
  });
}
