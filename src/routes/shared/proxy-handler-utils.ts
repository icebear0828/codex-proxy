import { CodexApi } from "../../proxy/codex-api.js";
import type { CookieJar } from "../../proxy/cookie-jar.js";
import type { CodexFingerprintMode } from "../../auth/types.js";
import type { ProxyPool } from "../../proxy/proxy-pool.js";
import type { UsageInfo } from "../../translation/codex-event-extractor.js";
import type { ProxyRequest } from "./proxy-handler-types.js";
import { calculateUsageCostUsd, loadPricingCatalog, resolveModelPricing, warnPricingLoadFailure } from "../../auth/usage-pricing.js";
import { findDisabledModel, formatDisabledModelMessage } from "../../models/disabled-models.js";

/**
 * Model id that actually goes on the wire for this request.
 *
 * `ProxyRequest.model` is a *display* name, not a routing one: chat.ts assigns
 * `buildDisplayModelName(parseModelName(...))`, which re-appends the `-high` /
 * `-fast` suffixes the resolver had just stripped. Reading it for the logs'
 * upstream-model column therefore advertises a model that was never requested
 * upstream. The resolved id — suffixes removed, aliases already applied — is
 * what the translation layer put on the wire, and it is what the audit trail
 * must show.
 */
export function upstreamModelOf(request: ProxyRequest): string {
  return request.codexRequest.model;
}

let pricingCatalog: ReturnType<typeof loadPricingCatalog> | null = null;

function getPricingCatalog(): ReturnType<typeof loadPricingCatalog> {
  pricingCatalog ??= loadPricingCatalog();
  return pricingCatalog;
}

/** Attach the model and local official-price estimate before account release. */
export function annotateUsageCost(model: string | undefined, usage: UsageInfo | undefined): UsageInfo | undefined {
  if (!usage) return undefined;
  if (!model) return usage;
  let estimatedCost = 0;
  try {
    const catalog = getPricingCatalog();
    if (!resolveModelPricing(model, catalog)) return usage;
    estimatedCost = calculateUsageCostUsd(model, usage, catalog);
  } catch (err) {
    // A missing or invalid catalog is a deployment problem worth surfacing —
    // it silently turned every estimated cost into zero before (#837). The
    // warning is deduplicated inside usage-pricing, so the per-request retry
    // stays quiet while the file is absent.
    warnPricingLoadFailure(err);
    return usage;
  }
  return { ...usage, model, estimated_cost_usd: estimatedCost };
}

/** Strip CodexApiError's "Codex API error (NNN): " prefix so log warns that
 *  already include status= don't duplicate it inside the message body. */
export function stripCodexErrorPrefix(msg: string): string {
  return msg.replace(/^Codex API error \(\d+\): /, "");
}

/** Annotate a usage payload with image_generation attempt outcome before
 *  releasing the account, so `recordUsage` can split it into success vs failed
 *  counters. Synthesizes a usage object when the failure path has none. */
export function annotateImageGenOutcome(
  usage: UsageInfo | undefined,
  expectsImageGen: boolean | undefined,
): UsageInfo | undefined {
  if (!expectsImageGen) return usage;
  // Prefer the format collector's own success determination when present —
  // it only sets this after observing both a non-empty image result and the
  // terminal event, which is stricter than "some image_output_tokens billed"
  // (an upstream truncated/empty-result stream can still bill tokens).
  const succeeded = usage?.image_request_succeeded
    ?? ((usage?.image_output_tokens ?? 0) > 0);
  if (usage) {
    return { ...usage, image_request_attempted: true, image_request_succeeded: succeeded };
  }
  return {
    input_tokens: 0,
    output_tokens: 0,
    image_request_attempted: true,
    image_request_succeeded: false,
  };
}

export function buildCodexApi(
  token: string,
  accountId: string | null,
  cookieJar: CookieJar | undefined,
  entryId: string,
  proxyPool?: ProxyPool,
  codexFingerprintMode: CodexFingerprintMode = "off",
): CodexApi {
  const proxyUrl = proxyPool?.resolveProxyUrl(entryId);
  return new CodexApi(
    token,
    accountId,
    cookieJar,
    entryId,
    proxyUrl,
    undefined,
    undefined,
    { codexFingerprintMode },
  );
}

/**
 * Model gate shared by every inference route. Applies the global
 * `model.disabled_models` list to all callers first, then the client key's
 * own `allowed_models` list.
 */
export function validateClientKeyModel(
  c: import("hono").Context,
  model: string,
): { allowed: boolean; message?: string } {
  const disabledId = findDisabledModel(model);
  if (disabledId) {
    return { allowed: false, message: formatDisabledModelMessage(model, disabledId) };
  }

  const role = c.get("authRole");
  if (role !== "client_key") {
    return { allowed: true };
  }

  const clientKey = c.get("clientKey") as import("../../auth/client-key-types.js").ClientKeyEntry | undefined;
  if (!clientKey || !clientKey.allowed_models || clientKey.allowed_models.length === 0) {
    return { allowed: true };
  }

  if (clientKey.allowed_models.includes(model)) {
    return { allowed: true };
  }

  return {
    allowed: false,
    message: `Model '${model}' is not in the allowed model list for this client key`,
  };
}

export function recordClientKeyUsage(
  c: import("hono").Context,
  model: string,
  usage?: Partial<UsageInfo>,
  costUsd?: number,
): void {
  const role = c.get("authRole");
  if (role !== "client_key") return;

  const clientKey = c.get("clientKey") as import("../../auth/client-key-types.js").ClientKeyEntry | undefined;
  const pool = c.get("clientKeyPool") as import("../../auth/client-key-pool.js").ClientKeyPool | undefined;
  if (!clientKey || !pool) return;

  pool.recordUsage(
    clientKey.id,
    model,
    {
      input_tokens: usage?.input_tokens ?? 0,
      output_tokens: usage?.output_tokens ?? 0,
      cached_tokens: usage?.cached_tokens ?? 0,
    },
    costUsd,
  );
}

