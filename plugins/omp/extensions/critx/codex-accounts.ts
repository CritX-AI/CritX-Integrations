import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@oh-my-pi/pi-coding-agent";
import { withFileLockSync } from "@oh-my-pi/pi-utils";
import { display, ensureDirectory, requireWritableDirectory, replaceFile, SettingsPathError } from "./file-operations.ts";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import type { Stats } from "node:fs";
import path from "node:path";

const CODEX_PROVIDER = "openai-codex";
const METADATA_VERSION = 1 as const;
const METADATA_DIRECTORY = "critx";
const METADATA_FILENAME = "codex-accounts.json";
const MAX_METADATA_BYTES = 16 * 1024;
const MAX_LABELS = 128;
const MAX_LABEL_LENGTH = 48;
const MAX_DISPLAY_LENGTH = 96;
const USAGE_TIMEOUT_MS = 10_000;
const FILE_LOCK_RETRIES = 100;
const FILE_LOCK_RETRY_DELAY_MS = 50;

const HELP_TEXT = [
  "Codex accounts use native OMP authentication; this extension stores labels and future-session preference only.",
  "/codex                 Pick an account for this session",
  "/codex list            List native accounts and labels",
  "/codex current         Show this session's selected account",
  "/codex status          Show selected/preferred account state",
  "/codex save <label> [account-number|label]",
  "/codex switch <account-number|label|auto>  (this session)",
  "/codex prefer <account-number|label|auto>  (future sessions)",
  "/codex usage [refresh] Show native Codex quota health",
  "/codex rename <old> <new>",
  "/codex remove <label>",
].join("\n");

const ERROR_MESSAGES = {
  unavailable: "Codex account controls are unavailable. Check the OMP version and native OAuth setup.",
  metadata: "Codex account metadata could not be read safely. Check the profile's codex-accounts.json and permissions.",
  metadataWrite: "Codex account metadata update not confirmed. Inspect codex-accounts.json before making further changes.",
  noAccounts: "No selectable native Codex OAuth accounts. Use /setup providers to sign in and check API-key overrides.",
  noSelection: "No Codex account is actively selected for this session.",
  invalidLabel: "Invalid account label. Use /codex help for label rules.",
  labelConflict: "That account label already names a different account.",
  labelMissing: "That account label does not exist.",
  accountMissing: "That Codex account is unavailable or stale. Check /codex list.",
  selectionRequired: "Select an account number or saved label.",
  streaming: "Wait for streaming to finish before switching Codex accounts.",
  pinFailed: "Codex account selection not confirmed. Check /codex list before continuing.",
  releaseFailed: "Automatic Codex account selection not confirmed. Check /codex list before continuing.",
  usage: "Codex usage is temporarily unavailable. Check native sign-in and quota access.",
  invalidArguments: "Invalid Codex command arguments. Use /codex help.",
} as const;

export type CodexAccountMetadata = {
  version: typeof METADATA_VERSION;
  labels: Record<string, number>;
  preferredCredentialId?: number;
};

type Metadata = CodexAccountMetadata;

export type CodexMetadataReadResult =
  | { ok: true; metadata: CodexAccountMetadata; existed: boolean }
  | { ok: false; reason: "invalid" | "unavailable" };

type MetadataReadResult = CodexMetadataReadResult;

export type CodexNativeAccountSummary = {
  position: number;
  credentialId: number;
  accountId?: string;
  email?: string;
  orgName?: string;
  active: boolean;
};

type NativeAccountSummary = CodexNativeAccountSummary;

type NativeUsageAccount = {
  credentialId: number;
  state: "healthy" | "reserve" | "depleted" | "unknown";
  remainingFraction?: number;
  resetsAt?: number;
  selected?: true;
};

type NativeUsageHealth = {
  state: "healthy" | "reserve" | "depleted" | "unknown";
  accounts: NativeUsageAccount[];
};

export type CodexNativeAuthStorage = {
  oauth: {
    accounts: (provider: string, sessionId?: string) => readonly unknown[];
  };
  sessions: {
    pin: (provider: string, sessionId: string, credentialId: number) => boolean;
    release: (provider: string, sessionId: string) => boolean;
  };
  health: {
    model: (
      provider: string,
      options: {
        modelId?: string;
        sessionId?: string;
        reserveFraction: number;
        signal?: AbortSignal;
      },
    ) => Promise<unknown>;
  };
  credentials: {
    poll: () => Promise<boolean> | boolean;
  };
  usage: {
    invalidate: (provider?: string, signal?: AbortSignal) => Promise<void>;
  };
};

type NativeAuthStorage = CodexNativeAuthStorage;

