import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { memoryObject, nativeMemoryEnvironmentTrusted, readNativeMemoryConfiguration, type NativeMemoryConfiguration } from "./native-memory-config.ts";
import { nativeMemoryDisabled } from "./memory-policy.ts";
import { createRecord, ensureDirectory, OperatorError } from "./file-operations.ts";

export const MAX_NATIVE_FRAME = 9 * 1024 * 1024;
export const MAX_CURATED_REQUESTS = 8;
export const MAX_CURATED_BATCH_BYTES = MAX_NATIVE_FRAME;
const MAX_RECORD = 128 * 1024;
const HASH = /^[a-f0-9]{64}$/u;
export type NativeSelection = { id: string; root: string; mission: string; binary: string; registry?: string };
export type NativeMemoryHost = {
  agentDirectory: string;
  cwd: string;
  backend: string;
  activeProfile?: string;
  environment?: NodeJS.ProcessEnv;
};
export type NativeEnvelope = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };
export type CuratedBatchResult = {
  complete: boolean;
  atomic: false;
  results: NativeEnvelope[];
  failedPosition: number | null;
  error?: string;
  uncertain?: boolean;
};
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function requireActive(host: NativeMemoryHost): NativeMemoryConfiguration {
  if (nativeMemoryDisabled(process.env, host.activeProfile)) throw new OperatorError("Native memory is not admitted.");
  const config = readNativeMemoryConfiguration(host.agentDirectory, host.activeProfile, host.environment ?? process.env, host.cwd);
  if (!config) throw new OperatorError("Native memory is not admitted.");
  if (host.backend !== "off") throw new OperatorError("Native memory requires confirmed effective host backend off.");
  if ((process.platform !== "linux" && process.platform !== "darwin") || process.getuid === undefined) throw new OperatorError("Native memory requires Linux or macOS local-account custody.");
  return config;
}
function checkSignal(signal: AbortSignal): void { if (signal.aborted) throw new OperatorError("Native memory operation cancelled; reconcile any original mutation identity."); }

/** A host marker may have a 0755 immediate parent, but only below a real owned
 * 0700 ancestor. Never chmod host/project directories or change process umask. */
