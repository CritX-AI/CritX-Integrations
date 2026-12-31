import assert from "node:assert/strict";
import critxContext, { NATIVE_CONTEXT_REQUEST, type NativeContextRequest } from "../extensions/critx-context.ts";

type API = Parameters<typeof critxContext>[0];

export function contextMessages() {
  return Array.from({ length: 8 }, (_, turn) => [
    { role: "user", content: [{ type: "text", text: `qualification turn ${turn}: ${"input ".repeat(200)}` }], timestamp: turn * 2 },
    { role: "assistant", content: [{ type: "text", text: `qualification observation ${turn}: ${"captured fixture bytes ".repeat(500)}` }], stopReason: "stop", timestamp: turn * 2 + 1 },
  ]).flat();
}

/** Qualification-only extension, loaded explicitly by the RPC test, never setup.
 * Real OMP owns the session/markers; real Workflow owns archive/folds/cursors. */
export default function qualifyRawContext(pi: API): void {
  pi.registerCommand("native-memory-qualify-context", {
    description: "Qualify raw capture/fold/range/verification using isolated fixture messages, without a model request.",
    async handler(_args, ctx) {
      const api: NativeContextRequest = { ctx };
      pi.events.emit(NATIVE_CONTEXT_REQUEST, api);
      assert.ok(api.run && api.close, "Actual admitted raw context API required");
      const run = api.run;
      const cancellation = new AbortController();
      try {
        const messages = contextMessages();
        const projected = await run({ action: "project", messages, capacity: 100_000, force: true }, cancellation.signal);
        assert.equal(projected.changed, true);
        assert.ok(Array.isArray(projected.folds) && projected.folds.length > 0, "Forced eligible turns must produce a real fold capture");
        const capture = projected.folds[0] as Record<string, unknown>;
        // Leave distinct sources for the host's single-entry catalog pages.
        await run({ action: "project", messages: messages.slice(2), capacity: 100_000, force: true }, cancellation.signal);
        const status = await run({ action: "status", cursor: null, limit: 50 }, cancellation.signal);
        assert.ok(Array.isArray(status.captures) && status.captures.some(item => item.manifest === capture.manifest), "Captured source must be discoverable");
        const range = await run({ action: "range", capture, offset: 0, limit: 512 }, cancellation.signal);
        assert.ok(Array.isArray(range.bytes) && range.bytes.length > 0);
        assert.match(Buffer.from(range.bytes).toString("utf8"), /qualification/u);
        const begin = await run({ action: "verify_source", capture }, cancellation.signal);
        assert.equal(typeof begin.handle, "string");
        let evidence: unknown;
        for (let step = 0; step < 128 && !evidence; step++) {
          const progress = await run({ action: "verify_step", handle: begin.handle, units: 1 }, cancellation.signal);
          evidence = progress.evidence;
        }
        assert.ok(evidence, "Bounded real source verification must complete");
        const cancelled = await run({ action: "verify_archive" }, cancellation.signal);
        await run({ action: "cancel", handle: cancelled.handle }, cancellation.signal);
        cancellation.abort();
        await assert.rejects(run({ action: "status", cursor: null, limit: 1 }, cancellation.signal), /cancelled/u);
      } finally { await api.close(); }
      // Fresh process transport reuses only the exact committed native binding.
      try { await run({ action: "status", cursor: null, limit: 1 }, new AbortController().signal); }
      finally { await api.close(); }
    },
  });
}
