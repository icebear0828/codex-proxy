import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import {
  buildAccountExhaustionDetail,
  respondWithModelNotAvailableForPlan,
  respondWithNoAccount,
  respondWithPreviousResponseNotFound,
  respondWithProxyError,
} from "@src/routes/shared/proxy-error-response.js";
import type { ProxyRequest } from "@src/routes/shared/proxy-handler-types.js";
import { createMockFormatAdapter } from "@helpers/format-adapter.js";

function createRequest(isStreaming: boolean): ProxyRequest {
  return {
    codexRequest: {
      model: "codex",
      instructions: "You are helpful",
      input: [{ role: "user", content: "hello" }],
      stream: isStreaming,
    },
    model: "codex",
    isStreaming,
  };
}

describe("proxy error response helpers", () => {
  it("builds account exhaustion detail from inactive pool counts", () => {
    expect(buildAccountExhaustionDetail({
      total: 6,
      active: 0,
      rate_limited: 2,
      expired: 1,
      banned: 1,
      disabled: 0,
      quota_exhausted: 1,
      refreshing: 1,
    }, "Rate limited")).toBe(
      "All accounts exhausted (2 rate-limited, 1 expired, 1 banned, 1 quota-exhausted, 1 refreshing). Rate limited",
    );
  });

  it("formats non-streaming proxy errors with the route-specific 429 formatter", async () => {
    const app = new Hono();
    const fmt = createMockFormatAdapter();
    const req = createRequest(false);

    app.get("/error", (c) => respondWithProxyError({
      c,
      req,
      fmt,
      status: 429,
      message: "All accounts exhausted",
      useFormat429: true,
    }));

    const res = await app.request("/error");

    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: "rate_limited",
      message: "All accounts exhausted",
    });
    expect(fmt.format429).toHaveBeenCalledWith("All accounts exhausted");
    expect(fmt.formatError).not.toHaveBeenCalled();
  });

  it("formats streaming proxy errors as SSE when the adapter supports stream errors", async () => {
    const app = new Hono();
    const fmt = createMockFormatAdapter();
    const req = createRequest(true);

    app.get("/stream-error", (c) => respondWithProxyError({
      c,
      req,
      fmt,
      status: 503,
      message: "No accounts",
    }));

    const res = await app.request("/stream-error");
    const text = await res.text();

    expect(res.headers.get("Content-Type")).toContain("text/event-stream");
    expect(text).toContain("event: response.failed");
    expect(text).toContain("No accounts");
    expect(fmt.formatStreamError).toHaveBeenCalledWith(503, "No accounts");
  });

  it("preserves route-specific no-account JSON responses for non-streaming requests", async () => {
    const app = new Hono();
    const fmt = createMockFormatAdapter();
    const req = createRequest(false);

    app.get("/no-account", (c) => respondWithNoAccount({ c, req, fmt }));

    const res = await app.request("/no-account");

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "no_account" });
    expect(fmt.formatNoAccount).toHaveBeenCalledOnce();
  });

  it("formats non-streaming 500 proxy errors with the route formatter", async () => {
    const app = new Hono();
    const fmt = createMockFormatAdapter();
    app.get("/server-error", (c) => respondWithProxyError({
      c,
      req: createRequest(false),
      fmt,
      status: 500,
      message: "internal error",
    }));

    const res = await app.request("/server-error");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "api_error",
      status: 500,
      message: "internal error",
    });
    expect(fmt.formatError).toHaveBeenCalledWith(500, "internal error");
  });

  it("preserves the error status for streaming proxy errors returned as SSE", async () => {
    const app = new Hono();
    const fmt = createMockFormatAdapter();
    app.get("/stream-server-error", (c) => respondWithProxyError({
      c,
      req: createRequest(true),
      fmt,
      status: 500,
      message: "internal error",
    }));

    const res = await app.request("/stream-server-error");
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: response.failed");
    expect(text).toContain("internal error");
    expect(fmt.formatStreamError).toHaveBeenCalledWith(500, "internal error");
  });

  it("preserves the no-account status for streaming requests", async () => {
    const app = new Hono();
    const fmt = createMockFormatAdapter();
    const req = createRequest(true);

    app.get("/stream-no-account", (c) => respondWithNoAccount({ c, req, fmt }));

    const res = await app.request("/stream-no-account");
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: response.failed");
    expect(text).toContain("No available accounts");
    expect(fmt.formatStreamError).toHaveBeenCalledWith(
      503,
      "No available accounts. All accounts are expired or rate-limited.",
    );
    expect(fmt.formatNoAccount).not.toHaveBeenCalled();
  });

  it("formats previous_response_not_found as HTTP 400 JSON with OpenAI error code", async () => {
    const app = new Hono();
    app.get("/prev-not-found", (c) => respondWithPreviousResponseNotFound({
      c,
      previousResponseId: "resp_stale_123",
    }));

    const res = await app.request("/prev-not-found");
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      type: "error",
      error: {
        type: "invalid_request_error",
        code: "previous_response_not_found",
        param: "previous_response_id",
        message: "Previous response with id 'resp_stale_123' not found.",
      },
    });
  });

  it("formats model_not_available_for_plan as HTTP 400 JSON with plan details", async () => {
    const app = new Hono();
    app.get("/plan-mismatch", (c) => respondWithModelNotAvailableForPlan({
      c,
      model: "gpt-6.2-sol",
      activePlans: ["plus"],
      entitledPlans: ["prolite"],
    }));

    const res = await app.request("/plan-mismatch");
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      type: "error",
      error: {
        type: "invalid_request_error",
        code: "model_not_available_for_plan",
        param: "model",
        message: 'Model "gpt-6.2-sol" is not available for active account plan(s) (plus); entitled plan(s): prolite.',
      },
    });
  });
});