type SelectorResult =
  | { ok: true; account: NativeAccountSummary }
  | { ok: false; reason: "missing" | "invalid" };

type SessionPreferenceResult =
  | "already-initialized"
  | "no-selection"
  | "existing-session"
  | "applied"
  | "stale-preference"
  | "metadata-error"
  | "native-error";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isCredentialId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

class CodexMetadataError extends Error {
  constructor(
    readonly code: "invalid" | "unavailable" | "conflict" | "missing",
    message: string,
  ) {
    super(message);
  }
}

function metadataError(reason: "invalid" | "unavailable"): CodexMetadataError {
  return new CodexMetadataError(reason, reason === "invalid" ? ERROR_MESSAGES.metadata : ERROR_MESSAGES.metadataWrite);
}

function metadataConflict(): CodexMetadataError {
  return new CodexMetadataError("conflict", ERROR_MESSAGES.labelConflict);
}

function metadataMissing(): CodexMetadataError {
  return new CodexMetadataError("missing", ERROR_MESSAGES.labelMissing);
}

/** Labels are identifiers, not paths or free-form display text. */
export function isCodexAccountLabel(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= MAX_LABEL_LENGTH
    && value.toLowerCase() !== "auto"
    && /^[A-Za-z][A-Za-z0-9._-]*$/u.test(value);
}

function emptyMetadata(): Metadata {
  return { version: METADATA_VERSION, labels: Object.create(null) as Record<string, number> };
}

function cloneMetadata(metadata: Metadata): Metadata {
  const labels = Object.create(null) as Record<string, number>;
  for (const label of Object.keys(metadata.labels).sort()) labels[label] = metadata.labels[label]!;
  return metadata.preferredCredentialId === undefined
    ? { version: METADATA_VERSION, labels }
    : { version: METADATA_VERSION, labels, preferredCredentialId: metadata.preferredCredentialId };
}

function validateMetadata(value: unknown): Metadata | undefined {
  if (!isPlainObject(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.some(key => key !== "version" && key !== "labels" && key !== "preferredCredentialId")) return undefined;
  if (value.version !== METADATA_VERSION || !isPlainObject(value.labels)) return undefined;
  const labelKeys = Object.keys(value.labels);
  if (labelKeys.length > MAX_LABELS) return undefined;
  const labels = Object.create(null) as Record<string, number>;
  for (const label of labelKeys) {
    const credentialId = value.labels[label];
    if (!isCodexAccountLabel(label) || !isCredentialId(credentialId)) return undefined;
    labels[label] = credentialId;
  }
  if (value.preferredCredentialId !== undefined && !isCredentialId(value.preferredCredentialId)) return undefined;
  return value.preferredCredentialId === undefined
    ? { version: METADATA_VERSION, labels }
    : { version: METADATA_VERSION, labels, preferredCredentialId: value.preferredCredentialId };
}


function sanitizeDisplay(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const sanitized = value.slice(0, MAX_DISPLAY_LENGTH)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_DISPLAY_LENGTH);
  return sanitized || fallback;
}

function normalizeNativeAccount(value: unknown): NativeAccountSummary | undefined {
  if (!isPlainObject(value)) return undefined;
  if (typeof value.position !== "number" || !Number.isInteger(value.position) || value.position < 0) return undefined;
  if (!isCredentialId(value.credentialId) || typeof value.active !== "boolean") return undefined;
  const account: NativeAccountSummary = {
    position: value.position,
    credentialId: value.credentialId,
    active: value.active,
  };
  if (typeof value.accountId === "string") account.accountId = value.accountId;
  if (typeof value.email === "string") account.email = value.email;
  if (typeof value.orgName === "string") account.orgName = value.orgName;
  return account;
}

function normalizeNativeAccounts(value: unknown): NativeAccountSummary[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_LABELS) return undefined;
  const accounts: NativeAccountSummary[] = [];
  for (const item of value) {
    const account = normalizeNativeAccount(item);
    if (!account) return undefined;
    accounts.push(account);
  }
  return accounts;
}

