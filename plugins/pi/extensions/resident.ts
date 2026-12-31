import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { isDeepStrictEqual, promisify } from "node:util";

export type RecordValue = Record<string, unknown>;
export type Request = (request: RecordValue) => Promise<RecordValue>;
export type Capture = { manifest: string; raw_sha256: string; messages: number; bytes: number };
export const HASH = /^[a-f0-9]{64}$/;
const FRAME = 9 * 1024 * 1024;
const BATCH = 8 * 1024 * 1024;
const TIMEOUT = 15_000;

export function object(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function reference(value: unknown): value is Capture {
  return object(value) && typeof value.manifest === "string" && HASH.test(value.manifest)
    && typeof value.raw_sha256 === "string" && HASH.test(value.raw_sha256)
    && Number.isSafeInteger(value.bytes) && Number(value.bytes) > 0 && Number(value.bytes) <= BATCH
    && Number.isSafeInteger(value.messages) && Number(value.messages) > 0 && Number(value.messages) <= 10_000;
}

// Charge the host's JSON values before allocating the encoded frame. Workflow
// enforces its own canonical batch limit independently of this transport bound.
export function encode(value: unknown, limit = FRAME): string {
  let remaining = limit;
  function check(item: unknown, depth: number) {
    if (--remaining < 0 || depth > 64) throw new Error("context_limit");
    if (typeof item === "string") remaining -= Buffer.byteLength(item);
    else if (Array.isArray(item)) {
      if (item.length > 1_048_576) throw new Error("context_limit");
      for (const element of item) check(element, depth + 1);
    } else if (object(item)) {
      for (const key in item) if (Object.hasOwn(item, key)) {
        remaining -= Buffer.byteLength(key);
        check(item[key], depth + 1);
      }
    }
    if (remaining < 0) throw new Error("context_limit");
  }
  check(value, 0);
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > limit) throw new Error("context_limit");
  return text;
}

function envelope(bytes: Buffer): RecordValue {
  const reply: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (object(reply) && reply.ok === false && object(reply.error)) throw new WorkflowRefusal("context_refused");
  if (!object(reply) || reply.ok !== true || !object(reply.value)) throw new Error("invalid_response");
  return reply.value;
}

export class WorkflowRefusal extends Error {}

// Only the process launch environment selects the executable. Session entries,
// tool parameters and resident replies never supply argv or paths.
export function binaryOnPath(name: "critx-workflow" | "critx-runners"): string | undefined {
  const windows = process.platform === "win32";
  for (let dir of (process.env.PATH ?? "").split(delimiter)) {
    if (windows && dir.startsWith('"') && dir.endsWith('"')) dir = dir.slice(1, -1);
    if (!isAbsolute(dir) || (windows && !/^(?:[a-zA-Z]:[\\/]|\\\\)/.test(dir))) continue;
    const bin = join(dir, windows ? name + ".exe" : name);
    try {
      accessSync(bin, constants.X_OK);
      if (statSync(bin).isFile()) return bin;
    } catch { /* Continue the absolute PATH search. */ }
  }
}

export function workflowBinary(): string {
  const binary = binaryOnPath("critx-workflow");
  if (binary) return binary;
  throw new Error("workflow_missing");
}

export type Selection = { binary: string; root: string; id: string; file: string };
function args(s: Selection): string[] {
  return ["--native", "--root", s.root, "--mission", "pi", "--session", s.id, "--backend", "file", "--store", "host-session"];
}

export async function initialize(s: Selection, signal: AbortSignal): Promise<RecordValue> {
  const { stdout } = await promisify(execFile)(s.binary, ["memory", "init", ...args(s)], {
    env: {}, timeout: TIMEOUT, killSignal: "SIGKILL", signal, encoding: "buffer", maxBuffer: 64 * 1024,
  });
  const result = envelope(stdout);
  if (result.format !== "critx.workflow.memory/1" || result.mission !== "pi" || result.session !== s.id
    || result.backend !== "file" || !object(result.selected) || result.selected.store !== "host-session"
    || !object(result.archive)) throw new Error("binding_mismatch");
  return result.archive;
}

