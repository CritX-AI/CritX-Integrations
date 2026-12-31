import assert from "node:assert/strict";
import { test } from "node:test";
import { captureTool, expand, search } from "./recall.ts";

const chunk = "a".repeat(64);

test("search sends only the actual session and rejects invalid dimensions before recall", async () => {
  const request = async (op: object) => {
    assert.deepEqual(op, { action: "search", session: "test", query: "sample", limit: 5 });
    return { hits: [{ manifest: chunk }] };
  };
  assert.deepEqual(await search(request, "test", { query: "sample" }), { hits: [{ manifest: chunk }] });
  for (const bad of [{ limit: 201 }, { query: "é".repeat(513) }, { session: "foreign" }]) {
    await assert.rejects(search(request, "test", { query: "sample", ...bad }), /invalid_search|context_limit/);
  }
  assert.ok(captureTool("read"));
  assert.ok(!captureTool("context_search") && !captureTool("context_expand"));
});

test("expansion binds the window to authenticated bytes including the target offset", async () => {
  const args = { chunk, offset: 5, before: 2, after: 10, max_bytes: 4 };
  const page = { bytes: [65, 66, 67, 68], next_offset: 7,
    evidence: { kind: "authenticated_range", manifest: chunk, bytes: 4, offset: 3 } };
  const result = await expand(async op => {
    assert.deepEqual(op, { action: "peek", fold_id: chunk, offset: 3, limit: 4 });
    return page;
  }, args);
  assert.equal(result.text, "ABCD");
  for (const bad of [{ next_offset: 6 }, { bytes: [65, 66] }, { evidence: { ...page.evidence, manifest: "b".repeat(64) } }]) {
    await assert.rejects(expand(async () => ({ ...page, ...bad }), args), /invalid_range/);
  }
  await assert.rejects(expand(async () => page, { ...args, max_bytes: 16385 }), /context_limit/);
});
