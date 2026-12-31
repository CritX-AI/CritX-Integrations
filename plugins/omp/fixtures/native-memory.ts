import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import { readNativeMemoryConfiguration } from "../extensions/critx/native-memory-config.ts";
import { nativeProjectStartup, registerNativeProject, runNativeProjectBatch, type NativeMemoryHost } from "../extensions/critx/native-memory.ts";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)]));
  return value;
}
function digest(value: string): string { return `sha256:${createHash("sha256").update(value).digest("hex")}`; }

/** Runs ONLY when explicitly invoked by the qualification owner. Use a fresh
 * isolated project/config/state directory: this deliberately mutates fixtures.
 * Every call opens a real resident and releases custody before the next call. */
export async function qualifyNativeProject(host: NativeMemoryHost): Promise<void> {
  const config = readNativeMemoryConfiguration(host.agentDirectory, host.activeProfile, host.environment ?? process.env, host.cwd);
  assert.ok(config);
  assert.equal(config.topics[0]?.store, "project-curated", "Lifecycle fixture expects the default operator registry");
  await registerNativeProject(host);
  const startup = nativeProjectStartup(host);
  const request = async (value: Record<string, unknown>) => {
    const result = await runNativeProjectBatch({ ...host }, [JSON.stringify(value)]);
    assert.equal(result.complete, true, JSON.stringify(result));
    const envelope = result.results[0]!;
    assert.equal(envelope.ok, true);
    if (!envelope.ok) throw new Error("Native qualification request refused");
    return envelope.value;
  };
  const head = async () => (await request({ action: "head" })).head;
  const owner = `local-uid-${process.getuid?.()}`;
  const original = {
    id: "observations", revision: 1, parents: [] as string[], kind: "observation", title: "Isolated project lifecycle",
    author: owner, created: 1, changed: 1, sources: [], sensitivity: "repository",
    validity: { not_before: 0, expires: 4102444800, revoked: false }, body: { kind: "held", digest: digest("original") }, supersedes: null as string | null, restored_from: null as string | null,
  };
  const initial = await head();
  const added = await request({ action: "add", request: "qualification-add", expected: initial, entry: original, content: "original" });
  assert.equal(added.disposition, "published");
  assert.equal(((await request({ action: "inspect", entry: original.id })).value as unknown[])[1], "original");
  const stale = await runNativeProjectBatch(host, [JSON.stringify({ action: "add", request: "qualification-stale", expected: initial, entry: original, content: "original" })]);
  assert.equal(stale.complete, false); assert.equal(stale.failedPosition, 0);
  const receipt = added.receipt as Record<string, unknown>;
  assert.deepEqual((await request({ action: "reconcile", request: "qualification-add", binding: receipt.binding })).receipt, receipt);
  const prior = digest(JSON.stringify(canonical(original)));
  const revision = { ...original, revision: 2, changed: 2, parents: [prior], supersedes: prior, body: { kind: "held", digest: digest("revised") } };
  await request({ action: "revise", request: "qualification-revise", expected: await head(), entry: revision, content: "revised" });
  assert.equal(((await request({ action: "inspect", entry: original.id })).value as unknown[])[1], "revised");
  const expected = await head();
  const purged = await runNativeProjectBatch(host, [
    JSON.stringify({ action: "supply", content: "revised", digest: digest("revised") }),
    JSON.stringify({ action: "purge", request: "qualification-purge", expected, entry: original.id, reason: "isolated qualification", time: 3 }),
  ]);
  assert.equal(purged.complete, true, JSON.stringify(purged)); assert.equal(purged.results.length, 2);
  assert.equal((await request({ action: "list", offset: 0, limit: 20 })).disposition, "empty");
  assert.equal((await request({ action: "search", literal: "revised", offset: 0, limit: 20 })).disposition, "empty");
  const history = await request({ action: "history", entry: original.id });
  assert.equal((history.history as Record<string, unknown>).disposition, "ready");
  const tip = (history.tombstone as Record<string, unknown>).prior as string;
  const restored = { ...revision, revision: 3, changed: 3, parents: [tip], supersedes: tip, restored_from: history.purge };
  await request({ action: "restore", request: "qualification-restore", expected: await head(), entry: restored, purge: history.purge, content: "revised" });
  assert.equal(((await request({ action: "inspect", entry: original.id })).value as unknown[])[1], "revised");
  const partial = await runNativeProjectBatch(host, ['{"action":"head"}', '{"action":"head","action":"bindings"}', '{"action":"head"}']);
  assert.equal(partial.complete, false); assert.equal(partial.failedPosition, 1); assert.equal(partial.results.length, 2);
  assert.equal(partial.results[0]!.ok, true); assert.equal(partial.results[1]!.ok, false);
  const before = JSON.stringify(fs.readdirSync(config.stateDirectory));
  for (const activeProfile of ["critx-critic", "critx-discovery", "critx-specialist"]) {
    const protectedHost = { ...host, activeProfile };
    await assert.rejects(registerNativeProject(protectedHost), /not admitted/u);
    await assert.rejects(runNativeProjectBatch(protectedHost, ['{"action":"head"}']), /not admitted/u);
    assert.throws(() => nativeProjectStartup(protectedHost), /not admitted/u);
  }
  for (const mode of ["none", "off"]) {
    const denied = { ...host, environment: { ...(host.environment ?? process.env), CRITX_MEMORY_MODE: mode } };
    await assert.rejects(registerNativeProject(denied), /not admitted/u);
    await assert.rejects(runNativeProjectBatch(denied, ['{"action":"head"}']), /not admitted/u);
  }
  assert.equal(JSON.stringify(fs.readdirSync(config.stateDirectory)), before);
  const cancellation = new AbortController(); cancellation.abort();
  await assert.rejects(runNativeProjectBatch(host, ['{"action":"head"}'], cancellation.signal), /cancelled/u);
  await request({ action: "head" }); // A closed/cancelled call did not retain custody.
  await assert.rejects(registerNativeProject(host), /already registered/u);
  const preserved = `${startup.selection.root}.preserved-loss-case`;
  assert.ok(!fs.existsSync(preserved));
  fs.renameSync(startup.selection.root, preserved);
  await assert.rejects(runNativeProjectBatch(host, ['{"action":"head"}']), /missing|unresolved/u);
  await assert.rejects(registerNativeProject(host), /already registered/u);
  assert.ok(!fs.existsSync(startup.selection.root), "Missing root must not be replaced");
  fs.renameSync(preserved, startup.selection.root);
  const changedConfig = fs.readFileSync(`${host.agentDirectory}/config.yml`, "utf8");
  const altered = JSON.parse(changedConfig);
  altered.critx.nativeMemory.topics = [{ store: "project-curated", entry: "reinterpreted" }];
  fs.writeFileSync(`${host.agentDirectory}/config.yml`, JSON.stringify(altered), { mode: 0o600 });
  try { await assert.rejects(runNativeProjectBatch(host, ['{"action":"head"}']), /missing|rebound|unresolved/u); }
  finally { fs.writeFileSync(`${host.agentDirectory}/config.yml`, changedConfig, { mode: 0o600 }); }
  await request({ action: "inspect", entry: original.id });
}

if (import.meta.main) {
  const [agentDirectory] = process.argv.slice(2);
  assert.ok(agentDirectory, "Usage: bun /source/qualification/native-memory.ts /isolated/agent (run from its fresh project cwd)");
  await qualifyNativeProject({ agentDirectory, cwd: process.cwd(), backend: "off" });
  console.log("Observed real native project lifecycle, separate residents, bounded exact batches, protected denial and missing-state refusal for this isolated configuration only.");
}
