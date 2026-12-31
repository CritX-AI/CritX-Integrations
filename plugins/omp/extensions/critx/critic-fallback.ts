import { settingsBytes } from "./settings-writer.ts";
import fs from "node:fs";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { CRITX_FREE_CRITIC_ROUTE_BY_PAID_ROUTE } from "./model-routes.ts";
import { critxModelFamily } from "./orchestration.ts";

/** Paid critic primaries are served by OpenCode Go. */
export const CRITIC_FALLBACK_SOURCE_PROVIDER = "opencode-go" as const;

/** Confirmed free alternatives are served by the separate Console provider. */
export const CRITIC_FALLBACK_TARGET_PROVIDER = "opencode-zen" as const;

/** Canonical exact paid-to-free pairs owned by the model-route registry. */
export const CRITIC_FREE_FALLBACKS = CRITX_FREE_CRITIC_ROUTE_BY_PAID_ROUTE;

export const CRITIC_FALLBACK_SOURCE_MODELS = [
  "deepseek-v4.1-flash",
  "glm-5.3-flash",
] as const;

/** The separate memory-off profile that owns the independent critic request. */
export const CRITIC_PROFILE_NAMES = ["critx-critic"] as const;

export type CriticFallbackRoute = {
  provider: string;
  id: string;
  route: string;
};

export type CriticQuotaFallbackStatus =
  | "not-eligible"
  | "unavailable"
  | "headless"
  | "declined"
  | "switched";

export type CriticQuotaFallbackResult = {
  status: CriticQuotaFallbackStatus;
  from: string;
  to?: string;
  notice?: string;
  continuation?: string;
};

type CriticCatalogModel = NonNullable<ExtensionContext["model"]>;

const EXPLICIT_QUOTA_EVIDENCE = [
  /\busage[_ -]?limit(?:\s+(?:has\s+been\s+)?)?(?:reached|exceeded|exhausted|depleted)\b/iu,
  /\bquota(?:[_ -]?(?:limit|cap))?(?:\s+(?:has\s+been\s+)?)?(?:reached|exceeded|exhausted|depleted|insufficient)\b/iu,
  /\b(?:5[- ]hour|weekly|monthly|daily|total)\s+(?:usage\s+)?(?:limit|quota)\s+(?:reached|exceeded|exhausted|depleted)\b/iu,
  /\b(?:5[- ]hour|weekly|monthly|daily|total)\b[^\n.]{0,64}\b(?:usage\s+)?(?:limit|quota)\b[^\n.]{0,32}\b(?:reached|exceeded|exhausted|depleted)\b/iu,
  /\binsufficient[_ -]quota\b/iu,
  /\b(?:usage|quota)\s+will\s+reset\b/iu,
  /\b(?:run\s+out|out\s+of)\s+(?:credits|usage)\b/iu,
  /\b(?:credits?|balance)\s+(?:exhausted|depleted|insufficient)\b/iu,
  /\bfree\s+limit\s+reached\b/iu,
  /\b(?:usage_limit_reached|insufficient_quota|resource_exhausted)\b/iu,
];

const TRANSIENT_CAP = /\b(?:concurren\w*|per[- ]?(?:second|minute)|\b(?:rpm|tpm)\b|capacity|overload(?:ed)?|service busy)\b/iu;
const NON_QUOTA_LIMIT = /\b(?:context|token|input|output|prompt|image|request)\s*(?:window\s*)?limit\b|\bmaximum(?:\s+token)?s?\b|\btoo many\s+(?:tokens|images|requests)\b/iu;
const AUTH_ERROR = /\b(?:unauthori[sz]ed|invalid\s+(?:api\s*key|token|credential)|missing\s+(?:api\s*key|token)|authentication\s+(?:failed|required)|access\s+denied|forbidden|permission\s+denied|login\s+required)\b/iu;
const UNRELATED_NETWORK_ERROR = /\b(?:econnreset|econnrefused|enotfound|network\s+error|fetch\s+failed|socket|dns|tls|timed?\s*out|timeout|connection\s+(?:reset|refused|closed|failed))\b/iu;

function objectValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function numericStatus(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value !== "string" || !/^\d{3}$/u.test(value.trim())) return undefined;
  const parsed = Number(value.trim());
  return Number.isInteger(parsed) ? parsed : undefined;
}

type CriticErrorDetails = {
  status?: number;
  message?: string;
  provider?: string;
  model?: string;
};

function errorDetails(value: unknown, seen = new Set<object>(), depth = 0): CriticErrorDetails {
  if (depth > 3) return {};
  if (typeof value === "string") return { message: value };
  if (!objectValue(value) || seen.has(value)) return {};
  seen.add(value);

  let status: number | undefined;
  for (const key of ["status", "errorStatus", "statusCode", "httpStatus"]) {
    const candidate = numericStatus(value[key]);
    if (candidate !== undefined) {
      status = candidate;
      break;
    }
  }
  let message: string | undefined;
  for (const key of ["errorMessage", "message", "detail", "reason"]) {
    if (typeof value[key] === "string" && value[key].trim() !== "") {
      message = value[key];
      break;
    }
  }
  let provider: string | undefined;
  for (const key of ["provider", "providerName"]) {
    if (typeof value[key] === "string" && value[key].trim() !== "") {
      provider = value[key];
      break;
    }
  }
  let model: string | undefined;
  for (const key of ["model", "modelId"]) {
    if (typeof value[key] === "string" && value[key].trim() !== "") {
      model = value[key];
      break;
    }
  }
  if (status === undefined || message === undefined || provider === undefined || model === undefined) {
    const nested = errorDetails(value.error, seen, depth + 1);
    status ??= nested.status;
    message ??= nested.message;
    provider ??= nested.provider;
    model ??= nested.model;
  }
  return { status, message, provider, model };
}

function isCriticQuotaDetails(details: CriticErrorDetails): boolean {
  const { status, message: rawMessage } = details;
  if (status === 401 || status === 403) return false;
  if (status !== undefined && status !== 402 && status !== 429) return false;
  if (rawMessage === undefined) return false;
  const message = rawMessage.trim();
  if (message === "") return false;
  if (AUTH_ERROR.test(message)) return false;
  if (UNRELATED_NETWORK_ERROR.test(message)) return false;

  const hasQuotaEvidence = EXPLICIT_QUOTA_EVIDENCE.some((pattern) => pattern.test(message));
  if (!hasQuotaEvidence) return false;
  if (NON_QUOTA_LIMIT.test(message) && !/\b(?:usage|quota|5[- ]hour|weekly|monthly|daily)\b/iu.test(message)) {
    return false;
  }
  if (TRANSIENT_CAP.test(message) && !/\b(?:5[- ]hour|weekly|monthly|usage\s+limit|quota\s+will\s+reset)\b/iu.test(message)) {
    return false;
  }
  return true;
}

/**
 * Conservative critic-specific quota classifier.
 *
 * It deliberately requires provider evidence in the body. A bare 429, a
 * per-minute/concurrency cap, an auth status, and an ordinary request limit
 * must not authorize a model switch.
 */
export function isCriticQuotaError(value: unknown): boolean {
  return isCriticQuotaDetails(errorDetails(value));
}

/** Returns the exact allowlisted Console route, or null when not eligible. */
export function criticFreeRoute(provider: string, id: string): CriticFallbackRoute | null {
  const source = `${provider}/${id}`;
  const targetRoute = Object.hasOwn(CRITIC_FREE_FALLBACKS, source)
    ? CRITIC_FREE_FALLBACKS[source as keyof typeof CRITIC_FREE_FALLBACKS]
    : undefined;
  if (typeof targetRoute !== "string") return null;
  const separator = targetRoute.indexOf("/");
  if (separator <= 0 || separator === targetRoute.length - 1) return null;
  const targetProvider = targetRoute.slice(0, separator);
  if (targetProvider !== CRITIC_FALLBACK_TARGET_PROVIDER) return null;
  return {
    provider: targetProvider,
    id: targetRoute.slice(separator + 1),
    route: targetRoute,
  };
}

