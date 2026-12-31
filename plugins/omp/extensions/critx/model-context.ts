import type { Model } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { resolveMaxContextWindow } from "@oh-my-pi/pi-catalog/compat/context-window";

export type CritxModelContextSummary = {
  state: "off" | "no-model" | "other-provider" | "unknown-maximum" | "configured" | "maximum" | "error";
  model: string | null;
  configuredContextWindow: number | null;
  supportedMaxContextWindow: number | null;
  effectiveContextWindow: number | null;
  error?: string;
};

type ContextOverride = {
  sessionId: string;
  configuredContextWindow: Model["contextWindow"];
  selected: Model;
};

function positiveWindow(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/**
 * Session-only Codex context policy. OMP's `contextWindow` is the effective,
 * possibly configured/premium-pricing cap; it is never evidence of a maximum.
 * Use OMP's canonical resolver: curated maxima correct stale-low discovery,
 * and a higher live maximum wins. Unknown maxima are never guessed.
 *
 * Lifecycle hooks synchronize activation, session restoration and prompts;
 * the existing timer covers model changes because OMP 18.1.19 has no
 * extension-facing model-change event. Shutdown restores any owned cap.
 */
export class CritxModelContextController {
  #api: ExtensionAPI;
  #override: ContextOverride | null = null;
  #pending: Promise<unknown> = Promise.resolve();
  #enabled = false;
  #error: string | undefined;

  constructor(api: ExtensionAPI) {
    this.#api = api;
  }

  summary(ctx: ExtensionContext): CritxModelContextSummary {
    // Command contexts can snapshot ctx.model; the query facade stays live.
    const selected = ctx.models.current();
    const owned = this.#override?.selected === selected ? this.#override : null;
    const effective = positiveWindow(selected?.contextWindow);
    const maximum = selected?.provider === "openai-codex"
      ? positiveWindow(resolveMaxContextWindow(selected))
      : null;
    const state: CritxModelContextSummary["state"] = this.#error
      ? "error"
      : !this.#enabled
        ? "off"
        : !selected
          ? "no-model"
          : selected.provider !== "openai-codex"
            ? "other-provider"
            : maximum === null
              ? "unknown-maximum"
              : effective === maximum
                ? "maximum"
                : "configured";
    return {
      state,
      model: selected ? `${selected.provider}/${selected.id}` : null,
      configuredContextWindow: positiveWindow(owned ? owned.configuredContextWindow : selected?.contextWindow),
      supportedMaxContextWindow: maximum,
      effectiveContextWindow: effective,
      ...(this.#error ? { error: this.#error } : {}),
    };
  }

  sync(ctx: ExtensionContext, enabled: boolean): Promise<CritxModelContextSummary> {
    return this.#enqueue(ctx, async () => {
      this.#enabled = enabled;
      this.#error = undefined;
      const sessionId = ctx.sessionManager.getSessionId();
      let selected = ctx.models.current();
      if (this.#override && (
        this.#override.sessionId !== sessionId || this.#override.selected !== selected
      )) {
        await this.#restoreOwned(ctx);
        selected = ctx.models.current();
      }
      if (!enabled) {
        await this.#restoreOwned(ctx);
        return;
      }
      if (!selected || selected.provider !== "openai-codex") return;
      const maximum = positiveWindow(resolveMaxContextWindow(selected));
      if (maximum === null) {
        await this.#restoreOwned(ctx);
        return;
      }
      const effective = positiveWindow(selected.contextWindow);
      const configuredContextWindow = this.#override
        ? this.#override.configuredContextWindow
        : selected.contextWindow;
      if (effective === maximum) return;

      const previous = this.#override;
      // Bind the isolated copy at its ordinary cap first. OMP's session
      // resolver refits known context tiers during setModel; binding an
      // already-lifted copy would silently replace it with the ordinary tier.
      const lifted: Model = { ...selected, contextWindow: configuredContextWindow };
      try {
        await this.#select(ctx, lifted);
        lifted.contextWindow = maximum;
      } finally {
        // A failed rebind must not lose ownership of the previous override.
        this.#override = ctx.models.current() === lifted
          ? { sessionId, configuredContextWindow, selected: lifted }
          : previous;
      }
    });
  }

  /** Restore only a model still owned by this controller; never switch back from a user's new selection. */
  restore(ctx: ExtensionContext): Promise<CritxModelContextSummary> {
    return this.#enqueue(ctx, async () => {
      this.#enabled = false;
      this.#error = undefined;
      await this.#restoreOwned(ctx);
    });
  }

  #enqueue(ctx: ExtensionContext, action: () => Promise<void>): Promise<CritxModelContextSummary> {
    const sessionId = ctx.sessionManager.getSessionId();
    const operation = this.#pending.then(async () => {
      // A queued old-session callback must not alter a replacement session.
      if (ctx.sessionManager.getSessionId() !== sessionId) return this.summary(ctx);
      try {
        await action();
      } catch {
        this.#error = "OMP could not apply the context policy; check model selection and authentication.";
      }
      return this.summary(ctx);
    });
    this.#pending = operation;
    return operation;
  }

  async #restoreOwned(ctx: ExtensionContext): Promise<void> {
    const override = this.#override;
    if (!override) return;
    if (ctx.models.current() === override.selected) {
      // Preserve later metadata changes made to our isolated selected object;
      // restore just the original cap, never maxTokens or provider options.
      const restored: Model = {
        ...override.selected,
        contextWindow: override.configuredContextWindow,
      };
      await this.#select(ctx, restored);
    }
    this.#override = null;
  }

  async #select(ctx: ExtensionContext, model: Model): Promise<void> {
    // setModel applies a model's default effort even for a same-model rebind.
    // Suppress that selection default on this isolated clone while binding,
    // then put its metadata back. OMP preserves manual effort or auto mode;
    // forcing getThinkingLevel() back with setThinkingLevel() would disable auto.
    const thinking = model.thinking;
    if (thinking?.defaultLevel !== undefined) {
      model.thinking = { ...thinking, defaultLevel: undefined };
    }
    try {
      if (!await this.#api.setModel(model)) {
        throw new Error("OMP could not select the session context override (model authentication unavailable).");
      }
      if (ctx.models.current() !== model) {
        throw new Error("The selected model changed while applying the session context override.");
      }
    } finally {
      model.thinking = thinking;
    }
  }
}
