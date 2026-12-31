/**
 * OMP role-route derivation from `delegation/delegation.toml` and read-only
 * inspection of effective OMP profile routes.
 *
 * `delegation/delegation.toml` is the single source of truth across hosts and
 * presets. For OMP (`[hosts.omp]`, presets `default` and `deliberate`), CritX
 * derives the 20 governed session, bundled-subagent and `@critx-*` role
 * selectors (`provider/model:thinking`) together with the 5 bundled
 * `task.agentModelOverrides` aliases, and `sync-settings.ts --apply` writes
 * them directly into the selected OMP profile's `config.yml` (plus the
 * isolated memory-off `critx-critic` profile). No separate `models/*.yml`
 * preset files or generated project `.omp/config.yml` route blocks are kept.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readSettings } from "./settings-writer.ts";
import { diagnostic, OperatorError } from "./file-operations.ts";
import { CRITX_ROLES, critxModelFamily, type CritxModelRoute } from "./orchestration.ts";

const defaultOmpRoot = fileURLToPath(new URL("../../", import.meta.url));

/** OMP session-role aliases every derived profile maps (OMP-supported roles only). */
export const CRITX_SESSION_ROLE_ALIASES: readonly string[] = [
  "plan",
  "slow",
  "task",
  "smol",
  "vision",
  "commit",
  "tiny",
  "advisor",
  "judge",
];

/** Subagent role aliases every derived profile maps for `task.agentModelOverrides`. */
export const CRITX_SUBAGENT_ROLE_ALIASES: readonly string[] = [
  "critx-scout",
  "critx-reviewer",
  "critx-task",
];

/** Bundled OMP subagent -> CritX role alias mapping applied in profile `task.agentModelOverrides`. */
export const CRITX_BUNDLED_SUBAGENTS: Readonly<Record<string, string>> = {
  scout: "@critx-scout",
  reviewer: "@critx-reviewer",
  "security-reviewer": "@critx-reviewer",
  sonic: "@critx-scout",
  task: "@critx-task",
};

export const CRITX_DELEGATION_PRESETS = ["default", "deliberate"] as const;
export type CritxDelegationPreset = (typeof CRITX_DELEGATION_PRESETS)[number];
export const CRITX_DEFAULT_DELEGATION_PRESET: CritxDelegationPreset = "default";

/** System One judge route configured alongside `providers.opencode-zen`. */
export const CRITX_JUDGE_ROUTE: CritxModelRoute = {
  model: "opencode-zen/jev-1.13-free",
  thinking: "off",
};

/**
 * Exact approved paid-to-free critic model pairs. The free route is served by
 * OpenCode Zen, so matching by a generic `-free` suffix would hide an
 * unintended provider substitution.
 */
export const CRITX_FREE_CRITIC_ROUTE_BY_PAID_ROUTE: Readonly<Record<string, string>> = {
  "opencode-go/deepseek-v4.1-flash": "opencode-zen/deepseek-v4.1-flash-free",
  "opencode-go/glm-5.3-flash": "opencode-zen/glm-5.3-flash-free",
};

export type CritxAppliedModelRouteVariant = "standard" | "free";

const CRITX_REVIEW_ROLE_ALIASES: Readonly<Record<string, true>> = {
  advisor: true,
  "critx-reviewer": true,
  "critx-critic": true,
};

const SELECTOR_MODEL = /^[a-z0-9][a-z0-9._/-]*$/u;
const SELECTOR_THINKING = /^(?:off|minimal|low|medium|high|xhigh|max)$/u;

export function isDelegationPreset(value: unknown): value is CritxDelegationPreset {
  return value === "default" || value === "deliberate";
}

/** Resolves `CRITX_DELEGATION_CONFIG` when set, otherwise `delegation/delegation.toml` beside `plugins/omp`. */
export function critxDefaultDelegationTablePath(ompRoot = defaultOmpRoot, env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CRITX_DELEGATION_CONFIG?.trim();
  if (configured) {
    if (!path.isAbsolute(configured)) {
      throw new OperatorError("CRITX_DELEGATION_CONFIG must be an absolute file path.");
    }
    return configured;
  }
  return path.resolve(ompRoot, "../../delegation/delegation.toml");
}

/** Parses one `modelRoles` value into a route; `null` for anything that is not an exact selector. */
export function critxParseRoute(selector: string): CritxModelRoute | null {
  const value = selector.trim();
  const separator = value.lastIndexOf(":");
  if (separator === -1) return null;
  const model = value.slice(0, separator);
  const thinking = value.slice(separator + 1);
  if (!SELECTOR_MODEL.test(model) || !SELECTOR_THINKING.test(thinking)) return null;
  return { model, thinking };
}