/**
 * Parses a standing critic fallback order from a profile's `critx` mapping:
 * `criticFallback.order` lists allowlisted target routes in preference order.
 * Anything else (absent, malformed, unknown route) is no standing order, so
 * the interactive confirmation remains the only switch.
 */
export function parseCriticStandingFallback(critx: unknown): readonly string[] | undefined {
  if (!objectValue(critx) || !objectValue(critx.criticFallback)) return undefined;
  const order = critx.criticFallback.order;
  if (!Array.isArray(order) || order.length === 0) return undefined;
  const allowed = new Set(Object.values(CRITIC_FREE_FALLBACKS));
  if (!order.every((route) => typeof route === "string" && allowed.has(route))) return undefined;
  return order as string[];
}

/** Reads the standing order from the active (critic) profile's config; fails closed to none. */
export function readCriticStandingFallback(agentDirectory: string): readonly string[] | undefined {
  const name = ["config.yml", "config.yaml"].find(candidate => fs.lstatSync(path.join(agentDirectory, candidate),{throwIfNoEntry:false}));
  if (!name) return undefined;
  const source = settingsBytes(path.join(agentDirectory, name))?.toString("utf8");
  if (!source) return undefined;
  try {
    const config: unknown = source.trimStart().startsWith("{") ? JSON.parse(source) : Bun.YAML.parse(source);
    return objectValue(config) ? parseCriticStandingFallback(config.critx) : undefined;
  } catch {
    return undefined;
  }
}

/** Authoring role routes whose family a critic route must not share. */
export const CRITIC_AUTHOR_ROLES = ["default", "plan", "slow", "task"] as const;

export function isCriticProfile(profile: string | undefined): boolean {
  return profile !== undefined && (CRITIC_PROFILE_NAMES as readonly string[]).includes(profile);
}

export type CriticQuotaFallbackInput = {
  profile: string | undefined;
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  error: unknown;
  signal?: AbortSignal;
  /** Standing fallback order set at planning or in settings; applied without a prompt. */
  standingOrder?: readonly string[];
  /** Authoring routes of the active configuration; a standing target must differ in family. */
  authorRoutes?: readonly string[];
};

/**
 * Apply one bounded critic quota fallback.
 *
 * This helper never edits model-route files and never chooses an unallowlisted
 * provider/model. A target named in the configured standing order is applied
 * without a prompt, also headless, provided every authoring route is of another
 * provider family. Without a standing order, a provider change is named in the
 * prompt and requires the current confirmation. The caller owns the retry
 * continuation.
 */