export function assertConfinedDirectory(directory: string, immediatePrivate = false): fs.Stats {
  if (!path.isAbsolute(directory) || path.resolve(directory) !== directory) throw new OperatorError("Exact absolute native directory required.");
  const uid = process.getuid?.();
  let current = path.parse(directory).root;
  let confined = false;
  let final = fs.lstatSync(current);
  for (const component of directory.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    final = fs.lstatSync(current);
    if (!final.isDirectory() || final.isSymbolicLink() || final.uid !== uid && final.uid !== 0 || (final.mode & 0o022) !== 0) {
      // A sticky system temp ancestor is permissible only BEFORE private custody.
      if (!((current === "/tmp" || current === "/private/tmp") && !confined && final.isDirectory() && final.uid === 0 && (final.mode & 0o1777) === 0o1777)) throw new OperatorError("Unsafe native/host directory ancestry.");
    }
    if (final.uid === uid && (final.mode & 0o7777) === 0o700) confined = true;
  }
  if (!confined || immediatePrivate && (final.uid !== uid || (final.mode & 0o7777) !== 0o700)) throw new OperatorError("Native state requires same-account private custody.");
  return final;
}
function syncDirectory(directory: string): void {
  const before = assertConfinedDirectory(directory);
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const retained = fs.fstatSync(fd);
    if (retained.dev !== before.dev || retained.ino !== before.ino) throw new OperatorError("Native directory changed.");
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}
export function prepareNativeStateDirectory(config: NativeMemoryConfiguration, kind: "contexts" | "projects"): string {
  assertConfinedDirectory(config.stateDirectory, true);
  const directory = path.join(config.stateDirectory, kind);
  if (ensureDirectory(directory,path.parse(directory).root,false)) syncDirectory(config.stateDirectory);
  assertConfinedDirectory(directory, true);
  return directory;
}
function present(file: string): boolean {
  try { fs.lstatSync(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
function readRecord(file: string): unknown {
  assertConfinedDirectory(path.dirname(file), true);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size > MAX_RECORD) throw new OperatorError("Unsafe native registration record.");
    return JSON.parse(fs.readFileSync(fd, "utf8"));
  } finally { fs.closeSync(fd); }
}
function writeRecord(file: string, value: unknown): void {
  const encoded = JSON.stringify(value);
  if (Buffer.byteLength(encoded) > MAX_RECORD) throw new OperatorError("Native registration record bound exceeded.");
  assertConfinedDirectory(path.dirname(file), true);
  createRecord(file, encoded);
  syncDirectory(path.dirname(file));
}
export function rawContextSelection(config: NativeMemoryConfiguration, id: string, file: string): NativeSelection & { file: string } {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(id) || !path.isAbsolute(file) || path.resolve(file) !== file) throw new OperatorError("Persisted actual host session identity required.");
  return { id, file, binary: config.binary, mission: `${config.missionPrefix}.context`, root: path.join(config.stateDirectory, "contexts", digest(`${id}\0${file}`)) };
}
export function nativeArguments(selection: NativeSelection): string[] {
  return ["--native", "--root", selection.root, "--mission", selection.mission, "--session", selection.id, "--backend", "redb",
    ...(selection.registry ? ["--registry", selection.registry] : ["--store", "host-session"])];
}
export function committedNativeBinding(value: Record<string, unknown>, expected: NativeSelection): Record<string, unknown> {
  if (value.format !== "critx.workflow.memory/1" || value.mission !== expected.mission || value.session !== expected.id
    || value.owner !== `local-uid-${process.getuid?.()}` || value.backend !== "redb" || !Array.isArray(value.stores)
    || !memoryObject(value.archive) || typeof value.archive.nonce !== "string" || !HASH.test(value.archive.nonce)) throw new OperatorError("Invalid native startup binding.");
  return { format: value.format, mission: value.mission, session: value.session, owner: value.owner, backend: value.backend, stores: value.stores, archive: value.archive };
}
function envelope(value: unknown): NativeEnvelope {
  if (!memoryObject(value)) throw new OperatorError("Invalid native response.");
  if (value.ok === true && memoryObject(value.value)) return { ok: true, value: value.value };
  if (value.ok === false && typeof value.error === "string") return { ok: false, error: value.error };
  throw new OperatorError("Invalid native response envelope.");
}
export async function initializeNativeMemory(selection: NativeSelection, signal: AbortSignal): Promise<Record<string, unknown>> {
  if (nativeMemoryDisabled(process.env)) throw new OperatorError("Protected/none/off cannot initialize native memory.");
  if (!nativeMemoryEnvironmentTrusted()) throw new OperatorError("Native memory directory provenance is unavailable or project-controlled.");
  checkSignal(signal);
  const child = Bun.spawn([selection.binary, "memory", "init", ...nativeArguments(selection)], { env: {}, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const cancel = () => { try { child.kill("SIGKILL"); } catch { /* Already exited. */ } };
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, 15_000);
  const reader = child.stdout.getReader(); const chunks: Uint8Array[] = []; let size = 0;
  try {
    if (signal.aborted) cancel();
    while (true) {
      const chunk = await reader.read(); if (chunk.done) break;
      size += chunk.value.length;
      if (size > MAX_NATIVE_FRAME) throw new OperatorError("Native startup frame bound exceeded.");
      chunks.push(chunk.value);
    }
    if (await child.exited !== 0) throw new OperatorError("Native initialization failed; preserve attempt and partial state, never reset.");
    checkSignal(signal);
    const result = envelope(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
    if (!result.ok) throw new OperatorError("Native initialization refused; never retry unresolved creation.");
    return committedNativeBinding(result.value, selection);
  } finally {
    cancel(); await child.exited;
    reader.releaseLock(); signal.removeEventListener("abort", cancel); clearTimeout(timer);
  }
}
function projectSelection(config: NativeMemoryConfiguration, cwd: string) {
  if (!path.isAbsolute(cwd)) throw new OperatorError("Actual host cwd must be absolute.");
  const project = fs.realpathSync(cwd);
  if (!fs.statSync(project).isDirectory()) throw new OperatorError("Actual host cwd must be a directory.");
  const key = digest(project);
  const directory = path.join(config.stateDirectory, "projects");
  const selection: NativeSelection = { binary: config.binary, root: path.join(directory, `${key}.root`),
    mission: `${config.missionPrefix}.project.${key.slice(0, 32)}`, id: `project-${key}`, registry: path.join(directory, `${key}.registry.json`) };
  const stores = [...new Set(config.topics.map(topic => topic.store))].map(store => ({ store, owner: `local-uid-${process.getuid?.()}`,
    mode: { mode: "live" }, required: true, allowed_entries: config.topics.filter(topic => topic.store === store).map(topic => topic.entry).sort(),
    read: true, write: true, disclose: false }));
  return { version: 1, project, selection, stores, registration: path.join(directory, `${key}.registration.json`), binding: path.join(directory, `${key}.binding.json`) };
}

/** Explicit operator-only creation. Ordinary startup/tool calls never initialize
 * missing project roots. Attempt + committed binding stay OUTSIDE the root. */
export async function registerNativeProject(host: NativeMemoryHost, signal: AbortSignal = new AbortController().signal): Promise<Record<string, unknown>> {
  const config = requireActive(host); checkSignal(signal);
  prepareNativeStateDirectory(config, "projects");
  const expected = projectSelection(config, host.cwd);
  if (present(expected.registration) || present(expected.binding) || present(expected.selection.root) || present(expected.selection.registry!)) throw new OperatorError("Project already registered or unresolved; no initialization/rebinding is permitted.");
  const attempt = { ...expected, nonce: randomUUID(), state: "attempt" };
  writeRecord(expected.registration, attempt);
  checkSignal(signal);
  writeRecord(expected.selection.registry!, expected.stores);
  const native = await initializeNativeMemory(expected.selection, signal);
  checkSignal(signal);
  if (!isDeepStrictEqual(native.stores, expected.stores)) throw new OperatorError("Native registry differs from operator registration.");
  writeRecord(expected.binding, { version: 1, nonce: attempt.nonce, selection: expected.selection, native });
  return { project: expected.project, selection: expected.selection, native, topics: config.topics };
}

/** Concrete startup API: no initialization, content import, lock retention or
 * replacement state. A native resident must still authenticate its binding. */
export function nativeProjectStartup(host: NativeMemoryHost): { selection: NativeSelection; native: Record<string, unknown>; project: string } {
  const config = requireActive(host);
  assertConfinedDirectory(config.stateDirectory, true);
  const expected = projectSelection(config, host.cwd);
  const attempt = readRecord(expected.registration);
  const binding = readRecord(expected.binding);
  if (!memoryObject(attempt) || !isDeepStrictEqual({ version: attempt.version, project: attempt.project, selection: attempt.selection, stores: attempt.stores, registration: attempt.registration, binding: attempt.binding }, expected)
    || attempt.state !== "attempt" || typeof attempt.nonce !== "string" || !memoryObject(binding) || binding.version !== 1 || binding.nonce !== attempt.nonce
    || !isDeepStrictEqual(binding.selection, expected.selection) || !memoryObject(binding.native) || !present(expected.selection.root)
    || !isDeepStrictEqual(readRecord(expected.selection.registry!), expected.stores)) throw new OperatorError("Project native registration missing, rebound or unresolved; no replacement initialization.");
  const native = committedNativeBinding(binding.native, expected.selection);
  if (!isDeepStrictEqual(native.stores, expected.stores)) throw new OperatorError("Project registry changed; existing roots cannot be reinterpreted.");
  return { selection: expected.selection, native, project: expected.project };
}
const CURATED_ACTIONS: Readonly<Record<string, true>> = { bindings: true, attach: true, head: true, list: true, inspect: true, search: true, add: true, revise: true, purge: true, restore: true, history: true, supply: true, reconcile: true };
export function validateCuratedRequests(requests: readonly string[]): void {
  if (!Array.isArray(requests) || requests.length === 0 || requests.length > MAX_CURATED_REQUESTS) throw new OperatorError("Curated batch requires 1..8 exact original JSON requests.");
  let bytes = 0;
  for (const request of requests) {
    if (typeof request !== "string" || request.length === 0 || /[\r\n]/u.test(request)) throw new OperatorError("Curated requests must each be a single original JSON frame.");
    bytes += Buffer.byteLength(request);
    if (bytes > MAX_CURATED_BATCH_BYTES) throw new OperatorError("Curated aggregate request bound exceeded.");
    const value: unknown = JSON.parse(request);
    if (!memoryObject(value) || !Object.hasOwn(CURATED_ACTIONS, String(value.action))) throw new OperatorError("Unsupported curated operation; raw context uses critx_context.");
    // This inspection only narrows the surface. Forward ORIGINAL bytes so native
    // duplicate-member/unknown-field refusal is preserved, not normalized away.
  }
}
class CuratedResident {
  private readonly child;
  private readonly reader;
  private buffered = Buffer.alloc(0);
  constructor(selection: NativeSelection) {
    this.child = Bun.spawn([selection.binary, "memory", "resident", ...nativeArguments(selection)], { env: {}, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    this.reader = this.child.stdout.getReader();
  }
  async close(): Promise<void> {
    try { this.child.kill("SIGKILL"); } catch { /* Already exited. */ }
    await this.child.exited;
    this.reader.releaseLock();
  }
  async exchange(request: string, signal: AbortSignal): Promise<NativeEnvelope> {
    checkSignal(signal);
    const cancel = () => { try { this.child.kill("SIGKILL"); } catch { /* Already exited. */ } };
    const timer = setTimeout(cancel, 15_000);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (signal.aborted) cancel();
      this.child.stdin.write(request + "\n"); await this.child.stdin.flush();
      while (true) {
        const newline = this.buffered.indexOf(10);
        if (newline >= 0) {
          if (newline !== this.buffered.length - 1) throw new OperatorError("Unexpected native batch response frame.");
          const value = envelope(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(this.buffered.subarray(0, newline))));
          this.buffered = Buffer.alloc(0); checkSignal(signal); return value;
        }
        const chunk = await this.reader.read();
        if (chunk.done) throw new OperatorError("Native resident exited; original request disposition may be uncertain.");
        if (this.buffered.length + chunk.value.length > MAX_NATIVE_FRAME) throw new OperatorError("Native response frame bound exceeded.");
        this.buffered = Buffer.concat([this.buffered, chunk.value]);
      }
    } finally { clearTimeout(timer); signal.removeEventListener("abort", cancel); }
  }
}

/** One per-call resident: binds before consumer bytes, preserves held bytes for
 * this batch only, releases all root locks before returning. Not atomic. */
export async function runNativeProjectBatch(host: NativeMemoryHost, requests: readonly string[], signal: AbortSignal = new AbortController().signal): Promise<CuratedBatchResult> {
  requireActive(host); checkSignal(signal); validateCuratedRequests(requests);
  const startup = nativeProjectStartup(host);
  const timeout = AbortSignal.timeout(30_000);
  const combined = AbortSignal.any([signal, timeout]);
  const resident = new CuratedResident(startup.selection);
  const results: NativeEnvelope[] = []; let position = 0; let sent = false; let responseBytes = 0;
  try {
    const opened = await resident.exchange('{"action":"bindings"}', combined);
    if (!opened.ok || !isDeepStrictEqual(committedNativeBinding(opened.value, startup.selection), startup.native)) throw new OperatorError("Resident native binding changed; no consumer request sent.");
    for (const request of requests) {
      checkSignal(combined);
      // Recheck operator admission and exact registration before every consumer.
      const current = nativeProjectStartup(host);
      if (!isDeepStrictEqual(current, startup)) throw new OperatorError("Project selection changed during batch.");
      sent = true;
      const result = await resident.exchange(request, combined);
      results.push(result); sent = false;
      responseBytes += Buffer.byteLength(JSON.stringify(result));
      if (!result.ok || result.value.disposition === "uncertain") return { complete: false, atomic: false, results, failedPosition: position, uncertain: result.ok && result.value.disposition === "uncertain" };
      position++;
      if (responseBytes > 16 * 1024 * 1024 && position < requests.length) return { complete: false, atomic: false, results, failedPosition: position, error: "native_batch_response_bound" };
    }
    return { complete: true, atomic: false, results, failedPosition: null };
  } catch {
    return { complete: false, atomic: false, results, failedPosition: position, error: "native_batch_refused_or_unavailable", uncertain: sent };
  } finally { await resident.close(); }
}