export function critxFormatRoute(route: CritxModelRoute): string {
  return `${route.model}:${route.thinking}`;
}

/**
 * Warning line when the active model differs from the derived
 * `critx-coordinator` route: in-conversation architecture, planning and
 * mission judgment follow the active model.
 */
export function critxCoordinatorMismatch(
  activeRoute: string | null,
  coordinator: CritxModelRoute | undefined,
): string | null {
  if (activeRoute === null || activeRoute === "" || !coordinator) return null;
  const separator = activeRoute.lastIndexOf(":");
  const activeModel = separator === -1 ? activeRoute : activeRoute.slice(0, separator);
  if (activeModel === coordinator.model) return null;
  return `Active model ${activeModel} differs from the critx-coordinator route ${coordinator.model}:${coordinator.thinking}. Architecture, planning and mission judgment stay on the active model in conversation; switch with /model or dispatch the governed critx-planner role for the heavy tier.`;
}

export function critxModelRouteDisplayName(
  name: string,
  variant: CritxAppliedModelRouteVariant = "standard",
): string {
  return variant === "free" ? `${name} (free critic fallback)` : name;
}

export type CritxDerivedOmpRoutes = {
  preset: CritxDelegationPreset;
  roles: Readonly<Record<string, CritxModelRoute>>;
  subagents: Readonly<Record<string, string>>;
};

function recordObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new OperatorError(`Invalid ${label} in delegation table.`);
  }
  return value as Record<string, unknown>;
}

function workerProvider(agent: string): string {
  if (agent === "codex") return "openai-codex";
  if (agent === "vibe") return "mistral";
  if (agent === "agy") return "google";
  throw new OperatorError(`Unsupported delegation worker agent for OMP route derivation: ${agent}.`);
}

/**
 * Pure derivation of OMP `modelRoles` and `task.agentModelOverrides` from the
 * TOML text of `delegation/delegation.toml` for `host = "omp"`.
 */
