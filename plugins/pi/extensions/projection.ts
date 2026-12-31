import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { capture, encode, object, reference, type Capture, type Request } from "./resident.ts";

type Span = { start: number; ref: Capture };

function projectedPrefix(messages: AgentMessage[], spans: Span[]): AgentMessage[] {
  const projected: AgentMessage[] = [];
  let at = 0;
  for (const { start, ref } of spans) {
    projected.push(...messages.slice(at, start), {
      role: "custom", customType: "critx-context-fold", display: false, timestamp: 0,
      content: `[Archived observation: ${ref.messages} messages, ${ref.bytes} bytes, context_expand chunk=${ref.manifest}]`,
      details: { fold_id: ref.manifest, capture: ref },
    });
    at = start + ref.messages;
  }
  return projected;
}

// Keep Workflow's span decisions only while the host prefix is byte-identical.
// Pi maps custom text to a user turn. Only fixed labels and validated metadata
// may cross that boundary, never returned text, anchors, or retrieved bytes.
export class FoldProjection {
  private prefix = "";
  private through = 0;
  private spans: Span[] = [];
  private previous = "";
  private capacity = 0;

  async apply(messages: AgentMessage[], capacity: number, request: Request): Promise<AgentMessage[]> {
    if (!messages.length) return messages;
    if (messages.length > 10_000 || !Number.isSafeInteger(capacity) || capacity < 1) throw new Error("context_limit");
    const source = encode(messages, 8 * 1024 * 1024);
    if (source !== this.previous || capacity !== this.capacity) {
      const append = source.startsWith(this.prefix) && messages.length >= this.through && capacity === this.capacity;
      const spans = append ? [...this.spans] : [];
      let at = append ? this.through : 0;
      const suffix = messages.slice(at);
      if (suffix.length) {
        // Workflow sees only the suffix. Charge the kept messages and Pi's own
        // markers at four UTF-8 bytes per token against its 70% high-water mark.
        const prefixTokens = at ? Math.ceil(Buffer.byteLength(encode(projectedPrefix(messages, spans))) / 4) : 0;
        const original = await capture(request, suffix, false);
        const result = await request({
          action: "fold", fold_id: original.manifest, capacity: Math.max(1, capacity - prefixTokens),
          force: prefixTokens >= capacity * 0.7,
        });
        const { folds, changed } = result;
        if (!Array.isArray(result.messages) || result.messages.length > suffix.length
          || !Array.isArray(folds) || changed !== (folds.length > 0)) throw new Error("invalid_fold");
        let index = 0;
        for (const item of result.messages) {
          if (!object(item) || at >= messages.length) throw new Error("invalid_fold");
          if (item.role === "custom" && item.customType === "critx-context-fold") {
            const ref = folds[index];
            const original = messages[at];
            const id = object(item.details) ? item.details.fold_id : undefined;
            if (original.role === "custom" && original.customType === item.customType
              && object(original.details) && original.details.fold_id === id) {
              at++;
              continue;
            }
            if (!reference(ref) || id !== ref.manifest) throw new Error("invalid_fold");
            spans.push({ start: at, ref });
            at += ref.messages;
            index++;
          } else at++;
        }
        if (at !== messages.length || index !== folds.length) throw new Error("invalid_fold");
      }
      const last = spans.at(-1);
      this.through = last ? last.start + last.ref.messages : 0;
      this.prefix = last ? JSON.stringify(messages.slice(0, this.through)).slice(0, -1) : "";
      this.previous = source;
      this.capacity = capacity;
      this.spans = spans;
    }
    if (!this.spans.length) return messages;
    return projectedPrefix(messages, this.spans).concat(messages.slice(this.through));
  }
}
