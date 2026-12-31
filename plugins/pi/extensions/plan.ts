import { execFile } from "node:child_process";
import { open, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { promisify } from "node:util";
import { binaryOnPath, object } from "./resident.ts";

const MAX_PLAN = 16 * 1024 * 1024;
const UNCHECKED = "Plan check: could not be examined. Run critx-runners check RECORD locally.";
type Notice = { text: string; level: "info" | "warning" };

function detail(error: unknown): string {
  if (!object(error) || !Number.isInteger(error.code)) return UNCHECKED;
  const violation = error.code === 1;
  const prefix = violation ? "Plan check: does not hold" : "Plan check: could not be examined";
  for (const stream of [error.stdout, error.stderr]) {
    if (typeof stream !== "string") continue;
    try {
      const result: unknown = JSON.parse(stream);
      if (!object(result) || (result.exit !== undefined && result.exit !== error.code)) continue;
      const body = object(result.detail) ? result.detail : result;
      const rows = body[violation ? "violations" : "refusals"];
      const first = result.error ?? (Array.isArray(rows) ? rows[0] : undefined);
      if (!object(first)) continue;
      const { code, key, pointer } = first;
      const printable = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 512
        && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(v);
      const fields = [
        printable(code) && /^[a-zA-Z0-9_.-]{1,96}$/.test(code) && code,
        printable(key) && !key.startsWith("/") && !/[:\\]/.test(key) && !key.split("/").includes("..") && key,
        printable(pointer) && pointer.startsWith("/") && pointer,
      ].filter(Boolean);
      if (fields.length === 0) continue;
      return prefix + ": " + fields.join(" ") + ". Inspect the saved plan and its bound files.";
    } catch { /* Never display arbitrary runner output. */ }
  }
  return prefix + ". Run critx-runners check RECORD locally.";
}

async function eligible(path: string): Promise<boolean> {
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_PLAN) return false;
  const file = await open(path, "r");
  try {
    const bytes = Buffer.alloc(info.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used !== info.size) return false;
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)));
    return object(value) && value.format === "critx.plan/1";
  } finally { await file.close(); }
}

export async function planNotice(path: unknown, cwd: string, manual = false): Promise<Notice | undefined> {
  const warning = (text: string): Notice => ({ text, level: "warning" });
  if (process.env.CRITX_HOOKS === "off") return manual ? warning("Plan checks disabled by CRITX_HOOKS=off.") : undefined;
  try {
    if (typeof path !== "string" || path.length > 4096 || !path.toLowerCase().endsWith(".json") || !isAbsolute(cwd)) throw new Error();
    const record = resolve(cwd, path);
    if (!await eligible(record)) throw new Error();
    const binary = binaryOnPath("critx-runners");
    if (!binary) return manual ? warning("Install critx-runners on an absolute PATH entry.") : undefined;
    try {
      await promisify(execFile)(binary, ["check", record], { timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 65536 });
      return manual ? { text: "Plan check passed.", level: "info" } : undefined;
    } catch (error) { return warning(detail(error)); }
  } catch {
    return manual ? warning("Select a readable critx.plan/1 JSON file up to 16 MiB.") : undefined;
  }
}

export async function editedPlan(event: { toolName: string; input: unknown; isError: boolean }, cwd: string) {
  if (event.isError || !["write", "edit"].includes(event.toolName) || !object(event.input)) return;
  return planNotice(event.input.path, cwd);
}
