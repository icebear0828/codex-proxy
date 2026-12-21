/**
 * Regression tests for the 2026-12-21 incident: an image TPM 429 locked a
 * Pro account until its weekly window reset (~7 days) while `/codex/usage`
 * reported it 17% used.
 *
 * - A 429 must not run a lock to the window's reset_at unless the window is
 *   spent (already reached in cache, or the 429 says `usage_limit_reached`).
 * - An image-model limit (`gpt-image`) leaves the account's quota alone.
 * - ActiveQuotaRefresher drops a persisted lock that merely mirrors the
 *   window's reset time once fresh `/usage` says that window has room, but
 *   still keeps 429-hint locks (`/usage` can be optimistic for free plans).
 *
 * CodexApi is mocked: no test here talks to upstream.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const mockGetUsage = vi.fn();

vi.mock("@src/proxy/codex-api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@src/proxy/codex-api.js")>();
  return {
    ...actual,
    CodexApi: vi.fn().mockImplementation(() => ({ getUsage: mockGetUsage })),
  };
});

import { createMemoryPersistence } from "@helpers/account-pool-factory.js";
import { createValidJwt } from "@helpers/jwt.js";
import { createMockConfig } from "@helpers/config.js";
import { setConfigForTesting, resetConfigForTesting } from "@src/config.js";
import { AccountPool } from "@src/auth/account-pool.js";
import { ActiveQuotaRefresher, preserveLearnedLocks } from "@src/auth/active-quota-refresher.js";
import { hasReachedCachedQuota } from "@src/auth/quota-skip.js";
import { CodexApiError } from "@src/proxy/codex-types.js";
import type { CodexUsageResponse } from "@src/proxy/codex-types.js";
import { codexApiErrorFromEvent } from "@src/translation/codex-api-error-from-event.js";
import { handleCodexApiError } from "@src/routes/shared/proxy-error-handler.js";
import type { CodexQuota } from "@src/auth/types.js";

const WEEK = 7 * 24 * 3600;
const NOW_MS = Date.UTC(2026, 11, 21, 8, 3, 14); // 16:03:14 CST, when gleery was locked
const NOW = NOW_MS / 1000;
const WEEKLY_RESET = Math.floor(NOW) + 6 * 24 * 3600 + 17 * 3600; // 12-28 09:08 CST-ish
const HOST_MODEL = "gpt-6.2-sol";

const IMAGE_TPM_MESSAGE =
  "Rate limit reached for gpt-image-2-codex (for limit gpt-image) in organization org-xxxx " +
  "on tokens per min (TPM): Limit 300000000, Used 300000000, Requested 605. " +
  "Please try again in 1.2s. Visit https://platform.openai.com/account/rate-limits to learn more.";

function weeklyQuota(usedPercent: number, overrides: Partial<CodexQuota["rate_limit"]> = {}): CodexQuota {
  return {
    plan_type: "pro",
    rate_limit: {
      allowed: true,
      limit_reached: false,
      used_percent: usedPercent,
      remaining_percent: 100 - usedPercent,
      reset_at: WEEKLY_RESET,
      limit_window_seconds: WEEK,
      ...overrides,
    },
    secondary_rate_limit: null,
    code_review_rate_limit: null,
  };
}

/** The lock gleery carried on the mini: 100% used / 83% remaining until the weekly reset. */
function legacyMirroredLock(): CodexQuota {
  return weeklyQuota(100, {
    allowed: false,
    limit_reached: true,
    remaining_percent: 83,
  });
}

function usageResponse(usedPercent: number, opts: { limitReached?: boolean; resetAt?: number } = {}): CodexUsageResponse {
  const resetAt = opts.resetAt ?? WEEKLY_RESET;
  return {
    plan_type: "pro",
    rate_limit: {
      allowed: !opts.limitReached,
      limit_reached: opts.limitReached ?? false,
      primary_window: {
        used_percent: usedPercent,
        limit_window_seconds: WEEK,
        reset_after_seconds: Math.max(0, Math.round(resetAt - Date.now() / 1000)),
        reset_at: resetAt,
      },
      secondary_window: null,
    },
    code_review_rate_limit: null,
    credits: null,
  };
}

function makePool(): AccountPool {
  return new AccountPool({
    persistence: createMemoryPersistence(),
    rotationStrategy: "round_robin",
    initialToken: null,
    rateLimitBackoffSeconds: 60,
  });
}

async function runRefresherTick(pool: AccountPool): Promise<void> {
  const refresher = new ActiveQuotaRefresher(pool);
  refresher.stop(); // no follow-up tick gets scheduled
  const tick = (refresher as unknown as { tick(): Promise<void> }).tick();
  await vi.advanceTimersByTimeAsync(10_000); // the per-account stagger delay
  await tick;
}

