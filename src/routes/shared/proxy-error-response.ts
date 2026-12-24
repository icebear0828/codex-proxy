import type { Context } from "hono";
import type { StatusCode } from "hono/utils/http-status";
import type { FormatAdapter, ProxyRequest } from "./proxy-handler-types.js";
import { canReturnStreamError, streamErrorResponse } from "./stream-error-response.js";

export interface AccountPoolSummary {
  total: number;
  active: number;
  expired: number;
  quota_exhausted: number;
  rate_limited: number;
  refreshing: number;
  disabled: number;
  banned: number;
}

export interface RespondWithNoAccountOptions {
  c: Context;
  req: ProxyRequest;
  fmt: FormatAdapter;
}

export interface RespondWithProxyErrorOptions {
  c: Context;
  req: ProxyRequest;
  fmt: FormatAdapter;
  status: number;
  message: string;
  useFormat429?: boolean;
}

export interface RespondWithPreviousResponseNotFoundOptions {
  c: Context;
  previousResponseId: string;
  message?: string;
}

export interface RespondWithModelNotAvailableForPlanOptions {
  c: Context;
  model: string;
  activePlans: string[];
  entitledPlans: string[];
}

export function buildAccountExhaustionDetail(summary: AccountPoolSummary, message: string): string {
  const parts: string[] = [];
  if (summary.rate_limited) parts.push(`${summary.rate_limited} rate-limited`);
  if (summary.expired) parts.push(`${summary.expired} expired`);
  if (summary.banned) parts.push(`${summary.banned} banned`);
  if (summary.disabled) parts.push(`${summary.disabled} disabled`);
  if (summary.quota_exhausted) parts.push(`${summary.quota_exhausted} quota-exhausted`);
  if (summary.refreshing) parts.push(`${summary.refreshing} refreshing`);

  return parts.length
    ? `All accounts exhausted (${parts.join(", ")}). ${message}`
    : `No accounts available. ${message}`;
}

export function respondWithNoAccount(options: RespondWithNoAccountOptions): Response {
  const { c, req, fmt } = options;
  if (canReturnStreamError(req, fmt)) {
    return streamErrorResponse(
      c,
      fmt,
      fmt.noAccountStatus,
      "No available accounts. All accounts are expired or rate-limited.",
    );
  }
  c.status(fmt.noAccountStatus);
  return c.json(fmt.formatNoAccount());
}

export function respondWithProxyError(options: RespondWithProxyErrorOptions): Response {
  const { c, req, fmt, status, message, useFormat429 = false } = options;
  if (canReturnStreamError(req, fmt)) {
    return streamErrorResponse(c, fmt, status, message);
  }
  c.status(status as StatusCode);
  return c.json(useFormat429 ? fmt.format429(message) : fmt.formatError(status, message));
}

/**
 * Return a standard OpenAI Responses API HTTP 400 JSON error for an
 * unrecoverable `previous_response_id` (even when `stream: true`).
 *
 * Clients such as VS Code Copilot (`chatMLFetcher.ts`) and Codex CLI check for
 * HTTP 400 with JSON `error.code === "previous_response_not_found"` to discard
 * their stale stateful marker and automatically resend full history (#903).
 */
export function respondWithPreviousResponseNotFound(
  options: RespondWithPreviousResponseNotFoundOptions,
): Response {
  const { c, previousResponseId, message } = options;
  const detail =
    message && message.trim().length > 0
      ? message.trim()
      : `Previous response with id '${previousResponseId}' not found.`;
  c.status(400);
  return c.json({
    type: "error",
    error: {
      type: "invalid_request_error",
      code: "previous_response_not_found",
      param: "previous_response_id",
      message: detail,
    },
  });
}

/**
 * Return HTTP 400 when healthy active accounts exist in the pool, but none of
 * their plans are entitled to the requested model (#906). Avoids misleadingly
 * reporting "All accounts are expired or rate-limited".
 */
export function respondWithModelNotAvailableForPlan(
  options: RespondWithModelNotAvailableForPlanOptions,
): Response {
  const { c, model, activePlans, entitledPlans } = options;
  const activeLabel = activePlans.join(", ");
  const entitledLabel = entitledPlans.join(", ");
  c.status(400);
  return c.json({
    type: "error",
    error: {
      type: "invalid_request_error",
      code: "model_not_available_for_plan",
      param: "model",
      message: `Model "${model}" is not available for active account plan(s) (${activeLabel}); entitled plan(s): ${entitledLabel}.`,
    },
  });
}
