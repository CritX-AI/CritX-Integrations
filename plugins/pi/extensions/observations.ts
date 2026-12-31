import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { capture, encode, HASH, object, type Request } from "./resident.ts";

const THRESHOLD = 4096;
export const MAX_PAGE = 16_384;
const MAX_QUERY = 1024;
const BUILTINS = new Set(["read", "bash", "powershell", "grep", "find", "ls"]);

function clipped(event: ToolResultEvent, output: string, bytes: number) {
  const d = event.details;
  if (object(d) && (d.truncated === true || (object(d.truncation) && d.truncation.truncated === true))) return true;
  if (/\[(?:Output truncated|Showing (?:lines|last)|[^\]\n]{0,80}(?:limit reached|truncated to ))/i.test(output)) return true;
  if (!BUILTINS.has(event.toolName)) return false;
  if (bytes >= 50 * 1024) return true;
  let lines = 1;
  for (const char of output) if (char === "\n" && ++lines >= 2000) return true;
  return false;
}

export async function externalize(event: ToolResultEvent, request: Request) {
  if (event.content.length > 10_000) throw new Error("context_limit");
  let bytes = 0;
  const text: string[] = [];
  for (const block of event.content) {
    if (block.type === "text") text.push(block.text);
    bytes += Buffer.byteLength(block.type === "text" ? block.text : block.data);
    if (bytes > 8 * 1024 * 1024) throw new Error("context_limit");
  }
  if (bytes <= THRESHOLD) return;
  const output = text.join("");
  const completeness = clipped(event, output, bytes) ? "HostVisibleOnly" : "Complete";
  const { toolName, toolCallId, content, isError } = event;
  const ref = await capture(request, [{ role: "toolResult", toolName, toolCallId, content, isError, completeness }]);
  // Bound even the fully escaped representation. The digest covers Workflow's
  // canonical observation, including the block boundaries and disposition.
  const preview = encode({
    kind: "observation", manifest: ref.manifest, raw_sha256: ref.raw_sha256, bytes, capture_bytes: ref.bytes,
    completeness, head: output.slice(0, 128).replace(/[\uD800-\uDBFF]$/, ""),
    tail: output.slice(-128).replace(/^[\uDC00-\uDFFF]/, ""), retrieval: "context_search / context_expand",
  }, 2048);
  // Pi drops structuredContent when content changes unless explicitly retained.
  return { content: [{ type: "text" as const, text: preview }], details: event.details, structuredContent: event.structuredContent };
}

export type Search = { query: string; session?: string; limit?: number };
export type Expand = { chunk: string; offset?: number; before?: number; after?: number; max_bytes?: number };

function integer(n: number, min: number, max: number) {
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error("context_limit");
  return n;
}

export function validQuery(query: unknown): query is string {
  return typeof query === "string" && Buffer.byteLength(query) <= MAX_QUERY && query.trim().length > 0;
}

export async function search(request: Request, id: string, { query, session, limit = 5 }: Search) {
  if (!validQuery(query) || (session !== undefined && session !== id)) throw new Error("invalid_search");
  return request({ action: "search", query, session: id, limit: integer(limit, 1, 200) });
}

// Expand a byte window around offset. Only Workflow resolves a manifest and
// authenticates chunks. A partial UTF-8 character is display-only, never evidence.
export async function expand(request: Request, { chunk, offset = 0, before = 0, after, max_bytes = 2048 }: Expand) {
  if (typeof chunk !== "string" || !HASH.test(chunk)) throw new Error("invalid_manifest");
  integer(offset, 0, 8 * 1024 * 1024 - 1);
  integer(max_bytes, 1, MAX_PAGE);
  const preceding = Math.min(integer(before, 0, MAX_PAGE - 1), max_bytes - 1, offset);
  const start = offset - preceding;
  const limit = after === undefined ? max_bytes : Math.min(max_bytes, preceding + 1 + integer(after, 0, MAX_PAGE - 1));
  const { evidence, bytes, next_offset } = await request({ action: "peek", fold_id: chunk, offset: start, limit });
  if (!object(evidence) || evidence.kind !== "authenticated_range" || evidence.manifest !== chunk
    || evidence.offset !== start || !Array.isArray(bytes) || bytes.length <= preceding || bytes.length > limit
    || evidence.bytes !== bytes.length || !bytes.every(n => Number.isInteger(n) && n >= 0 && n <= 255)
    || !(next_offset === null || next_offset === start + bytes.length)) throw new Error("invalid_range");
  return { text: Buffer.from(bytes).toString("utf8"), evidence, next_offset };
}
