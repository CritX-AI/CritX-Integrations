import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { OperatorError, reportFailure } from "./file-operations.ts";

const PROTECTED_PROFILES: Readonly<Record<string, true>> = {
  "critx-critic": true,
  "critx-discovery": true,
  "critx-specialist": true,
};

export function protectedMemoryProfile(environment: NodeJS.ProcessEnv = process.env, activeProfile?: string): boolean {
  return Object.hasOwn(PROTECTED_PROFILES, activeProfile ?? "") ||
    Object.hasOwn(PROTECTED_PROFILES, environment.OMP_PROFILE ?? "") || Object.hasOwn(PROTECTED_PROFILES, environment.PI_PROFILE ?? "");
}

/** One terminal predicate for admission and the effective-backend fence.
 * Environment can narrow operator configuration, never positively admit it. */
export function nativeMemoryDisabled(environment: NodeJS.ProcessEnv, activeProfile?: string): boolean {
  const mode = environment.CRITX_MEMORY_MODE?.trim().toLowerCase();
  return protectedMemoryProfile(environment, activeProfile)
    || mode !== undefined && mode !== "native"
    || environment.CRITX_NATIVE_MEMORY !== undefined && environment.CRITX_NATIVE_MEMORY !== "on";
}
export function nativeMemoryAdmitted(environment: NodeJS.ProcessEnv = process.env, activeProfile?: string, configured = false): boolean {
  return configured && !nativeMemoryDisabled(environment, activeProfile);
}

const MEMORY_TOOLS = ["context_search", "context_expand", "critx_context", "critx_memory", "recall", "retain", "reflect"];

export function isMemoryToolName(name: unknown): boolean {
  return typeof name === "string" && (MEMORY_TOOLS.includes(name)
    || name.startsWith("mcp__") && MEMORY_TOOLS.some(tool => name.endsWith("_" + tool)));
}

/** Native extension-owned and namespaced MCP memory results are not admissible
 * in none/off. Refuse the turn rather than hiding an incomplete tool group or
 * silently admitting snippets left in a parent/previously enabled context. */
export function assertNoInheritedMemory(messages: readonly unknown[]): void {
  for (const message of messages) {
    if (message === null || typeof message !== "object") continue;
    const value = message as Record<string, unknown>;
    if (value.role === "custom" && ["critx-context-fold", "critx-memory", "critx-memory-snippet"].includes(String(value.customType))
      || value.role === "toolResult" && isMemoryToolName(value.toolName)) {
      throw new Error("Inherited memory content is forbidden in native none/off sessions.");
    }
    if (value.role === "assistant" && Array.isArray(value.content)
      && value.content.some((block) => block !== null && typeof block === "object"
        && block.type === "toolCall" && isMemoryToolName(block.name))) {
      throw new Error("Inherited memory tool calls are forbidden in native none/off sessions.");
    }
  }
}

/** Reject alternate settings inputs before querying memory or allowing a turn. */
export function assertProtectedMemoryEnvironment(environment: NodeJS.ProcessEnv = process.env, activeProfile?: string): void {
  if (!protectedMemoryProfile(environment, activeProfile)) return;
  if (environment.PI_CONFIG_FILES?.trim()) {
    throw new OperatorError("Protected memory-off profiles forbid PI_CONFIG_FILES; select the registered profile without extra configuration layers.");
  }
  for (const name of ["OMP_MEMORY_BACKEND", "PI_MEMORY_BACKEND"]) {
    const value = environment[name];
    if (value !== undefined && value !== "" && value.trim().toLowerCase() !== "off") {
      throw new OperatorError(`Protected memory-off profiles forbid ${name} overrides other than off.`);
    }
  }
}

/** Effective host status also catches project/CLI layers that override profile YAML. */
export async function assertProtectedMemoryOff(ctx: ExtensionContext, activeProfile?: string): Promise<void> {
  assertProtectedMemoryEnvironment(process.env, activeProfile);
  if (!nativeMemoryDisabled(process.env, activeProfile)) return;
  const status = await ctx.memory?.status();
  if (status?.backend !== "off") {
    throw new Error("Protected memory-off profile has no confirmed off backend. Stop and start a fresh protected session; do not reuse this session for independent review.");
  }
}


/** Enforce in session_start/before_agent_start, not the guarded module factory.
 * OMP contains factory exceptions/exits by unloading the extension; doing this
 * there would remove the policy instead of stopping the protected session.
 * A graceful shutdown is not a pre-prompt fence in print mode. */
export async function enforceProtectedMemoryOff(ctx: ExtensionContext, activeProfile?: string): Promise<void> {
  try {
    await assertProtectedMemoryOff(ctx, activeProfile);
  } catch {
    reportFailure("critx_protected_memory_rejected", "Protected memory-off policy or effective backend is not confirmed; start a fresh correctly configured session.", 2);
    process.exit(2);
  }
}

/** Backend-off is necessary to exclude dual injection, but never sufficient
 * for native admission. Unknown effective host state is not a positive off. */
export async function assertNativeMemoryBackendOff(ctx: ExtensionContext, activeProfile?: string, environment: NodeJS.ProcessEnv = process.env, configured = false): Promise<void> {
  if (!nativeMemoryDisabled(environment, activeProfile) && !nativeMemoryAdmitted(environment, activeProfile, configured)) return;
  if ((await ctx.memory?.status())?.backend !== "off") throw new Error("Native candidate requires a confirmed effective host backend off; dual-memory injection is forbidden.");
}
export async function enforceNativeMemoryBackendOff(ctx: ExtensionContext, activeProfile?: string, configured = false): Promise<void> {
  try { await assertNativeMemoryBackendOff(ctx, activeProfile, process.env, configured); }
  catch { reportFailure("critx_native_memory_rejected", "Effective host backend is not confirmed off; no native state is admitted. Check the active profile.", 2); process.exit(2); }
}
