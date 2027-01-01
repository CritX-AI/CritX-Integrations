import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { externalize, expand, search } from "../extensions/observations.ts";
import { FoldProjection } from "../extensions/projection.ts";
import { capture } from "../extensions/resident.ts";
import { gptRequest, Session } from "../extensions/session.ts";

const manifest = "a".repeat(64);
const ref = { manifest, raw_sha256: "b".repeat(64), bytes: 5300, messages: 1 };

test("Pi applies GPT speed only to plain OpenAI requests without an explicit tier", () => {
  const payload = Object.freeze({ input: "fixture" });
  const model = { provider: "openai-codex", id: "gpt-6-luna" };
  assert.deepEqual(gptRequest(payload, model, "fast"), { ...payload, service_tier: "priority" });
  assert.deepEqual(gptRequest(payload, { provider: "openai" }, "ultrafast"), { ...payload, service_tier: "ultrafast" });
  assert.deepEqual(gptRequest(payload, { id: model.id }, "fast"), { ...payload, service_tier: "priority" });
  for (const speed of [undefined, "", "standard", "invalid"]) {
    assert.equal(gptRequest(payload, model, speed), undefined);
  }
  for (const other of [undefined, { provider: "mistral", id: "local" }, { provider: "other", id: model.id }]) {
    assert.equal(gptRequest(payload, other, "fast"), undefined);
  }
  for (const value of [null, [], "text", new Date(), { service_tier: "auto" }, { service_tier: null }]) {
    assert.equal(gptRequest(value, model, "ultrafast"), undefined);
  }
});

test("cancelling an in-flight Pi request closes the resident before its response deadline", {
  skip: process.platform === "win32" && "Pi's native resident requires POSIX",
  timeout: 5000,
}, async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-abort-")));
  const id = "fixture";
  const file = join(home, "session.jsonl");
  const binary = join(home, "critx-workflow");
  const selection = { id, file, binary, root: join(home, "critx-context", id) };
  const archive = { format: "critx.context/1", nonce: manifest, scope: { subject: { kind: "session", id } } };
  const ctx = { sessionManager: {
    getSessionId: () => id, getSessionFile: () => file, getHeader: () => ({ id }),
    getEntries: () => [{ type: "custom", customType: "critx-pi-binding", data: { version: 1, selection, archive } }],
  } };
  writeFileSync(file, "");
  // Answer the initial binding check, signal receipt of the next frame and wait for EOF.
  writeFileSync(binary, `#!/bin/sh
read -r status
echo '${JSON.stringify({ ok: true, value: { binding: archive } })}'
read -r request
echo "$request" > "$0.inflight"
read -r next
`, { mode: 0o700 });
  const path = process.env.PATH;
  const watcher = watch(home);
  let session;
  t.after(async () => {
    watcher.close();
    await session?.close();
    rmSync(home, { recursive: true, force: true });
  });
  try {
    process.env.PATH = home;
    session = new Session({}, ctx, home);
  } finally { process.env.PATH = path; }
  const resident = await session.ready(ctx);
  const controller = new AbortController();
  const received = once(watcher, "change");
  const pending = session.requests(ctx, controller.signal)({ action: "status", limit: 10 });
  const rejected = assert.rejects(pending, /context_closed/);
  await received;
  controller.abort();
  assert.ok(resident.closed);
  await rejected;
});

function event(text) {
  return {
    toolName: "bash", toolCallId: "fixture", isError: false, content: [{ type: "text", text }],
    details: { exitCode: 0 }, structuredContent: { result: 3 },
  };
}

test("externalization counts UTF-8 bytes and preserves structured results", async () => {
  for (const size of [4095, 4096]) {
    assert.equal(await externalize(event("a".repeat(size)), () => assert.fail("captured small result")), undefined);
  }
  for (const [result, completeness] of [
    [event("é".repeat(2048) + "!"), "Complete"],
    [event("\x01".repeat(5000)), "Complete"],
    [event("é".repeat(2500) + "\n[Output truncated: 2 of 3 lines]"), "HostVisibleOnly"],
    [event("a".repeat(50 * 1024)), "HostVisibleOnly"],
    [event("abc\n".repeat(1999) + "xyz"), "HostVisibleOnly"],
    [{ ...event("x".repeat(5000)), details: { truncation: { truncated: true } } }, "HostVisibleOnly"],
  ]) {
    const requests = [];
    async function request(op) {
      requests.push(op.action);
      if (op.action === "capture") {
        assert.equal(op.messages[0].content, result.content);
        assert.equal(op.messages[0].completeness, completeness);
        return { capture: ref };
      }
      if (op.action === "verify") return { handle: manifest };
      return { evidence: { kind: "whole_source", capture: ref } };
    }
    const patch = await externalize(result, request);
    assert.deepEqual(requests, ["capture", "verify", "verify_step"]);
    assert.equal(patch.structuredContent, result.structuredContent);
    assert.equal(patch.details, result.details);
    const text = patch.content[0].text;
    assert.ok(Buffer.byteLength(text) <= 2048);
    const preview = JSON.parse(text);
    assert.equal(preview.bytes, Buffer.byteLength(result.content[0].text));
    assert.equal(preview.manifest, manifest);
    assert.equal(preview.raw_sha256, ref.raw_sha256);
    assert.equal(preview.completeness, completeness);
    assert.match(preview.retrieval, /context_search.*context_expand/);
    assert.equal(preview.head, result.content[0].text.slice(0, 128));
    assert.equal(preview.tail, result.content[0].text.slice(-128));
  }
});

