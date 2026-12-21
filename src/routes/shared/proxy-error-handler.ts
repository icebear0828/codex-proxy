/**
 * Structured error handler for CodexApiError responses in the proxy handler.
 *
 * Returns an ErrorAction telling the orchestrator whether to retry (acquire
 * a new account) or respond with an error to the client.
 */

import type { AccountPool } from "../../auth/account-pool.js";
import { getRateLimitIdForModel } from "../../auth/quota-utils.js";
import {
  extractRetryAfterSec,
  isBanError,
  isCfChallengeError,
  isCfPathBlockError,
  isQuotaExhaustedError,
  isServerOverloadedError,
  isEarlyServerError,
  isTokenInvalidError,
  isModelNotSupportedError,
  isImageModelRateLimitError,
  isUsageLimitReachedError,
} from "../../proxy/error-classification.js";
import { PreviousResponseWebSocketError, type CodexApiError } from "../../proxy/codex-api.js";
import {
  extractPolicyErrorCode,
  isPolicyRejection,
  policyRejectionSignature,
} from "../../proxy/policy-rejection.js";
import type { StatusCode } from "hono/utils/http-status";
import type { CookieJar } from "../../proxy/cookie-jar.js";
import { recordCfPathBlock } from "../../auth/cf-path-block-tracker.js";
import { recordCfChallengeCooldown } from "../../auth/cf-challenge-cooldown.js";
import { appendErrorLog } from "../../logs/error-log.js";

/** Consecutive CF path-blocks before the account is auto-disabled. */
const CF_PATH_BLOCK_DISABLE_THRESHOLD = 3;

/** Clamp an HTTP status to a valid error StatusCode, defaulting to 502 for non-error codes. */
export function toErrorStatus(status: number): StatusCode {
  return (status >= 400 && status < 600 ? status : 502) as StatusCode;
}

export type ErrorAction =
  | { action: "respond"; status: number; message: string }
  | {
      action: "retry";
      releaseBeforeRetry?: boolean;
      markModelRetried?: boolean;
      markEarlyServerErrorRetried?: boolean;
      markTransportRetried?: boolean;
      /** Fallback status/message when no retry account is available. */
      status: number;
      message: string;
      /** Use format429 instead of formatError for the fallback response. */
      useFormat429?: boolean;
    };

/**
 * Classify a CodexApiError and mutate pool state accordingly.
 *
 * Returns an ErrorAction instructing the proxy-handler orchestrator on
 * what to do next.
 *
 * @param err           The CodexApiError from upstream
 * @param pool          AccountPool for status mutations
 * @param entryId       Current account entry ID
 * @param model         Requested model name
 * @param tag           Route tag for logging
 * @param modelRetried  Whether model-not-supported retry has already been attempted
 * @param cookieJar     CookieJar for CF path-block cookie clearing
 * @param earlyServerErrorRetried  Whether the once-only early-500 retry was used
 * @param transportRetried         Whether the once-only transport-error retry was used
 */
