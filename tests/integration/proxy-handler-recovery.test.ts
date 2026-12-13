/**
 * Integration tests for proxy-handler: session recovery & defense.
 *
 * Covers previous_response_not_found recovery, unanswered function_call
 * recovery, WebSocket fallback, and ban-state pool behavior.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { WsPoolContext } from "@src/proxy/codex-api.js";
import type { CodexResponsesRequest } from "@src/proxy/codex-types.js";
import type { ParsedRateLimit } from "@src/proxy/rate-limit-headers.js";
import type { ProxyRequest } from "@src/routes/shared/proxy-handler-types.js";
import { createMockFormatAdapter } from "@helpers/format-adapter.js";
import { getSessionAffinityMap } from "@src/auth/session-affinity.js";
import { buildVariantIdentity, resolvePromptCacheIdentity } from "@src/routes/shared/proxy-session-helpers.js";
import { computeVariantHash } from "@src/routes/shared/variant-hash.js";

type MockCreateResponse = (
  request: CodexResponsesRequest,
  signal?: AbortSignal,
  onRateLimits?: (rateLimits: ParsedRateLimit) => void,
  poolCtx?: WsPoolContext,
) => Promise<Response>;

let mockCreateResponse: MockCreateResponse | null = null;

vi.mock("@src/proxy/codex-api.js", () => {
  class CodexApiError extends Error {
    status: number;
    body: string;
    constructor(status: number, body: string) {
      let detail: string;
      try {
        const parsed = JSON.parse(body);
        detail = parsed.detail ?? parsed.error?.message ?? body;
      } catch { detail = body; }
      super(`Codex API error (${status}): ${detail}`);
      this.status = status;
      this.body = body;
    }
  }
  class PreviousResponseWebSocketError extends CodexApiError {
    causeMessage: string;
    continuityReason?: string;
    constructor(causeMessage: string, continuityReason?: string) {
      super(0, JSON.stringify({
        error: {
          message:
            "WebSocket failed while using previous_response_id; HTTP SSE fallback would drop server-side history: " +
            causeMessage,
        },
      }));
      this.name = "PreviousResponseWebSocketError";
      this.causeMessage = causeMessage;
      this.continuityReason = continuityReason;
    }
  }
  const CodexApi = vi.fn().mockImplementation(() => ({
    createResponse: vi.fn((
      request: CodexResponsesRequest,
      signal?: AbortSignal,
      onRateLimits?: (rateLimits: ParsedRateLimit) => void,
      poolCtx?: WsPoolContext,
    ): Promise<Response> => {
      if (mockCreateResponse) return mockCreateResponse(request, signal, onRateLimits, poolCtx);
      return Promise.resolve(new Response("data: {}\n\n"));
    }),
  }));
  return { CodexApi, CodexApiError, PreviousResponseWebSocketError };
});

vi.mock("@src/config.js", () => ({
  getConfig: vi.fn(() => ({ auth: { request_interval_ms: 0 } })),
}));
vi.mock("@src/utils/jitter.js", () => ({
  jitterInt: vi.fn((val: number) => val),
}));
vi.mock("@src/utils/retry.js", () => ({
  withRetry: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock("@src/translation/codex-event-extractor.js", () => {
  class EmptyResponseError extends Error {
    usage: { input_tokens: number; output_tokens: number } | undefined;
    responseId: string | null;
    constructor(responseId: string | null = null, usage?: { input_tokens: number; output_tokens: number }) {
      super("Codex returned an empty response");
      this.name = "EmptyResponseError";
      this.responseId = responseId;
      this.usage = usage;
    }
  }
  class UpstreamPrematureCloseError extends Error {
    responseId: string | null;
    hadReasoning: boolean;
    eventCount: number;
    constructor(responseId: string | null, hadReasoning: boolean, eventCount: number) {
      super(hadReasoning
        ? "Upstream closed stream after reasoning without producing output (likely hit response-duration cap)"
        : "Upstream closed stream without a terminal event");
      this.name = "UpstreamPrematureCloseError";
      this.responseId = responseId;
      this.hadReasoning = hadReasoning;
      this.eventCount = eventCount;
    }
  }
  return { EmptyResponseError, UpstreamPrematureCloseError };
});

import { CodexApiError, PreviousResponseWebSocketError } from "@src/proxy/codex-api.js";
import { createMockAccountPool, createDefaultRequest, buildTestApp } from "./helpers/proxy-handler-fixtures.js";

describe("proxy-handler recovery & defense", () => {
  beforeEach(() => {
    mockCreateResponse = null;
    getSessionAffinityMap().dispose();
    vi.clearAllMocks();
  });

  it("fails closed for explicit previous_response_not_found without retrying delta-only input", async () => {
    const notFoundBody = JSON.stringify({
      error: {
        type: "invalid_request_error",
        code: "previous_response_not_found",
        message: "Previous response with id 'resp_0e2e6e7917486cfd0069eec8532d988194a3da6379c70abe68' not found.",
      },
    });

    let createCount = 0;
    const seenPrevIds: Array<string | undefined> = [];
    mockCreateResponse = () => {
      createCount++;
      if (createCount === 1) return Promise.reject(new CodexApiError(400, notFoundBody));
      return Promise.resolve(new Response("data: {}\n\n"));
    };

    const accountPool = createMockAccountPool();
    const fmt = createMockFormatAdapter();
    const req: ProxyRequest = {
      ...createDefaultRequest(),
      codexRequest: {
        ...createDefaultRequest().codexRequest,
        previous_response_id: "resp_0e2e6e7917486cfd0069eec8532d988194a3da6379c70abe68",
      },
    };

    const origMock = mockCreateResponse;
    mockCreateResponse = () => {
      seenPrevIds.push(req.codexRequest.previous_response_id);
      return origMock!();
    };

    const { app } = buildTestApp({ accountPool, fmt, req });
    const res = await app.request("/test", { method: "POST" });

    expect(res.status).toBe(400);
    expect(createCount).toBe(1);
    expect(seenPrevIds).toEqual([
      "resp_0e2e6e7917486cfd0069eec8532d988194a3da6379c70abe68",
    ]);
  });

  it("replays full original input after implicit previous-response WebSocket failure", async () => {
    const req: ProxyRequest = {
      ...createDefaultRequest(),
      codexRequest: {
        ...createDefaultRequest().codexRequest,
        prompt_cache_key: "thread-implicit-ws",
        input: [
          { role: "user", content: "first" },
          { role: "assistant", content: "ok" },
          { role: "user", content: "continue" },
        ],
        turnState: "turn-original",
        useWebSocket: false,
      },
    };
    const affinityMap = getSessionAffinityMap();
    const promptCacheIdentity = resolvePromptCacheIdentity(req.codexRequest, req.clientConversationId);
    const variantHash = computeVariantHash(
      req.codexRequest.instructions,
      req.codexRequest.tools,
      buildVariantIdentity(req.codexRequest, promptCacheIdentity),
    );
    affinityMap.record(
      "resp_implicit_ws",
      "e1",
      "thread-implicit-ws",
      "turn-implicit",
      "You are helpful",
      undefined,
      undefined,
      variantHash,
    );

    const seenRequests: Array<{
      input: CodexResponsesRequest["input"];
      previousResponseId: string | undefined;
      turnState: string | undefined;
      useWebSocket: boolean | undefined;
    }> = [];
    let createCount = 0;
    mockCreateResponse = (request) => {
      createCount++;
      seenRequests.push({
        input: [...request.input],
        previousResponseId: request.previous_response_id,
        turnState: request.turnState,
        useWebSocket: request.useWebSocket,
      });
      if (createCount === 1) {
        return Promise.reject(new PreviousResponseWebSocketError("ws down"));
      }
      return Promise.resolve(new Response("data: {}\n\n"));
    };

    const accountPool = createMockAccountPool();
    const fmt = createMockFormatAdapter();
    const { app } = buildTestApp({ accountPool, fmt, req });

    const res = await app.request("/test", { method: "POST" });
    expect(res.status).toBe(200);

    expect(seenRequests).toEqual([
      {
        input: [{ role: "user", content: "continue" }],
        previousResponseId: "resp_implicit_ws",
        turnState: "turn-original",
        useWebSocket: true,
      },
      {
        input: [
          { role: "user", content: "first" },
          { role: "assistant", content: "ok" },
          { role: "user", content: "continue" },
        ],
        previousResponseId: undefined,
        turnState: "turn-original",
        useWebSocket: true,
      },
    ]);
    expect(accountPool.acquire).toHaveBeenCalledTimes(1);
    expect(accountPool.release).toHaveBeenCalledWith("e1", {
      input_tokens: 10,
      output_tokens: 20,
    }, expect.any(Set));
  });

  it("retries implicit continuity recovery at most once", async () => {
    const req: ProxyRequest = {
      ...createDefaultRequest(),
      codexRequest: {
        ...createDefaultRequest().codexRequest,
        prompt_cache_key: "thread-retry-once",
        input: [
          { role: "user", content: "first" },
          { role: "assistant", content: "ok" },
          { role: "user", content: "continue" },
        ],
      },
    };
    const identity = resolvePromptCacheIdentity(req.codexRequest, req.clientConversationId);
    const variantHash = computeVariantHash(
      req.codexRequest.instructions,
      req.codexRequest.tools,
      buildVariantIdentity(req.codexRequest, identity),
    );
    getSessionAffinityMap().record(
      "resp_retry_once",
      "e1",
      "thread-retry-once",
      undefined,
      "You are helpful",
      undefined,
      undefined,
      variantHash,
    );

    let createCount = 0;
    const seen: Array<{ previousResponseId?: string; inputLength: number; useWebSocket?: boolean }> = [];
    mockCreateResponse = (request) => {
      createCount++;
      seen.push({
        previousResponseId: request.previous_response_id,
        inputLength: request.input.length,
        useWebSocket: request.useWebSocket,
      });
      return Promise.reject(new PreviousResponseWebSocketError("still unavailable", "transport"));
    };

    const { app } = buildTestApp({
      accountPool: createMockAccountPool(),
      fmt: createMockFormatAdapter(),
      req,
    });
    const res = await app.request("/test", { method: "POST" });

    expect(res.status).toBe(502);
    expect(createCount).toBe(2);
    expect(seen).toEqual([
      { previousResponseId: "resp_retry_once", inputLength: 1, useWebSocket: true },
      { previousResponseId: undefined, inputLength: 3, useWebSocket: true },
    ]);
  });

  it("fails closed when explicit collect raises previous_response_not_found", async () => {
    const notFoundBody = JSON.stringify({
      error: {
        type: "invalid_request_error",
        code: "previous_response_not_found",
        message: "Previous response with id 'resp_collect_stale' not found.",
      },
    });
    const req: ProxyRequest = {
      ...createDefaultRequest(),
      codexRequest: {
        ...createDefaultRequest().codexRequest,
        previous_response_id: "resp_collect_stale",
      },
    };
    let createCount = 0;
    const seenPrevIds: Array<string | undefined> = [];
    mockCreateResponse = () => {
      createCount++;
      seenPrevIds.push(req.codexRequest.previous_response_id);
      return Promise.resolve(new Response("data: {}\n\n"));
    };

    let collectCount = 0;
    const fmt = createMockFormatAdapter({
      collectTranslator: vi.fn(async () => {
        collectCount++;
        if (collectCount === 1) {
          throw new CodexApiError(400, notFoundBody);
        }
        return {
          response: { id: "resp_after_collect_retry", choices: [] },
          usage: { input_tokens: 7, output_tokens: 3 },
          responseId: "resp_after_collect_retry",
        };
      }),
    });
    const accountPool = createMockAccountPool();
    const { app } = buildTestApp({ accountPool, fmt, req });

    const res = await app.request("/test", { method: "POST" });
    expect(res.status).toBe(400);

    expect(createCount).toBe(1);
    expect(collectCount).toBe(1);
    expect(seenPrevIds).toEqual(["resp_collect_stale"]);
    expect(accountPool.release).toHaveBeenCalledTimes(1);
  });

  it("does not loop forever when previous_response_not_found persists after strip", async () => {
    const notFoundBody = JSON.stringify({
      error: { type: "invalid_request_error", code: "previous_response_not_found",
        message: "Previous response with id 'resp_xxx' not found." },
    });
    let createCount = 0;
    mockCreateResponse = () => {
      createCount++;
      return Promise.reject(new CodexApiError(400, notFoundBody));
    };

    const accountPool = createMockAccountPool();
    const fmt = createMockFormatAdapter();
    const req: ProxyRequest = {
      ...createDefaultRequest(),
      codexRequest: {
        ...createDefaultRequest().codexRequest,
        previous_response_id: "resp_xxx",
      },
    };
    const { app } = buildTestApp({ accountPool, fmt, req });

    const res = await app.request("/test", { method: "POST" });
    expect(res.status).toBe(400);
    expect(createCount).toBe(1);
  });

  it("fails closed for explicit unanswered function_call without delta-only retry", async () => {
    const unansweredBody = JSON.stringify({
      error: {
        type: "invalid_request_error",
        message: "No tool output found for function call call_8vO7oqvintBWH5bAoAz3vPh5.",
      },
    });

    let createCount = 0;
    const seenPrevIds: Array<string | undefined> = [];
    const req: ProxyRequest = {
      ...createDefaultRequest(),
      codexRequest: {
        ...createDefaultRequest().codexRequest,
        previous_response_id: "resp_unanswered_chain",
      },
    };
    mockCreateResponse = () => {
      seenPrevIds.push(req.codexRequest.previous_response_id);
      createCount++;
      if (createCount === 1) return Promise.reject(new CodexApiError(400, unansweredBody));
      return Promise.resolve(new Response("data: {}\n\n"));
    };

    const accountPool = createMockAccountPool();
    const fmt = createMockFormatAdapter();
    const { app } = buildTestApp({ accountPool, fmt, req });
    const res = await app.request("/test", { method: "POST" });

    expect(res.status).toBe(400);
    expect(createCount).toBe(1);
    expect(seenPrevIds).toEqual(["resp_unanswered_chain"]);
  });

  it("returns descriptive error when banned and remaining accounts disabled/expired", async () => {
    mockCreateResponse = () =>
      Promise.reject(new CodexApiError(403, '{"detail": "Account suspended"}'));

    const accountPool = createMockAccountPool({
      acquire: vi.fn()
        .mockReturnValueOnce({ entryId: "e1", token: "tok", accountId: "acc1" }),
      hasAvailableAccounts: vi.fn(() => false),
      getPoolSummary: vi.fn(() => ({
        total: 3, active: 0, expired: 1, quota_exhausted: 0,
        rate_limited: 0, refreshing: 0, disabled: 1, banned: 1,
      })),
    });
    const fmt = createMockFormatAdapter();
    const { app } = buildTestApp({ accountPool, fmt });

    const res = await app.request("/test", { method: "POST" });
    expect(res.status).toBe(403);

    const body = await res.json();
    expect(body.error).toBe("api_error");
    expect(body.message).toContain("All accounts exhausted");
    expect(body.message).toContain("1 expired");
    expect(body.message).toContain("1 disabled");
    expect(body.message).toContain("1 banned");
  });

  it.each(["missing_owner", "dead", "expired", "transport", "account_mismatch", "no_context"] as const)(
    "returns HTTP 400 JSON previous_response_not_found on streaming explicit chain when owner WS fails with %s (#903)",
    async (reason) => {
      const affinityMap = getSessionAffinityMap();
      affinityMap.record("resp_old_session", "e1", "conv-old-session");

      let createCount = 0;
      mockCreateResponse = () => {
        createCount++;
        return Promise.reject(
          new PreviousResponseWebSocketError(`Owning WebSocket is unavailable (${reason})`, reason),
        );
      };

      const accountPool = createMockAccountPool();
      const fmt = createMockFormatAdapter();
      const req: ProxyRequest = {
        ...createDefaultRequest(),
        isStreaming: true,
        codexRequest: {
          ...createDefaultRequest().codexRequest,
          previous_response_id: "resp_old_session",
          useWebSocket: true,
        },
      };

      const { app } = buildTestApp({ accountPool, fmt, req });
      const res = await app.request("/test", { method: "POST" });

      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(createCount).toBe(1);
      expect(fmt.formatStreamError).not.toHaveBeenCalled();
      expect(accountPool.release).toHaveBeenCalledTimes(1);

      const body = await res.json();
      expect(body).toEqual({
        type: "error",
        error: {
          type: "invalid_request_error",
          code: "previous_response_not_found",
          param: "previous_response_id",
          message: "Previous response with id 'resp_old_session' not found.",
        },
      });
      if (reason === "account_mismatch") {
        expect(affinityMap.lookup("resp_old_session")).toBe("e1");
      } else {
        expect(affinityMap.lookup("resp_old_session")).toBeNull();
      }
    },
  );

  it("returns HTTP 400 JSON previous_response_not_found on streaming explicit chain when upstream returns 400 previous_response_not_found", async () => {
    const notFoundBody = JSON.stringify({
      error: {
        type: "invalid_request_error",
        code: "previous_response_not_found",
        message: "Previous response with id 'resp_upstream_stale' not found.",
      },
    });
    mockCreateResponse = () => Promise.reject(new CodexApiError(400, notFoundBody));

    const accountPool = createMockAccountPool();
    const fmt = createMockFormatAdapter();
    const req: ProxyRequest = {
      ...createDefaultRequest(),
      isStreaming: true,
      codexRequest: {
        ...createDefaultRequest().codexRequest,
        previous_response_id: "resp_upstream_stale",
      },
    };

    const { app } = buildTestApp({ accountPool, fmt, req });
    const res = await app.request("/test", { method: "POST" });

    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(fmt.formatStreamError).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body).toEqual({
      type: "error",
      error: {
        type: "invalid_request_error",
        code: "previous_response_not_found",
        param: "previous_response_id",
        message: "Previous response with id 'resp_upstream_stale' not found.",
      },
    });
  });

  it("keeps failing closed with 502 when explicit chain owner WS is busy", async () => {
    mockCreateResponse = () =>
      Promise.reject(new PreviousResponseWebSocketError("Owning WebSocket is unavailable (busy)", "busy"));

    const accountPool = createMockAccountPool();
    const fmt = createMockFormatAdapter();
    const req: ProxyRequest = {
      ...createDefaultRequest(),
      isStreaming: true,
      codexRequest: {
        ...createDefaultRequest().codexRequest,
        previous_response_id: "resp_busy_chain",
        useWebSocket: true,
      },
    };

    const { app } = buildTestApp({ accountPool, fmt, req });
    const res = await app.request("/test", { method: "POST" });

    expect(res.status).toBe(502);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
  });
});
