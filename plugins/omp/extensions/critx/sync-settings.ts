import { protectedMemoryProfile, assertProtectedMemoryEnvironment } from "./memory-policy.ts";
import { CRITX_ROLES } from "./orchestration.ts";
import fs from "node:fs";
import path from "node:path";
import {
  diagnostic,
  display,
  foreignLink,
  OperatorError,
  placeLink,
  reportFailure,
  reportReadLinks,
  requireWritableDirectory,
  resultLine,
  warning,
} from "./file-operations.ts";
import { fileURLToPath } from "node:url";
import { getActiveProfile, getAgentDir, setProfile } from "@oh-my-pi/pi-utils/dirs";
import { editSettings, readSettings, settingsBytes, SettingsEdit } from "./settings-writer.ts";
import {
  CRITX_DEFAULT_DELEGATION_PRESET,
  CRITX_JUDGE_ROUTE,
  critxDefaultDelegationTablePath,
  critxFormatRoute,
  critxReadDelegationRoutes,
  isDelegationPreset,
  type CritxDelegationPreset,
  type CritxDerivedOmpRoutes,
} from "./model-routes.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const judge = critxFormatRoute(CRITX_JUDGE_ROUTE);
// Console's native System One endpoint, not Go and not chat completions.
// https://opencode.ai/v2/docs/console/models/#jev
const jevModel = {
  id: "jev-1.13-free",
  name: "Jev 1.13 Free (OpenCode Console)",
  api: "typesafe",
  reasoning: false,
  input: ["text"],
  supportsTools: false,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

type Mapping = Record<string, unknown>;
type Snapshot = { file: string; before: string | undefined; config: Mapping };
type Change = Snapshot & { plan(edit: SettingsEdit): void };

function mapping(value: unknown, name: string): Mapping {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new OperatorError(`${name} must be a YAML mapping.`);
  }
  return value as Mapping;
}

function section(value: Mapping, key: string): Mapping {
  return mapping((value[key] ??= {}), key);
}

function snapshot(
  file: string,
  before = readSettings(file),
  parseError = `Cannot safely edit ${file} at document root; edit this layout by hand.`,
): Snapshot {
  try {
    return { file, before, config: new SettingsEdit(Buffer.from(before ?? ""), file).doc };
  } catch {
    throw new OperatorError(parseError);
  }
}

function settingsFile(directory: string, stem: string): string {
  const canonical = path.join(directory, `${stem}.yml`);
  const legacy = path.join(directory, `${stem}.yaml`);
  return fs.lstatSync(canonical, { throwIfNoEntry: false }) || !fs.lstatSync(legacy, { throwIfNoEntry: false })
    ? canonical
    : legacy;
}

function agentDirectory(profile: string | undefined): string {
  const previous = getActiveProfile();
  try {
    setProfile(profile);
    return getAgentDir();
  } finally {
    setProfile(previous);
  }
}

function change(source: Snapshot, config: Mapping, paths: string[]): Change {
  return {
    ...source,
    plan(edit) {
      for (const name of paths) {
        const keys = name.split(".");
        const value = keys.reduce<any>((v, k) => v?.[k], config);
        if (value !== undefined) edit.set(keys, value);
      }
    },
  };
}

function verifyStableRoleDefinitions(): void {
  const agentsDir = path.join(root, "agents");
  const present = fs.readdirSync(agentsDir).filter(file => /^critx-[a-z0-9-]+\.md$/u.test(file)).sort();
  const expected = CRITX_ROLES.map(role => `${role.agent}.md`).sort();
  if (present.length !== expected.length || present.some((file, index) => file !== expected[index])) {
    throw new OperatorError(
      `Check agents/: expected exactly ${expected.join(", ")}; found ${present.join(", ") || "no critx definitions"}.`,
    );
  }
  for (const role of CRITX_ROLES) {
    const source = settingsBytes(path.join(agentsDir, `${role.agent}.md`))?.toString("utf8") ?? "";
    const frontmatter = source.split("\n---\n")[0] ?? "";
    const declaredModel = frontmatter.match(/^model: (.*)$/mu)?.[1];
    if (declaredModel !== `"@${role.agent}"`) {
      throw new OperatorError(`${role.agent}.md: set model to the alias "@${role.agent}".`);
    }
    if (/^thinking-level:/mu.test(frontmatter)) {
      throw new OperatorError(`${role.agent}.md: remove thinking-level; delegation.toml owns reasoning effort.`);
    }
  }
}

