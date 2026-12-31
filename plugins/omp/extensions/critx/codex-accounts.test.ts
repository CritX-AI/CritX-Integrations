import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, it } from "node:test";
import type { Subprocess } from "bun";
import type { CodexNativeAccountSummary, CodexNativeAuthStorage } from "./codex-accounts.ts";
import {
  CodexAccountMetadataStore,
  CodexSessionPreferenceController,
  registerCritxCodexAccounts,
  resolveCodexAccountSelector,
} from "./codex-accounts.ts";

const requiresPosixMetadata = { skip: process.platform === "win32" && "Requires POSIX metadata modes and directory fsync" };

async function temporaryAgentDir(): Promise<string> {
  return fs.realpathSync(await mkdtemp(path.join(tmpdir(), "critx-codex-accounts-")));
}

function account(credentialId: number, position: number, active = false): CodexNativeAccountSummary {
  return { position, credentialId, active, email: "shared@example.test", accountId: `workspace-${credentialId}` };
}

function metadata(store: CodexAccountMetadataStore) {
  const loaded = store.read();
  assert.equal(loaded.ok, true);
  if (!loaded.ok) throw new Error("fixture metadata unreadable");
  return loaded.metadata;
}

function authFor(sessions: Map<string, CodexNativeAccountSummary[]>): CodexNativeAuthStorage {
  return {
    oauth: {
      accounts: (_provider, sessionId) => sessions.get(sessionId ?? "") ?? [],
    },
    sessions: {
      pin: (_provider, sessionId, credentialId) => {
        const accounts = sessions.get(sessionId) ?? [];
        if (!accounts.some(item => item.credentialId === credentialId)) return false;
        sessions.set(sessionId, accounts.map(item => ({ ...item, active: item.credentialId === credentialId })));
        return true;
      },
      release: (_provider, sessionId) => {
        const accounts = sessions.get(sessionId) ?? [];
        const wasSelected = accounts.some(item => item.active);
        sessions.set(sessionId, accounts.map(item => ({ ...item, active: false })));
        return wasSelected;
      },
    },
    health: { model: async () => ({ state: "unknown", accounts: [] }) },
    credentials: { poll: async () => false },
    usage: { invalidate: async () => {} },
  };
}

function selected(sessions: Map<string, CodexNativeAccountSummary[]>, id: string): number | undefined {
  return sessions.get(id)?.find(item => item.active)?.credentialId;
}