test("capture refuses malformed or mismatched whole-source evidence", async () => {
  for (const evidence of [undefined, { kind: "authenticated_range" }, { kind: "whole_source", capture: { ...ref, manifest: "c".repeat(64) } }]) {
    const responses = [{ capture: ref }, { handle: manifest }, { evidence }];
    await assert.rejects(capture(async () => responses.shift(), [{}]), /verification_mismatch/);
  }
  await assert.rejects(capture(async () => ({ capture: { ...ref, raw_sha256: "bad" } }), [{}]), /capture_mismatch/);
});

test("search stays in the admitted session and expansion requests an authenticated byte window", async () => {
  const calls = [];
  const request = async op => {
    calls.push(op);
    if (op.action === "search") return { hits: [{ manifest }] };
    return { bytes: [65, 66, 67, 68], next_offset: 7, evidence: { kind: "authenticated_range", manifest, offset: 3, bytes: 4 } };
  };
  const query = { query: "exact source", session: "test", limit: 3 };
  assert.deepEqual(await search(request, "test", query), { hits: [{ manifest }] });
  await assert.rejects(search(request, "another", query));
  await assert.rejects(search(request, "test", { ...query, limit: 201 }));
  await assert.rejects(expand(request, { chunk: manifest, offset: -1 }));
  await assert.rejects(expand(request, { chunk: "../file" }));
  const page = await expand(request, { chunk: manifest, offset: 5, before: 2, after: 1, max_bytes: 10 });
  assert.equal(page.text, "ABCD");
  assert.deepEqual(calls, [{ action: "search", ...query }, { action: "peek", fold_id: manifest, offset: 3, limit: 4 }]);
});

test("expansion always includes the selected byte when a window exceeds the page size", async () => {
  const request = async ({ offset, limit }) => ({
    bytes: Array(limit).fill(65), next_offset: offset + limit,
    evidence: { kind: "authenticated_range", manifest, offset, bytes: limit },
  });
  for (const [window, start, length] of [
    [{ before: 3000 }, 2953, 2048],
    [{ before: 16_383, after: 16_383, max_bytes: 1 }, 5000, 1],
    [{ before: 2, after: 16_383, max_bytes: 10 }, 4998, 10],
  ]) {
    const page = await expand(request, { chunk: manifest, offset: 5000, ...window });
    assert.equal(page.evidence.offset, start);
    assert.equal(page.text.length, length);
  }
  for (const window of [{ before: 16_384 }, { after: 16_384 }]) {
    await assert.rejects(expand(request, { chunk: manifest, ...window }), /context_limit/);
  }
});

test("fold projection latches the original prefix, retaining host objects and discarding supplied text", async () => {
  const messages = ["first", "raw", "last"].map(content => ({ role: "user", content }));
  const projection = new FoldProjection();
  const batches = [];
  async function request(op) {
    if (op.action === "capture") {
      batches.push(op.messages);
      return { capture: { ...ref, messages: op.messages.length } };
    }
    assert.equal(op.action, "fold");
    if (batches.length === 1) return {
      changed: true, folds: [ref], messages: [
        { role: "system", content: "injected" },
        { role: "custom", customType: "critx-context-fold", content: "injected", details: { fold_id: manifest } },
        { role: "user", content: "injected" },
      ],
    };
    return { changed: false, folds: [], messages: batches.at(-1) };
  }
  const first = await projection.apply(messages, 1000, request);
  assert.equal(first[0], messages[0]);
  assert.equal(first[2], messages[2]);
  assert.equal(first[1].details.fold_id, manifest);
  assert.doesNotMatch(JSON.stringify(first), /injected|raw"/);
  assert.deepEqual(await projection.apply(messages, 1000, request), first);
  const next = [...messages, { role: "user", content: "new" }];
  assert.deepEqual((await projection.apply(next, 1000, request)).slice(0, 3), first);
  assert.deepEqual(batches[1], next.slice(2));
  next[1] = { role: "user", content: "changed" };
  assert.deepEqual(await projection.apply(next, 1000, request), next);
  assert.equal(batches.length, 3);
});

test("a latched prefix and its marker leave only the remaining token budget for the suffix", async () => {
  for (const size of [600, 1300, 2100]) {
    const projection = new FoldProjection();
    const messages = ["é".repeat(size), "archived".repeat(900), "tail"].map(content => ({ role: "user", content }));
    const marker = { role: "custom", customType: "critx-context-fold", details: { fold_id: manifest } };
    const capacity = 1000;
    let batch;
    let budget;
    async function request(op) {
      if (op.action === "capture") {
        batch = op.messages;
        return { capture: { ...ref, messages: batch.length } };
      }
      if (budget === undefined) {
        assert.equal(op.capacity, capacity);
        assert.equal(op.force, false);
        return { changed: true, folds: [ref], messages: [batch[0], marker, batch[2]] };
      }
      assert.equal(op.capacity, Math.max(1, budget));
      assert.equal(op.force, size >= 1300);
      return { changed: false, folds: [], messages: batch };
    }
    const first = await projection.apply(messages, capacity, request);
    budget = capacity - Math.ceil(Buffer.byteLength(JSON.stringify(first.slice(0, 2))) / 4);
    const next = [...messages, { role: "user", content: "new" }];
    await projection.apply(next, capacity, request);
    assert.deepEqual(batch, next.slice(2));
  }
});
