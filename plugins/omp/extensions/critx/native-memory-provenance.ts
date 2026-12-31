import fs from "node:fs";

export const NATIVE_MEMORY_SELECTOR_KEYS = [
  "PI_CODING_AGENT_DIR", "OMP_CODING_AGENT_DIR", "PI_CONFIG_DIR", "OMP_CONFIG_DIR",
  "OMP_PROFILE", "PI_PROFILE", "PI_CONFIG_FILES", "OMP_CONFIG_FILES",
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "PWD",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR", "XDG_CONFIG_DIRS", "XDG_DATA_DIRS",
] as const;
type LaunchKey = typeof NATIVE_MEMORY_SELECTOR_KEYS[number] | "PATH";
const KEYS: readonly string[] = [...NATIVE_MEMORY_SELECTOR_KEYS, "PATH"];
const MAX_ENVIRONMENT_BYTES = 1024 * 1024;
const MAX_SELECTOR_BYTES = 64 * 1024;

function darwinProcargsSelectors(): Readonly<Partial<Record<LaunchKey, string>>> | undefined {
  let libc: ReturnType<typeof import("bun:ffi").dlopen> | undefined;
  const bytes = new Uint8Array(MAX_ENVIRONMENT_BYTES);
  try {
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    libc = dlopen("/usr/lib/libSystem.B.dylib", {
      sysctl: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.usize],
        returns: FFIType.i32,
      },
    });
    const mib = new Int32Array([1, 49, process.pid]); // CTL_KERN=1, KERN_PROCARGS2=49
    const size = new BigUint64Array([0n]);
    if (libc.symbols.sysctl(ptr(mib), 3, null, ptr(size), null, 0) !== 0) return undefined;
    if (size[0] <= 4n || size[0] > BigInt(MAX_ENVIRONMENT_BYTES)) return undefined;
    size[0] = BigInt(MAX_ENVIRONMENT_BYTES);
    if (libc.symbols.sysctl(ptr(mib), 3, ptr(bytes), ptr(size), null, 0) !== 0) return undefined;
    const length = Number(size[0]);
    if (length <= 4 || length > MAX_ENVIRONMENT_BYTES) return undefined;
    const argc = new DataView(bytes.buffer, bytes.byteOffset, length).getInt32(0, true);
    if (argc < 0 || argc > 65536) return undefined;
    let index = 4;
    while (index < length && bytes[index] !== 0) index++; // exec_path
    while (index < length && bytes[index] === 0) index++; // NUL alignment padding
    for (let arg = 0; arg < argc; arg++) {
      if (index >= length) return undefined;
      const end = bytes.indexOf(0, index);
      if (end < index || end >= length) return undefined;
      index = end + 1;
    }
    const selected: Partial<Record<LaunchKey, string>> = Object.create(null);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (index < length && bytes[index] !== 0) {
      const end = bytes.indexOf(0, index);
      if (end < index || end >= length) return undefined;
      const separator = bytes.indexOf(61, index);
      if (separator > index && separator < end && separator - index <= 64) {
        const name = decoder.decode(bytes.subarray(index, separator));
        if (KEYS.includes(name)) {
          if (Object.hasOwn(selected, name) || end - separator - 1 > MAX_SELECTOR_BYTES) return undefined;
          selected[name as LaunchKey] = decoder.decode(bytes.subarray(separator + 1, end));
        }
      }
      index = end + 1;
    }
    return Object.freeze(selected);
  } catch { return undefined; }
  finally {
    bytes.fill(0);
    libc?.close();
  }
}

/** Same kernel exec-provenance source as pi-utils/readLaunchEnv on Linux and
 * Darwin KERN_PROCARGS2 on macOS, bounded and retaining only selector/PATH
 * values. Never decode credentials or rely on the current cwd, surviving dotenv
 * files, or an after-autoload process.env snapshot. */
function originalSelectors(): Readonly<Partial<Record<LaunchKey, string>>> | undefined {
  const selected: Partial<Record<LaunchKey, string>> = Object.create(null);
  if (process.platform === "darwin") {
    const procargs = darwinProcargsSelectors();
    if (procargs) return procargs;
  }
  if (process.platform !== "linux") {
    // Operator scripts import this module FIRST, before OMP's eager env loader.
    // Without kernel exec provenance require Bun's explicit pre-autoload boundary.
    if (!process.execArgv.includes("--no-env-file")) return undefined;
    for (const key of KEYS) if (process.env[key] !== undefined) {
      if (Buffer.byteLength(process.env[key]!) > MAX_SELECTOR_BYTES) return undefined;
      selected[key as LaunchKey] = process.env[key];
    }
    return Object.freeze(selected);
  }
  let descriptor: number | undefined;
  const bytes = Buffer.alloc(MAX_ENVIRONMENT_BYTES + 1);
  try {
    descriptor = fs.openSync("/proc/self/environ", fs.constants.O_RDONLY);
    let length = 0;
    while (length < bytes.length) {
      const read = fs.readSync(descriptor, bytes, length, Math.min(8192, bytes.length - length), null);
      if (read === 0) break;
      length += read;
    }
    if (length > MAX_ENVIRONMENT_BYTES) return undefined;
    for (let start = 0; start < length;) {
      const end = bytes.indexOf(0, start);
      if (end < start || end >= length) return undefined;
      const separator = bytes.indexOf(61, start);
      if (separator > start && separator < end && separator - start <= 64) {
        const name = bytes.toString("utf8", start, separator);
        if (KEYS.includes(name)) {
          if (Object.hasOwn(selected, name) || end - separator - 1 > MAX_SELECTOR_BYTES) return undefined;
          selected[name as LaunchKey] = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(separator + 1, end));
        }
      }
      start = end + 1;
    }
    return Object.freeze(selected);
  } catch { return undefined; }
  finally {
    bytes.fill(0); // Unselected exec bytes are transient and never retained.
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

export const NATIVE_MEMORY_LAUNCH_ENVIRONMENT = originalSelectors();
