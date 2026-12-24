/**
 * Responses API passthrough translators — stream and collect paths.
 *
 * Accepts raw Codex SSE events and either streams them directly to the client
 * (streamPassthrough) or collects into a single JSON response (collectPassthrough).
 */

import { randomUUID } from "crypto";
import type { UpstreamAdapter } from "../proxy/upstream-adapter.js";
import type { CodexSSEEvent } from "../proxy/codex-api.js";
import { EmptyResponseError } from "../translation/codex-event-extractor.js";
import { reconvertTupleValues } from "../translation/tuple-schema.js";
import { extractCodexError } from "../types/codex-events.js";
import { recordStreamCloseEvent } from "../logs/stream-close-event.js";
import type {
  FormatAdapter,
  ResponseMetadata,
  StreamTranslatorContext,
} from "./shared/proxy-handler-types.js";
import { isRecord } from "../translation/shared-utils.js";
import { isPolicyRejection } from "../proxy/policy-rejection.js";
import { codexApiErrorFromEvent } from "../translation/codex-api-error-from-event.js";
import {
  containsInvalidEncryptedContentSignal,
  sanitizeReasoningReplayItems,
} from "../proxy/reasoning-replay-cache.js";
import type { ReasoningReplayItem } from "../proxy/reasoning-replay-cache.js";

// ── Shared helpers ────────────────────────────────────────────────


function extractOutputTextFromItem(item: unknown): string {
  if (!isRecord(item) || !Array.isArray(item.content)) return "";
  const chunks: string[] = [];
  for (const part of item.content) {
    if (
      isRecord(part) &&
      (part.type === "output_text" || part.type === "text") &&
      typeof part.text === "string"
    ) {
      chunks.push(part.text);
    }
  }
  return chunks.join("");
}

export function syncOutputTextFromOutput(response: Record<string, unknown>): void {
  if (!Array.isArray(response.output)) return;
  const texts = (response.output as unknown[]).map(extractOutputTextFromItem).filter(Boolean);
  if (texts.length > 0) response.output_text = texts.join("\n\n");
}

// ── Stream error builders ─────────────────────────────────────────

const STREAM_DISCONNECTED_CODE = "stream_disconnected";
const STREAM_DISCONNECTED_MESSAGE = "Upstream stream closed before response.completed";

interface ResponsesStreamError {
  type: string;
  code: string;
  message: string;
}

function isTerminalResponsesEvent(event: string): boolean {
  return event === "response.completed" || event === "response.incomplete" ||
    event === "response.failed" || event === "error";
}

function extractResponseIdFromEventData(data: unknown): string | null {
  if (!isRecord(data) || !isRecord(data.response)) return null;
  return typeof data.response.id === "string" ? data.response.id : null;
}

function buildPrematureCloseFailedEvent(responseId: string | null, detail?: string): string {
  const message = detail ? `${STREAM_DISCONNECTED_MESSAGE}: ${detail}` : STREAM_DISCONNECTED_MESSAGE;
  return buildResponseFailedEvent(responseId, {
    type: "server_error",
    code: STREAM_DISCONNECTED_CODE,
    message,
  });
}