describe("429 on a window that still has room", () => {
  let pool: AccountPool;
  let id: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    setConfigForTesting(createMockConfig());
    pool = makePool();
    id = pool.addAccount(createValidJwt({ accountId: "gleery", planType: "pro" }));
    pool.updateCachedQuota(id, weeklyQuota(17));
  });

  afterEach(() => {
    pool.destroy();
    resetConfigForTesting();
    vi.useRealTimers();
  });

  it("image TPM 429 retries elsewhere and leaves the account's quota alone", () => {
    pool.setCreditFallback(id, true);
    const err = codexApiErrorFromEvent({ code: "rate_limit_exceeded", message: IMAGE_TPM_MESSAGE });

    const decision = handleCodexApiError(err, pool, id, HOST_MODEL, "Test", false);

    expect(decision).toMatchObject({ action: "retry", status: 429, useFormat429: true, releaseBeforeRetry: true });
    const entry = pool.getEntry(id)!;
    expect(entry.cachedQuota?.rate_limit).toMatchObject({ limit_reached: false, used_percent: 17, reset_at: WEEKLY_RESET });
    expect(entry.creditFallbackSuspendedUntil ?? null).toBeNull();
    expect(hasReachedCachedQuota(entry)).toBe(false);
    expect(pool.hasAvailableAccounts()).toBe(true);
  });

  it("image TPM 429 over HTTP is handled the same way", () => {
    const err = new CodexApiError(429, JSON.stringify({
      error: { message: IMAGE_TPM_MESSAGE, type: "tokens", code: "rate_limit_exceeded" },
    }));

    handleCodexApiError(err, pool, id, HOST_MODEL, "Test", false);

    expect(pool.getEntry(id)!.cachedQuota?.rate_limit.limit_reached).toBe(false);
    expect(pool.hasAvailableAccounts()).toBe(true);
  });

  it("a hint-less 429 locks for the short backoff, not until the weekly reset", () => {
    const err = new CodexApiError(429, JSON.stringify({
      error: { code: "rate_limit_exceeded", message: "Rate limit reached." },
    }));

    handleCodexApiError(err, pool, id, HOST_MODEL, "Test", false);

    const lock = pool.getEntry(id)!.cachedQuota!.rate_limit;
    expect(lock.limit_reached).toBe(true);
    expect(lock.reset_at!).toBeGreaterThanOrEqual(NOW + 60 * 0.8 - 1);
    expect(lock.reset_at!).toBeLessThanOrEqual(NOW + 60 * 1.2 + 1);
    expect(pool.hasAvailableAccounts()).toBe(false);

    vi.setSystemTime(NOW_MS + 2 * 60_000);
    expect(pool.hasAvailableAccounts()).toBe(true);
  });

  it("a retry hint in the message text sets the lock length", () => {
    const err = new CodexApiError(429, JSON.stringify({
      error: { code: "rate_limit_exceeded", message: "Rate limit reached. Please try again in 850ms." },
    }));

    handleCodexApiError(err, pool, id, HOST_MODEL, "Test", false);

    const lock = pool.getEntry(id)!.cachedQuota!.rate_limit;
    expect(lock.limit_reached).toBe(true);
    expect(lock.reset_at!).toBeLessThanOrEqual(NOW + 0.85 * 1.2 + 0.01);

    vi.setSystemTime(NOW_MS + 2_000);
    expect(pool.hasAvailableAccounts()).toBe(true);
  });

  it("usage_limit_reached still locks until the window's own reset", () => {
    const err = new CodexApiError(429, JSON.stringify({
      error: { type: "usage_limit_reached", message: "The usage limit has been reached", resets_in_seconds: 60 },
    }));

    handleCodexApiError(err, pool, id, HOST_MODEL, "Test", false);

    expect(pool.getEntry(id)!.cachedQuota!.rate_limit).toMatchObject({
      limit_reached: true,
      used_percent: 100,
      remaining_percent: 0,
      reset_at: WEEKLY_RESET,
    });
  });

  it("a window already at 100% (credit-billed /usage view) keeps its reset_at", () => {
    pool.updateCachedQuota(id, weeklyQuota(100));

    pool.applyRateLimit429(id, {});

    expect(pool.getEntry(id)!.cachedQuota!.rate_limit.reset_at).toBe(WEEKLY_RESET);
  });

  it("a per-model bucket with room gets the short backoff, not its window reset", () => {
    const bucketReset = Math.floor(NOW) + 3 * 3600;
    pool.updateCachedQuota(id, {
      ...weeklyQuota(17),
      rate_limits_by_limit_id: {
        codex_bengalfox: {
          limit_id: "codex_bengalfox",
          limit_name: "GPT-5.3-Codex-Spark",
          allowed: true,
          limit_reached: false,
          used_percent: 10,
          remaining_percent: 90,
          reset_at: bucketReset,
          limit_window_seconds: 5 * 3600,
        },
      },
    });

    pool.applyAdditionalRateLimit429(id, "codex_bengalfox", {});

    const bucket = pool.getEntry(id)!.cachedQuota!.rate_limits_by_limit_id!.codex_bengalfox;
    expect(bucket.limit_reached).toBe(true);
    expect(bucket.reset_at!).toBeLessThanOrEqual(NOW + 60 * 1.2 + 1);
  });
});

