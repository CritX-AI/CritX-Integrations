/**
 * Provider-independent CritX role orchestration.
 *
 * Every governed role definition in `omp/agents/` is stable: it carries a
 * `@critx-*` alias, and OMP expands that alias through `modelRoles` at spawn
 * time. `sync-settings.ts` derives `modelRoles` and `task.agentModelOverrides`
 * from `delegation/delegation.toml` (`default` or `deliberate` preset) and
 * writes them into the OMP profile, so switching presets never touches a role
 * definition or writes unsolicited `.omp/` files into project workspaces. Dispatch needs no rewriting, so this module only observes
 * dispatches, counts spawns against the delegation budget and names the
 * detected model-route family: OpenRouter nests the vendor in the model id,
 * so detection uses the full `provider/modelId` route, never the provider
 * id alone. Eval-bridge spawns are observable but carry no route
 * claim: the agent name lives in executed code, not in tool arguments.
 *
 * `CRITX_ROLES` here is the single source for the role registry that
 * `model-routes.ts` validates every configuration against.
 */

/** In-process roles are spawned through `task`; memory-off roles need their own session. */
export type CritxRoleDispatch = "in-process" | "memory-off-session";

export type CritxRole = {
  agent: string;
  dispatch: CritxRoleDispatch;
  tier: string;
};

export type CritxModelRoute = {
  /** Exact `provider/modelId` selector. */
  model: string;
  /** OMP thinking level for that selector. */
  thinking: string;
};

/** Mirrors `.omp/config.yml` `task.maxConcurrency` and the root Delegation Policy. */
export const CRITX_MAX_CONCURRENT_SUBAGENTS = 2;

/** Provider-independent role registry: identity, dispatch mode and tier only. */
export const CRITX_ROLES: readonly CritxRole[] = [
  { agent: "critx-coordinator", dispatch: "in-process", tier: "Mission scheduling and dependency discipline without write scope." },
  { agent: "critx-planner", dispatch: "in-process", tier: "Resolve uncertainties and freeze the lifecycle plan." },
  { agent: "critx-integrator", dispatch: "in-process", tier: "Clean-cutover implementation across every in-scope caller." },
  { agent: "critx-memory-custodian", dispatch: "in-process", tier: "Retention boundary, profile migration and service recovery decisions." },
  { agent: "critx-validator", dispatch: "in-process", tier: "Precommitted validation and exact native evidence retention." },
  { agent: "critx-specialist", dispatch: "memory-off-session", tier: "Bounded anonymous specialist review." },
  { agent: "critx-discovery", dispatch: "memory-off-session", tier: "Narrow anonymous read-only discovery." },
  { agent: "critx-critic", dispatch: "memory-off-session", tier: "Independent review; the active configuration owns its route." },
];

const ROLE_BY_AGENT: Readonly<Record<string, CritxRole>> = Object.fromEntries(
  CRITX_ROLES.map((role) => [role.agent, role]),
);

/** Resolves a canonical agent name to its role; dispatch input is untrusted, so inherited keys never match. */
export function critxRole(agent: string): CritxRole | undefined {
  return Object.hasOwn(ROLE_BY_AGENT, agent) ? ROLE_BY_AGENT[agent] : undefined;
}

/** A host startup fallback must not silently change a protected review route. */
export function critxProtectedRouteError(
  profile: string | undefined,
  actual: string | null,
  roles: Readonly<Record<string, CritxModelRoute>>,
): string | null {
  if (!profile || critxRole(profile)?.dispatch !== "memory-off-session") return null;
  const expected = roles[profile]?.model;
  if (expected && actual === expected) return null;
  return `${profile} requires ${expected ?? "a configured role route"}; selected ${actual || "no model"}. Authenticate the required provider and start a fresh protected session.`;
}

/**
 * Model family of a full `provider/modelId` route. OpenRouter nests the
 * vendor in the model id (`openrouter/z-ai/glm-5.3`), so the vendor segment
 * is the family; direct providers are their own family. `null` when no route.
 */
export function critxModelFamily(route: string | null | undefined): string | null {
  const value = typeof route === "string" ? route.trim() : "";
  if (value === "") return null;
  const [provider, ...rest] = value.split("/");
  if (provider === "openrouter") return rest[0] ?? "openrouter";
  return provider ?? null;
}

/** Display label for a full model route; unknown families show their own id. */
export function critxRouteLabel(route: string | null | undefined): string {
  const family = critxModelFamily(route);
  if (family === null) return "no model";
  if (family === "openai-codex") return "Codex";
  if (family === "anthropic") return "Claude";
  if (family === "z-ai") return "GLM";
  return family;
}

/** Memory-off role routes for one model-route configuration. */
export function critxMemoryOffRoleRoutes(
  roles: Readonly<Record<string, CritxModelRoute>>,
): string[] {
  return CRITX_ROLES
    .filter((role) => role.dispatch === "memory-off-session")
    .map((role) => {
      const route = roles[role.agent];
      return `${role.agent}: ${route ? `${route.model}:${route.thinking}` : "unmapped"}`;
    });
}

export type CritxSpawnObservation = {
  /** Canonical role name, or `null` for a non-CritX or unnamed agent. */
  role: string | null;
  /** Agent definition actually dispatched. */
  agent: string | null;
};