function buildResponseFailedEvent(responseId: string | null, error: ResponsesStreamError): string {
  const id = responseId ?? `resp_proxy_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
  return `event: response.failed\ndata: ${JSON.stringify({
    type: "response.failed",
    response: {
      id,
      status: "failed",
      error,
    },
    error,
  })}\n\n`;
}

function stripCodexErrorPrefix(message: string): string {
  return message.replace(/^Codex API error \(\d+\):\s*/, "");
}

function classifyResponsesStreamError(status: number, message: string): ResponsesStreamError {
  const cleanMessage = stripCodexErrorPrefix(message);
  if (status === 429) {
    return {
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
      message: cleanMessage,
    };
  }
  if (status === 401 || status === 403) {
    return {
      type: "invalid_request_error",
      code: "authentication_error",
      message: cleanMessage,
    };
  }
  if (cleanMessage.toLowerCase().includes("error sending request")) {
    return {
      type: "server_error",
      code: "upstream_transport_error",
      message: cleanMessage,
    };
  }
  return {
    type: status >= 400 && status < 500 ? "invalid_request_error" : "server_error",
    code: "codex_api_error",
    message: cleanMessage,
  };
}

export function buildResponsesStreamError(status: number, message: string): string {
  return buildResponseFailedEvent(null, classifyResponsesStreamError(status, message));
}

// ── Usage extraction ──────────────────────────────────────────────

/** Extract usage from response.completed, including nested cache/reasoning
 *  details. Reasoning tokens remain a breakdown of output_tokens, not extra output. */
export function extractResponseUsage(usage: Record<string, unknown>): { input_tokens: number; output_tokens: number; cached_tokens?: number; reasoning_tokens?: number } {
  const result: { input_tokens: number; output_tokens: number; cached_tokens?: number; reasoning_tokens?: number } = {
    input_tokens: typeof usage.input_tokens === "number" ? usage.input_tokens : 0,
    output_tokens: typeof usage.output_tokens === "number" ? usage.output_tokens : 0,
  };
  const inputDetails = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : null;
  if (inputDetails && typeof inputDetails.cached_tokens === "number") {
    result.cached_tokens = inputDetails.cached_tokens;
  }
  const outputDetails = isRecord(usage.output_tokens_details) ? usage.output_tokens_details : null;
  if (outputDetails && typeof outputDetails.reasoning_tokens === "number") {
    result.reasoning_tokens = outputDetails.reasoning_tokens;
  }
  return result;
}

/** Extract image_generation tool tokens from a response payload's tool_usage.image_gen
 *  block. Returns undefined when no image generation occurred (or counts are zero). */
export function extractImageGenUsage(response: Record<string, unknown>): { image_input_tokens: number; image_output_tokens: number } | undefined {
  if (!isRecord(response.tool_usage)) return undefined;
  const img = response.tool_usage.image_gen;
  if (!isRecord(img)) return undefined;
  const image_input_tokens = typeof img.input_tokens === "number" ? img.input_tokens : 0;
  const image_output_tokens = typeof img.output_tokens === "number" ? img.output_tokens : 0;
  if (image_input_tokens === 0 && image_output_tokens === 0) return undefined;
  return { image_input_tokens, image_output_tokens };
}

function appendReplayArtifacts(
  target: ReasoningReplayItem[],
  candidates: readonly unknown[],
): void {
  target.push(...sanitizeReasoningReplayItems(candidates));
}

/**
 * OpenAI Responses SSE `error` events place `code`, `message`, and `param` at
 * the top level, whereas Codex backend frames often nest them inside
 * `error: { ... }`. Mirror missing top-level fields from `data.error` so strict
 * OpenAI SDK / VS Code Copilot parsers never report an empty error event while
 * keeping the nested `error` object intact for codex-rs / CAPI consumers (#903).
 */
function normalizePassthroughEventData(event: string, data: unknown): unknown {
  if (event !== "error" || !isRecord(data) || !isRecord(data.error)) {
    return data;
  }
  const nested = data.error;
  const needsCode = typeof data.code !== "string" && typeof nested.code === "string";
  const needsMessage = typeof data.message !== "string" && typeof nested.message === "string";
  const needsParam = data.param === undefined && typeof nested.param === "string";
  const needsType = typeof data.type !== "string";
  if (!needsCode && !needsMessage && !needsParam && !needsType) {
    return data;
  }
  return {
    ...data,
    ...(needsType ? { type: "error" } : {}),
    ...(needsCode ? { code: nested.code } : {}),
    ...(needsMessage ? { message: nested.message } : {}),
    ...(needsParam ? { param: nested.param } : {}),
  };
}

// ── Stream passthrough ────────────────────────────────────────────

export async function* streamPassthrough(
  api: UpstreamAdapter,
  response: Response,
  model: string,
  onUsage: (u: { input_tokens: number; output_tokens: number; cached_tokens?: number; reasoning_tokens?: number; image_input_tokens?: number; image_output_tokens?: number }) => void,
  onResponseId: (id: string) => void,
  tupleSchema?: Record<string, unknown> | null,
  streamContext?: StreamTranslatorContext,
  onResponseCompleted?: (id?: string) => void,
  onResponseMetadata?: (metadata: ResponseMetadata) => void,
): AsyncGenerator<string> {
  let tupleTextBuffer = tupleSchema ? "" : null;
  let sawTerminal = false;
  let responseId: string | null = null;
  const streamFunctionCallIds = new Set<string>();
  const streamReplayItems: ReasoningReplayItem[] = [];

  const stream = api.parseStream(response);
  let upstreamDone = false;
  try {
    while (true) {
      let next: IteratorResult<CodexSSEEvent>;
      try {
        next = await stream.next();
      } catch (err) {
        if (sawTerminal) return;
        if (streamContext?.abortSignal?.aborted) return;
        const detail = err instanceof Error ? err.message : String(err);
        console.warn(
          `[Responses] premature stream close before terminal event responseId=${responseId ?? "unknown"}: ${detail}`,
        );
        recordStreamCloseEvent({
          kind: "upstream-premature",
          tag: streamContext?.tag ?? "Responses",
          requestId: streamContext?.requestId,
          provider: streamContext?.provider,
          path: streamContext?.path,
          model: streamContext?.model ?? model,
          accountEntryId: streamContext?.accountEntryId,
          variantHash: streamContext?.variantHash,
          fallback: streamContext?.fallback,
          responseId,
          detail,
        });
        onResponseMetadata?.({ prematureClose: true });
        yield buildPrematureCloseFailedEvent(responseId, detail);
        return;
      }

      if (next.done) {
        upstreamDone = true;
        break;
      }

      const raw = next.value;
      responseId = extractResponseIdFromEventData(raw.data) ?? responseId;
      if (isTerminalResponsesEvent(raw.event)) sawTerminal = true;
      if (raw.event === "error" || raw.event === "response.failed") {
        // Terminal failure frames used to pass through with zero trace: no log
        // line, no Errors-tab entry, no metadata flag. When implicit resume was
        // active that made a fast-failing upstream (e.g. context-window
        // overflow on the prev id chain) look like a healthy stream, so the
        // poisoned chain was never dropped and the client retried into the
        // same failure indefinitely.
        const err = extractCodexError(raw.data);
        console.warn(
          `[Responses] upstream terminal ${raw.event} responseId=${responseId ?? "unknown"}: ${err.code}: ${err.message}`,
        );
        recordStreamCloseEvent({
          kind: "upstream-error",
          tag: streamContext?.tag ?? "Responses",
          requestId: streamContext?.requestId,
          provider: streamContext?.provider,
          path: streamContext?.path,
          model: streamContext?.model ?? model,
          accountEntryId: streamContext?.accountEntryId,
          variantHash: streamContext?.variantHash,
          fallback: streamContext?.fallback,
          responseId,
          detail: `${raw.event}: ${err.code}: ${err.message}`,
        });
        onResponseMetadata?.({ terminalFailure: true });
        // A safety-policy rejection arrives as a terminal frame, so the HTTP
        // response is already committed — this cannot be turned into a 4xx.
        // Report it so the caller can quarantine the conversation and refuse
        // the *next* turn locally; see src/proxy/policy-rejection.ts.
        if (isPolicyRejection({ code: err.code, message: err.message })) {
          onResponseMetadata?.({ policyRejection: { code: err.code, message: err.message } });
        }
        if (containsInvalidEncryptedContentSignal(raw.data)) {
          onResponseMetadata?.({ invalidReasoningReplay: true });
        }
      }

      if (tupleTextBuffer !== null && raw.event === "response.output_text.delta") {
        const data = raw.data;
        if (isRecord(data) && typeof data.delta === "string") {
          tupleTextBuffer += data.delta;
          continue;
        }
      }

      if (tupleTextBuffer !== null && tupleSchema && raw.event === "response.completed") {
        if (tupleTextBuffer) {
          let reconvertedText = tupleTextBuffer;
          try {
            const parsed = JSON.parse(tupleTextBuffer) as unknown;
            reconvertedText = JSON.stringify(reconvertTupleValues(parsed, tupleSchema));
          } catch (e) {
            console.warn("[tuple-reconvert] streaming JSON parse failed, emitting raw text:", e);
          }
          yield `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: reconvertedText })}\n\n`;
        }
        const data = raw.data;
        if (isRecord(data) && isRecord(data.response) && tupleTextBuffer) {
          const resp = data.response;
          if (Array.isArray(resp.output)) {
            for (const item of resp.output as unknown[]) {
              if (isRecord(item) && Array.isArray(item.content)) {
                for (const part of item.content as unknown[]) {
                  if (
                    isRecord(part) &&
                    (part.type === "output_text" || part.type === "text") &&
                    typeof part.text === "string"
                  ) {
                    try {
                      const parsed = JSON.parse(part.text) as unknown;
                      part.text = JSON.stringify(reconvertTupleValues(parsed, tupleSchema));
                    } catch { /* leave as-is */ }
                  }
                }
              }
            }
          }
        }
      }

      yield `event: ${raw.event}\ndata: ${JSON.stringify(normalizePassthroughEventData(raw.event, raw.data))}\n\n`;

      if (raw.event === "response.output_item.done") {
        const data = raw.data;
        if (
          isRecord(data) && isRecord(data.item) &&
          (data.item.type === "function_call" || data.item.type === "custom_tool_call")
        ) {
          const callId = data.item.call_id;
          if (typeof callId === "string" && callId) streamFunctionCallIds.add(callId);
        }
        if (isRecord(data) && isRecord(data.item)) {
          appendReplayArtifacts(streamReplayItems, [data.item]);
        }
      }

      if (
        raw.event === "response.created" ||
        raw.event === "response.in_progress" ||
        raw.event === "response.completed"
      ) {
        const data = raw.data;
        if (isRecord(data) && isRecord(data.response)) {
          const resp = data.response;
          if (typeof resp.id === "string") onResponseId(resp.id);
          if (raw.event === "response.completed" && isRecord(resp.usage)) {
            const imgUsage = extractImageGenUsage(resp);
            onUsage({ ...extractResponseUsage(resp.usage), ...(imgUsage ?? {}) });
          }
          if (raw.event === "response.completed") {
            if (Array.isArray(resp.output)) {
              appendReplayArtifacts(streamReplayItems, resp.output);
            }
            const replayItems = sanitizeReasoningReplayItems(streamReplayItems);
            if (replayItems.length > 0) {
              onResponseMetadata?.({ reasoningReplayItems: replayItems });
            }
            onResponseCompleted?.(typeof resp.id === "string" ? resp.id : undefined);
            if (streamFunctionCallIds.size > 0) {
              onResponseMetadata?.({ functionCallIds: [...streamFunctionCallIds] });
            }
          }
        }
      }
    }
  } finally {
    if (!upstreamDone) {
      try { await stream.return(undefined); } catch { /* cleanup best effort */ }
    }
  }

  if (!sawTerminal) {
    if (streamContext?.abortSignal?.aborted) return;
    console.warn(
      `[Responses] premature stream close before terminal event responseId=${responseId ?? "unknown"}`,
    );
    recordStreamCloseEvent({
      kind: "upstream-premature",
      tag: streamContext?.tag ?? "Responses",
      requestId: streamContext?.requestId,
      provider: streamContext?.provider,
      path: streamContext?.path,
      model: streamContext?.model ?? model,
      accountEntryId: streamContext?.accountEntryId,
      variantHash: streamContext?.variantHash,
      fallback: streamContext?.fallback,
      responseId,
    });
    onResponseMetadata?.({ prematureClose: true });
    yield buildPrematureCloseFailedEvent(responseId);
  }
}

// ── Collect passthrough ───────────────────────────────────────────

export async function collectPassthrough(
  api: UpstreamAdapter,
  response: Response,
  _model: string,
  tupleSchema?: Record<string, unknown> | null,
  onResponseMetadata?: (metadata: ResponseMetadata) => void,
): Promise<{
  response: unknown;
  usage: { input_tokens: number; output_tokens: number; cached_tokens?: number; reasoning_tokens?: number; image_input_tokens?: number; image_output_tokens?: number };
  responseId: string | null;
}> {
  let finalResponse: unknown = null;
  let usage: { input_tokens: number; output_tokens: number; cached_tokens?: number; reasoning_tokens?: number; image_input_tokens?: number; image_output_tokens?: number } = { input_tokens: 0, output_tokens: 0 };
  let responseId: string | null = null;
  const outputItems: unknown[] = [];
  const collectFunctionCallIds = new Set<string>();
  const collectReplayItems: ReasoningReplayItem[] = [];
  let textDeltas = "";

  try {
    for await (const raw of api.parseStream(response)) {
      const data = raw.data;
      if (!isRecord(data)) continue;
      const resp = isRecord(data.response) ? data.response : null;

      if (raw.event === "response.created" || raw.event === "response.in_progress") {
        if (resp && typeof resp.id === "string") responseId = resp.id;
      }

      if (raw.event === "response.output_text.delta" && typeof data.delta === "string") {
        textDeltas += data.delta;
      }

      if (raw.event === "response.output_item.done" && isRecord(data.item)) {
        outputItems.push(data.item);
        appendReplayArtifacts(collectReplayItems, [data.item]);
        if (
          (data.item.type === "function_call" || data.item.type === "custom_tool_call") &&
          typeof data.item.call_id === "string" && data.item.call_id
        ) {
          collectFunctionCallIds.add(data.item.call_id as string);
        }
      }

      if (raw.event === "response.completed" && resp) {
        if (Array.isArray(resp.output)) {
          appendReplayArtifacts(collectReplayItems, resp.output);
        }
        const replayItems = sanitizeReasoningReplayItems(collectReplayItems);
        if (replayItems.length > 0) {
          onResponseMetadata?.({ reasoningReplayItems: replayItems });
        }
        if (collectFunctionCallIds.size > 0) {
          onResponseMetadata?.({ functionCallIds: [...collectFunctionCallIds] });
        }
        if (!Array.isArray(resp.output) || resp.output.length === 0) {
          if (outputItems.length > 0) {
            resp.output = outputItems;
          } else if (textDeltas) {
            resp.output = [{
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: textDeltas }],
            }];
          }
        }
        if (typeof resp.output_text !== "string" || !resp.output_text) {
          syncOutputTextFromOutput(resp);
        }
        finalResponse = resp;
        if (typeof resp.id === "string") responseId = resp.id;
        if (isRecord(resp.usage)) {
          const imgUsage = extractImageGenUsage(resp);
          usage = { ...extractResponseUsage(resp.usage), ...(imgUsage ?? {}) };
        }
      }

      if (raw.event === "error" || raw.event === "response.failed") {
        if (containsInvalidEncryptedContentSignal(data)) {
          onResponseMetadata?.({ invalidReasoningReplay: true });
        }
        const err = extractCodexError(data);
        // A terminal failure frame is a verdict about the request, not an
        // empty stream. Report a safety-policy rejection as such so the caller
        // quarantines the conversation and refuses the next turn instead of
        // retrying the same content (see src/proxy/policy-rejection.ts). The
        // typed error keeps the code reachable for the retry classifier; only
        // this case is rethrown past the EmptyResponseError conversion below.
        if (isPolicyRejection({ code: err.code, message: err.message })) {
          onResponseMetadata?.({ policyRejection: { code: err.code, message: err.message } });
          throw codexApiErrorFromEvent(err);
        }
        throw new Error(
          `Codex API error: ${err.code}: ${err.message}`,
        );
      }
    }
  } catch (streamErr) {
    if (!finalResponse) {
      if (isPolicyRejection(streamErr)) throw streamErr;
      throw new EmptyResponseError(responseId, usage);
    }
    throw streamErr;
  }

  if (!finalResponse) {
    throw new EmptyResponseError(responseId, usage);
  }

  if (tupleSchema && isRecord(finalResponse)) {
    const resp = finalResponse;
    if (Array.isArray(resp.output)) {
      for (const item of resp.output as unknown[]) {
        if (isRecord(item) && Array.isArray(item.content)) {
          for (const part of item.content as unknown[]) {
            if (
              isRecord(part) &&
              (part.type === "output_text" || part.type === "text") &&
              typeof part.text === "string"
            ) {
              try {
                const parsed = JSON.parse(part.text) as unknown;
                part.text = JSON.stringify(reconvertTupleValues(parsed, tupleSchema));
              } catch (e) {
                console.warn("[tuple-reconvert] collect JSON parse failed, passing through:", e);
              }
            }
          }
        }
      }
      syncOutputTextFromOutput(resp);
    }
  }

  return { response: finalResponse, usage, responseId };
}

// ── Format adapter ────────────────────────────────────────────────

export const PASSTHROUGH_FORMAT: FormatAdapter = {
  tag: "Responses",
  noAccountStatus: 503,
  formatNoAccount: () => ({
    type: "error",
    error: {
      type: "server_error",
      code: "no_available_accounts",
      message: "No available accounts. All accounts are expired or rate-limited.",
    },
  }),
  format429: (msg) => ({
    type: "error",
    error: {
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
      message: msg,
    },
  }),
  formatError: (_status, msg) => ({
    type: "error",
    error: {
      type: "server_error",
      code: "codex_api_error",
      message: msg,
    },
  }),
  formatStreamError: (status, msg) => buildResponsesStreamError(status, msg),
  streamTranslator: ({ api, response, model, onUsage, onResponseId, onResponseCompleted, tupleSchema, streamContext, onResponseMetadata }) =>
    streamPassthrough(api, response, model, onUsage, onResponseId, tupleSchema, streamContext, onResponseCompleted, onResponseMetadata),
  collectTranslator: ({ api, response, model, tupleSchema, onResponseMetadata }) =>
    collectPassthrough(api, response, model, tupleSchema, onResponseMetadata),
};