export function handleCodexApiError(
  err: CodexApiError,
  pool: AccountPool,
  entryId: string,
  model: string,
  tag: string,
  modelRetried: boolean,
  cookieJar?: CookieJar,
  earlyServerErrorRetried = false,
  transportRetried = false,
): ErrorAction {
  const email = pool.getEntry(entryId)?.email ?? "?";

  // 0. Safety-policy rejection. Checked before every other branch, including
  //    the transport and ban branches below: the verdict is a function of the
  //    request content, so rotating accounts cannot succeed — it only reports
  //    the same violation from another credential, which is what escalates to
  //    an account ban. A relay typically surfaces this as 403 or 5xx, so
  //    without this branch it lands in the ban path (marking a healthy account
  //    banned) or the generic terminal path after retries already fired.
  //    Responding with a non-retryable 4xx is deliberate: 5xx invites the
  //    client's own retry loop to resend the same content.
  //    Account state is intentionally left untouched — the account is not at
  //    fault, and quarantining the *conversation* is the caller's job (it holds
  //    the conversation identity, this function does not).
  if (isPolicyRejection(err)) {
    console.warn(
      `[${tag}] Account ${entryId} (${email}) | upstream safety-policy rejection, ` +
        `not retrying (retries only report the same violation): ${err.message.slice(0, 160)}`,
    );
    appendErrorLog({
      source: "server",
      error: { name: "PolicyRejection", message: err.message },
      context: {
        entryId,
        email,
        model,
        tag,
        status: err.status,
        signature: policyRejectionSignature({
          status: err.status,
          code: extractPolicyErrorCode(err.body),
          message: err.message,
        }),
      },
    });
    return { action: "respond", status: 400, message: err.message };
  }

  // 0. Transport-level failure (status 0): connection refused / reset / DNS /
  //    connection closed before any response. The request never reached the
  //    upstream application layer, so account health and quota state must not
  //    change. Retry once on a fresh connection (and a different account when
  //    one is available) — weak networks produce these routinely, and a
  //    single transient failure should not fail the client request.
  //    Excludes PreviousResponseWebSocketError: continuity failures carry
  //    status 0 but are managed by the dedicated implicit-resume recovery
  //    paths, which must stay once-only.
  if (err.status === 0 && !(err instanceof PreviousResponseWebSocketError)) {
    if (!transportRetried) {
      console.warn(
        `[${tag}] Account ${entryId} (${email}) | transport failure (${err.message.slice(0, 120)}), retrying...`,
      );
      return {
        action: "retry",
        releaseBeforeRetry: true,
        markTransportRetried: true,
        status: 502,
        message: err.message,
      };
    }
    return { action: "respond", status: 502, message: err.message };
  }

  // 1. Model not supported on this account's plan
  if (isModelNotSupportedError(err)) {
    if (!modelRetried) {
      console.warn(
        `[${tag}] Account ${entryId} (${email}) | Model "${model}" not supported, trying different account...`,
      );
      const fallbackStatus = toErrorStatus(err.status);
      return {
        action: "retry", releaseBeforeRetry: true, markModelRetried: true,
        status: fallbackStatus, message: err.message,
      };
    }
    const status = toErrorStatus(err.status);
    return { action: "respond", status, message: err.message };
  }

  console.error(`[${tag}] Account ${entryId} | Codex API error:`, err.message);

  // A server_error frame before any visible output is a transient backend
  // failure. Retry it once on a fresh account/connection; never classify it
  // as quota, rate-limit, ban, or overload.
  if (isEarlyServerError(err)) {
    if (!earlyServerErrorRetried) {
      console.warn(`[${tag}] Account ${entryId} (${email}) | 500 early server error, trying different account...`);
      return {
        action: "retry",
        releaseBeforeRetry: true,
        markEarlyServerErrorRetried: true,
        status: 500,
        message: err.message,
      };
    }
    return { action: "respond", status: 500, message: err.message };
  }

  // 2. Rate-limited — write into cachedQuota.rate_limit (single source of
  // truth). applyRateLimit429 never shrinks an existing lock, so a fresh
  // secondary-window lock survives a stale primary 429, and only runs a lock
  // to the window's reset_at when the window is spent (see windowExhausted).
  if (err.status === 429) {
    const retryAfterSec = extractRetryAfterSec(err.body);
    // An image-model limit (`gpt-image` TPM) belongs to the image tool, not to
    // this account's usage windows, and clears within seconds. Locking the
    // account for it took text traffic offline too, so just move this request
    // to another account and leave the account's quota alone.
    if (isImageModelRateLimitError(err)) {
      console.warn(
        `[${tag}] Account ${entryId} (${email}) | 429 image-model rate limit` +
          (retryAfterSec != null ? ` (retry in ${retryAfterSec.toFixed(1)}s)` : "") +
          `, account not locked, trying different account...`,
      );
      return { action: "retry", releaseBeforeRetry: true, status: 429, message: err.message, useFormat429: true };
    }
    // `usage_limit_reached` is upstream saying the window itself is spent, so
    // that lock may run to the window's reset_at; any other 429 may not.
    const lockOptions = {
      retryAfterSec,
      countRequest: true,
      ...(isUsageLimitReachedError(err) ? { windowExhausted: true } : {}),
    };
    const limitId = getRateLimitIdForModel(model);
    // If this account was billing credits past its weekly cap, upstream just
    // refused that too — stop routing to it until the retry hint passes.
    // Must run before the 429 is applied so the account is excluded at once.
    if (pool.suspendCreditFallback(entryId, retryAfterSec)) {
      console.warn(`[${tag}] Account ${entryId} (${email}) | credit fallback suspended after 429`);
    }
    if (limitId) {
      pool.applyAdditionalRateLimit429(entryId, limitId, lockOptions);
    } else {
      pool.applyRateLimit429(entryId, lockOptions);
    }
    const backoffDisplay = retryAfterSec != null ? Math.round(retryAfterSec) : null;
    console.warn(
      `[${tag}] Account ${entryId} (${email}) | 429 rate limited` +
        (limitId ? ` [${limitId}]` : "") +
        (backoffDisplay != null ? ` (resets in ${backoffDisplay}s)` : "") +
        `, trying different account...`,
    );
    return { action: "retry", status: 429, message: err.message, useFormat429: true };
  }

  // 3. Quota exhausted (402 Payment Required)
  if (isQuotaExhaustedError(err)) {
    pool.markStatus(entryId, "quota_exhausted");
    console.warn(
      `[${tag}] Account ${entryId} (${email}) | 402 quota exhausted, trying different account...`,
    );
    return { action: "retry", status: 402, message: err.message };
  }

  // 503 server capacity — transient upstream condition. Retry on another
  // account when available, but do not mutate account health or quota state.
  if (isServerOverloadedError(err)) {
    console.warn(
      `[${tag}] Account ${entryId} (${email}) | 503 server overloaded, trying different account...`,
    );
    return {
      action: "retry",
      releaseBeforeRetry: true,
      status: 503,
      message: err.message,
    };
  }

  // 4. Cloudflare challenge (403 HTML/challenge response) — cooldown, not ban.
  if (isCfChallengeError(err)) {
    const cooldown = recordCfChallengeCooldown(entryId);
    console.warn(
      `[${tag}] Account ${entryId} (${email}) | Cloudflare challenge 403, ` +
        `cooling down for ${cooldown.delaySeconds}s and trying different account...`,
    );
    return {
      action: "retry",
      releaseBeforeRetry: true,
      status: 502,
      message: "Upstream blocked the request (Cloudflare challenge)",
    };
  }

  // 5. Ban (non-Cloudflare 403)
  if (isBanError(err)) {
    pool.markStatus(entryId, "banned");
    console.warn(
      `[${tag}] Account ${entryId} (${email}) | 403 banned, trying different account...`,
    );
    return { action: "retry", status: 403, message: err.message };
  }

  // 6. Token invalidated / account deactivated
  if (isTokenInvalidError(err)) {
    const isDeactivated = err.message.toLowerCase().includes("deactivated");
    const newStatus = isDeactivated ? "banned" : "expired";
    pool.markStatus(entryId, newStatus);
    console.warn(
      `[${tag}] Account ${entryId} (${email}) | 401 ${isDeactivated ? "deactivated (banned)" : "token invalidated"}, trying different account...`,
    );
    return { action: "retry", status: 401, message: err.message };
  }

  // 7. Cloudflare path block (empty-body 404). CF's Bot Management can
  //    "hide" the /codex/responses path by returning 404 with no body when
  //    the captured __cf_bm cookie no longer matches the request
  //    fingerprint. Clear the cookie jar (so the next attempt is a clean,
  //    fingerprint-only request) and retry on a different account. After
  //    the threshold is reached within the sliding window, disable the
  //    account so session affinity stops pinning a dying conversation to
  //    it.
  if (isCfPathBlockError(err)) {
    cookieJar?.clear(entryId);
    const blockCount = recordCfPathBlock(entryId);
    if (blockCount >= CF_PATH_BLOCK_DISABLE_THRESHOLD) {
      pool.markStatus(entryId, "disabled");
      console.warn(
        `[${tag}] Account ${entryId} (${email}) | Cloudflare path-block 404 ×${blockCount} — auto-disabling account`,
      );
      appendErrorLog({
        source: "server",
        error: {
          name: "CfPathBlockAutoDisable",
          message: `Account auto-disabled after ${blockCount} consecutive Cloudflare path-block 404s on /codex/responses`,
        },
        context: { entryId, email, model, tag, blockCount },
      });
    } else {
      console.warn(
        `[${tag}] Account ${entryId} (${email}) | Cloudflare path-block 404 ×${blockCount}, cleared cookies and retrying...`,
      );
    }
    return {
      action: "retry",
      releaseBeforeRetry: true,
      status: 502,
      message: "Upstream blocked the request (Cloudflare path-block)",
    };
  }

  // 8. Generic error — let the route formatter produce the client protocol
  // envelope. Raw upstream bodies are reserved for terminal early
  // `server_error`, where preserving the exact backend payload is useful.
  //
  // This is the terminal path: the client will receive this error. Persist
  // it (with a truncated upstream body) so post-hoc debugging doesn't depend
  // on the console or on the in-memory request log being queried in time.
  const status = toErrorStatus(err.status);
  appendErrorLog({
    source: "server",
    error: { name: "UpstreamApiError", message: err.message, stack: err.stack },
    context: {
      entryId, email, model, tag, status,
      upstreamBody: truncateForErrorLog(err.body),
    },
  });
  return { action: "respond", status, message: err.message };
}

/** Bound upstream error bodies so a single error-log line stays reasonable. */
function truncateForErrorLog(body: unknown): unknown {
  if (body === undefined || body === null) return body;
  const serialized = typeof body === "string" ? body : safeStringify(body);
  if (serialized === undefined) return "[unserializable]";
  return serialized.length > 4096
    ? serialized.slice(0, 4096) + `…[truncated ${serialized.length - 4096} chars]`
    : serialized;
}

function safeStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}