describe("ActiveQuotaRefresher heals a lock that mirrors the window reset", () => {
  let pool: AccountPool;
  let id: string;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS + 3600_000);
    setConfigForTesting(createMockConfig());
    mockGetUsage.mockReset();
    pool = makePool();
    id = pool.addAccount(createValidJwt({ accountId: "gleery", planType: "pro" }));
  });

  afterEach(() => {
    pool.destroy();
    resetConfigForTesting();
    vi.useRealTimers();
  });

  it("drops gleery's persisted week-long lock once /usage says 17% used", async () => {
    pool.updateCachedQuota(id, legacyMirroredLock());
    expect(pool.hasAvailableAccounts()).toBe(false);
    mockGetUsage.mockResolvedValue(usageResponse(17));

    await runRefresherTick(pool);

    expect(mockGetUsage).toHaveBeenCalledTimes(1);
    const entry = pool.getEntry(id)!;
    expect(entry.cachedQuota!.rate_limit).toMatchObject({ limit_reached: false, used_percent: 17, reset_at: WEEKLY_RESET });
    expect(hasReachedCachedQuota(entry)).toBe(false);
    expect(pool.hasAvailableAccounts()).toBe(true);
  });

  it("keeps a lock learned from a 429 hint when /usage claims availability (free-plan case)", async () => {
    const hintLockResetAt = WEEKLY_RESET - 3 * 3600 + 17; // jittered hint, not on the window boundary
    pool.updateCachedQuota(id, weeklyQuota(100, { allowed: false, limit_reached: true, reset_at: hintLockResetAt }));
    mockGetUsage.mockResolvedValue(usageResponse(30));

    await runRefresherTick(pool);

    const lock = pool.getEntry(id)!.cachedQuota!.rate_limit;
    expect(lock.limit_reached).toBe(true);
    expect(lock.reset_at).toBe(hintLockResetAt);
    expect(pool.hasAvailableAccounts()).toBe(false);
  });

  it("keeps the lock while /usage reports the window full (credit-billed, not reached)", async () => {
    pool.updateCachedQuota(id, legacyMirroredLock());
    mockGetUsage.mockResolvedValue(usageResponse(100));

    await runRefresherTick(pool);

    expect(pool.getEntry(id)!.cachedQuota!.rate_limit.limit_reached).toBe(true);
  });

  it("keeps the lock when /usage itself says the window is reached", async () => {
    pool.updateCachedQuota(id, legacyMirroredLock());
    mockGetUsage.mockResolvedValue(usageResponse(100, { limitReached: true }));

    await runRefresherTick(pool);

    expect(pool.getEntry(id)!.cachedQuota!.rate_limit).toMatchObject({ limit_reached: true, reset_at: WEEKLY_RESET });
  });
});

describe("preserveLearnedLocks — window-boundary heal", () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const reset = nowSec + 5 * 24 * 3600;

  function fresh(usedPercent: number, resetAt: number | null = reset): CodexQuota {
    return {
      plan_type: "pro",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        used_percent: usedPercent,
        remaining_percent: 100 - usedPercent,
        reset_at: resetAt,
        limit_window_seconds: WEEK,
      },
      secondary_rate_limit: null,
      code_review_rate_limit: null,
    };
  }

  function locked(resetAt: number): CodexQuota {
    return {
      ...fresh(100),
      rate_limit: { allowed: false, limit_reached: true, used_percent: 100, remaining_percent: 0, reset_at: resetAt, limit_window_seconds: WEEK },
    };
  }

  it("drops a lock within rounding of the fresh window reset", () => {
    expect(preserveLearnedLocks(locked(reset + 30), fresh(17)).rate_limit.limit_reached).toBe(false);
  });

  it("keeps a lock off the window boundary", () => {
    expect(preserveLearnedLocks(locked(reset - 2 * 3600), fresh(17)).rate_limit.limit_reached).toBe(true);
  });

  it("keeps the lock when /usage gives no reset time or no usage figure", () => {
    expect(preserveLearnedLocks(locked(reset), fresh(17, null)).rate_limit.limit_reached).toBe(true);
    const noUsage = fresh(17);
    noUsage.rate_limit.used_percent = null;
    expect(preserveLearnedLocks(locked(reset), noUsage).rate_limit.limit_reached).toBe(true);
  });

  it("drops a per-model bucket lock on its own window boundary", () => {
    const bucketReset = nowSec + 3 * 3600;
    const bucket = (limitReached: boolean, used: number) => ({
      limit_id: "codex_bengalfox",
      limit_name: "codex_bengalfox",
      allowed: !limitReached,
      limit_reached: limitReached,
      used_percent: used,
      remaining_percent: 100 - used,
      reset_at: bucketReset,
      limit_window_seconds: 5 * 3600,
      secondary_rate_limit: null,
    });
    const existing = { ...fresh(17), rate_limits_by_limit_id: { codex_bengalfox: bucket(true, 100) } };
    const next = { ...fresh(17), rate_limits_by_limit_id: { codex_bengalfox: bucket(false, 20) } };

    expect(preserveLearnedLocks(existing, next).rate_limits_by_limit_id?.codex_bengalfox?.limit_reached).toBe(false);
  });
});