function configureProfile(
  source: Snapshot,
  derived: CritxDerivedOmpRoutes,
  protectedProfile: boolean,
): Change {
  const config = structuredClone(source.config);
  const roles = section(config, "modelRoles");
  const criticRoute = derived.roles["critx-critic"]!;
  const criticSelector = critxFormatRoute(criticRoute);
  const retry = section(config, "retry");
  section(retry, "fallbackChains").judge = [];

  if (protectedProfile) {
    roles.default = criticSelector;
    roles["critx-critic"] = criticSelector;
    roles.judge = judge;
    config.defaultThinkingLevel = criticRoute.thinking;
    section(config, "memory").backend = "off";
    retry.modelFallback = false;
    retry.usageAwareFallback = false;
    section(retry, "fallbackChains").default = [];
    return change(source, config, [
      "extensions",
      "modelRoles.default",
      "modelRoles.critx-critic",
      "modelRoles.judge",
      "defaultThinkingLevel",
      "memory.backend",
      "retry.modelFallback",
      "retry.usageAwareFallback",
      "retry.fallbackChains.default",
      "retry.fallbackChains.judge",
    ]);
  }

  const rolePaths: string[] = [];
  for (const [alias, route] of Object.entries(derived.roles)) {
    roles[alias] = critxFormatRoute(route);
    rolePaths.push(`modelRoles.${alias}`);
  }
  const taskSection = section(config, "task");
  const overrides = section(taskSection, "agentModelOverrides");
  const subagentPaths: string[] = [];
  for (const [agent, alias] of Object.entries(derived.subagents)) {
    overrides[agent] = alias;
    subagentPaths.push(`task.agentModelOverrides.${agent}`);
  }
  section(config, "critx").delegationPreset = derived.preset;

  return change(source, config, [
    ...rolePaths,
    ...subagentPaths,
    "critx.delegationPreset",
    "retry.fallbackChains.judge",
  ]);
}

function configureModels(source: Snapshot): Change {
  const config = structuredClone(source.config);
  const provider = section(section(config, "providers"), "opencode-zen");
  if (provider.apiKey === undefined) {
    if (provider.auth !== undefined && provider.auth !== "oauth") {
      throw new OperatorError("Custom Console authentication preserved; reconcile it before enabling the System One route.");
    }
    provider.auth ??= "oauth";
  }
  if (provider.baseUrl !== undefined && provider.baseUrl !== "https://opencode.ai/inference/systemone") {
    throw new OperatorError("Custom Console baseUrl preserved; reconcile it before enabling the System One route.");
  }
  provider.baseUrl = "https://opencode.ai/inference/systemone";
  if (provider.models !== undefined && !Array.isArray(provider.models)) {
    throw new OperatorError("opencode-zen.models must be a list.");
  }
  const models = (provider.models ?? []).map((model: unknown) => mapping(model, "custom OpenCode model"));
  if (models.some(model => typeof model.id !== "string")) {
    throw new OperatorError("Invalid custom OpenCode model entry.");
  }
  if (models.some(model => model.id !== jevModel.id && (model.api ?? provider.api) !== "typesafe")) {
    throw new OperatorError("Custom Console chat models preserved; their provider URL cannot be changed to System One.");
  }
  if (models.filter(model => model.id === jevModel.id).length > 1) {
    throw new OperatorError("Duplicate Jev custom model entries.");
  }
  provider.models = [...models.filter(model => model.id !== jevModel.id), jevModel];
  return change(source, config, [
    "providers.opencode-zen.auth",
    "providers.opencode-zen.baseUrl",
    "providers.opencode-zen.models",
  ]);
}

const extensions = ["critx-context.ts", "critx.ts"].map(name => path.join(root, "extensions", name));

