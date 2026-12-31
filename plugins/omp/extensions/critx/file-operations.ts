import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { withFileLockSync } from "@oh-my-pi/pi-utils/file-lock";

// The base is the outermost directory whose entry the caller manages.
export function linkedDirectory(directory: string, base = directory): string | undefined {
  for (let dir = directory; ; dir = path.dirname(dir)) {
    if (fs.lstatSync(dir, {throwIfNoEntry:false})?.isSymbolicLink()) return dir;
    if (dir === base || dir === path.dirname(dir)) return undefined;
  }
}

// Never hand parser excerpts or native exception messages to a terminal or host.
export class OperatorError extends Error {}
export class SettingsPathError extends OperatorError {}

export function display(text: string, limit = 4096): string {
  const escaped = text.slice(0, limit).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
  return text.length > limit || escaped.length > limit ? escaped.slice(0, limit - 14) + "… [truncated]" : escaped;
}

export function diagnostic(error: unknown, fallback: string): string {
  return error instanceof OperatorError ? display(error.message) : fallback;
}

// Standalone commands must observe write failures, even with Bun's buffered console.
export function resultLine(text: string): void {
  try { fs.writeFileSync(1, text + "\n"); }
  catch { throw new OperatorError("Result delivery failed. Check the destination and inspect local state before proceeding."); }
}

export function warning(message: string): void {
  fs.writeFileSync(2, "Warning: " + display(message) + "\n");
}

export function reportFailure(operation: string, message: string, status: number): void {
  process.exitCode = status;
  try { fs.writeFileSync(2, operation + ": " + message + "\n"); }
  catch { /* No diagnostic channel remains. Keep the failure status. */ }
}

export function requireWritableDirectory(directory: string, base = directory): void {
  const dir = linkedDirectory(directory, base);
  if (dir) throw new SettingsPathError(`${dir} is a link to ${fs.readlinkSync(dir)}; CritX does not write through it. Use a regular directory for changes.`);
}

export function reportReadLinks(files: readonly string[], notice: (message: string) => void): void {
  for (const file of new Set(files)) if (fs.lstatSync(file,{throwIfNoEntry:false})?.isSymbolicLink()) {
    notice(`${file} points to ${fs.readlinkSync(file)}; CritX follows the link for checks but not for writes. To allow changes, replace it with a regular file or directory.`);
  }
}

// Compare directory entries, not final inodes. A user's link to a second
// link is still theirs. Let the kernel resolve intermediate links and '..'.
export function foreignLink(file: string, shipped: string): string | undefined {
  if (!fs.lstatSync(file, {throwIfNoEntry:false})?.isSymbolicLink()) return;
  const text = fs.readlinkSync(file);
  const target = path.isAbsolute(text) ? text : `${fs.realpathSync.native(path.dirname(file))}${path.sep}${text}`;
  if (path.basename(target) === path.basename(shipped) && !target.endsWith(path.sep)) {
    try {
      if (fs.realpathSync.native(path.dirname(target)) === fs.realpathSync.native(path.dirname(shipped))) return;
    } catch (error) {
      if (!["ENOENT","ENOTDIR","ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  return `${file} points to ${text}, not the shipped file; remove the link to use ${shipped}.`;
}

// Reuse directories, never chmod or replace an existing entry.
export function ensureDirectory(directory: string, base = directory, recursive = true): boolean {
  const entry = fs.statSync(directory, {throwIfNoEntry:false});
  if (entry?.isDirectory()) return false;
  if (entry) throw new SettingsPathError(`Not a directory: ${directory}; use a regular directory.`);
  requireWritableDirectory(directory, base);
  let created: boolean;
  try { created = fs.mkdirSync(directory, { recursive, mode: 0o700 }) !== undefined || !recursive; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; created = false; }
  if (!fs.lstatSync(directory).isDirectory()) throw new SettingsPathError(`Directory is linked or not a directory: ${directory}; use a regular directory.`);
  return created;
}

function flushParent(file: string): void {
  if (process.platform === "win32") return; // Node cannot open a directory for FlushFileBuffers.
  const fd = fs.openSync(path.dirname(file), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); }
  catch (error) {
    if (!["EINVAL", "ENOTSUP", "EBADF", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  } finally { fs.closeSync(fd); }
}

function finishTemporary(tmp: string, file: string, owned: fs.Stats, existed: boolean, prepare: () => void): void {
  let published = false;
  const stillOurs = () => {
    const current = fs.lstatSync(tmp, {throwIfNoEntry:false});
    if (current && (current.dev !== owned.dev || current.ino !== owned.ino || current.nlink !== (published ? 2 : 1))) throw new SettingsPathError(`Temporary entry changed: ${tmp}; inspect it before retrying.`);
    return current !== undefined;
  };
  try {
    prepare();
    if (!stillOurs()) throw new SettingsPathError(`Temporary entry missing: ${tmp}; inspect the settings directory.`);
    if (!existed) {
      try { fs.linkSync(tmp, file); published = true; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EEXIST") throw new SettingsPathError(`Settings changed: ${file}; rerun after the other writer finishes.`);
        if (!["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes(code ?? "")) throw error;
        if (fs.lstatSync(file,{throwIfNoEntry:false})) throw new SettingsPathError(`Settings changed: ${file}; rerun after the other writer finishes.`);
      }
    }
    if (published) {
      if (stillOurs()) {
        try { fs.unlinkSync(tmp); }
        catch (error) {
          const message = `Created ${file}, but ${tmp} could not be removed; delete ${tmp} (a second link to the new file) before the next change.`;
          try { flushParent(file); }
          catch (flushError) { throw new SettingsPathError(`${message} The directory flush also failed.`, {cause:flushError}); }
          throw new SettingsPathError(message, {cause:error});
        }
      }
    } else {
      try { fs.renameSync(tmp, file); }
      catch (error) { throw new SettingsPathError(`Could not replace ${file}; original preserved (${(error as NodeJS.ErrnoException).code}). Check directory permissions and available space.`, { cause: error }); }
    }
  } catch (error) {
    if (!published && stillOurs()) fs.unlinkSync(tmp);
    throw error;
  }
  flushParent(file);
}

// Exclusive creation; a failure never unlinks somebody else's existing entry.
export function createRecord(file: string, bytes: string): void {
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
}

export function replaceFile(file: string, bytes: Buffer | string, mode: number, existed: boolean, recheck: () => void, base: string): void {
  requireWritableDirectory(path.dirname(file), base);
  const tmp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  finishTemporary(tmp, file, fs.fstatSync(fd), existed, () => {
    try { fs.writeFileSync(fd, bytes); fs.fchmodSync(fd, mode); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    recheck();
  });
}

// Never normalize a working link or overwrite an occupied name.
export function placeLink(target: string, file: string, base: string, relative: boolean, create: typeof fs.symlinkSync = fs.symlinkSync): void {
  const dir = path.dirname(file);
  requireWritableDirectory(dir, base);
  ensureDirectory(dir, base);
  const realDir = fs.realpathSync.native(dir);
  withFileLockSync(path.join(realDir, path.basename(file)), () => {
    requireWritableDirectory(dir, base);
    create(relative ? path.relative(realDir, target) : target, file, "file");
    flushParent(file);
  });
}