type Child = ChildProcessByStdio<Writable, Readable, null>;

// One outstanding frame per process. A broken or timed-out exchange is terminal:
// replay could publish an operation twice or associate a late reply with a new request.
export class Resident {
  private child: Child;
  private pending?: { resolve: (value: Buffer) => void; reject: (error: Error) => void };
  private done: Promise<void>;
  private closing?: Promise<void>;
  private queue = Promise.resolve();
  private queued = 0;

  constructor(s: Selection) {
    const child = spawn(s.binary, ["context", "resident", ...args(s)], { env: {}, stdio: ["pipe", "pipe", "ignore"] });
    this.child = child;
    this.done = new Promise(resolve => child.once("close", () => { resolve(); void this.close(); }));
    const failed = () => { void this.close(); };
    child.on("error", failed);
    child.stdin.on("error", failed);
    child.stdout.on("error", failed);
    let bytes = 0;
    let parts: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => {
      const end = chunk.indexOf(10);
      bytes += chunk.length;
      if (!this.pending || bytes > FRAME + 1 || (end >= 0 && end !== chunk.length - 1)) return failed();
      parts.push(chunk);
      if (end < 0) return;
      this.pending.resolve(Buffer.concat(parts, bytes - 1));
      this.pending = undefined;
      bytes = 0;
      parts = [];
    });
  }

  request(op: RecordValue, signal: AbortSignal): Promise<RecordValue> {
    if (this.queued >= 8) return Promise.reject(new Error("context_busy"));
    this.queued++;
    const task = this.queue.then(async () => {
      if (signal.aborted || this.closing) throw new Error("context_closed");
      const line = encode(op);
      const stop = () => { void this.close(); };
      const timer = setTimeout(stop, TIMEOUT);
      signal.addEventListener("abort", stop, { once: true });
      try {
        const response = await new Promise<Buffer>((resolve, reject) => {
          this.pending = { resolve, reject };
          this.child.stdin.write(line + "\n");
        });
        return envelope(response);
      } catch (error) {
        if (!(error instanceof WorkflowRefusal)) await this.close();
        throw error;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      }
    }).finally(() => { this.queued--; });
    this.queue = task.then(() => {}, () => {});
    return task;
  }

  get closed(): boolean { return this.closing !== undefined; }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.pending?.reject(new Error("context_closed"));
    this.pending = undefined;
    this.child.stdin.end();
    const term = setTimeout(() => this.child.kill("SIGTERM"), 200);
    const kill = setTimeout(() => this.child.kill("SIGKILL"), 1200);
    this.closing = this.done.finally(() => { clearTimeout(term); clearTimeout(kill); });
    return this.closing;
  }
}

export async function verify(request: Request, ref?: Capture): Promise<RecordValue> {
  const { handle } = await request(ref ? { action: "verify", fold_id: ref.manifest } : { action: "verify_archive" });
  if (typeof handle !== "string" || !HASH.test(handle)) throw new Error("verification_handle");
  for (let i = 0; i < 64; i++) {
    const { evidence } = await request({ action: "verify_step", handle, units: 16 });
    if (evidence === null) continue;
    if (object(evidence) && (ref
      ? evidence.kind === "whole_source" && isDeepStrictEqual(evidence.capture, ref)
      : evidence.kind === "whole_archive")) return evidence;
    throw new Error("verification_mismatch");
  }
  await request({ action: "cancel", handle });
  throw new Error("verification_limit");
}

export async function capture(request: Request, entries: unknown[], authenticate = true): Promise<Capture> {
  if (!Array.isArray(entries) || !entries.length || entries.length > 10_000) throw new Error("branch_size");
  const { capture: ref } = await request({ action: "capture", messages: entries });
  if (!reference(ref) || ref.messages !== entries.length) throw new Error("capture_mismatch");
  if (authenticate) await verify(request, ref);
  return ref;
}