function register(directory: string, profile?: string): void {
  const file = settingsFile(directory, "config");
  reportReadLinks([directory, file, path.join(directory, "agents")], warning);
  const source = snapshot(file);
  const config = structuredClone(source.config);
  const entries = config.extensions ?? [];
  if (!Array.isArray(entries) || entries.some(entry => typeof entry !== "string")) {
    throw new OperatorError("extensions must be a list of paths");
  }
  const isAdapter = (entry: string) => /(?:^|\/)\.?omp\/extensions\/critx(?:-context)?\.ts$/u.test(entry);
  config.extensions = [...new Set([...entries.filter(entry => !isAdapter(entry)), ...extensions])];
  if (protectedMemoryProfile(process.env, profile)) {
    const disabled = section(config, "retry");
    disabled.modelFallback = false;
    disabled.usageAwareFallback = false;
    section(disabled, "fallbackChains").default = [];
    section(config, "memory").backend = "off";
  } else if (mapping(config.memory ?? {}, "memory").backend !== "off") {
    const task = section(config, "task");
    const disabled = task.disabledAgents ?? [];
    if (!Array.isArray(disabled) || disabled.some(name => typeof name !== "string")) {
      throw new OperatorError("task.disabledAgents must be a list of names");
    }
    task.disabledAgents = [
      ...new Set([
        ...disabled,
        ...CRITX_ROLES.filter(role => role.dispatch === "memory-off-session").map(role => role.agent),
        "sonic",
      ]),
    ];
  }
  const agents = path.join(root, "agents");
  const files = fs.readdirSync(agents).filter(name => name.endsWith(".md"));
  const conflicts: string[] = [];
  const links = files.flatMap(name => {
    const from = path.join(agents, name);
    const to = path.join(directory, "agents", name);
    const message = foreignLink(to, from);
    if (message) {
      conflicts.push(message);
      return [];
    }
    const shipped = settingsBytes(from);
    if (!shipped) throw new OperatorError(`Missing shipped registration file: ${from}`);
    const stat = fs.lstatSync(to, { throwIfNoEntry: false });
    if (!stat) {
      requireWritableDirectory(path.dirname(to), directory);
      return [{ from, to }];
    }
    if (!stat.isSymbolicLink() && !(stat.isFile() && settingsBytes(to)!.equals(shipped))) {
      conflicts.push(`Custom registration preserved: ${to}; move it aside to use ${from}.`);
    }
    return [];
  });
  if (conflicts.length) throw new OperatorError(conflicts.join("\n"));
  const entry = change(source, config, [
    "extensions",
    "retry.modelFallback",
    "retry.usageAwareFallback",
    "retry.fallbackChains.default",
    "memory.backend",
    "task.disabledAgents",
  ]);
  editSettings(entry.file, entry.before, true, entry.plan);
  for (const { from, to } of links) placeLink(from, to, directory, false);
}

const USAGE =
  "Usage: sync-settings.ts --register [--profile NAME] or --check|--apply [--profile NAME] [--preset default|deliberate] [--delegation-config PATH]";