function normalizeNativeUsage(value: unknown): NativeUsageHealth | undefined {
  if (!isPlainObject(value)) return undefined;
  const state = value.state;
  if (state !== "healthy" && state !== "reserve" && state !== "depleted" && state !== "unknown") return undefined;
  if (!Array.isArray(value.accounts) || value.accounts.length > MAX_LABELS) return undefined;
  const accounts: NativeUsageAccount[] = [];
  for (const item of value.accounts) {
    if (!isPlainObject(item) || !isCredentialId(item.credentialId)) return undefined;
    const itemState = item.state;
    if (itemState !== "healthy" && itemState !== "reserve" && itemState !== "depleted" && itemState !== "unknown") return undefined;
    const account: NativeUsageAccount = {
      credentialId: item.credentialId,
      state: itemState,
    };
    if (item.remainingFraction !== undefined) {
      if (typeof item.remainingFraction !== "number" || !Number.isFinite(item.remainingFraction)) return undefined;
      account.remainingFraction = Math.max(0, Math.min(1, item.remainingFraction));
    }
    if (item.resetsAt !== undefined) {
      if (typeof item.resetsAt !== "number" || !Number.isFinite(item.resetsAt) || item.resetsAt < 0) return undefined;
      account.resetsAt = item.resetsAt;
    }
    if (item.selected === true) account.selected = true;
    accounts.push(account);
  }
  return { state, accounts };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function lstatOptional(filePath: string): Stats | undefined {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

function safeReadMetadata(filePath: string, directoryPath: string): MetadataReadResult {
  let fd: number | undefined;
  try {
    const directoryStat = lstatOptional(directoryPath);
    if (directoryStat && (!directoryStat.isDirectory() || directoryStat.isSymbolicLink())) {
      return { ok: false, reason: "invalid" };
    }
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const fileStat = fstatSync(fd);
    if (!fileStat.isFile() || fileStat.nlink !== 1 || fileStat.size > MAX_METADATA_BYTES
      || (fileStat.mode & 0o077) !== 0
      || (typeof process.getuid === "function" && fileStat.uid !== process.getuid())) {
      return { ok: false, reason: "invalid" };
    }
    const bytes = Buffer.allocUnsafe(fileStat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length !== fileStat.size) return { ok: false, reason: "invalid" };
    const metadata = validateMetadata(parseJson(bytes.subarray(0, length).toString("utf8")));
    return metadata ? { ok: true, metadata, existed: true } : { ok: false, reason: "invalid" };
  } catch (error) {
    if (isMissingPathError(error)) return { ok: true, metadata: emptyMetadata(), existed: false };
    return { ok: false, reason: "unavailable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Profile-local, credential-free metadata store. Every mutation re-reads while
 * holding the native cooperative lock, so independent processes do not lose updates.
 */
export class CodexAccountMetadataStore {
  readonly directoryPath: string;
  readonly filePath: string;

  constructor(agentDir: string) {
    this.directoryPath = path.join(path.resolve(agentDir), METADATA_DIRECTORY);
    this.filePath = path.join(this.directoryPath, METADATA_FILENAME);
  }

  read(): MetadataReadResult {
    return safeReadMetadata(this.filePath, this.directoryPath);
  }

  private withMutation<T>(mutator: (metadata: Metadata) => { metadata: Metadata; result: T }): T {
    try {
      const profile = path.dirname(this.directoryPath);
      requireWritableDirectory(this.directoryPath, profile);
      ensureDirectory(this.directoryPath, profile);
      if ((lstatSync(this.directoryPath).mode & 0o077) !== 0) throw metadataError("unavailable");
      return withFileLockSync(
        this.filePath,
        () => {
          const loaded = safeReadMetadata(this.filePath, this.directoryPath);
          if (!loaded.ok) throw metadataError(loaded.reason);
          const changed = mutator(cloneMetadata(loaded.metadata));
          const checked = validateMetadata(changed.metadata);
          if (!checked) throw metadataError("invalid");
          const serialized = `${JSON.stringify(cloneMetadata(checked))}\n`;
          if (Buffer.byteLength(serialized) > MAX_METADATA_BYTES) throw metadataError("invalid");
          replaceFile(this.filePath, serialized, 0o600, loaded.existed, () => {
            const current = safeReadMetadata(this.filePath, this.directoryPath);
            if (current.ok && current.existed !== loaded.existed) throw new SettingsPathError(`Settings changed: ${this.filePath}; rerun after the other writer finishes.`);
            if (!current.ok || JSON.stringify(current.metadata) !== JSON.stringify(loaded.metadata)) throw metadataError("unavailable");
          }, profile);
          return changed.result;
        },
        { retries: FILE_LOCK_RETRIES, retryDelayMs: FILE_LOCK_RETRY_DELAY_MS },
      );
    } catch (error) {
      if (error instanceof CodexMetadataError || error instanceof SettingsPathError) throw error;
      throw metadataError("unavailable");
    }
  }

  saveLabel(label: string, credentialId: number): "created" | "unchanged" {
    if (!isCodexAccountLabel(label) || !isCredentialId(credentialId)) throw metadataError("invalid");
    return this.withMutation(metadata => {
      const existing = metadata.labels[label];
      if (existing !== undefined && existing !== credentialId) throw metadataConflict();
      metadata.labels[label] = credentialId;
      return { metadata, result: existing === credentialId ? "unchanged" : "created" };
    });
  }

  renameLabel(oldLabel: string, newLabel: string): void {
    if (!isCodexAccountLabel(oldLabel) || !isCodexAccountLabel(newLabel) || oldLabel === newLabel) {
      throw metadataError("invalid");
    }
    this.withMutation(metadata => {
      const credentialId = metadata.labels[oldLabel];
      if (credentialId === undefined) throw metadataMissing();
      if (metadata.labels[newLabel] !== undefined) throw metadataConflict();
      delete metadata.labels[oldLabel];
      metadata.labels[newLabel] = credentialId;
      return { metadata, result: undefined };
    });
  }

  removeLabel(label: string): boolean {
    if (!isCodexAccountLabel(label)) throw metadataError("invalid");
    return this.withMutation(metadata => {
      if (metadata.labels[label] === undefined) return { metadata, result: false };
      delete metadata.labels[label];
      return { metadata, result: true };
    });
  }

  setPreferredCredentialId(credentialId: number | undefined): void {
    if (credentialId !== undefined && !isCredentialId(credentialId)) throw metadataError("invalid");
    this.withMutation(metadata => {
      if (credentialId === undefined) delete metadata.preferredCredentialId;
      else metadata.preferredCredentialId = credentialId;
      return { metadata, result: undefined };
    });
  }
}

function fixedMetadataError(error: unknown): string {
  if (error instanceof SettingsPathError) return display(error.message);
  if (error instanceof CodexMetadataError) {
    if (error.code === "conflict") return ERROR_MESSAGES.labelConflict;
    if (error.code === "missing") return ERROR_MESSAGES.labelMissing;
    if (error.code === "invalid") return ERROR_MESSAGES.metadata;
  }
  return ERROR_MESSAGES.metadataWrite;
}

function getSessionId(ctx: ExtensionContext): string | undefined {
  try {
    const sessionId = ctx.sessionManager.getSessionId();
    return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : undefined;
  } catch {
    return undefined;
  }
}



async function listAccounts(auth: NativeAuthStorage, sessionId: string): Promise<NativeAccountSummary[]> {
  await auth.credentials.poll();
  const accounts = normalizeNativeAccounts(auth.oauth.accounts(CODEX_PROVIDER, sessionId));
  if (!accounts) throw new Error(ERROR_MESSAGES.unavailable);
  return accounts;
}

function accountLabels(metadata: Metadata, credentialId: number): string[] {
  return Object.keys(metadata.labels).filter(label => metadata.labels[label] === credentialId).sort();
}

function accountIdentity(account: NativeAccountSummary): string {
  return [account.email, account.orgName, account.accountId]
    .map(value => sanitizeDisplay(value, ""))
    .filter(Boolean)
    .join(" · ") || "account";
}

function accountDescription(
  account: NativeAccountSummary,
  metadata: Metadata,
  number: number,
): string {
  const labels = accountLabels(metadata, account.credentialId);
  const identity = accountIdentity(account);
  return `${number}. ${labels.length > 0 ? labels.join(", ") : "unlabeled"} · ${identity}${account.active ? " · selected" : ""}`;
}
function getAuthStorage(ctx: ExtensionContext): NativeAuthStorage | undefined {
  const modelRegistry = ctx.modelRegistry as unknown;
  if (modelRegistry === null || typeof modelRegistry !== "object") return undefined;
  const authStorage = (modelRegistry as { authStorage?: unknown }).authStorage;
  if (authStorage === null || typeof authStorage !== "object") return undefined;
  const native = authStorage as Partial<NativeAuthStorage>;
  if (
    typeof native.oauth?.accounts !== "function"
    || typeof native.sessions?.pin !== "function"
    || typeof native.sessions?.release !== "function"
    || typeof native.health?.model !== "function"
    || typeof native.credentials?.poll !== "function"
    || typeof native.usage?.invalidate !== "function"
  ) return undefined;
  return native as NativeAuthStorage;
}
/** Resolve a numeric position or saved label without falling back to the first account. */
export function resolveCodexAccountSelector(
  accounts: readonly NativeAccountSummary[],
  metadata: Metadata,
  selector: string,
): SelectorResult {
  if (/^[1-9][0-9]*$/u.test(selector)) {
    const index = Number(selector) - 1;
    const account = Number.isSafeInteger(index) && index >= 0
      ? accounts.find(candidate => candidate.position === index)
      : undefined;
    return account ? { ok: true, account } : { ok: false, reason: "missing" };
  }
  if (!isCodexAccountLabel(selector)) return { ok: false, reason: "invalid" };
  const credentialId = metadata.labels[selector];
  if (credentialId === undefined) return { ok: false, reason: "missing" };
  const account = accounts.find(candidate => candidate.credentialId === credentialId);
  return account ? { ok: true, account } : { ok: false, reason: "missing" };
}

/**
 * Applies one profile preference at most once when a fresh session starts.
 * Established sessions and later preference edits cannot repin that session.
 */
export class CodexSessionPreferenceController {
  private readonly initializedSessionIds = new Set<string>();

  constructor(private readonly store: CodexAccountMetadataStore) {}

  async initialize(auth: NativeAuthStorage, sessionId: string, origin: "new" | "existing"): Promise<SessionPreferenceResult> {
    if (!sessionId) return "native-error";
    if (this.initializedSessionIds.has(sessionId)) return "already-initialized";
    this.initializedSessionIds.add(sessionId);
    if (origin === "existing") return "existing-session";
    try {
      const loaded = this.store.read();
      if (!loaded.ok) return "metadata-error";
      const preferredId = loaded.metadata.preferredCredentialId;
      if (preferredId === undefined) return "no-selection";
      const accounts = await listAccounts(auth, sessionId);
      const preferred = accounts.find(account => account.credentialId === preferredId);
      if (!preferred) return "stale-preference";
      return auth.sessions.pin(CODEX_PROVIDER, sessionId, preferred.credentialId)
        ? "applied"
        : "native-error";
    } catch {
      return "native-error";
    }
  }
}

function formatReset(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return "reset unknown";
  try {
    return `reset ${new Date(value).toISOString()}`;
  } catch {
    return "reset unknown";
  }
}

function formatRemaining(value: number | undefined): string {
  return value === undefined ? "remaining unknown" : `${Math.round(value * 100)}% remaining`;
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info"): void {
  ctx.ui.notify(message, type);
}

function readMetadataOrNotify(ctx: ExtensionContext, store: CodexAccountMetadataStore): Metadata | undefined {
  const loaded = store.read();
  if (!loaded.ok) notify(ctx, ERROR_MESSAGES.metadata, "warning");
  return loaded.ok ? loaded.metadata : undefined;
}

async function accountLines(
  ctx: ExtensionContext,
  store: CodexAccountMetadataStore,
  accounts: readonly NativeAccountSummary[],
): Promise<string[]> {
  const metadata = readMetadataOrNotify(ctx, store);
  if (!metadata) return ["Labels unavailable because the profile metadata is invalid or inaccessible."];
  return accounts.map(account => accountDescription(account, metadata, account.position + 1));
}

function currentAccountLine(
  account: NativeAccountSummary | undefined,
  metadata: Metadata,
): string {
  if (!account) return "No Codex account is selected for this session.";
  const labels = accountLabels(metadata, account.credentialId);
  const identity = accountIdentity(account);
  return `Selected: ${labels.length > 0 ? labels.join(", ") : "unlabeled"} · ${identity}`;
}

function staleMetadataLines(metadata: Metadata, accounts: readonly NativeAccountSummary[]): string[] {
  const ids = new Set(accounts.map(account => account.credentialId));
  const staleLabels = Object.keys(metadata.labels).filter(label => !ids.has(metadata.labels[label]!)).sort();
  const lines: string[] = [];
  if (staleLabels.length > 0) lines.push(`Stale labels: ${staleLabels.join(", ")}`);
  const preferred = accounts.find(account => account.credentialId === metadata.preferredCredentialId);
  if (metadata.preferredCredentialId !== undefined && !preferred) {
    lines.push("Preferred future-session account: stale (not currently enrolled)");
  } else if (preferred) {
    lines.push(`Preferred future-session account: ${accountDescription(preferred, metadata, preferred.position + 1)}`);
  } else {
    lines.push("Preferred future-session account: automatic");
  }
  return lines;
}

function commandTokens(args: string): string[] {
  const trimmed = args.trim();
  return trimmed ? trimmed.split(/\s+/u) : [];
}

function accountCompletions(
  prefix: string,
  metadata: Metadata | undefined,
): Array<{ value: string; label: string }> {
  if (!metadata) return [];
  return Object.keys(metadata.labels)
    .sort()
    .filter(label => label.startsWith(prefix))
    .map(label => ({ value: label, label: `label: ${label}` }));
}

async function usageWithTimeout(
  auth: NativeAuthStorage,
  modelId: string | undefined,
  sessionId: string,
  refresh: boolean,
): Promise<NativeUsageHealth> {
  const controller = new AbortController();
  const operation = (async (): Promise<NativeUsageHealth> => {
    if (refresh) {
      await auth.usage.invalidate(CODEX_PROVIDER, controller.signal);
    }
    const health = normalizeNativeUsage(await auth.health.model(CODEX_PROVIDER, {
      modelId,
      sessionId,
      reserveFraction: 0.1,
      signal: controller.signal,
    }));
    if (!health) throw new Error(ERROR_MESSAGES.usage);
    return health;
  })();
  const timeout = Promise.withResolvers<NativeUsageHealth>();
  const timer = setTimeout(() => {
    controller.abort();
    timeout.reject(new Error(ERROR_MESSAGES.usage));
  }, USAGE_TIMEOUT_MS);
  try {
    return await Promise.race([operation, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function handlePicker(
  ctx: ExtensionCommandContext,
  store: CodexAccountMetadataStore,
  auth: NativeAuthStorage,
  sessionId: string,
): Promise<void> {
  let accounts: NativeAccountSummary[];
  try {
    if (!ctx.isIdle()) {
      notify(ctx, ERROR_MESSAGES.streaming, "warning");
      return;
    }
    accounts = await listAccounts(auth, sessionId);
  } catch {
    notify(ctx, ERROR_MESSAGES.unavailable, "warning");
    return;
  }
  if (accounts.length === 0) {
    notify(ctx, ERROR_MESSAGES.noAccounts, "warning");
    return;
  }
  const metadata = readMetadataOrNotify(ctx, store);
  if (!metadata) return;
  const options = accounts.map(account => accountDescription(account, metadata, account.position + 1));
  let selected: string | undefined;
  try {
    selected = await ctx.ui.select("OpenAI Codex account", options);
  } catch {
    notify(ctx, ERROR_MESSAGES.unavailable, "warning");
    return;
  }
  if (!selected) return;
  const match = /^([1-9][0-9]*)\./u.exec(selected);
  const index = match ? Number(match[1]) - 1 : -1;
  const account = Number.isSafeInteger(index) && index >= 0
    ? accounts.find(candidate => candidate.position === index)
    : undefined;
  try {
    if (!ctx.isIdle()) {
      notify(ctx, ERROR_MESSAGES.streaming, "warning");
      return;
    }
    if (!account || !auth.sessions.pin(CODEX_PROVIDER, sessionId, account.credentialId)) {
      notify(ctx, ERROR_MESSAGES.pinFailed, "warning");
      return;
    }
  } catch {
    notify(ctx, ERROR_MESSAGES.pinFailed, "warning");
    return;
  }
  notify(ctx, "Codex account selected for this session.");
}

async function handleCodexCommand(args: string, ctx: ExtensionCommandContext, pi: ExtensionAPI): Promise<void> {
  const tokens = commandTokens(args);
  const command = tokens[0]?.toLowerCase() ?? "pick";
  const store = new CodexAccountMetadataStore(pi.pi.getAgentDir());

  if (command === "help") {
    notify(ctx, HELP_TEXT);
    return;
  }

  const sessionId = getSessionId(ctx);
  const auth = getAuthStorage(ctx);
  if (!sessionId || !auth) {
    notify(ctx, ERROR_MESSAGES.unavailable, "warning");
    return;
  }

  if (command === "pick") {
    await handlePicker(ctx, store, auth, sessionId);
    return;
  }

  let accounts: NativeAccountSummary[];
  try {
    accounts = await listAccounts(auth, sessionId);
  } catch {
    notify(ctx, ERROR_MESSAGES.unavailable, "warning");
    return;
  }

  if (command === "list" || command === "status" || command === "current") {
    const metadata = readMetadataOrNotify(ctx, store);
    if (!metadata) return;
    if (command === "list") {
      const lines = accounts.length > 0 ? await accountLines(ctx, store, accounts) : ["No native Codex accounts are enrolled."];
      notify(ctx, ["Codex accounts (current session):", ...lines, ...staleMetadataLines(metadata, accounts)].join("\n"));
      return;
    }
    if (command === "current") {
      notify(ctx, currentAccountLine(accounts.find(account => account.active), metadata));
      return;
    }
    const selected = accounts.find(account => account.active);
    notify(ctx, [
      `Native Codex accounts: ${accounts.length}`,
      currentAccountLine(selected, metadata),
      ...staleMetadataLines(metadata, accounts),
      "Quota failover may route around a preferred account; preference is not a hard lock.",
    ].join("\n"));
    return;
  }

  if (command === "save") {
    if (tokens.length < 2 || tokens.length > 3 || !isCodexAccountLabel(tokens[1])) {
      notify(ctx, tokens[1] ? ERROR_MESSAGES.invalidLabel : ERROR_MESSAGES.invalidArguments, "warning");
      return;
    }
    const metadata = readMetadataOrNotify(ctx, store);
    if (!metadata) return;
    const target = tokens[2]
      ? resolveCodexAccountSelector(accounts, metadata, tokens[2])
      : (() => {
          const active = accounts.filter(account => account.active);
          return active.length === 1
            ? { ok: true as const, account: active[0]! }
            : { ok: false as const, reason: "missing" as const };
        })();
    if (!target.ok) {
      notify(ctx, tokens[2] ? ERROR_MESSAGES.accountMissing : ERROR_MESSAGES.noSelection, "warning");
      return;
    }
    try {
      store.saveLabel(tokens[1], target.account.credentialId);
    } catch (error) {
      notify(ctx, fixedMetadataError(error), "warning");
      return;
    }
    notify(ctx, "Codex account label saved.");
    return;
  }

  if (command === "switch") {
    if (tokens.length !== 2) {
      notify(ctx, ERROR_MESSAGES.invalidArguments, "warning");
      return;
    }
    let idle = false;
    try {
      idle = ctx.isIdle();
    } catch {
      notify(ctx, ERROR_MESSAGES.unavailable, "warning");
      return;
    }
    if (!idle) {
      notify(ctx, ERROR_MESSAGES.streaming, "warning");
      return;
    }
    if (tokens[1]!.toLowerCase() === "auto") {
      try {
        auth.sessions.release(CODEX_PROVIDER, sessionId);
      } catch {
        notify(ctx, ERROR_MESSAGES.releaseFailed, "warning");
        return;
      }
      notify(ctx, "Codex account selection is automatic for this session.");
      return;
    }
    const metadata = readMetadataOrNotify(ctx, store);
    if (!metadata) return;
    const target = resolveCodexAccountSelector(accounts, metadata, tokens[1]!);
    if (!target.ok) {
      notify(ctx, ERROR_MESSAGES.accountMissing, "warning");
      return;
    }
    try {
      if (!auth.sessions.pin(CODEX_PROVIDER, sessionId, target.account.credentialId)) {
        notify(ctx, ERROR_MESSAGES.pinFailed, "warning");
        return;
      }
    } catch {
      notify(ctx, ERROR_MESSAGES.pinFailed, "warning");
      return;
    }
    notify(ctx, "Codex account selected for this session.");
    return;
  }

  if (command === "prefer") {
    if (tokens.length !== 2) {
      notify(ctx, ERROR_MESSAGES.invalidArguments, "warning");
      return;
    }
    if (tokens[1]!.toLowerCase() === "auto") {
      try {
        store.setPreferredCredentialId(undefined);
      } catch (error) {
        notify(ctx, fixedMetadataError(error), "warning");
        return;
      }
      notify(ctx, "Future-session Codex preference cleared; this session is unchanged.");
      return;
    }
    const metadata = readMetadataOrNotify(ctx, store);
    if (!metadata) return;
    const target = resolveCodexAccountSelector(accounts, metadata, tokens[1]!);
    if (!target.ok) {
      notify(ctx, ERROR_MESSAGES.accountMissing, "warning");
      return;
    }
    try {
      store.setPreferredCredentialId(target.account.credentialId);
    } catch (error) {
      notify(ctx, fixedMetadataError(error), "warning");
      return;
    }
    notify(ctx, "Codex preference saved for future sessions; this session is unchanged.");
    return;
  }

  if (command === "usage") {
    if (tokens.length > 2 || (tokens[1] !== undefined && tokens[1].toLowerCase() !== "refresh")) {
      notify(ctx, ERROR_MESSAGES.invalidArguments, "warning");
      return;
    }
    try {
      const currentModel = ctx.models.current();
      const modelId = currentModel?.provider === CODEX_PROVIDER ? currentModel.id : undefined;
      const health = await usageWithTimeout(auth, modelId, sessionId, tokens[1]?.toLowerCase() === "refresh");
      const metadata = readMetadataOrNotify(ctx, store);
      if (!metadata) return;
      const lines = health.accounts.map(account => {
        const labels = accountLabels(metadata, account.credentialId);
        const label = labels.length > 0 ? labels.join(", ") : "unlabeled";
        return `${label}: ${account.state} · ${formatRemaining(account.remainingFraction)} · ${formatReset(account.resetsAt)}${account.selected ? " · selected" : ""}`;
      });
      notify(ctx, [`Codex quota state: ${health.state}`, ...(lines.length > 0 ? lines : ["No native Codex quota accounts reported."])].join("\n"));
    } catch {
      notify(ctx, ERROR_MESSAGES.usage, "warning");
    }
    return;
  }

  if (command === "rename") {
    if (tokens.length !== 3 || !isCodexAccountLabel(tokens[1]) || !isCodexAccountLabel(tokens[2])) {
      notify(ctx, ERROR_MESSAGES.invalidLabel, "warning");
      return;
    }
    try {
      store.renameLabel(tokens[1], tokens[2]);
    } catch (error) {
      notify(ctx, fixedMetadataError(error), "warning");
      return;
    }
    notify(ctx, "Codex account label renamed.");
    return;
  }

  if (command === "remove") {
    if (tokens.length !== 2 || !isCodexAccountLabel(tokens[1])) {
      notify(ctx, ERROR_MESSAGES.invalidLabel, "warning");
      return;
    }
    try {
      const removed = store.removeLabel(tokens[1]);
      notify(ctx, removed ? "Codex account label removed." : ERROR_MESSAGES.labelMissing, removed ? "info" : "warning");
    } catch (error) {
      notify(ctx, fixedMetadataError(error), "warning");
    }
    return;
  }

  notify(ctx, ERROR_MESSAGES.invalidArguments, "warning");
}

function completionsFor(prefix: string, store: CodexAccountMetadataStore): Array<{ value: string; label: string }> {
  const trailingSpace = /\s$/u.test(prefix);
  const tokens = commandTokens(prefix);
  if (tokens.length === 0 || (tokens.length === 1 && !trailingSpace)) {
    const current = tokens[0]?.toLowerCase() ?? "";
    return ["list", "current", "status", "save", "switch", "prefer", "usage", "rename", "remove", "help"]
      .filter(command => command.startsWith(current))
      .map(command => ({ value: command, label: command }));
  }
  const command = tokens[0]!.toLowerCase();
  const argument = tokens.length - (trailingSpace ? 0 : 1);
  const partial = trailingSpace ? "" : tokens[tokens.length - 1]!;
  const leading = `${tokens.slice(0, argument).join(" ")} `;
  if ((["switch", "prefer", "remove", "rename"].includes(command) && argument === 1)
    || (command === "save" && argument === 2)) {
    const loaded = store.read();
    const values = accountCompletions(partial, loaded.ok ? loaded.metadata : undefined);
    if (command === "switch" || command === "prefer") values.push({ value: "auto", label: "auto" });
    return values.filter(value => value.value.startsWith(partial))
      .map(value => ({ ...value, value: `${leading}${value.value}` }));
  }
  if (command === "usage" && argument === 1) {
    return ["refresh"].filter(value => value.startsWith(partial))
      .map(value => ({ value: `${leading}${value}`, label: value }));
  }
  return [];
}

const CODEX_SESSION_INITIALIZED = "critx-codex-session-initialized";

/** Registers only the standalone native Codex account controller. */
export function registerCritxCodexAccounts(pi: ExtensionAPI): void {
  const sessionPreferenceController = new CodexSessionPreferenceController(
    new CodexAccountMetadataStore(pi.pi.getAgentDir()),
  );

  const initializeSessionPreference = async (
    ctx: ExtensionContext,
    reason: "start" | "new" | "resume" | "fork",
  ): Promise<void> => {
    const auth = getAuthStorage(ctx);
    const sessionId = getSessionId(ctx);
    if (!auth || !sessionId) return;
    let existing = reason === "resume" || reason === "fork" || Boolean(ctx.sessionManager.getHeader()?.parentSession);
    let marked = false;
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "custom") {
        if (entry.customType === CODEX_SESSION_INITIALIZED) {
          marked = true;
          existing = true;
          break;
        }
      } else if (entry.type !== "model_change" && entry.type !== "thinking_level_change" && entry.type !== "service_tier_change") {
        existing = true;
      }
    }
    // Native startup can select an account before this hook. Only a fresh
    // session may replace that bootstrap selection. Mark before awaiting so
    // reloads and concurrent lifecycle events cannot apply a later preference.
    if (!marked) pi.appendEntry(CODEX_SESSION_INITIALIZED, { version: 1 });
    const result = await sessionPreferenceController.initialize(auth, sessionId, existing ? "existing" : "new");
    if (result === "stale-preference") notify(ctx, "Saved Codex preference is stale; use /codex prefer to update it.", "warning");
    else if (result === "metadata-error") notify(ctx, ERROR_MESSAGES.metadata, "warning");
    else if (result === "native-error") notify(ctx, ERROR_MESSAGES.unavailable, "warning");
  };

  pi.on("session_start", async (_event, ctx) => {
    await initializeSessionPreference(ctx, "start");
  });
  pi.on("session_switch", async (event, ctx) => {
    await initializeSessionPreference(ctx, event.reason);
  });

  pi.registerCommand("codex", {
    description: "Pick, label, prefer or switch Codex accounts and inspect quota health",
    getArgumentCompletions: (prefix: string) => completionsFor(prefix, new CodexAccountMetadataStore(pi.pi.getAgentDir())),
    handler: async (args, ctx) => {
      await handleCodexCommand(args, ctx, pi);
    },
  });
}