export function critxDeriveOmpRoutesFromTable(
  source: string,
  preset: CritxDelegationPreset = CRITX_DEFAULT_DELEGATION_PRESET,
): CritxDerivedOmpRoutes {
  if (!isDelegationPreset(preset)) {
    throw new OperatorError(`Unsupported delegation preset ${String(preset)}; use default or deliberate.`);
  }
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(source);
  } catch {
    throw new OperatorError("Cannot parse delegation table TOML.");
  }
  const doc = recordObject(parsed, "root document");
  const baseRoles = recordObject(doc.roles, "roles");
  const hosts = recordObject(doc.hosts, "hosts");
  const ompHost = recordObject(hosts.omp, "hosts.omp");
  const presets = recordObject(ompHost.presets, "hosts.omp.presets");
  for (const required of CRITX_DELEGATION_PRESETS) {
    if (!Object.hasOwn(presets, required)) {
      throw new OperatorError(`hosts.omp.presets.${required} is missing from delegation table.`);
    }
  }
  const overrides = recordObject(presets[preset], `hosts.omp.presets.${preset}`);

  const resolveWorkerRole = (roleName: string): { agent: string; model?: string; profile?: string; effort: string } => {
    const base = recordObject(baseRoles[roleName], `roles.${roleName}`);
    const over = Object.hasOwn(overrides, roleName)
      ? recordObject(overrides[roleName], `hosts.omp.presets.${preset}.${roleName}`)
      : {};
    for (const key of Object.keys(over)) {
      if (key !== "agent" && key !== "model" && key !== "effort" && key !== "speed") {
        throw new OperatorError(`hosts.omp.presets.${preset}.${roleName} cannot override ${key}.`);
      }
    }
    const agent = over.agent ?? base.agent;
    const effort = over.effort ?? base.effort;
    const model = over.model ?? base.model;
    const profile = base.profile;
    if (typeof agent !== "string" || agent === "") {
      throw new OperatorError(`roles.${roleName}.agent must be a non-empty string.`);
    }
    if (typeof effort !== "string" || !SELECTOR_THINKING.test(effort)) {
      throw new OperatorError(`roles.${roleName}.effort must be a supported thinking level.`);
    }
    if (model !== undefined && (typeof model !== "string" || !SELECTOR_MODEL.test(model))) {
      throw new OperatorError(`roles.${roleName}.model is invalid.`);
    }
    // Workflow selects the service tier at launch. OMP selectors carry only model and effort.
    const speed = over.speed ?? base.speed;
    if (speed !== undefined && (agent !== "codex" || typeof model !== "string" || !model.startsWith("gpt-")
      || (speed !== "standard" && speed !== "fast" && speed !== "ultrafast"))) {
      throw new OperatorError(`roles.${roleName}.speed requires a GPT worker and standard, fast or ultrafast.`);
    }
    if (profile !== undefined && (typeof profile !== "string" || profile === "")) {
      throw new OperatorError(`roles.${roleName}.profile is invalid.`);
    }
    return {
      agent,
      effort,
      ...(typeof model === "string" ? { model } : {}),
      ...(typeof profile === "string" ? { profile } : {}),
    };
  };

  const selectorFor = (roleName: string): CritxModelRoute => {
    const resolved = resolveWorkerRole(roleName);
    if (!resolved.model) {
      throw new OperatorError(`roles.${roleName} must declare a model in delegation table.`);
    }
    const route = critxParseRoute(`${workerProvider(resolved.agent)}/${resolved.model}:${resolved.effort}`);
    if (!route) {
      throw new OperatorError(`roles.${roleName} did not resolve to a valid OMP model selector.`);
    }
    return route;
  };

  const implement = selectorFor("implement");
  const implementAdd = selectorFor("implement-add");
  const implementVisual = selectorFor("implement-visual");
  const implementSmall = selectorFor("implement-small");
  const implementSecurity = selectorFor("implement-security");
  const formal = selectorFor("formal");
  const helperFast = selectorFor("helper-fast");
  const reviewMistral = resolveWorkerRole("review-mistral");
  const criticRole = resolveWorkerRole("critic");
  if (criticRole.agent !== "omp" || criticRole.profile !== "critx-critic") {
    throw new OperatorError("roles.critic must target the isolated omp profile critx-critic.");
  }
  if (!reviewMistral.model) {
    throw new OperatorError("roles.review-mistral must declare a cross-family model.");
  }
  const criticRoute = critxParseRoute(`${workerProvider(reviewMistral.agent)}/${reviewMistral.model}:${criticRole.effort}`);
  if (!criticRoute) {
    throw new OperatorError("roles.critic did not resolve to a valid OMP critic selector.");
  }
  if (critxModelFamily(criticRoute.model) === critxModelFamily(implement.model)) {
    throw new OperatorError("roles.critic must remain in a different model family than roles.implement.");
  }

  const roles: Record<string, CritxModelRoute> = {
    // OMP session roles
    plan: implementAdd,
    slow: formal,
    task: implement,
    smol: helperFast,
    vision: implementVisual,
    commit: helperFast,
    tiny: helperFast,
    advisor: implementSecurity,
    judge: CRITX_JUDGE_ROUTE,
    // Bundled subagent aliases
    "critx-scout": helperFast,
    "critx-reviewer": implementSecurity,
    "critx-task": implement,
    // Governed CritX roles (`omp/agents/critx-*.md`)
    "critx-coordinator": implementAdd,
    "critx-planner": formal,
    "critx-integrator": implement,
    "critx-memory-custodian": implement,
    "critx-validator": implementSmall,
    "critx-specialist": implementSecurity,
    "critx-discovery": helperFast,
    "critx-critic": criticRoute,
  };

  for (const alias of [...CRITX_SESSION_ROLE_ALIASES, ...CRITX_SUBAGENT_ROLE_ALIASES, ...CRITX_ROLES.map(r => r.agent)]) {
    if (!roles[alias]) {
      throw new OperatorError(`Derived OMP routes for ${preset} omitted required alias ${alias}.`);
    }
  }
  return {
    preset,
    roles,
    subagents: { ...CRITX_BUNDLED_SUBAGENTS },
  };
}

/** Reads and derives OMP routes from `delegation/delegation.toml` using pre-open safe file bounds. */
export function critxReadDelegationRoutes(
  preset: CritxDelegationPreset = CRITX_DEFAULT_DELEGATION_PRESET,
  tablePath = critxDefaultDelegationTablePath(),
): CritxDerivedOmpRoutes {
  const source = readSettings(tablePath);
  if (source === undefined) {
    throw new OperatorError(`Missing delegation table: ${tablePath}. Set CRITX_DELEGATION_CONFIG or restore delegation/delegation.toml.`);
  }
  return critxDeriveOmpRoutesFromTable(source, preset);
}

function critxRolesFreeReviewVariant(
  expected: Readonly<Record<string, CritxModelRoute>>,
  actual: Readonly<Record<string, CritxModelRoute>>,
): CritxAppliedModelRouteVariant | null {
  let free = false;
  for (const [key, expectedRoute] of Object.entries(expected)) {
    const actualRoute = actual[key];
    if (!actualRoute) return null;
    if (expectedRoute.model === actualRoute.model && expectedRoute.thinking === actualRoute.thinking) continue;
    if (!Object.hasOwn(CRITX_REVIEW_ROLE_ALIASES, key)
      || actualRoute.thinking !== expectedRoute.thinking
      || actualRoute.model !== CRITX_FREE_CRITIC_ROUTE_BY_PAID_ROUTE[expectedRoute.model]) {
      return null;
    }
    free = true;
  }
  return free ? "free" : "standard";
}

