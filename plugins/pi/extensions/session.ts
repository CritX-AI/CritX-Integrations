import { existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HASH, initialize, object, Resident, type Request, type Selection, workflowBinary } from "./resident.ts";

const MARKER = "critx-pi-binding";
const PROTECTED = new Set(["critx-critic", "critx-discovery", "critx-specialist"]);

export function reservedSession(env = process.env): boolean {
  return env.NECRO_PI_CONTEXT_MODE !== undefined
    || PROTECTED.has(env.PI_PROFILE ?? "") || PROTECTED.has(env.OMP_PROFILE ?? "");
}

export function isolated(env = process.env): boolean {
  return reservedSession(env) || env.CRITX_MEMORY_MODE?.trim().toLowerCase() === "none";
}

export function archiveDisabled(env = process.env): boolean {
  return isolated(env) || env.CRITX_MEMORY_MODE?.trim().toLowerCase() === "off"
    || env.CRITX_NATIVE_MEMORY?.trim().toLowerCase() === "off";
}

export function gptRequest(payload: unknown, model: ExtensionContext["model"], speed: string | undefined) {
  if (speed !== "fast" && speed !== "ultrafast") return;
  // A GPT alias alone cannot override an explicit provider selection.
  const provider = model?.provider;
  const eligible = provider === "openai" || provider === "openai-codex"
    || (!provider && typeof model?.id === "string" && model.id.startsWith("gpt-"));
  if (!eligible || !object(payload) || "service_tier" in payload) return;
  const prototype = Object.getPrototypeOf(payload);
  if (prototype !== Object.prototype && prototype !== null) return;
  return { ...payload, service_tier: speed === "fast" ? "priority" : "ultrafast" };
}

// A Pi session may have a filename at startup but no file until the first
// assistant message. Never create an archive for an ephemeral or unsaved turn.
export class Session {
  readonly selection: Selection;
  private lifecycle = new AbortController();
  private opening?: Promise<Resident>;
  private resident?: Resident;
  private marker: unknown;
  private pi: ExtensionAPI;

  constructor(pi: ExtensionAPI, ctx: ExtensionContext, agentDir: string) {
    this.pi = pi;
    const manager = ctx.sessionManager;
    const id = manager.getSessionId();
    const file = manager.getSessionFile();
    if (archiveDisabled() || !file || !isAbsolute(file) || !isAbsolute(agentDir)
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || manager.getHeader()?.id !== id) {
      throw new Error("session_identity");
    }
    const parent = join(agentDir, "critx-context");
    this.selection = { binary: workflowBinary(), root: join(parent, id), file, id };
    const entries = manager.getEntries();
    const saved = entries.findLast(entry => entry.type === "custom" && entry.customType === MARKER);
    if (saved?.type === "custom") {
      if (!object(saved.data) || saved.data.version !== 1 || !isDeepStrictEqual(saved.data.selection, this.selection)
        || !object(saved.data.archive) || !existsSync(file)) throw new Error("binding_mismatch");
      this.marker = saved.data.archive;
    } else if (manager.getHeader()?.parentSession || entries.some(entry => entry.type === "message" || entry.type === "compaction")
      || existsSync(this.selection.root)) {
      throw new Error("unbound_session");
    }
  }

  current(ctx: ExtensionContext): void {
    if (archiveDisabled() || this.lifecycle.signal.aborted || this.selection.id !== ctx.sessionManager.getSessionId()
      || ctx.sessionManager.getSessionFile() !== this.selection.file || !existsSync(this.selection.file)) {
      throw new Error("session_changed");
    }
  }

  private async open(ctx: ExtensionContext, signal: AbortSignal): Promise<Resident> {
    const { selection } = this;
    let archive = this.marker;
    if (!archive) {
      mkdirSync(dirname(selection.root), { recursive: true, mode: 0o700 });
      this.pi.appendEntry(MARKER, { version: 1, selection, state: "initializing" });
      archive = await initialize(selection, signal);
      signal.throwIfAborted();
      this.current(ctx);
    }
    if (!object(archive) || archive.format !== "critx.context/1" || typeof archive.nonce !== "string"
      || !HASH.test(archive.nonce) || !object(archive.scope) || !object(archive.scope.subject)
      || archive.scope.subject.kind !== "session" || archive.scope.subject.id !== selection.id) throw new Error("binding_mismatch");
    const resident = this.resident = new Resident(selection);
    try {
      const status = await resident.request({ action: "status", limit: 1 }, signal);
      this.current(ctx);
      if (!isDeepStrictEqual(archive, status.binding)) throw new Error("binding_mismatch");
      if (status.cursor) await resident.request({ action: "cancel", handle: status.cursor }, signal);
      signal.throwIfAborted();
      this.current(ctx);
      if (!this.marker) this.pi.appendEntry(MARKER, { version: 1, selection, archive });
      return resident;
    } catch (error) {
      await resident.close();
      throw error;
    }
  }

  private combined(signal?: AbortSignal): AbortSignal {
    return signal ? AbortSignal.any([this.lifecycle.signal, signal]) : this.lifecycle.signal;
  }

  private async connect(ctx: ExtensionContext, signal: AbortSignal): Promise<Resident> {
    signal.throwIfAborted();
    this.current(ctx);
    const resident = await (this.opening ??= this.open(ctx, signal));
    signal.throwIfAborted();
    this.current(ctx);
    if (resident.closed) throw new Error("context_closed");
    return resident;
  }

  ready(ctx: ExtensionContext, signal = ctx.signal): Promise<Resident> {
    return this.connect(ctx, this.combined(signal));
  }

  requests(ctx: ExtensionContext, signal = ctx.signal): Request {
    const combined = this.combined(signal);
    return async op => {
      const resident = await this.connect(ctx, combined);
      const reply = await resident.request(op, combined);
      this.current(ctx);
      combined.throwIfAborted();
      return reply;
    };
  }

  async close() {
    this.lifecycle.abort();
    await this.resident?.close();
    await this.opening?.catch(() => {});
  }
}
