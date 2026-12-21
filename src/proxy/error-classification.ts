/**
 * Shared error classification utilities for CodexApiError responses.
 *
 * Used by proxy-handler (request path) and account routes (single-account quota).
 *
 * Uses duck-typing ({ status, body, message }) instead of instanceof to stay
 * compatible with vi.mock'd CodexApiError in integration tests.
 */

interface CodexLikeError {
  status: number;
  body: string;
  message: string;
  headers?: unknown;
}

function isCodexLike(err: unknown): err is CodexLikeError {
  if (!(err instanceof Error)) return false;
  const rec = err as unknown as Record<string, unknown>;
  return typeof rec.status === "number" && typeof rec.body === "string";
}

function headersToLowerHaystack(headers: unknown): string {
  if (!(headers instanceof Headers)) return "";
  const parts: string[] = [];
  headers.forEach((value, key) => {
    parts.push(key, value);
  });
  return parts.join(" ").toLowerCase();
}

/**
 * The error object of an upstream error body, whichever shape carried it:
 * HTTP (`{error:{…}}`), WS/SSE `response.failed` (`{response:{error:{…}}}`)
 * or a bare WS `error` frame (`{type:"error", code, message}`).
 */
function upstreamErrorObject(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null) return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.error === "object" && rec.error !== null) {
      return rec.error as Record<string, unknown>;
    }
    const response = rec.response as Record<string, unknown> | undefined;
    if (typeof response?.error === "object" && response.error !== null) {
      return response.error as Record<string, unknown>;
    }
    return rec.type === "error" ? rec : null;
  } catch {
    return null;
  }
}

const RETRY_HINT_UNIT_SECONDS: ReadonlyArray<[RegExp, number]> = [
  [/^(?:milliseconds?|msecs?|ms)$/i, 0.001],
  [/^(?:hours?|hrs?|h)$/i, 3600],
  [/^(?:minutes?|mins?|m)$/i, 60],
  [/^(?:seconds?|secs?|s)$/i, 1],
];

/**
 * Parse the human-readable retry hint OpenAI puts in rate-limit messages —
 * `Please try again in 1.2s`, `… in 850ms`, `… in 6m0s`, `… in 20 seconds` —
 * into seconds. Returns undefined when the text carries no such hint.
 */
export function parseRetryHintSeconds(text: string): number | undefined {
  const start = /try again in\s+/i.exec(text);
  if (!start) return undefined;
  const component = /^\s*(\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)(?![a-z])/i;
  let rest = text.slice(start.index + start[0].length);
  let total = 0;
  let matched = false;
  for (let m = component.exec(rest); m; m = component.exec(rest)) {
    const unit = RETRY_HINT_UNIT_SECONDS.find(([re]) => re.test(m![2]));
    if (!unit) break;
    total += parseFloat(m[1]) * unit[1];
    matched = true;
    rest = rest.slice(m[0].length);
  }
  return matched && total > 0 ? total : undefined;
}

/**
 * Extract the rate-limit reset duration from a 429 error body, if available:
 * the structured `resets_in_seconds` / `resets_at` fields first, else the
 * "Please try again in …" hint in the message text (image TPM limits carry
 * only that).
 */
export function extractRetryAfterSec(body: string): number | undefined {
  const error = upstreamErrorObject(body);
  if (error) {
    if (typeof error.resets_in_seconds === "number" && error.resets_in_seconds > 0) {
      return error.resets_in_seconds;
    }
    if (typeof error.resets_at === "number" && error.resets_at > 0) {
      const diff = error.resets_at - Date.now() / 1000;
      if (diff > 0) return diff;
    }
  }
  const message = typeof error?.message === "string" ? error.message : "";
  return parseRetryHintSeconds(message) ?? parseRetryHintSeconds(body);
}

/**
 * True when a 429 names an image-model limit, e.g. `Rate limit reached for
 * gpt-image-2-codex (for limit gpt-image) in organization … on tokens per min
 * (TPM)`. That limit belongs to the image tool and clears within seconds; it
 * says nothing about the account's own Codex usage windows.
 */
