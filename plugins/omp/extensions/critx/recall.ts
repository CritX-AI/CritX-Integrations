import { memoryObject } from "./native-memory-config.ts";
import { isMemoryToolName } from "./memory-policy.ts";

type Request = (op: Record<string, unknown> & { action: string }) => Promise<Record<string, unknown>>;
type Search = { query: string; session?: string | null; limit?: number | null };
type Expand = { chunk: string; offset?: number | null; before?: number | null; after?: number | null; max_bytes?: number | null };
export const PAGE = 16_384;
export const MANIFEST = /^[a-f0-9]{64}$/u;

function integer(value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error("context_limit");
  return value;
}

export async function search(request: Request, id: string, params: Search) {
  const { query, session } = params;
  if (typeof query !== "string" || !query.trim() || Buffer.byteLength(query) > 1024
    || (session != null && session !== id)) throw new Error("invalid_search");
  const limit = integer(params.limit ?? 5, 1, 200);
  const result = await request({ action: "search", query, session: id, limit });
  if (!Array.isArray(result.hits) || result.hits.length > limit || Buffer.byteLength(JSON.stringify(result)) > 131072) {
    throw new Error("invalid_hits");
  }
  return result;
}

export async function expand(request: Request, params: Expand) {
  const { chunk, after } = params;
  if (typeof chunk !== "string" || !MANIFEST.test(chunk)) throw new Error("invalid_manifest");
  const offset = integer(params.offset ?? 0, 0, 8 * 1024 * 1024 - 1);
  const budget = integer(params.max_bytes ?? 2048, 1, PAGE);
  const preceding = Math.min(integer(params.before ?? 0, 0, PAGE - 1), offset, budget - 1);
  const start = offset - preceding;
  const limit = after == null ? budget : Math.min(budget, preceding + 1 + integer(after, 0, PAGE - 1));
  const { bytes, next_offset, evidence } = await request({ action: "peek", fold_id: chunk, offset: start, limit });
  if (!memoryObject(evidence) || evidence.kind !== "authenticated_range" || evidence.manifest !== chunk
    || evidence.offset !== start || !Array.isArray(bytes) || bytes.length <= preceding || bytes.length > limit
    || evidence.bytes !== bytes.length || !bytes.every(n => Number.isInteger(n) && n >= 0 && n <= 255)
    || !(next_offset === null || next_offset === start + bytes.length)) throw new Error("invalid_range");
  return { text: Buffer.from(bytes).toString("utf8"), evidence, next_offset };
}

// Explicit reads already point into the bound archive. Keep their results
// intact instead of asking the model to expand an expansion.
export function captureTool(name: string): boolean {
  return !isMemoryToolName(name);
}
