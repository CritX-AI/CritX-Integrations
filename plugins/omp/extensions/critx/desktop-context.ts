import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { getActiveProfile } from "@oh-my-pi/pi-utils/dirs";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { readNativeMemoryConfiguration } from "./native-memory-config.ts";
import { nativeProjectStartup } from "./native-memory.ts";

export const CONTEXT_STATUS_REQUEST = "ai.critx.context.status";
export const CONTEXT_STATUS_CHANGED = "ai.critx.context.changed";

export type CritxArchiveStats = {
  records: number;
  logical_bytes: number;
  source_bytes: number;
  allocated_bytes: number;
  files: number;
  free_bytes: number;
  total_bytes: number;
  free_inodes: number;
  total_inodes: number;
  growth_bytes_per_second: number | null;
  indexing: boolean;
  warnings: string[];
};

/** Metadata only: no archived messages, memory bodies, paths, or credentials. */
export type CritxContextStatus = {
  state: "ready" | "inactive" | "unavailable";
  reason?: string;
  stats?: CritxArchiveStats;
  forceNext?: boolean;
  projection?: { changed: boolean; folds: number };
  warning?: string;
};

export type CritxContextStatusRequest = {
  ctx: ExtensionContext;
  read?: () => Promise<CritxContextStatus>;
};

export async function readContextStatus(pi: ExtensionAPI, ctx: ExtensionContext): Promise<CritxContextStatus> {
  const request: CritxContextStatusRequest = { ctx };
  // EventBus invokes listeners synchronously up to their first await. The
  // adapter lends its existing bounded status reader; it still owns storage.
  pi.events.emit(CONTEXT_STATUS_REQUEST, request);
  if (!request.read) return { state: "unavailable", reason: "context extension not loaded" };
  try {
    return await request.read();
  } catch {
    return { state: "unavailable", reason: "archive status unavailable; use /critx context status" };
  }
}

/** Admission is not storage readiness or an integrity/authority claim. */
export async function readMemoryStatus(ctx: ExtensionContext): Promise<string> {
  let admitted = false;
  try { admitted = readNativeMemoryConfiguration(getAgentDir(), getActiveProfile(), process.env, ctx.cwd) !== undefined; } catch { /* Invalid selection remains unavailable. */ }
  let backend = "unknown";
  try { backend = (await ctx.memory?.status())?.backend ?? "unknown"; } catch { /* Metadata unavailable. */ }
  let project = "off";
  if (admitted && backend === "off") {
    try { nativeProjectStartup({ agentDirectory: getAgentDir(), activeProfile: getActiveProfile(), cwd: ctx.cwd, backend }); project = "registered (resident binding checked per call)"; }
    catch { project = "unavailable (missing/changed/unresolved registration)"; }
  }
  return `Workflow native memory ${admitted ? "admitted" : "off"} · host backend ${backend} · raw host-session context separate · project-curated ${project}`;
}

export function archiveSummary(status: CritxContextStatus): string {
  if (status.state !== "ready") {
    return `LCM ${status.state} · ${status.reason?.replace(/^inactive: /u, "") ?? "use /critx context status"}`;
  }
  const stats = status.stats;
  if (!stats) return `LCM ready · Workflow native metadata · fold ${status.forceNext ? "armed" : "auto"} · no integrity claim`;
  return `LCM ${stats.indexing ? "indexing" : "ready"} · ${stats.records} indexed roots · ${stats.allocated_bytes} B allocated · ${stats.free_bytes} B free · ${stats.free_inodes} free inodes · growth ${stats.growth_bytes_per_second === null ? "unknown" : `${stats.growth_bytes_per_second} B/s`} · fold ${status.forceNext ? "armed" : "auto"}${status.warning || stats.warnings.length ? " · warning: /critx context status" : ""}`;
}

export function contextUsageSummary(ctx: ExtensionContext): string {
  const usage = ctx.getContextUsage();
  const capacity = usage?.contextWindow ?? ctx.models.current()?.contextWindow;
  if (!capacity) return "Context capacity unavailable";
  const limit = capacity.toLocaleString("en-US");
  if (!usage) return `Context usage unavailable / ${limit} tokens`;
  return `Context ${usage.tokens.toLocaleString("en-US")} / ${limit} tokens · ${usage.percent.toFixed(1)}%`;
}