export function isImageModelRateLimitError(err: unknown): boolean {
  if (!isCodexLike(err) || err.status !== 429) return false;
  return /(?:rate limit reached for|for limit)\s+gpt-image/i.test(`${err.body} ${err.message}`);
}

/** True when a 429 says the account's usage window itself is spent (`usage_limit_reached`). */
export function isUsageLimitReachedError(err: unknown): boolean {
  if (!isCodexLike(err) || err.status !== 429) return false;
  const error = upstreamErrorObject(err.body);
  const code = error?.code ?? error?.type;
  return typeof code === "string" && code.toLowerCase() === "usage_limit_reached";
}

/** Check if a 402 Payment Required indicates the account's quota/subscription is exhausted. */
export function isQuotaExhaustedError(err: unknown): boolean {
  if (!isCodexLike(err)) return false;
  return err.status === 402;
}

/** Check if a 503 is the upstream capacity error that is safe to retry. */
export function isServerOverloadedError(err: unknown): boolean {
  if (!isCodexLike(err) || err.status !== 503) return false;
  try {
    const parsed = JSON.parse(err.body) as Record<string, unknown>;
    const error = parsed.error as Record<string, unknown> | undefined;
    const code = (error?.code ?? error?.type) as string | undefined;
    return code === "server_is_overloaded";
  } catch {
    return false;
  }
}

/** Check if a 500 is the transient upstream server error emitted before output. */
export function isEarlyServerError(err: unknown): boolean {
  if (!isCodexLike(err) || err.status !== 500) return false;
  try {
    const parsed = JSON.parse(err.body) as Record<string, unknown>;
    const error = parsed.error as Record<string, unknown> | undefined;
    const code = (error?.code ?? error?.type) as string | undefined;
    return code === "server_error";
  } catch {
    return false;
  }
}

/** Check if a 403 body is a Cloudflare challenge rather than an account ban. */
export function isCfChallengeError(err: unknown): boolean {
  if (!isCodexLike(err)) return false;
  if (err.status !== 403) return false;
  const haystack = `${err.body.toLowerCase()} ${headersToLowerHaystack(err.headers)}`;
  return (
    haystack.includes("cf-mitigated") ||
    haystack.includes("cf-chl-bypass") ||
    haystack.includes("_cf_chl") ||
    haystack.includes("cf_chl") ||
    haystack.includes("attention required") ||
    haystack.includes("just a moment")
  );
}

/** Check if an error indicates the account is banned/suspended (non-CF 403). */
export function isBanError(err: unknown): boolean {
  if (!isCodexLike(err)) return false;
  if (err.status !== 403) return false;
  if (isCfChallengeError(err)) return false;
  const body = err.body.toLowerCase();
  if (body.includes("<!doctype") || body.includes("<html")) return false;
  return true;
}

/** Check if an error is a 401 token invalidation (revoked/expired upstream). */
export function isTokenInvalidError(err: unknown): boolean {
  if (!isCodexLike(err)) return false;
  return err.status === 401;
}

/**
 * Check if an error indicates the upstream account does not recognize the
 * `previous_response_id` referenced in the request (response was created by
 * a different account, expired upstream, or the local affinity map was lost).
 *
 * Detects either:
 *  - structured `code: "previous_response_not_found"` in the error body, or
 *  - the human-readable "Previous response with id ... not found" message.
 */
export function isPreviousResponseNotFoundError(err: unknown): boolean {
  if (!isCodexLike(err)) return false;
  try {
    const parsed = JSON.parse(err.body) as Record<string, unknown>;
    const error = parsed.error as Record<string, unknown> | undefined;
    if (error && typeof error.code === "string" && error.code === "previous_response_not_found") {
      return true;
    }
  } catch { /* fall through to message check */ }
  const lower = (err.body + " " + err.message).toLowerCase();
  return lower.includes("previous_response_not_found")
    || (lower.includes("previous response with id") && lower.includes("not found"));
}

/**
 * Check if an error indicates a stored function_call from the previous response
 * was not answered with a function_call_output in the current request. Upstream
 * surfaces this as 400 with message "No tool output found for function call call_X".
 *
 * Recovered the same way as previous_response_not_found: drop previous_response_id,
 * resend full input history, retry on the same account.
 */
