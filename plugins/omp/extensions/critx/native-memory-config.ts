import fs from "node:fs";
import path from "node:path";
import { NATIVE_MEMORY_LAUNCH_ENVIRONMENT, NATIVE_MEMORY_SELECTOR_KEYS } from "./native-memory-provenance.ts";
import { getActiveProfile, getAgentDir, getProfileRootDir, normalizeProfileName, resolveProfileEnv } from "@oh-my-pi/pi-utils/dirs";
import { settingsBytes } from "./settings-writer.ts";
import { OperatorError } from "./file-operations.ts";
import { nativeMemoryDisabled } from "./memory-policy.ts";

export type NativeMemoryTopic = { store: string; entry: string };
export type NativeMemoryConfiguration = {
  enabled: true;
  mode: "native";
  binary: string;
  stateDirectory: string;
  missionPrefix: string;
  topics: NativeMemoryTopic[];
};
export const DEFAULT_NATIVE_MEMORY_TOPICS: readonly NativeMemoryTopic[] = [
  "observations", "decisions", "constraints", "preferences", "procedures", "handoff",
].map(entry => ({ store: "project-curated", entry }));
const ID = /^(?!\.{1,2}$)[A-Za-z0-9_.-]{1,128}$/u;
export function memoryObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** Authenticate selectors against original exec provenance, independently of
 * launch/current cwd or surviving dotenv files. Resolve no alternate roots. */
