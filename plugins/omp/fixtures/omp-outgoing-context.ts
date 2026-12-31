import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import critxContext from "../extensions/critx-context.ts";
import { contextMessages } from "./omp-native-context.ts";

type Outgoing = (event: { type: "context"; messages: unknown[] }, ctx: ExtensionContext) => Promise<{ messages: unknown[] }>;
type CompactHook = (event: object, ctx: ExtensionContext) => Promise<{ cancel: true } | undefined>;

// Forward every registration to OMP. Invoke the same callback with the command's
// real session and model, without sending fixture messages to a provider.
export default function observeOutgoing(pi: ExtensionAPI): void {
  let outgoing: Outgoing | undefined;
  let prepare: CompactHook | undefined, commit: CompactHook | undefined;
  let toolResult: CompactHook | undefined;
  const observed = Object.create(pi, {
    on: { value(event: string, handler: Outgoing) {
      if (event === "context") outgoing = handler;
      if (event === "tool_result") toolResult = handler as unknown as CompactHook;
      if (event === "session_before_compact") prepare = handler as unknown as CompactHook;
      if (event === "session_compact") commit = handler as unknown as CompactHook;
      return Reflect.apply(pi.on, pi, [event, handler]);
    } },
  });
  critxContext(observed);
  pi.registerCommand("outgoing", {
    description: "Exercise the registered context hook without a model turn.",
    async handler(args, ctx) {
      if (args === "recall") {
        assert.ok(toolResult && pi.getActiveTools().includes("context_expand"));
        const content = [{ type: "text", text: "é".repeat(2200) }];
        const event = { type: "tool_result", toolCallId: "test", isError: false, content };
        assert.equal(await toolResult({ ...event, toolName: "mcp__critx_lcm_critx_context" }, ctx), undefined);
        assert.ok(await toolResult({ ...event, toolName: "read" }, ctx));
        return ctx.ui.notify("recall retained", "info");
      }
      if (args === "compact") {
        assert.ok(prepare && commit);
        const branchEntries = [{ id: "kept", message: { content: "exact source", role: "user" }, type: "message" }];
        const result = await prepare({ branchEntries, signal: new AbortController().signal }, ctx);
        if (result?.cancel) return ctx.ui.notify("vetoed", "info");
        await commit({ compactionEntry: { firstKeptEntryId: "kept" } }, ctx);
        const entry = ctx.sessionManager.getEntries().at(-1);
        assert.ok(entry?.type === "custom" && entry.customType === "critx-context-compaction");
        const data = entry.data as { firstKeptEntryId: string; capture: { raw_sha256: string; manifest: string } };
        assert.equal(data.firstKeptEntryId, "kept");
        assert.equal(data.capture.raw_sha256, createHash("sha256").update(JSON.stringify(branchEntries)).digest("hex"));
        ctx.ui.notify(`verified: ${data.capture.manifest}`, "info");
        return;
      }
      if (args === "disable" || args === "enable") {
        const tools = pi.getActiveTools().filter(name => name !== "critx_context");
        if (args === "enable") tools.push("critx_context");
        await pi.setActiveTools(tools);
        return;
      }
      assert.ok(outgoing);
      if (args === "inactive") {
        const tools = pi.getActiveTools();
        assert.ok(!tools.includes("critx_context") && !tools.includes("critx_memory"));
      }
      if (args === "noisy") {
        const messages = Array.from({ length: 4 }, contextMessages).flat();
        Object.assign(messages[0], { metadata: undefined });
        messages[2].content[0].text = `é\u202e\ufeff\u{e0001}${messages[2].content[0].text}`;
        const { messages: view } = await outgoing({ type: "context", messages }, ctx);
        assert.deepEqual(view.slice(0, 2), messages.slice(0, 2));
        assert.deepEqual(view.slice(-4), messages.slice(-4));
        const marker = view[2] as { customType: string; details: { fold_id: string; capture: { messages: number; raw_sha256: string } } };
        assert.equal(marker.customType, "critx-context-fold");
        const count = marker.details.capture.messages;
        assert.ok(count > 0 && count <= messages.length - 6);
        assert.deepEqual(view.slice(3), messages.slice(2 + count));
        // Price the original span independently of Workflow's archive reader.
        const original = JSON.stringify(messages.slice(2, 2 + count), ["content", "role", "stopReason", "text", "timestamp", "type"]);
        assert.equal(marker.details.capture.raw_sha256, createHash("sha256").update(original).digest("hex"));
        ctx.ui.notify(`projected: ${marker.details.fold_id}`, "info");
        return;
      }
      const fixture = () => args === "single" ? [{ role: "user", content: "x".repeat(300_000), timestamp: 0 }] : contextMessages();
      const messages = fixture();
      const result = await outgoing({ type: "context", messages }, ctx);
      assert.deepEqual(messages, fixture(), "projection must not mutate its input");
      if (result.messages === messages) ctx.ui.notify(`original: ${messages.length} messages`, "info");
      else {
        assert.ok(result.messages.length > 0 && result.messages.length < messages.length);
        ctx.ui.notify(`projected: ${result.messages.length} messages`, "info");
      }
    },
  });
}