export function isUnansweredFunctionCallError(err: unknown): boolean {
  if (!isCodexLike(err)) return false;
  if (err.status !== 400) return false;
  const haystack = (err.body + " " + err.message).toLowerCase();
  return haystack.includes("no tool output found for function call");
}

/**
 * Detects Cloudflare path-level bot blocks that surface as empty-body 404s.
 *
 * Cloudflare's Bot Management can "hide" a guarded path (e.g. /codex/responses)
 * by returning 404 with no body when the session's __cf_bm cookie or
 * fingerprint no longer matches what it issued — this is its standard
 * "stealth deny" pattern (more deniable than 403). The distinguishing
 * signal is the empty body: real Codex 404s from upstream always carry a
 * JSON error payload.
 */
export function isCfPathBlockError(err: unknown): boolean {
  if (!isCodexLike(err)) return false;
  if (err.status !== 404) return false;
  return err.body.trim().length === 0;
}

/** Check if a CodexApiError indicates the model is not supported on the account's plan. */
export function isModelNotSupportedError(err: CodexLikeError): boolean {
  if (err.status < 400 || err.status >= 500 || err.status === 429) return false;
  const lower = err.message.toLowerCase();
  if (!lower.includes("model")) return false;
  return lower.includes("not supported") || lower.includes("not_supported")
    || lower.includes("not available") || lower.includes("not_available");
}

/**
 * Detects deterministic "bad request content" errors that upstream reports
 * at the HTTP layer as a 5xx instead of a 4xx — currently, a tool's JSON
 * Schema using a regex construct that upstream's schema validator doesn't
 * accept. In the built-in Artifact tool the `field` parameter's pattern
 * carries both `\p{Cc}`-style Unicode property escapes and a
 * `(?!__.*__$)` negative lookahead, while `collection` / `doc_id` each
 * carry a `(?!` lookahead:
 *   Invalid schema for function 'Artifact': '...' is not a 'regex'.
 * Replaying the exact same request produces the exact same error every
 * time — it's a request-content error, not upstream capacity/availability.
 * Reported as 502, this used to fall into `withRetry`'s 5xx retry
 * bucket (and the Claude Code CLI client does the same on its own 502
 * retries), so a request with an offending tool schema would retry with
 * exponential backoff and wedge the interactive session — real
 * reproduction: attempt 7/10 and climbing, same 502 every time.
 */
export function isDeterministicSchemaOrParamErrorBody(body: string): boolean {
  return /invalid schema for function/i.test(body);
}

/**
 * Reclassify a raw upstream HTTP error (status + body text) that arrived
 * without a structured error code — the path in `codex-api.ts`'s
 * `createResponseViaHttp()`, which only has the bytes upstream sent back.
 * This mirrors `statusForCode()` in `codex-api-error-from-event.ts`, which
 * does the same "deterministic client error, not a transient 5xx"
 * reclassification for the SSE `error` / `response.failed` event path
 * (which does have a structured `err.code` to key off). The two paths stay
 * separate functions because they classify different inputs (event code vs.
 * raw body text), but they should agree on which failures are deterministic.
 *
 * Returns the status to actually throw with — 400 in place of whatever 5xx
 * upstream reported. `withRetry` (see `src/utils/retry.ts`) only retries a
 * `CodexApiError` whose status is 5xx, so rewriting to 400 is exactly what
 * takes a deterministic failure out of the retry bucket. Only 5xx statuses
 * are eligible for the rewrite: a 4xx already carries its own meaning (401
 * credential, 402 quota, 429 rate limit …) and must not be flattened to 400
 * just because its body happens to contain the phrase. When nothing
 * matches, the original status is returned unchanged, so a genuine
 * transport 5xx keeps its old retry behavior — this function must never
 * turn a real 5xx into a retry `withRetry` would skip.
 */
export function classifyRawUpstreamError(status: number, body: string): number {
  if (status >= 500 && isDeterministicSchemaOrParamErrorBody(body)) return 400;
  return status;
}