export type CritxOrchestrationSnapshot = {
  /** Full `provider/modelId` route of the active model, or `null` when none is selected. */
  modelRoute: string | null;
  /** Slug of the applied model-route configuration, or `null` before it is known. */
  configuration: string | null;
  label: string;
  /** Observed dispatch calls (`task` batches and eval-bridge spawn calls). */
  dispatches: number;
  /** Observed subagent spawns. */
  spawned: number;
  /** Observed governed CritX role spawns. */
  roleSpawned: number;
  /** Dispatch calls above `CRITX_MAX_CONCURRENT_SUBAGENTS`. */
  overBudget: number;
};

function taskItems(input: unknown): Record<string, unknown>[] | null {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
  if (!("tasks" in input)) return null;
  const tasks: unknown = input.tasks;
  if (!Array.isArray(tasks)) return null;
  const items: Record<string, unknown>[] = [];
  for (const item of tasks) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
    items.push(item as Record<string, unknown>);
  }
  return items;
}

/** Observes every governed CritX role in a `task` batch. Dispatch input is never rewritten. */
export function observeCritxTaskSpawns(input: unknown): CritxSpawnObservation[] {
  const items = taskItems(input);
  if (!items) return [];
  return items.map((item) => {
    const agent = typeof item.agent === "string" ? item.agent : null;
    return { role: agent === null ? null : critxRole(agent)?.agent ?? null, agent };
  });
}

const EVAL_SPAWN = /\b(?:agent|workpool)\s*\(/gu;
const EVAL_AGENT_NAME = /\bagent\s*[:=]\s*(?:"|')(critx-[a-z0-9-]{1,48})(?:"|')/gu;

/**
 * Eval-bridge spawns are observable but carry no route claim: the agent name
 * lives in executed code, not in tool arguments. Count them so the rail never
 * claims a route it did not apply.
 */
export function observeCritxEvalSpawns(input: unknown): CritxSpawnObservation[] {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return [];
  if (!("code" in input)) return [];
  const code: unknown = input.code;
  if (typeof code !== "string" || code === "") return [];
  const calls = code.match(EVAL_SPAWN)?.length ?? 0;
  if (calls === 0) return [];
  const spawns = [...code.matchAll(EVAL_AGENT_NAME)].map((match) => ({
    role: critxRole(match[1])?.agent ?? null,
    agent: match[1],
  }));
  for (let index = spawns.length; index < calls; index++) {
    spawns.push({ role: null, agent: null });
  }
  return spawns;
}

/** Counts only spawns actually observed through tool execution. */
export class CritxOrchestrationTracker {
  #dispatches = 0;
  #spawned = 0;
  #roleSpawned = 0;
  #overBudget = 0;
  #modelRoute: string | null = null;
  #configuration: string | null = null;

  reset(): void {
    this.#dispatches = 0;
    this.#spawned = 0;
    this.#roleSpawned = 0;
    this.#overBudget = 0;
  }

  observeModelRoute(route: string | null | undefined): void {
    this.#modelRoute = typeof route === "string" && route !== "" ? route : null;
  }

  /** Observes the applied model-route configuration slug. */
  observeConfiguration(configuration: string | null | undefined): void {
    this.#configuration = typeof configuration === "string" && configuration !== "" ? configuration : null;
  }

  /** Observes one tool call. Dispatch input is never rewritten: aliases resolve in the harness. */
  observe(toolName: string, input: unknown, route: string | null | undefined): void {
    this.observeModelRoute(route);
    if (toolName === "task") {
      this.#record(observeCritxTaskSpawns(input));
    } else if (toolName === "eval") {
      this.#record(observeCritxEvalSpawns(input));
    }
  }

  #record(spawns: readonly CritxSpawnObservation[]): void {
    if (spawns.length === 0) return;
    this.#dispatches++;
    this.#spawned += spawns.length;
    if (spawns.length > CRITX_MAX_CONCURRENT_SUBAGENTS) this.#overBudget++;
    for (const spawn of spawns) {
      if (spawn.role !== null) this.#roleSpawned++;
    }
  }

  snapshot(): CritxOrchestrationSnapshot {
    return {
      modelRoute: this.#modelRoute,
      configuration: this.#configuration,
      label: critxRouteLabel(this.#modelRoute),
      dispatches: this.#dispatches,
      spawned: this.#spawned,
      roleSpawned: this.#roleSpawned,
      overBudget: this.#overBudget,
    };
  }
}

/**
 * One-line role-orchestration summary for the session contract.
 * It names the detected model-route family, reports the route
 * source CritX applied and the spawns it observed; it is not durable
 * workflow orchestration and never claims a subagent result.
 */
export function critxOrchestrationSummary(snapshot: CritxOrchestrationSnapshot): string {
  const route = `${snapshot.label} · governed roles resolve through the active model-route configuration`;
  if (snapshot.spawned === 0) {
    return `Role orchestration: ${route} · no subagent spawn observed in this session run`;
  }
  const exceptions = snapshot.overBudget > 0
    ? [` · ${snapshot.overBudget} over the ${CRITX_MAX_CONCURRENT_SUBAGENTS}-subagent budget`]
    : [];
  return `Role orchestration: ${route} · ${snapshot.spawned} spawned (${snapshot.roleSpawned} governed roles) in ${snapshot.dispatches} dispatches${exceptions.join("")}`;
}