export async function syncOmpSettings(args: string[]): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    resultLine(USAGE);
    return 0;
  }
  if (!["linux", "darwin"].includes(process.platform)) {
    throw new OperatorError("Use Linux or macOS for OMP settings.");
  }
  if (args[0] === "--register") {
    const profile = args[2] ?? process.env.OMP_PROFILE;
    if (
      !(args.length === 1 || (args.length === 3 && args[1] === "--profile"))
      || (profile && !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/u.test(profile))
    ) {
      throw new OperatorError("Usage: --register [--profile NAME]");
    }
    assertProtectedMemoryEnvironment(process.env, profile);
    verifyStableRoleDefinitions();
    register(agentDirectory(profile), profile);
    return 0;
  }

  let apply = false;
  let modeSeen = false;
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const argument = args[i]!;
    if (argument === "--apply" || argument === "--check") {
      if (modeSeen) throw new OperatorError("Specify exactly one of --check or --apply.");
      modeSeen = true;
      apply = argument === "--apply";
    } else if (["--profile", "--preset", "--delegation-config"].includes(argument)) {
      const value = args[++i];
      if (!value || value.startsWith("--") || options.has(argument) || /[\r\n\0]/u.test(value)) {
        throw new OperatorError(`Invalid ${argument} argument.`);
      }
      options.set(argument, value);
    } else {
      throw new OperatorError(USAGE);
    }
  }
  if (!modeSeen) throw new OperatorError("Specify --check or --apply.");

  const profile = options.get("--profile") ?? process.env.OMP_PROFILE;
  if (profile && !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/u.test(profile)) {
    throw new OperatorError("Invalid OMP profile name.");
  }
  const tableOverride = options.get("--delegation-config");
  if (tableOverride !== undefined && !path.isAbsolute(tableOverride)) {
    throw new OperatorError("--delegation-config must be an absolute file path.");
  }
  const tablePath = tableOverride ?? critxDefaultDelegationTablePath(root);

  verifyStableRoleDefinitions();

  const primaryDir = agentDirectory(profile);
  const criticDir = agentDirectory("critx-critic");
  reportReadLinks(
    [primaryDir, criticDir].flatMap(dir => [dir, settingsFile(dir, "config"), settingsFile(dir, "models")]),
    warning,
  );
  const primary = snapshot(settingsFile(primaryDir, "config"));
  const registered = primary.config.extensions;
  if (!Array.isArray(registered) || !extensions.every(entry => registered.includes(entry))) {
    throw new OperatorError("Register the OMP profile with --register first.");
  }

  const savedPreset = (primary.config.critx as { delegationPreset?: unknown } | undefined)?.delegationPreset;
  if (savedPreset !== undefined && !isDelegationPreset(savedPreset)) {
    throw new OperatorError("critx.delegationPreset in profile config must be default or deliberate.");
  }
  const requestedPreset = options.get("--preset");
  if (requestedPreset !== undefined && !isDelegationPreset(requestedPreset)) {
    throw new OperatorError("Select --preset default or deliberate.");
  }
  const selectedPreset: CritxDelegationPreset =
    (requestedPreset as CritxDelegationPreset | undefined) ?? savedPreset ?? CRITX_DEFAULT_DELEGATION_PRESET;

  const derived = critxReadDelegationRoutes(selectedPreset, tablePath);
  const criticSelector = critxFormatRoute(derived.roles["critx-critic"]!);

  const changes: Change[] = [];
  for (const directory of new Set([criticDir, primaryDir])) {
    const source = directory === primaryDir ? primary : snapshot(settingsFile(directory, "config"));
    const isProtected = directory === criticDir || protectedMemoryProfile(process.env, profile);
    if (directory === criticDir && source.before === undefined) {
      source.config = { extensions };
    } else if (directory === criticDir) {
      const criticExt = source.config.extensions;
      if (!Array.isArray(criticExt) || !extensions.every(entry => criticExt.includes(entry))) {
        throw new OperatorError("Existing critic profile registration is incomplete; use --register --profile critx-critic.");
      }
    }
    changes.push(configureProfile(source, derived, isProtected));
    changes.push(configureModels(snapshot(settingsFile(directory, "models"))));
  }

  const drift = changes.filter(entry => editSettings(entry.file, entry.before, false, entry.plan));
  if (apply) {
    const written: string[] = [];
    const fail = (target: string, error: unknown): never => {
      const reason = diagnostic(error, "write failed");
      const prior = written.length
        ? `Already written: ${written.map(file => display(file)).join(", ")}. `
        : "Nothing was written. ";
      throw new OperatorError(`${prior}Failed writing ${display(target)}: ${reason}`);
    };
    for (const entry of drift) {
      try {
        if (editSettings(entry.file, entry.before, true, entry.plan)) written.push(entry.file);
      } catch (error) {
        fail(entry.file, error);
      }
    }
  }

  for (const entry of drift) {
    resultLine(`${apply ? "sync" : "drift"}: ${display(entry.file)}`);
  }
  const current = drift.length === 0;
  resultLine(
    `CritX OMP profile settings ${apply || current ? "current" : "differ"}: preset ${selectedPreset}; critic ${display(criticSelector, 200)}; Jev ${judge} (System One).`,
  );
  resultLine(
    "Credentials are device-local; authenticate providers in OMP. Settings checks do not prove provider access.",
  );
  return apply || current ? 0 : 1;
}

if (import.meta.main) {
  try {
    process.exitCode = await syncOmpSettings(process.argv.slice(2));
  } catch (error) {
    reportFailure(
      "OMP settings",
      diagnostic(error, "Check the profile settings, delegation table and permissions. Inspect any partial changes before proceeding."),
      2,
    );
  }
}
