/**
 * Retry-hint parsing and 429 classification for the image TPM incident
 * (2026-12-21): an image-model 429 carries its retry hint only in the message
 * text and must be told apart from the account's own usage limit.
 */

import { describe, it, expect } from "vitest";
import { CodexApiError } from "@src/proxy/codex-types.js";
import {
  extractRetryAfterSec,
  parseRetryHintSeconds,
  isImageModelRateLimitError,
  isUsageLimitReachedError,
} from "@src/proxy/error-classification.js";
import { codexApiErrorFromEvent } from "@src/translation/codex-api-error-from-event.js";

// Real upstream message from an Images request (2026-12-21), org id elided.
const IMAGE_TPM_MESSAGE =
  "Rate limit reached for gpt-image-2-codex (for limit gpt-image) in organization org-xxxx " +
  "on tokens per min (TPM): Limit 300000000, Used 300000000, Requested 605. " +
  "Please try again in 1.2s. Visit https://platform.openai.com/account/rate-limits to learn more.";

describe("parseRetryHintSeconds", () => {
  it.each([
    ["Please try again in 1.2s.", 1.2],
    ["Please try again in 850ms.", 0.85],
    ["Please try again in 6m0s.", 360],
    ["Please try again in 1h2m3.5s.", 3723.5],
    ["Please try again in 20 seconds.", 20],
    ["Please try again in 500 milliseconds.", 0.5],
    ["Please try again in 2 minutes.", 120],
  ])("parses %j", (text, seconds) => {
    expect(parseRetryHintSeconds(text)).toBeCloseTo(seconds, 6);
  });

  it("returns undefined without a hint", () => {
    expect(parseRetryHintSeconds("Rate limit reached.")).toBeUndefined();
    expect(parseRetryHintSeconds("Please try again in a moment.")).toBeUndefined();
    expect(parseRetryHintSeconds("Please try again in 0s.")).toBeUndefined();
  });
});

describe("extractRetryAfterSec — message hint fallback", () => {
  it("reads the hint from an HTTP image TPM 429 that has no structured fields", () => {
    const body = JSON.stringify({
      error: { message: IMAGE_TPM_MESSAGE, type: "tokens", code: "rate_limit_exceeded" },
    });
    expect(extractRetryAfterSec(body)).toBeCloseTo(1.2, 6);
  });

  it("reads the hint from the SSE response.failed path (codexApiErrorFromEvent)", () => {
    const err = codexApiErrorFromEvent({
      code: "rate_limit_exceeded",
      message: IMAGE_TPM_MESSAGE.replace("1.2s", "850ms"),
    });
    expect(err.status).toBe(429);
    expect(extractRetryAfterSec(err.body)).toBeCloseTo(0.85, 6);
  });

  it("reads the hint from a non-JSON body", () => {
    expect(extractRetryAfterSec(`429 Too Many Requests: ${IMAGE_TPM_MESSAGE}`)).toBeCloseTo(1.2, 6);
  });

  it("prefers structured resets_in_seconds over the message hint", () => {
    const body = JSON.stringify({ error: { resets_in_seconds: 30, message: "Please try again in 1.2s." } });
    expect(extractRetryAfterSec(body)).toBe(30);
  });

  it("reads structured fields from a WS response.failed frame", () => {
    const body = JSON.stringify({
      type: "response.failed",
      response: { error: { code: "usage_limit_reached", resets_in_seconds: 45 } },
    });
    expect(extractRetryAfterSec(body)).toBe(45);
  });
});

describe("isImageModelRateLimitError", () => {
  it("matches the image TPM 429 (HTTP and SSE shapes)", () => {
    const http = new CodexApiError(429, JSON.stringify({ error: { message: IMAGE_TPM_MESSAGE } }));
    const sse = codexApiErrorFromEvent({ code: "rate_limit_exceeded", message: IMAGE_TPM_MESSAGE });
    expect(isImageModelRateLimitError(http)).toBe(true);
    expect(isImageModelRateLimitError(sse)).toBe(true);
  });

  it("does not match account usage limits or other statuses", () => {
    const usage = new CodexApiError(429, JSON.stringify({
      error: { type: "usage_limit_reached", message: "The usage limit has been reached", resets_in_seconds: 60 },
    }));
    const text = new CodexApiError(429, JSON.stringify({
      error: { code: "rate_limit_exceeded", message: "Rate limit reached for gpt-5.4. Please try again in 2s." },
    }));
    const not429 = new CodexApiError(500, JSON.stringify({ error: { message: IMAGE_TPM_MESSAGE } }));
    expect(isImageModelRateLimitError(usage)).toBe(false);
    expect(isImageModelRateLimitError(text)).toBe(false);
    expect(isImageModelRateLimitError(not429)).toBe(false);
  });
});

describe("isUsageLimitReachedError", () => {
  it("matches usage_limit_reached in HTTP, SSE and WS shapes", () => {
    expect(isUsageLimitReachedError(new CodexApiError(429, JSON.stringify({
      error: { type: "usage_limit_reached", resets_in_seconds: 60 },
    })))).toBe(true);
    expect(isUsageLimitReachedError(codexApiErrorFromEvent({
      code: "usage_limit_reached", message: "The usage limit has been reached",
    }))).toBe(true);
    expect(isUsageLimitReachedError(new CodexApiError(429, JSON.stringify({
      type: "response.failed", response: { error: { code: "usage_limit_reached" } },
    })))).toBe(true);
  });

  it("does not match transient rate limits", () => {
    expect(isUsageLimitReachedError(codexApiErrorFromEvent({
      code: "rate_limit_exceeded", message: IMAGE_TPM_MESSAGE,
    }))).toBe(false);
    expect(isUsageLimitReachedError(new CodexApiError(429, "rate limited"))).toBe(false);
  });
});