export function nativeMemoryEnvironmentTrusted(cwd: string = process.cwd()): boolean {
  const launch = NATIVE_MEMORY_LAUNCH_ENVIRONMENT;
  if (!launch || !path.isAbsolute(cwd)) return false;
  try {
    for (const key of NATIVE_MEMORY_SELECTOR_KEYS) {
      if (key === "OMP_PROFILE" || key === "PI_PROFILE" || key === "PI_CODING_AGENT_DIR") continue;
      const value = process.env[key];
      const alias = key.startsWith("PI_") ? launch[`OMP_${key.slice(3)}` as keyof typeof launch] : undefined;
      if (value !== launch[key] && !(alias !== undefined && value === alias)) return false;
    }
    const inherited = resolveProfileEnv(launch.OMP_PROFILE, launch.PI_PROFILE);
    const active = getActiveProfile();
    if (active !== inherited) {
      // Reuse the ACTUAL host's nontrivial bootstrap grammar. No scanning for
      // flag-shaped prompt text, hardcoded checkout or second CLI parser.
      const entry = process.argv[1];
      if (!entry || !path.isAbsolute(entry)) return false;
      const packageRoot = path.dirname(path.dirname(fs.realpathSync(entry)));
      const manifest = fs.openSync(path.join(packageRoot, "package.json"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const stat = fs.fstatSync(manifest);
        if (!stat.isFile() || stat.size > 128 * 1024 || JSON.parse(fs.readFileSync(manifest, "utf8")).name !== "@oh-my-pi/pi-coding-agent") return false;
      } finally { fs.closeSync(manifest); }
      const parser = fs.realpathSync(Bun.resolveSync("@oh-my-pi/pi-coding-agent/cli/profile-bootstrap", path.dirname(entry)));
      if (!parser.startsWith(`${packageRoot}${path.sep}`)) return false; // Never project NODE_PATH fallback.
      const bootstrap = require(parser) as {
        extractProfileFlags?: (argv: readonly string[]) => { profile?: string };
      };
      const explicit = bootstrap.extractProfileFlags?.(process.argv.slice(2)).profile;
      if (explicit === undefined || normalizeProfileName(explicit) !== active) return false;
    }
    for (const key of ["OMP_PROFILE", "PI_PROFILE"] as const) {
      if (process.env[key] !== launch[key] && process.env[key] !== active) return false;
    }
    const agent = process.env.PI_CODING_AGENT_DIR;
    if (agent === launch.PI_CODING_AGENT_DIR || launch.OMP_CODING_AGENT_DIR !== undefined && agent === launch.OMP_CODING_AGENT_DIR) return true;
    if (active !== undefined) {
      // HOME/config selectors authenticated above; this is the existing host's
      // named-profile derivation, not permission for an arbitrary new agent dir.
      return agent === path.join(getProfileRootDir(active), "agent") && agent === getAgentDir();
    }
    if (agent !== undefined) return false;
    const originalAgent = launch.PI_CODING_AGENT_DIR ?? launch.OMP_CODING_AGENT_DIR;
    if (originalAgent === undefined) return true;
    const originalProfile = inherited ?? normalizeProfileName(launch.PI_PROFILE);
    return originalProfile !== undefined && originalAgent === path.join(getProfileRootDir(originalProfile), "agent");
  } catch { return false; }
}

/** Operator-only: original PATH selects the executable; a minimal original
 * selector env and root-owned cwd prevent child dotenv/loader re-admission.
 * OMP remains the sole config-directory resolver. Never forward credentials. */
export function resolveOperatorAgentDirectory(profile?: string): string {
  const launch = NATIVE_MEMORY_LAUNCH_ENVIRONMENT;
  if (!launch || !nativeMemoryEnvironmentTrusted()) throw new OperatorError("Operator config resolution requires trusted original launch provenance; on non-Linux invoke Bun --no-env-file before any OMP module loads.");
  if (profile !== undefined) normalizeProfileName(profile);
  if (!launch.PATH || /[\u0000-\u001f\u007f]/u.test(launch.PATH)) throw new OperatorError("Operator config resolution requires a nonempty original PATH with only absolute nonempty entries.");
  const rawEntries = launch.PATH.split(":");
  if (rawEntries.length > 256) throw new OperatorError("Operator config resolution requires a bounded original PATH.");
  const entries = rawEntries.filter(entry => entry.length > 0 && path.isAbsolute(entry));
  if (!entries.length) throw new OperatorError("Operator config resolution requires a nonempty original PATH with only absolute nonempty entries.");
  let executable: string | undefined;
  for (const directory of entries) {
    const candidate = path.join(directory, "omp");
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      executable = candidate; break;
    } catch { /* Continue original operator PATH, never current project PATH. */ }
  }
  if (!executable) throw new OperatorError("No executable OMP exists on the trusted original PATH.");
  const root = fs.lstatSync("/");
  if (!root.isDirectory() || root.uid !== 0 || (root.mode & 0o022) !== 0) throw new OperatorError("Config resolver requires a root-owned non-shared-writable cwd.");
  const sanitizedPath = entries.join(":");
  const environment: NodeJS.ProcessEnv = { PATH: sanitizedPath, PWD: "/", LANG: "C" };
  for (const key of NATIVE_MEMORY_SELECTOR_KEYS) {
    if (key === "PWD" || key === "PI_CONFIG_FILES" || key === "OMP_CONFIG_FILES") continue;
    const value = launch[key];
    if (value === undefined) continue;
    if ((key === "HOME" || key.endsWith("CODING_AGENT_DIR") || key.startsWith("XDG_") && key.endsWith("_HOME")) && value !== "" && !path.isAbsolute(value)) throw new OperatorError("Config resolver requires absolute original home/agent/XDG directory overrides.");
    environment[key] = value;
  }
  const selected = Bun.spawnSync([executable, ...(profile === undefined ? [] : ["--profile", profile]), "config", "path"], {
    cwd: "/", env: environment, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 15_000, maxBuffer: 128 * 1024,
  });
  const directory = selected.stdout.toString().trim();
  if (selected.exitCode !== 0 || !path.isAbsolute(directory) || path.resolve(directory) !== directory || /[\u0000-\u001f\u007f]/u.test(directory)) throw new OperatorError("OMP could not resolve a bounded absolute operator config directory.");
  return directory;
}
function absolute(value: unknown): value is string {
  return typeof value === "string" && path.isAbsolute(value) && path.resolve(value) === value && !/[\u0000-\u001f\u007f]/u.test(value);
}
export function parseNativeMemoryConfiguration(value: unknown): NativeMemoryConfiguration | undefined {
  if (value === undefined) return undefined;
  if (!memoryObject(value)) throw new OperatorError("critx.nativeMemory must be an operator mapping.");
  if (value.enabled === false || value.mode === "none" || value.mode === "off") return undefined;
  if (value.enabled !== true || value.mode !== "native" || !absolute(value.binary) || !absolute(value.stateDirectory)
    || typeof value.missionPrefix !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/u.test(value.missionPrefix)
    || Object.keys(value).some(key => !["enabled", "mode", "binary", "stateDirectory", "missionPrefix", "topics"].includes(key))) {
    throw new OperatorError("Native memory requires enabled:true, mode:native, exact absolute binary/stateDirectory and a 1..40 character missionPrefix.");
  }
  const topics = value.topics ?? DEFAULT_NATIVE_MEMORY_TOPICS;
  if (!Array.isArray(topics) || topics.length === 0 || topics.length > 32) throw new OperatorError("Native topic registry must contain 1..32 records.");
  const seen = new Set<string>();
  const registry = topics.map(topic => {
    if (!memoryObject(topic) || typeof topic.store !== "string" || !ID.test(topic.store) || typeof topic.entry !== "string" || !ID.test(topic.entry)
      || Object.keys(topic).some(key => key !== "store" && key !== "entry")) throw new OperatorError("Invalid native topic registry record.");
    const key = `${topic.store}/${topic.entry}`;
    if (seen.has(key)) throw new OperatorError("Duplicate native topic registry record.");
    seen.add(key);
    return { store: topic.store, entry: topic.entry };
  });
  return { enabled: true, mode: "native", binary: value.binary, stateDirectory: value.stateDirectory, missionPrefix: value.missionPrefix, topics: registry };
}