export type CritxActiveModelRoutes =
  | {
    name: string;
    roles: Readonly<Record<string, CritxModelRoute>>;
    subagents: Readonly<Record<string, string>> | null;
    variant: CritxAppliedModelRouteVariant;
  }
  | { error: string };

function readConfigMapping(directory: string): Record<string, unknown> | undefined {
  for (const candidate of ["config.yml", "config.yaml"]) {
    const file = path.join(directory, candidate);
    const source = readSettings(file);
    if (source === undefined) continue;
    const parsed: unknown = source.trimStart().startsWith("{") ? JSON.parse(source) : Bun.YAML.parse(source);
    if (parsed === null || parsed === undefined) return {};
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new OperatorError(`${file} must contain a YAML mapping at document root.`);
    }
    return parsed as Record<string, unknown>;
  }
  return undefined;
}

/**
 * Read-only inspection of effective OMP `modelRoles` and `task.agentModelOverrides`.
 * Layers any explicit `<projectRoot>/.omp/config.yml` overrides on top of the
 * active OMP profile directory's `config.yml`, without creating or modifying
 * any project `.omp/` directory.
 */
export function critxReadActiveModelRoutes(
  agentDirectory: string,
  projectRoot?: string,
  tablePath?: string,
): CritxActiveModelRoutes {
  try {
    const profileDoc = readConfigMapping(agentDirectory);
    const projectDoc = projectRoot ? readConfigMapping(path.join(projectRoot, ".omp")) : undefined;
    const roles: Record<string, CritxModelRoute> = {};
    const overrides: Record<string, string> = {};

    for (const doc of [profileDoc, projectDoc]) {
      if (!doc) continue;
      if (doc.modelRoles !== undefined) {
        if (!doc.modelRoles || typeof doc.modelRoles !== "object" || Array.isArray(doc.modelRoles)) {
          return { error: "active OMP config modelRoles must be a mapping" };
        }
        for (const [alias, raw] of Object.entries(doc.modelRoles as Record<string, unknown>)) {
          if (typeof raw !== "string") {
            return { error: `modelRoles.${alias} must be a model:thinking selector` };
          }
          const parsed = critxParseRoute(raw);
          if (!parsed) {
            return { error: `modelRoles.${alias} is not a valid model:thinking selector` };
          }
          roles[alias] = parsed;
        }
      }
      const task = doc.task;
      if (task && typeof task === "object" && !Array.isArray(task) && "agentModelOverrides" in task) {
        const rawOverrides = (task as Record<string, unknown>).agentModelOverrides;
        if (rawOverrides !== undefined) {
          if (!rawOverrides || typeof rawOverrides !== "object" || Array.isArray(rawOverrides)) {
            return { error: "task.agentModelOverrides must be a mapping" };
          }
          for (const [agent, alias] of Object.entries(rawOverrides as Record<string, unknown>)) {
            if (typeof alias === "string") overrides[agent] = alias;
          }
        }
      }
    }

    if (Object.keys(roles).length === 0) {
      return { error: "the active OMP profile declares no modelRoles mapping; run sync-settings.ts --apply" };
    }

    let matchedPreset: string | undefined;
    let variant: CritxAppliedModelRouteVariant = "standard";
    try {
      const resolvedTable = tablePath ?? critxDefaultDelegationTablePath();
      if (readSettings(resolvedTable) !== undefined) {
        for (const preset of CRITX_DELEGATION_PRESETS) {
          const derived = critxReadDelegationRoutes(preset, resolvedTable);
          const candidateVariant = critxRolesFreeReviewVariant(derived.roles, roles);
          if (candidateVariant !== null) {
            matchedPreset = preset;
            variant = candidateVariant;
            break;
          }
        }
      }
    } catch {
      // Custom or standalone installations without delegation.toml report "custom".
    }

    const hasBundledSubagents = Object.entries(CRITX_BUNDLED_SUBAGENTS).every(
      ([agent, alias]) => overrides[agent] === alias,
    );
    return {
      name: matchedPreset ?? "custom",
      roles,
      subagents: hasBundledSubagents ? { ...CRITX_BUNDLED_SUBAGENTS } : null,
      variant,
    };
  } catch (error) {
    return { error: diagnostic(error, "Cannot read active OMP model routes.") };
  }
}
