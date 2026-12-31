import { execFile, spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { HASH, object, workflowBinary } from "./resident.ts";
import { isolated } from "./session.ts";

const HANDLE = "Retrieve with critx_repo_graph action=brief.";
export const REFUSAL = "Write refused. Use a scoped edit in the assigned worktree. Return shared paths to the finalizer.";

export function fenced() {
  return "CRITX_WRITE_FENCE" in process.env || "CRITX_WRITE_FENCE_SHA256" in process.env;
}

function workspace(cwd: string) {
  const root = realpathSync(cwd);
  const binding = process.env.CRITX_WORKTREE_ROOT;
  if (!isAbsolute(cwd) || ((binding || fenced()) && root !== realpathSync(binding || process.cwd()))) throw Error();
  return root;
}

export async function orientation(cwd: string) {
  try {
    const root = workspace(cwd);
    const { stdout } = await promisify(execFile)(workflowBinary(), ["repo-graph", "brief", "--root", root],
      { cwd: root, timeout: 5000, killSignal: "SIGKILL", maxBuffer: 8193 });
    const data = JSON.parse(stdout);
    if (data.format !== "critx.repo-brief/1" || typeof data.manifest_sha256 !== "string" ||
        !HASH.test(data.manifest_sha256) || !Array.isArray(data.checks) || data.checks.length > 32) throw Error();
    return `Snapshot ${data.manifest_sha256} current. Checks: ${data.checks.length}. ${HANDLE}`;
  } catch { return "Snapshot stale or unavailable. " + HANDLE; }
}

type Tool = { toolName: string; input: unknown };
export function mutation(event: Tool, cwd: string, before: boolean) {
  if (before && !fenced()) return;
  if (!["edit", "write"].includes(event.toolName)) {
    if (before && !["read", "find", "ls", "grep", "context_search", "context_expand"].includes(event.toolName)) throw Error();
    return;
  }
  if (isolated() || process.env.CRITX_HOOKS === "off" ||
      (before && (!process.env.CRITX_WRITE_FENCE || !HASH.test(process.env.CRITX_WRITE_FENCE_SHA256 ?? "")))) throw Error();
  const root = workspace(cwd);
  const name = object(event.input) && event.input.path;
  if (typeof name !== "string" || !name || Buffer.byteLength(name) > 4096 || name.split(/[\\/]/).includes("..")) throw Error();
  const outside = (key: string) => !key || key === ".." || key.startsWith(".." + sep) || isAbsolute(key);
  let key = relative(cwd, resolve(cwd, name));
  if (outside(key)) key = relative(root, resolve(root, name));
  if (outside(key)) throw Error();
  const path = join(root, key);
  for (let parent = path; parent !== root && parent !== dirname(parent); parent = dirname(parent)) {
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || parent === path && !stat.isFile())) throw Error();
  }
  // Request the JSON file-event dialect. An empty stream cannot grant access.
  const input = JSON.stringify({ toolCall: { name: "write_file", args: { Path: path } } });
  const result = spawnSync(workflowBinary(), ["host", "hook", before ? "pre-tool" : "post-tool", "--host", "agy", "--root", root],
    { input, cwd: root, encoding: "utf8", timeout: 4000, killSignal: "SIGKILL", maxBuffer: 65536 });
  if (result.status !== 0 || result.error || result.stdout.trim() !== "{}") throw Error();
}