describe("Codex account metadata", requiresPosixMetadata, () => {
  it("preserves named identities through conflicts, rename, removal and process-local reload", async () => {
    const directory = await temporaryAgentDir();
    try {
      const first = new CodexAccountMetadataStore(directory);
      const second = new CodexAccountMetadataStore(directory);
      const credentialId = 2 ** 32 + 41;
      first.saveLabel("work", credentialId);
      first.setPreferredCredentialId(credentialId);
      assert.throws(() => second.saveLabel("work", 42), { code: "conflict" });
      assert.equal(metadata(second).labels.work, credentialId);
      second.renameLabel("work", "personal");
      assert.equal(metadata(first).labels.personal, credentialId);
      assert.equal(metadata(first).labels.work, undefined);
      assert.equal(second.removeLabel("personal"), true);
      assert.deepEqual(Object.keys(metadata(first).labels), []);
      assert.equal(metadata(first).preferredCredentialId, credentialId);
      assert.equal(fs.lstatSync(first.filePath).mode & 0o777, 0o600);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects reserved/path labels and preserves invalid or oversized metadata", async () => {
    const directory = await temporaryAgentDir();
    try {
      const store = new CodexAccountMetadataStore(directory);
      for (const label of ["auto", "AUTO", "../escape", "line\nfeed"]) {
        assert.throws(() => store.saveLabel(label, 7), { code: "invalid" });
      }
      store.saveLabel("safe", 7);
      for (const invalid of ['{"version":1,"labels":{"unsafe":0}}', "x".repeat(20_000)]) {
        fs.writeFileSync(store.filePath, invalid, { mode: 0o600 });
        assert.equal(store.read().ok, false);
        assert.throws(() => store.saveLabel("other", 8));
        assert.equal(fs.readFileSync(store.filePath, "utf8"), invalid);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("refuses symlink and hard-link metadata without changing the target", async () => {
    const directory = await temporaryAgentDir();
    try {
      const store = new CodexAccountMetadataStore(directory);
      fs.mkdirSync(store.directoryPath, { recursive: true, mode: 0o700 });
      const target = path.join(directory, "target.json");
      const bytes = JSON.stringify({ version: 1, labels: { external: 91 } });
      fs.writeFileSync(target, bytes, { mode: 0o600 });
      fs.symlinkSync(target, store.filePath);
      assert.equal(store.read().ok, false);
      assert.throws(() => store.saveLabel("local", 92));
      assert.equal(fs.readFileSync(target, "utf8"), bytes);
      fs.unlinkSync(store.filePath);
      fs.linkSync(target, store.filePath);
      assert.equal(store.read().ok, false);
      assert.throws(() => store.saveLabel("local", 92));
      assert.equal(fs.readFileSync(target, "utf8"), bytes);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("retains updates from simultaneously started independent processes", async () => {
    const directory = await temporaryAgentDir();
    const children: Subprocess<"ignore", "ignore", "pipe">[] = [];
    try {
      const script = `
        // The parent supplies the checkout module path to each isolated worker.
        const { CodexAccountMetadataStore } = await import(process.argv[1]);
        const [directory, label, base] = process.argv.slice(2);
        const store = new CodexAccountMetadataStore(directory);
        const start = Promise.withResolvers();
        process.once("message", start.resolve);
        process.send("ready");
        await start.promise;
        for (let i = 0; i < 8; i++) store.saveLabel(label + i, Number(base) + i);
        process.disconnect();
      `;
      const ready: Promise<void>[] = [];
      for (const [label, base] of [["first", "1"], ["second", "101"]]) {
        const signal = Promise.withResolvers<void>();
        const child = Bun.spawn([process.execPath, "--eval", script, new URL("./codex-accounts.ts", import.meta.url).href, directory, label!, base!], {
          stdin: "ignore", stdout: "ignore", stderr: "pipe",
          ipc: message => { if (message === "ready") signal.resolve(); },
        });
        children.push(child);
        ready.push(Promise.race([
          signal.promise,
          child.exited.then(code => { throw new Error(`Account worker exited before its start signal: ${code}`); }),
        ]));
      }
      await Promise.all(ready);
      for (const child of children) child.send("go");
      for (const child of children) {
        const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
        assert.equal(code, 0, error);
      }
      const saved = metadata(new CodexAccountMetadataStore(directory));
      for (let index = 0; index < 8; index++) {
        assert.equal(saved.labels[`first${index}`], 1 + index);
        assert.equal(saved.labels[`second${index}`], 101 + index);
      }
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill();
      await Promise.all(children.map(child => child.exited));
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("Codex session preference", () => {
  it("uses durable identities after reordering and never substitutes a stale label", () => {
    const accounts = [account(20, 0), account(10, 1)];
    const saved = { version: 1 as const, labels: { work: 20, stale: 99 } };
    assert.deepEqual(resolveCodexAccountSelector(accounts, saved, "work"), { ok: true, account: accounts[0] });
    assert.deepEqual(resolveCodexAccountSelector(accounts, saved, "2"), { ok: true, account: accounts[1] });
    assert.deepEqual(resolveCodexAccountSelector(accounts, saved, "stale"), { ok: false, reason: "missing" });
  });

  it("applies only to future sessions and preserves restored affinity and other profiles", requiresPosixMetadata, async () => {
    const directory = await temporaryAgentDir();
    try {
      const store = new CodexAccountMetadataStore(directory);
      store.setPreferredCredentialId(20);
      const sessions = new Map([
        ["a", [account(10, 0), account(20, 1)]],
        ["b", [account(20, 0), account(10, 1)]],
        ["restored", [account(10, 0), account(20, 1, true)]],
        ["missing", [account(20, 0)]],
        ["other-profile", [account(10, 0), account(20, 1)]],
      ]);
      const auth = authFor(sessions);
      const controller = new CodexSessionPreferenceController(store);
      await controller.initialize(auth, "a", "new");
      store.setPreferredCredentialId(10);
      await controller.initialize(auth, "a", "new");
      await controller.initialize(auth, "b", "new");
      await controller.initialize(auth, "restored", "existing");
      assert.equal(await controller.initialize(auth, "missing", "new"), "stale-preference");
      const other = new CodexSessionPreferenceController(new CodexAccountMetadataStore(path.join(directory, "other")));
      await other.initialize(auth, "other-profile", "new");
      assert.equal(selected(sessions, "a"), 20);
      assert.equal(selected(sessions, "b"), 10);
      assert.equal(selected(sessions, "restored"), 20);
      assert.equal(selected(sessions, "missing"), undefined);
      assert.equal(selected(sessions, "other-profile"), undefined);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("overrides native bootstrap affinity once and preserves reload, resume and fork selections", requiresPosixMetadata, async () => {
    const directory = await temporaryAgentDir();
    try {
      const store = new CodexAccountMetadataStore(directory);
      store.setPreferredCredentialId(20);
      let current = "bootstrap";
      const sessions = new Map([
        ["bootstrap", [account(10, 0, true), account(20, 1)]],
        ["resume", [account(10, 0), account(20, 1, true)]],
        ["fork", [account(10, 0), account(20, 1, true)]],
        ["new", [account(10, 0), account(20, 1, true)]],
        ["history", [account(10, 0), account(20, 1, true)]],
      ]);
      const histories = new Map<string, any[]>([
        ["bootstrap", [{ type: "model_change" }, { type: "thinking_level_change" }]],
        ["resume", []], ["fork", []],
        ["new", [{ type: "thinking_level_change" }, { type: "service_tier_change" }]],
        ["history", [{ type: "credential_pin", provider: "openai-codex" }]],
      ]);
      const hooks = new Map<string, (event: any, ctx: any) => Promise<void>>();
      const context = {
        modelRegistry: { authStorage: authFor(sessions) },
        sessionManager: {
          getSessionId: () => current,
          getEntries: () => histories.get(current)!,
          getHeader: () => ({}),
        },
        ui: { notify: () => {} },
      };
      const api = {
        pi: { getAgentDir: () => directory },
        on: (event: string, handler: (event: any, ctx: any) => Promise<void>) => hooks.set(event, handler),
        registerCommand: () => {},
        appendEntry: (customType: string, data: unknown) => histories.get(current)!.push({ type: "custom", customType, data }),
      };
      registerCritxCodexAccounts(api as never);
      await hooks.get("session_start")!({ type: "session_start" }, context);
      assert.equal(selected(sessions, current), 20);
      store.setPreferredCredentialId(10);
      registerCritxCodexAccounts(api as never);
      await hooks.get("session_start")!({ type: "session_start" }, context);
      assert.equal(selected(sessions, current), 20);
      for (const reason of ["resume", "fork", "new"]) {
        current = reason;
        await hooks.get("session_switch")!({ type: "session_switch", reason }, context);
        assert.equal(selected(sessions, current), reason === "new" ? 10 : 20);
      }
      current = "history";
      await hooks.get("session_start")!({ type: "session_start" }, context);
      assert.equal(selected(sessions, current), 20);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("linearizes concurrent initialization before a later preference change", requiresPosixMetadata, async () => {
    const directory = await temporaryAgentDir();
    try {
      const store = new CodexAccountMetadataStore(directory);
      store.setPreferredCredentialId(20);
      const sessions = new Map([["race", [account(10, 0), account(20, 1)]]]);
      const auth = authFor(sessions);
      const ready = Promise.withResolvers<void>();
      auth.credentials.poll = async () => { await ready.promise; return false; };
      const controller = new CodexSessionPreferenceController(store);
      const first = controller.initialize(auth, "race", "new");
      store.setPreferredCredentialId(10);
      const second = controller.initialize(auth, "race", "new");
      ready.resolve();
      await Promise.all([first, second]);
      assert.equal(selected(sessions, "race"), 20);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

it("selects accounts through native namespaces and keeps picker changes idle-only", requiresPosixMetadata, async () => {
  const directory = await temporaryAgentDir();
  try {
    const sessions = new Map([["current", [account(10, 0, true), account(20, 1)]]]);
    const auth = authFor(sessions);
    const messages: string[] = [];
    let idle = true;
    let startStreamingInPicker = false;
    const context = {
      modelRegistry: { authStorage: auth },
      models: { current: () => ({ provider: "openai-codex", id: "gpt-6-astra" }) },
      sessionManager: { getSessionId: () => "current" },
      isIdle: () => idle,
      ui: {
        notify: (message: string) => messages.push(message),
        select: async (_title: string, options: string[]) => {
          if (startStreamingInPicker) idle = false;
          return options[1];
        },
      },
    };
    type Command = {
      handler: (args: string, context: unknown) => Promise<void>;
      getArgumentCompletions: (prefix: string) => Array<{ value: string }>;
    };
    let command: Command | undefined;
    let profile = directory;
    registerCritxCodexAccounts({
      pi: { getAgentDir: () => profile },
      on: () => {},
      registerCommand: (_name: string, registered: Command) => { command = registered; },
    } as never);
    assert.ok(command);
    await command.handler("", context);
    assert.equal(selected(sessions, "current"), 20);
    await command.handler("switch 1", context);
    assert.equal(selected(sessions, "current"), 10);
    await command.handler("save work 2", context);
    const completion = command.getArgumentCompletions("switch wo")[0];
    assert.ok(completion);
    await command.handler(completion.value, context);
    assert.equal(selected(sessions, "current"), 20);
    await command.handler("switch 1", context);
    startStreamingInPicker = true;
    await command.handler("", context);
    assert.equal(selected(sessions, "current"), 10);
    idle = true;
    await command.handler("prefer work", context);
    assert.equal(selected(sessions, "current"), 10);
    await command.handler("remove work", context);
    assert.equal(sessions.get("current")?.length, 2);
    await command.handler("switch auto", context);
    await command.handler("switch auto", context);
    assert.equal(selected(sessions, "current"), undefined);
    auth.health.model = async () => ({
      state: "depleted", accounts: [{ credentialId: 10, state: "depleted", remainingFraction: 0 }],
    });
    await command.handler("usage", context);
    assert.match(messages.at(-1)!, /\b0%/);
    auth.health.model = async () => { throw new Error("synthetic-sensitive-provider-body"); };
    await command.handler("usage", context);
    assert.ok(messages.at(-1));
    assert.doesNotMatch(messages.at(-1)!, /synthetic-sensitive/);
    profile = path.join(directory,"linked-profile");
    fs.symlinkSync(".",profile);
    const store = new CodexAccountMetadataStore(directory), before = fs.readFileSync(store.filePath);
    await command.handler("save other 2", context);
    assert.ok(messages.at(-1)?.includes(`${profile} is a link to .`));
    assert.match(messages.at(-1)!,/Use a regular directory/);
    assert.deepEqual(fs.readFileSync(store.filePath),before);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
