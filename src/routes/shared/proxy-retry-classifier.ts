/**
 * Retry classification — pure function that decides what to do after a
 * CodexApiError, without performing side effects.
 *
 * Extracted from the proxy-handler for-loop to enable independent unit testing
 * of each retry path and their priority interactions.
 */

import { CodexApiError, PreviousResponseWebSocketError } from "../../proxy/codex-api.js";
import type { PreviousResponseContinuityReason } from "../../proxy/codex-types.js";
import {
  isPreviousResponseNotFoundError,
  isUnansweredFunctionCallError,
} from "../../proxy/error-classification.js";
import { isPolicyRejection } from "../../proxy/policy-rejection.js";

// ── Types ─────────────────────────────────────────────────────────

export interface RetryState {
  stripAndRetryDone: boolean;
  modelRetried: boolean;
  implicitResumeActive: boolean;
  previousResponseId: string | undefined;
  /** True when the downstream client supplied previous_response_id explicitly.
   *  The proxy has no guaranteed full transcript for this request. */
  explicitPreviousResponseId?: boolean;
}

export type ExplicitPreviousResponseNotFoundReason =
  | PreviousResponseContinuityReason
  | "upstream_not_found";

export type RetryAction =
  | { type: "policy_rejected"; message: string }
  | { type: "implicit_resume_replay" }
  | {
      type: "explicit_previous_response_not_found";
      previousResponseId: string;
      reason: ExplicitPreviousResponseNotFoundReason;
    }
  | { type: "strip_and_retry"; kind: "previous_response_not_found" | "unanswered_function_call" }
  | { type: "error_handler_decides" }
  | { type: "not_codex_error" };

/** Continuity reasons where the physical WebSocket owning an explicit
 *  `previous_response_id` is permanently unavailable on this `store: false`
 *  backend (or belongs to a different account). Opening a fresh WS with the
 *  old ID cannot restore connection-local state, and returning 502/SSE traps
 *  clients like VS Code Copilot in a permanent retry loop (#903). Returning
 *  HTTP 400 JSON `previous_response_not_found` lets the client clear its
 *  stateful marker and resend full conversation history automatically.
 *
 *  "busy" (live sibling branch), "disabled", "no_key", and undefined stay
 *  fail-closed via `error_handler_decides`. */
const UNRECOVERABLE_PREVIOUS_RESPONSE_REASONS: ReadonlySet<PreviousResponseContinuityReason> = new Set([
  "missing_owner",
  "dead",
  "expired",
  "transport",
  "account_mismatch",
  "no_context",
]);

// ── Classifier ────────────────────────────────────────────────────

/**
 * Classify the retry action for a caught error during an upstream attempt.
 *
 * Priority order:
 *   0. Policy rejection (never retry — see below)
 *   1. Implicit resume replay (WebSocket failures on resumed connections)
 *   2. Explicit previous_response_not_found (unrecoverable owner or upstream 400)
 *   3. Strip previous_response_id (stale implicit session references)
 *   4. Error handler (429/4xx/5xx → fallback account or respond)
 *
 * This is a pure function — no side effects. The caller applies the decision.
 *
 * Priority 0 is checked before everything else on purpose. A safety-policy
 * rejection is a function of the content, so *every* path below must stay
 * guarded: replaying full input (1), reporting explicit previous_response_not_found
 * (2), stripping `previous_response_id` (3), and rotating to another account (4).
 * Guarding only path 4 would leave the other three live. `isPolicyRejection`
 * consults config (disabled by default), which is the one impurity here.
 */
export function classifyRetryAction(
  err: unknown,
  state: RetryState,
  isImplicitResumeReplayable: (err: unknown) => boolean,
): RetryAction {
  if (!(err instanceof CodexApiError)) {
    return { type: "not_codex_error" };
  }

  // Priority 0: safety-policy rejection — fail closed, do not resend.
  if (isPolicyRejection(err)) {
    return { type: "policy_rejected", message: err.message };
  }

  // Priority 1: implicit resume can replay with full input
  if (state.implicitResumeActive && isImplicitResumeReplayable(err)) {
    return { type: "implicit_resume_replay" };
  }

  // Priority 2: explicit previous_response_id can no longer be continued
  // (owning physical WS is gone/mismatched on this store=false backend, or
  // upstream explicitly rejected the ID). Surface a standard OpenAI 400 JSON
  // `previous_response_not_found` so clients drop the stale marker and replay
  // full history instead of looping on 502/SSE errors (#903).
  if (state.explicitPreviousResponseId && state.previousResponseId) {
    if (
      err instanceof PreviousResponseWebSocketError &&
      err.continuityReason !== undefined &&
      UNRECOVERABLE_PREVIOUS_RESPONSE_REASONS.has(err.continuityReason)
    ) {
      return {
        type: "explicit_previous_response_not_found",
        previousResponseId: state.previousResponseId,
        reason: err.continuityReason,
      };
    }
    if (isPreviousResponseNotFoundError(err)) {
      return {
        type: "explicit_previous_response_not_found",
        previousResponseId: state.previousResponseId,
        reason: "upstream_not_found",
      };
    }
  }

  // Priority 3: strip stale implicit previous_response_id (only once).
  // Explicit Responses continuations may contain delta-only input, so stripping
  // their ID would silently lose history; fail closed through the error handler.
  if (!state.stripAndRetryDone && !state.explicitPreviousResponseId) {
    if (isPreviousResponseNotFoundError(err)) {
      return { type: "strip_and_retry", kind: "previous_response_not_found" };
    }
    if (isUnansweredFunctionCallError(err)) {
      return { type: "strip_and_retry", kind: "unanswered_function_call" };
    }
  }

  // Priority 4: delegate to error handler (429/ban/expired/5xx → fallback or respond)
  return { type: "error_handler_decides" };
}