/** Only the operator's active agent/profile directory is admitted. Never use
 * merged project settings, request JSON, evidence, or a parent session's config. */
export function readNativeMemoryConfiguration(agentDirectory: string, activeProfile?: string, environment: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): NativeMemoryConfiguration | undefined {
  if (nativeMemoryDisabled(environment, activeProfile) || nativeMemoryDisabled(process.env, activeProfile)) return undefined;
  if (process.platform !== "linux" && process.platform !== "darwin") return undefined; // Native storage requires Linux or macOS descriptor custody.
  if (!nativeMemoryEnvironmentTrusted(cwd)) return undefined; // Before opening the host-selected config.
  if (!absolute(agentDirectory)) throw new OperatorError("Native memory requires an absolute active agent directory.");
  const name = ["config.yml", "config.yaml"].find(name => fs.lstatSync(path.join(agentDirectory, name),{throwIfNoEntry:false}));
  if (!name) return undefined;
  // This setting selects an executable, not just a preset. Keep operator custody.
  const file = path.join(agentDirectory, name);
  const linked = fs.lstatSync(file).isSymbolicLink();
  const source = settingsBytes(file, linked)?.toString("utf8");
  if (source === undefined) return undefined;
  let config: unknown;
  try { config = source.trimStart().startsWith("{") ? JSON.parse(source) : Bun.YAML.parse(source); }
  catch { throw new OperatorError("Active native memory configuration is invalid."); }
  if (!memoryObject(config) || config.critx === undefined) return undefined;
  if (!memoryObject(config.critx)) throw new OperatorError("Active critx configuration must be a mapping.");
  const native = parseNativeMemoryConfiguration(config.critx.nativeMemory);
  if (linked && native) throw new OperatorError(`Refusing native executable selection from linked operator settings: ${file}; use a regular file.`);
  return native;
}