export async function handleCriticQuotaFallback(input: CriticQuotaFallbackInput): Promise<CriticQuotaFallbackResult> {
  const current = input.ctx.models.current() ?? input.ctx.model;
  const from = current && current.provider && current.id
    ? `${current.provider}/${current.id}`
    : "unavailable";
  const failure = errorDetails(input.error);
  if (
    !isCriticProfile(input.profile)
    || current === undefined
    || !isCriticQuotaDetails(failure)
    || failure.provider !== current.provider
    || failure.model !== current.id
  ) {
    return { status: "not-eligible", from };
  }

  const target = criticFreeRoute(current.provider, current.id);
  if (target === null) return { status: "not-eligible", from };

  let candidate: CriticCatalogModel | undefined;
  try {
    candidate = input.ctx.models.list().find(
      (model) => model.provider === target.provider && model.id === target.id,
    );
  } catch {
    return {
      status: "unavailable",
      from,
      to: target.route,
      notice: `Critic quota exhausted on ${from}; could not verify ${target.route} in the live catalog. Selected route remains ${from}; no fallback applied.`,
    };
  }
  if (candidate === undefined) {
    return {
      status: "unavailable",
      from,
      to: target.route,
      notice: `Critic quota exhausted on ${from}; ${target.route} is unavailable in the live catalog. Selected route remains ${from}; no fallback applied.`,
    };
  }

  const standing = input.standingOrder !== undefined && input.standingOrder.length > 0;
  if (standing) {
    if (!input.standingOrder!.includes(target.route)) {
      return {
        status: "unavailable",
        from,
        to: target.route,
        notice: `Critic quota exhausted on ${from}; ${target.route} is not in the standing fallback order. Selected route remains ${from}; no fallback applied.`,
      };
    }
    const targetFamily = critxModelFamily(target.route);
    const authorFamilies = (input.authorRoutes ?? []).map((route) => critxModelFamily(route));
    if (authorFamilies.length === 0 || authorFamilies.some((family) => family === null || family === targetFamily)) {
      return {
        status: "unavailable",
        from,
        to: target.route,
        notice: `Critic quota exhausted on ${from}; ${target.route} is not established as another provider family than the author. Selected route remains ${from}; no fallback applied.`,
      };
    }
  } else if (!input.ctx.hasUI || input.ctx.mode !== "tui") {
    return {
      status: "headless",
      from,
      to: target.route,
      notice: `Critic quota exhausted on ${from}; no standing fallback order is configured and confirmation UI is unavailable. Selected route remains ${from}; no fallback applied.`,
    };
  }
  if (input.signal?.aborted) {
    return {
      status: "declined",
      from,
      to: target.route,
      notice: `Critic quota fallback for ${target.route} was cancelled. Selected route remains ${from}; no fallback applied.`,
    };
  }

  let confirmed: boolean;
  try {
    confirmed = standing || await input.ctx.ui.confirm(
      "Critic quota exhausted",
      `${from} reported verified usage exhaustion. Switch the critic to the exact same-model alternative ${target.route} and retry?`,
      input.signal === undefined ? undefined : { signal: input.signal },
    );
  } catch {
    return {
      status: "declined",
      from,
      to: target.route,
      notice: `Critic quota fallback confirmation did not complete. Selected route remains ${from}; no fallback applied.`,
    };
  }
  if (!confirmed || input.signal?.aborted) {
    return {
      status: "declined",
      from,
      to: target.route,
      notice: `Critic quota fallback declined for ${target.route}. Selected route remains ${from}; no fallback applied.`,
    };
  }

  let switched: boolean;
  try {
    switched = await input.pi.setModel(candidate);
  } catch {
    switched = false;
  }
  let selected = input.ctx.models.current() ?? input.ctx.model;
  if (!switched || selected === undefined || selected.provider !== target.provider || selected.id !== target.id) {
    // A host selection failure must not leave an unapproved route behind.
    if (selected === undefined || selected.provider !== current.provider || selected.id !== current.id) {
      try { await input.pi.setModel(current); } catch { /* Report the observed route below. */ }
      selected = input.ctx.models.current() ?? input.ctx.model;
    }
    const actual = selected ? `${selected.provider}/${selected.id}` : "unavailable";
    return {
      status: "unavailable",
      from,
      to: target.route,
      notice: `Critic quota fallback was approved, but ${target.route} could not be selected and verified. Actual selected route: ${actual}; no retry started.`,
    };
  }

  return {
    status: "switched",
    from,
    to: target.route,
    notice: `Critic quota fallback ${standing ? "applied from the standing order" : "approved"}: selected actual route ${target.route}; retrying the same critic review.`,
    continuation: `Retry the same frozen CritX critic review now on the ${standing ? "standing-order" : "user-approved"} route ${target.route}. Do not choose another provider or model.`,
  };
}
