import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { getActiveProfile } from "@oh-my-pi/pi-utils/dirs";
import { protectedMemoryProfile } from "./memory-policy.ts";

export function findTool(name: "critx-workflow" | "critx-runners"): string | undefined {
  const win = process.platform === 'win32';
  const exe = win ? name + '.exe' : name;
  for (let entry of (process.env.PATH ?? '').split(delimiter)) {
    if (!entry) continue;
    if (win && entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) {
      entry = entry.slice(1, -1);
      if (!entry) continue;
    }
    if (!isAbsolute(entry) || (win && !/^(?:[a-zA-Z]:[\\/]|\\\\)/u.test(entry))) continue;
    const candidate = join(entry, exe);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch { continue; }
  }
  return undefined;
}

export function enabled() {
  return !protectedMemoryProfile(process.env, getActiveProfile()) && process.env.CRITX_HOOKS !== "off"
    && !["none", "off"].includes(process.env.CRITX_MEMORY_MODE?.trim().toLowerCase() ?? "");
}

export function assigned() {
  return "CRITX_WRITE_FENCE" in process.env || "CRITX_WRITE_FENCE_SHA256" in process.env;
}

function request(cwd: string, operation: "brief" | "affected" | "pre-tool" | "post-tool", input?: string) {
  const binary = findTool("critx-workflow");
  const bound = process.env.CRITX_WORKTREE_ROOT;
  if (!binary || !isAbsolute(cwd) || !enabled() ||
      (assigned() || bound) && realpathSync(bound || process.cwd()) !== realpathSync(cwd)) throw Error();
  const options = { cwd, input, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 } as const;
  const result = operation === "brief"
    ? spawnSync(binary, ["repo-graph", "brief", "--root", cwd], options)
    : operation === "affected"
      ? spawnSync(binary, ["verify", "--incremental", "--plan-only", "--json", "--root", cwd], options)
      : operation === "pre-tool"
        ? spawnSync(binary, ["host", "hook", "pre-tool", "--host", "agy", "--root", cwd], options)
        : spawnSync(binary, ["host", "hook", "post-tool", "--host", "agy", "--root", cwd], options);
  if (result.error || result.status !== 0) throw Error();
  return JSON.parse(result.stdout);
}

export function view(cwd: string, operation: "brief" | "affected"): string {
  const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
  try {
    if (operation === "brief") {
      const row = request(cwd, operation);
      if (row.format === "critx.repo-brief/1" && hash(row.manifest_sha256) && Array.isArray(row.checks) && row.checks.length <= 32) {
        return `Snapshot ${row.manifest_sha256} current. Checks: ${row.checks.length}. Retrieve with critx_repo_graph action=brief.`;
      }
    } else {
      const plan = request(cwd, operation);
      if (plan.incremental === true && hash(plan.snapshot) && Array.isArray(plan.cells) && Array.isArray(plan.changed)) {
        return `Snapshot ${plan.snapshot}. ${plan.changed.length} changed keys, ${plan.cells.length} affected cells. Preview only. Inspect critx_workflow_verify action=plan.`;
      }
    }
  } catch { /* No repository text in notices. */ }
  return "Snapshot stale or unavailable. Check Workflow and the current worktree.";
}

export function fileEvent(event: { toolName: string; input: unknown }, cwd: string, before: boolean) {
  if (before && !assigned()) return;
  if (!["edit", "write"].includes(event.toolName)) {
    if (before && !["read", "find", "ls", "grep", "context_search", "context_expand"].includes(event.toolName)) throw Error();
    return;
  }
  const input = event.input;
  if (!input || typeof input !== "object" || Array.isArray(input) || !("path" in input) || !isAbsolute(cwd)) throw Error();
  if (before && (!process.env.CRITX_WRITE_FENCE || !/^[0-9a-f]{64}$/.test(process.env.CRITX_WRITE_FENCE_SHA256 ?? ""))) throw Error();
  const root = realpathSync(cwd);
  const paths = [input.path];
  if ("move" in input && input.move !== undefined && input.move !== null) paths.push(input.move);
  const outside = (key: string) => !key || key === ".." || key.startsWith(".." + sep) || isAbsolute(key);
  for (const name of paths) {
    if (typeof name !== "string" || !name || Buffer.byteLength(name) > 4096 || name.split(/[\\/]/).includes("..")) throw Error();
    let key = relative(cwd, resolve(cwd, name));
    if (outside(key)) key = relative(root, resolve(root, name));
    if (outside(key)) throw Error();
    const path = join(root, key);
    for (let parent = path; parent !== root && parent !== dirname(parent); parent = dirname(parent)) {
      const stat = lstatSync(parent, { throwIfNoEntry: false });
      if (stat && (stat.isSymbolicLink() || parent === path && !stat.isFile())) throw Error();
    }
    const body = JSON.stringify({toolCall: {name: "write_file", args: {Path: path}}});
    const result = request(root, before ? "pre-tool" : "post-tool", body);
    if (!result || typeof result !== "object" || Array.isArray(result) || Object.keys(result).length) throw Error();
  }
}
