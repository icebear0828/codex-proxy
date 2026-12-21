/**
 * AccountRegistry — owns the Map<string, AccountEntry> and persistence.
 *
 * Handles: CRUD, queries, status mutations, and auto-status refresh.
 * Does NOT own acquire locks (that's AccountLifecycle's concern).
 */

import { randomBytes } from "crypto";
import { getConfig } from "../config.js";
import { jitter } from "../utils/jitter.js";
import {
  decodeJwtPayload,
  extractChatGptAccountId,
  extractUserProfile,
  isTokenExpired,
} from "./jwt-utils.js";
import type { CodexTokenMetadata } from "./token-metadata.js";
import type { AccountPersistence } from "./account-persistence.js";
import type {
  AccountEntry,
  AccountInfo,
  CodexFingerprintMode,
  CodexQuota,
} from "./types.js";
import { hasReachedCachedQuota, isServingFromCredits, isWindowSpent } from "./quota-skip.js";
import { isCfChallengeCooldownActive } from "./cf-challenge-cooldown.js";

import { safeEqual } from "./safe-equal.js";
import { normalizeMaxConcurrent } from "./account-concurrency.js";

type ResettableQuotaWindow = {
  used_percent: number | null;
  reset_at: number | null;
  limit_window_seconds?: number | null;
  limit_reached: boolean;
};

function nextResetAt(resetAt: number, windowSec: number | null | undefined, nowSec: number): number | null {
  if (windowSec == null || windowSec <= 0) return null;
  const elapsedWindows = Math.floor((nowSec - resetAt) / windowSec) + 1;
  return resetAt + elapsedWindows * windowSec;
}

function resetExpiredQuotaWindow(
  quotaWindow: ResettableQuotaWindow | null | undefined,
  nowSec: number,
): boolean {
  const resetAt = quotaWindow?.reset_at;
  if (quotaWindow == null || resetAt == null || nowSec < resetAt) return false;
  quotaWindow.used_percent = 0;
  quotaWindow.limit_reached = false;
  quotaWindow.reset_at = nextResetAt(resetAt, quotaWindow.limit_window_seconds, nowSec);
  return true;
}

/** The credit fallback suspension deadline while it is still in the future, else null. */
function activeSuspension(entry: AccountEntry): number | null {
  const until = entry.creditFallbackSuspendedUntil;
  return typeof until === "number" && until > Date.now() / 1000 ? until : null;
}

/** Options for {@link AccountRegistry.applyRateLimit429} / `applyAdditionalRateLimit429`. */
export interface RateLimit429Options {
  retryAfterSec?: number;
  resetsAtSec?: number;
  countRequest?: boolean;
  /**
   * The 429 itself says the usage window is spent (`usage_limit_reached`), so
   * the lock may run to the window's own reset_at.
   */
  windowExhausted?: boolean;
}

export class AccountRegistry {
  private accounts: Map<string, AccountEntry> = new Map();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistence: AccountPersistence;
  private persistDisabled: boolean;
  private persistBatchDepth = 0;
  private persistDirty = false;

  constructor(
    persistence: AccountPersistence,
    initialEntries: AccountEntry[],
    options?: { persistDisabled?: boolean },
  ) {
    this.persistence = persistence;
    this.persistDisabled = options?.persistDisabled ?? false;
    for (const entry of initialEntries) {
      this.accounts.set(entry.id, entry);
    }
  }

  /**
   * When true, the persistence layer is held in a quarantined state
   * (load() previously failed to parse accounts.json). All schedulePersist
   * and persistNow calls are no-ops so we don't overwrite the on-disk
   * file with the empty in-memory map. Manual recovery (restore the
   * backup and restart the process) is required to clear this flag.
   */
  isPersistDisabled(): boolean {
    return this.persistDisabled;
  }

  beginPersistenceBatch(): void {
    this.persistBatchDepth++;
  }

  endPersistenceBatch(): void {
    if (this.persistBatchDepth === 0) return;
    this.persistBatchDepth--;
    if (this.persistBatchDepth === 0 && this.persistDirty) {
      this.persistDirty = false;
      this.persistNow();
    }
  }

  // ── CRUD ──────────────────────────────────────────────────────────

  addAccount(
    token: string,
    refreshToken?: string | null,
    metadata?: Partial<CodexTokenMetadata>,
  ): string {
    const tokenAccountId = extractChatGptAccountId(token);
    const profile = extractUserProfile(token);
    const accountId = tokenAccountId ?? metadata?.accountId ?? null;
    const organizationId = metadata?.organizationId ?? null;
    const userId = profile?.chatgpt_user_id ?? metadata?.userId ?? null;
    const email = profile?.email ?? metadata?.email ?? null;
    const planType = profile?.chatgpt_plan_type ?? metadata?.planType ?? null;
    const accountIdSource = tokenAccountId
      ? "access_token"
      : metadata?.accountIdSource ?? null;

    for (const existing of this.accounts.values()) {
      const sameAccountUser = Boolean(
        accountId &&
        existing.accountId === accountId &&
        existing.userId === userId,
      );
      const sameOrganizationUser = Boolean(
        organizationId &&
        userId &&
        (!accountId || !existing.accountId) &&
        existing.organizationId === organizationId &&
        existing.userId === userId,
      );
      if (!sameAccountUser && !sameOrganizationUser && existing.token !== token) continue;

      existing.token = token;
      if (typeof refreshToken === "string" && refreshToken.length > 0) {
        existing.refreshToken = refreshToken;
      }
      existing.email = email ?? existing.email;
      existing.accountId = accountId ?? existing.accountId;
      existing.organizationId = organizationId ?? existing.organizationId ?? null;
      existing.accountIdSource = accountIdSource ?? existing.accountIdSource ?? null;
      existing.userId = userId ?? existing.userId;
      existing.planType = planType ?? existing.planType;
      existing.status = isTokenExpired(token) ? "expired" : "active";
      this.persistNow();
      return existing.id;
    }

    const id = randomBytes(8).toString("hex");
    const entry: AccountEntry = {
      id,
      token,
      refreshToken: refreshToken ?? null,
      email,
      accountId,
      organizationId,
      accountIdSource,
      userId,
      label: null,
      codexFingerprintMode: "off",
      maxConcurrent: null,
      creditFallback: false,
      creditFallbackSuspendedUntil: null,
      planType,
      proxyApiKey: "codex-proxy-" + randomBytes(24).toString("hex"),
      status: isTokenExpired(token) ? "expired" : "active",
      usage: {
        request_count: 0,
        input_tokens: 0,
        output_tokens: 0,
        cached_tokens: 0,
        empty_response_count: 0,
        last_used: null,
        window_request_count: 0,
        window_input_tokens: 0,
        window_output_tokens: 0,
        window_cached_tokens: 0,
        window_counters_reset_at: null,
        limit_window_seconds: null,
      },
      addedAt: new Date().toISOString(),
      cachedQuota: null,
      quotaFetchedAt: null,
    };

    this.accounts.set(id, entry);
    this.persistNow();
    return id;
  }

  removeAccount(id: string): boolean {
    const deleted = this.accounts.delete(id);
    if (deleted) this.schedulePersist();
    return deleted;
  }

  updateToken(entryId: string, newToken: string, refreshToken?: string): void {
    const entry = this.accounts.get(entryId);
    if (!entry) return;

    entry.token = newToken;
    // Never clear an existing RT — only replace with a new non-empty value
    if (typeof refreshToken === "string" && refreshToken.length > 0) {
      entry.refreshToken = refreshToken;
    }
    const profile = extractUserProfile(newToken);
    const accountId = extractChatGptAccountId(newToken);
    entry.email = profile?.email ?? entry.email;
    entry.planType = profile?.chatgpt_plan_type ?? entry.planType;
    entry.accountId = accountId ?? entry.accountId;
    entry.userId = profile?.chatgpt_user_id ?? entry.userId;
    if (accountId) entry.accountIdSource = "access_token";
    // Don't reactivate manually disabled or banned accounts
    if (entry.status !== "disabled" && entry.status !== "banned") {
      entry.status = isTokenExpired(newToken) ? "expired" : "active";
    }
    this.persistNow();
  }

  /**
   * Read a single account's RT from the active persistence backend.
   * Used to detect cross-process updates before consuming a one-time RT.
   */
  readEntryRTFromDisk(entryId: string): string | null {
    return this.persistence.readRefreshToken?.(entryId) ?? null;
  }

  setLabel(entryId: string, label: string | null): boolean {
    const entry = this.accounts.get(entryId);
    if (!entry) return false;
    entry.label = label;
    this.schedulePersist();
    return true;
  }

  setCodexFingerprintMode(entryId: string, mode: CodexFingerprintMode): boolean {
    const entry = this.accounts.get(entryId);
    if (!entry) return false;
    entry.codexFingerprintMode = mode;
    this.schedulePersist();
    return true;
  }

  /** Set the per-account concurrency cap. `null` reverts to the global setting. */
  setMaxConcurrent(entryId: string, maxConcurrent: number | null): boolean {
    const entry = this.accounts.get(entryId);
    if (!entry) return false;
    entry.maxConcurrent = maxConcurrent;
    this.schedulePersist();
    return true;
  }

  /**
   * Opt the account in/out of serving from its credit balance once the weekly
   * window is exhausted. Clears any suspension so a re-enable retries at once.
   */
  setCreditFallback(entryId: string, enabled: boolean): boolean {
    const entry = this.accounts.get(entryId);
    if (!entry) return false;
    entry.creditFallback = enabled;
    entry.creditFallbackSuspendedUntil = null;
    this.schedulePersist();
    return true;
  }

  /**
   * Upstream rejected a request on this account: stop billing its credits
   * until `untilSec`. No-op (returns false) when credit fallback is off.
   */
  suspendCreditFallback(entryId: string, untilSec: number): boolean {
    const entry = this.accounts.get(entryId);
    if (!entry || entry.creditFallback !== true) return false;
    entry.creditFallbackSuspendedUntil = Math.max(entry.creditFallbackSuspendedUntil ?? 0, untilSec);
    this.schedulePersist();
    return true;
  }

  // ── Status mutations ──────────────────────────────────────────────

  /** Returns true if the entry was found and mutated. */
  markStatus(entryId: string, status: AccountEntry["status"]): boolean {
    const entry = this.accounts.get(entryId);
    if (!entry) return false;
    entry.status = status;
    this.schedulePersist();
    return true;
  }

  /** Returns true if the entry was found and mutated. */
  /**
   * Handle an upstream 429 by writing into cachedQuota.rate_limit (primary
   * bucket) as the single source of truth. 429 body carries no bucket marker;
   * the next passive header collection on a successful response will overwrite
   * with ground truth (which may upgrade this to secondary if needed).
   *
   * - Synthesizes a minimal cachedQuota if none exists yet (new account).
   * - Never shrinks an existing lock — if cachedQuota already says the window
   *   is spent until further in the future (e.g. weekly bucket), keep that.
   * - Never extends a lock to the window's reset_at while that window still
   *   has room (not limit_reached, not 100% used) unless the 429 says the
   *   window is spent (`windowExhausted`). Other 429s (an image TPM limit, a
   *   burst limit) last as long as their hint, else the short backoff:
   *   `reset_at` holds the window's natural reset time even when nothing is
   *   limited, and copying it locked a 17%-used account for a whole week.
   * - Does NOT mutate `entry.status`; pool exclusion happens via
   *   {@link hasReachedCachedQuota}.
   *
   * Returns true if the entry was found.
   */
  applyRateLimit429(
    entryId: string,
    backoffSeconds: number,
    options?: RateLimit429Options,
  ): boolean {
    const entry = this.accounts.get(entryId);
    if (!entry) return false;

    const nowSec = Date.now() / 1000;
    const explicit = options?.resetsAtSec;
    const fromRetry = options?.retryAfterSec != null
      ? nowSec + jitter(options.retryAfterSec, 0.2)
      : null;
    const newResetAt = explicit ?? fromRetry ?? (nowSec + jitter(backoffSeconds, 0.2));

    const quota: CodexQuota = entry.cachedQuota ?? {
      plan_type: entry.planType ?? "unknown",
      rate_limit: {
        allowed: false,
        limit_reached: true,
        used_percent: 100,
        reset_at: newResetAt,
        limit_window_seconds: entry.usage.limit_window_seconds ?? null,
      },
      secondary_rate_limit: null,
      code_review_rate_limit: null,
    };

    const windowSpent = options?.windowExhausted === true || isWindowSpent(quota.rate_limit, nowSec);
    const existingResetAt = quota.rate_limit.reset_at;
    const finalResetAt = windowSpent && existingResetAt != null && existingResetAt > newResetAt
      ? existingResetAt
      : newResetAt;

    quota.rate_limit = {
      ...quota.rate_limit,
      allowed: false,
      limit_reached: true,
      used_percent: Math.max(quota.rate_limit.used_percent ?? 0, 100),
      remaining_percent: 0,
      reset_at: finalResetAt,
    };
    entry.cachedQuota = quota;
    entry.quotaFetchedAt = new Date().toISOString();

    if (options?.countRequest) {
      entry.usage.request_count++;
      entry.usage.last_used = new Date().toISOString();
      entry.usage.window_request_count = (entry.usage.window_request_count ?? 0) + 1;
    }

    this.schedulePersist();
    return true;
  }

  applyAdditionalRateLimit429(
    entryId: string,
    limitId: string,
    backoffSeconds: number,
    options?: RateLimit429Options,
  ): boolean {
    const entry = this.accounts.get(entryId);
    if (!entry) return false;

    const nowSec = Date.now() / 1000;
    const explicit = options?.resetsAtSec;
    const fromRetry = options?.retryAfterSec != null
      ? nowSec + jitter(options.retryAfterSec, 0.2)
      : null;
    const newResetAt = explicit ?? fromRetry ?? (nowSec + jitter(backoffSeconds, 0.2));
    const quota: CodexQuota = entry.cachedQuota ?? {
      plan_type: entry.planType ?? "unknown",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        used_percent: null,
        reset_at: null,
        limit_window_seconds: null,
      },
      secondary_rate_limit: null,
      code_review_rate_limit: null,
    };
    const limits = quota.rate_limits_by_limit_id ?? {};
    const existing = limits[limitId];
    // Same rule as applyRateLimit429: only a spent bucket keeps its own reset_at.
    const bucketSpent = options?.windowExhausted === true || isWindowSpent(existing, nowSec);
    const existingResetAt = existing?.reset_at;
    const finalResetAt = bucketSpent && existingResetAt != null && existingResetAt > newResetAt
      ? existingResetAt
      : newResetAt;

    limits[limitId] = {
      limit_id: limitId,
      limit_name: existing?.limit_name ?? limitId,
      allowed: false,
      limit_reached: true,
      used_percent: 100,
      remaining_percent: 0,
      reset_at: finalResetAt,
      limit_window_seconds: existing?.limit_window_seconds ?? entry.usage.limit_window_seconds ?? null,
      secondary_rate_limit: existing?.secondary_rate_limit ?? null,
    };
    quota.rate_limits_by_limit_id = limits;
    entry.cachedQuota = quota;
    entry.quotaFetchedAt = new Date().toISOString();

    if (options?.countRequest) {
      entry.usage.request_count++;
      entry.usage.last_used = new Date().toISOString();
      entry.usage.window_request_count = (entry.usage.window_request_count ?? 0) + 1;
    }

    this.schedulePersist();
    return true;
  }

  // ── Query ─────────────────────────────────────────────────────────

  getAccounts(): AccountInfo[] {
    const now = new Date();
    return [...this.accounts.values()].map((a) => {
      this.refreshStatus(a, now);
      return this.toInfo(a);
    });
  }

  getEntry(entryId: string): AccountEntry | undefined {
    return this.accounts.get(entryId);
  }

  getAllEntries(): AccountEntry[] {
    return [...this.accounts.values()];
  }

  get size(): number {
    return this.accounts.size;
  }

  isAuthenticated(): boolean {
    const now = new Date();
    // Mirror hasAvailableAccounts: skip_exhausted defaults to true per schema.
    // Using !== false (vs === true) lets call sites with minimal config mocks
    // observe the same default behavior as production.
    const skipExhausted = getConfig().quota?.skip_exhausted !== false;
    for (const entry of this.accounts.values()) {
      this.refreshStatus(entry, now);
      // "Authenticated" implies "has a usable account". Gate the cachedQuota
      // check on quota.skip_exhausted to stay consistent with hasAvailableAccounts
      // and AccountLifecycle.acquire(): when skip_exhausted=false the operator
      // has opted into still acquiring quota-exhausted accounts, so they remain
      // usable and we must report authenticated.
      if (
        entry.status === "active" &&
        !isCfChallengeCooldownActive(entry.id) &&
        (!skipExhausted || !hasReachedCachedQuota(entry))
      ) {
        return true;
      }
    }
    return false;
  }

  /** Fast check: is there at least one active account not in the exclude list? */
  hasAvailableAccounts(excludeIds?: string[]): boolean {
    const now = new Date();
    const skipExhausted = getConfig().quota.skip_exhausted === true;
    const excludeSet = excludeIds?.length ? new Set(excludeIds) : null;
    for (const entry of this.accounts.values()) {
      this.refreshStatus(entry, now);
      if (
        entry.status === "active" &&
        (!excludeSet || !excludeSet.has(entry.id)) &&
        !isCfChallengeCooldownActive(entry.id) &&
        (!skipExhausted || !hasReachedCachedQuota(entry))
      ) {
        return true;
      }
    }
    return false;
  }

  getUserInfo(): { email?: string; accountId?: string; planType?: string } | null {
    const first = [...this.accounts.values()].find((a) => a.status === "active");
    if (!first) return null;
    return {
      email: first.email ?? undefined,
      accountId: first.accountId ?? undefined,
      planType: first.planType ?? undefined,
    };
  }

  getProxyApiKey(): string | null {
    const first = [...this.accounts.values()].find((a) => a.status === "active");
    return first?.proxyApiKey ?? null;
  }

  validateProxyApiKey(key: string): boolean {
    const configKey = getConfig().server.proxy_api_key;
    if (configKey && safeEqual(key, configKey)) return true;
    for (const entry of this.accounts.values()) {
      if (entry.proxyApiKey && safeEqual(key, entry.proxyApiKey)) return true;
    }
    return false;
  }

  clearToken(): void {
    this.accounts.clear();
    this.persistNow();
  }

  getPoolSummary(): {
    total: number;
    active: number;
    expired: number;
    quota_exhausted: number;
    /** Count of accounts whose cachedQuota reports any bucket limit_reached.
     *  Derived from cachedQuota, NOT from a "rate_limited" status (retired). */
    rate_limited: number;
    refreshing: number;
    disabled: number;
    banned: number;
  } {
    const now = new Date();
    let active = 0, expired = 0, quota_exhausted = 0, rate_limited = 0, refreshing = 0, disabled = 0, banned = 0;
    for (const entry of this.accounts.values()) {
      this.refreshStatus(entry, now);
      if (entry.status === "active" && hasReachedCachedQuota(entry)) {
        rate_limited++;
        continue;
      }
      switch (entry.status) {
        case "active": active++; break;
        case "expired": expired++; break;
        case "quota_exhausted": quota_exhausted++; break;
        case "refreshing": refreshing++; break;
        case "disabled": disabled++; break;
        case "banned": banned++; break;
      }
    }
    return { total: this.accounts.size, active, expired, quota_exhausted, rate_limited, refreshing, disabled, banned };
  }

  // ── Quota / usage mutations ───────────────────────────────────────

  /** Record request usage on release (called by lifecycle). */
  recordUsage(
    entryId: string,
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cached_tokens?: number;
      estimated_cost_usd?: number;
      image_input_tokens?: number;
      image_output_tokens?: number;
      /** True when the request declared `tools: [{type: "image_generation"}]`.
       *  Used to drive the success/failure split below. */
      image_request_attempted?: boolean;
      /** Only meaningful when image_request_attempted=true. True iff upstream
       *  returned non-zero image output tokens (i.e. an image was actually
       *  generated, not silently stripped). */
      image_request_succeeded?: boolean;
    },
  ): void {
    const entry = this.accounts.get(entryId);
    if (!entry) return;

    entry.usage.request_count++;
    entry.usage.last_used = new Date().toISOString();
    if (usage) {
      entry.usage.input_tokens += usage.input_tokens ?? 0;
      entry.usage.output_tokens += usage.output_tokens ?? 0;
      entry.usage.cached_tokens = (entry.usage.cached_tokens ?? 0) + (usage.cached_tokens ?? 0);
      entry.usage.estimated_cost_usd = (entry.usage.estimated_cost_usd ?? 0) + (usage.estimated_cost_usd ?? 0);
      entry.usage.image_input_tokens = (entry.usage.image_input_tokens ?? 0) + (usage.image_input_tokens ?? 0);
      entry.usage.image_output_tokens = (entry.usage.image_output_tokens ?? 0) + (usage.image_output_tokens ?? 0);
      if (usage.image_request_attempted) {
        if (usage.image_request_succeeded) {
          entry.usage.image_request_count = (entry.usage.image_request_count ?? 0) + 1;
        } else {
          entry.usage.image_request_failed_count = (entry.usage.image_request_failed_count ?? 0) + 1;
        }
      }
    }
    entry.usage.window_request_count = (entry.usage.window_request_count ?? 0) + 1;
    if (usage) {
      entry.usage.window_input_tokens = (entry.usage.window_input_tokens ?? 0) + (usage.input_tokens ?? 0);
      entry.usage.window_output_tokens = (entry.usage.window_output_tokens ?? 0) + (usage.output_tokens ?? 0);
      entry.usage.window_cached_tokens = (entry.usage.window_cached_tokens ?? 0) + (usage.cached_tokens ?? 0);
      entry.usage.window_estimated_cost_usd = (entry.usage.window_estimated_cost_usd ?? 0) + (usage.estimated_cost_usd ?? 0);
      entry.usage.window_image_input_tokens = (entry.usage.window_image_input_tokens ?? 0) + (usage.image_input_tokens ?? 0);
      entry.usage.window_image_output_tokens = (entry.usage.window_image_output_tokens ?? 0) + (usage.image_output_tokens ?? 0);
      if (usage.image_request_attempted) {
        if (usage.image_request_succeeded) {
          entry.usage.window_image_request_count = (entry.usage.window_image_request_count ?? 0) + 1;
        } else {
          entry.usage.window_image_request_failed_count = (entry.usage.window_image_request_failed_count ?? 0) + 1;
        }
      }
    }
    this.schedulePersist();
  }

  recordEmptyResponse(entryId: string): void {
    const entry = this.accounts.get(entryId);
    if (!entry) return;
    entry.usage.empty_response_count++;
    this.schedulePersist();
  }

  updateCachedQuota(entryId: string, quota: CodexQuota): void {
    const entry = this.accounts.get(entryId);
    if (!entry) return;
    // Preserve previously known credits and reset credits when the incoming quota lacks them.
    // The passive header-driven path (rateLimitToQuota in proxy-rate-limit.ts)
    // does not carry credit balance or rate limit reset credits — only /codex/usage body (toQuota) does.
    // Without this merge, every /codex/responses call would wipe credits and reset credits.
    let mergedQuota: CodexQuota = { ...quota };
    if (quota.credits == null && entry.cachedQuota?.credits != null) {
      mergedQuota.credits = entry.cachedQuota.credits;
    }
    if (quota.reset_credits_available == null && entry.cachedQuota?.reset_credits_available != null) {
      mergedQuota.reset_credits_available = entry.cachedQuota.reset_credits_available;
    }
    entry.cachedQuota = mergedQuota;
    entry.quotaFetchedAt = new Date().toISOString();
    entry.quotaVerifyRequired = false; // Reset the dirty flag on fresh update
    this.schedulePersist();
  }

  syncRateLimitWindow(
    entryId: string,
    newResetAt: number | null,
    limitWindowSeconds: number | null,
  ): void {
    if (newResetAt == null) return;
    const entry = this.accounts.get(entryId);
    if (!entry) return;

    const oldResetAt = entry.usage.window_reset_at;
    if (oldResetAt != null && oldResetAt !== newResetAt) {
      const drift = Math.abs(newResetAt - oldResetAt);
      const windowSec = limitWindowSeconds ?? entry.usage.limit_window_seconds ?? 0;
      const threshold = windowSec > 0 ? windowSec * 0.5 : 3600;
      if (drift >= threshold) {
        console.log(`[AccountPool] Rate limit window rolled for ${entryId} (${entry.email ?? "?"}), resetting window counters (drift=${drift}s, threshold=${threshold}s)`);
        entry.usage.window_request_count = 0;
        entry.usage.window_input_tokens = 0;
        entry.usage.window_output_tokens = 0;
        entry.usage.window_cached_tokens = 0;
        entry.usage.window_estimated_cost_usd = 0;
        entry.usage.window_image_input_tokens = 0;
        entry.usage.window_image_output_tokens = 0;
        entry.usage.window_image_request_count = 0;
        entry.usage.window_image_request_failed_count = 0;
        entry.usage.window_counters_reset_at = new Date().toISOString();
      }
    }
    entry.usage.window_reset_at = newResetAt;
    if (limitWindowSeconds != null) {
      entry.usage.limit_window_seconds = limitWindowSeconds;
    }
    this.schedulePersist();
  }

  resetUsage(entryId: string): boolean {
    const entry = this.accounts.get(entryId);
    if (!entry) return false;
    entry.usage = {
      request_count: 0,
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      estimated_cost_usd: 0,
      empty_response_count: 0,
      last_used: null,
      window_reset_at: entry.usage.window_reset_at ?? null,
      window_request_count: 0,
      window_input_tokens: 0,
      window_output_tokens: 0,
      window_cached_tokens: 0,
      window_estimated_cost_usd: 0,
      window_counters_reset_at: new Date().toISOString(),
      limit_window_seconds: entry.usage.limit_window_seconds ?? null,
    };
    this.schedulePersist();
    return true;
  }

  // ── Internal ──────────────────────────────────────────────────────

  refreshStatus(entry: AccountEntry, now: Date): void {
    if (entry.status === "active" && isTokenExpired(entry.token)) {
      entry.status = "expired";
    }

    const windowResetAt = entry.usage.window_reset_at;
    const nowSec = now.getTime() / 1000;
    if (windowResetAt != null && nowSec >= windowResetAt) {
      console.log(`[AccountPool] Window expired for ${entry.id} (${entry.email ?? "?"}), resetting window counters`);
      entry.usage.window_request_count = 0;
      entry.usage.window_input_tokens = 0;
      entry.usage.window_output_tokens = 0;
      entry.usage.window_cached_tokens = 0;
      entry.usage.window_estimated_cost_usd = 0;
      entry.usage.window_image_input_tokens = 0;
      entry.usage.window_image_output_tokens = 0;
      entry.usage.window_image_request_count = 0;
      entry.usage.window_image_request_failed_count = 0;
      entry.usage.window_counters_reset_at = now.toISOString();
      const windowSec = entry.usage.limit_window_seconds;
      if (windowSec && windowSec > 0) {
        let nextReset = windowResetAt + windowSec;
        while (nextReset <= nowSec) nextReset += windowSec;
        entry.usage.window_reset_at = nextReset;
      } else {
        entry.usage.window_reset_at = null;
      }
      this.schedulePersist();
    }

    // Keep quota cards visible across reset boundaries. Passive quota collection
    // will overwrite these inferred values on the next successful upstream turn.
    const quota = entry.cachedQuota;
    if (quota) {
      let changed = false;
      changed = resetExpiredQuotaWindow(quota.rate_limit, nowSec) || changed;
      changed = resetExpiredQuotaWindow(quota.secondary_rate_limit, nowSec) || changed;
      changed = resetExpiredQuotaWindow(quota.code_review_rate_limit, nowSec) || changed;

      if (quota.rate_limits_by_limit_id) {
        for (const limit of Object.values(quota.rate_limits_by_limit_id)) {
          changed = resetExpiredQuotaWindow(limit, nowSec) || changed;
          if (limit.secondary_rate_limit) {
            changed = resetExpiredQuotaWindow(limit.secondary_rate_limit, nowSec) || changed;
          }
        }
      }

      if (changed) {
        entry.quotaVerifyRequired = true; // Mark dirty when offline reset rolls over
        this.schedulePersist();
      }

      // Fix #730 Bug 2: limit_reached=true with reset_at=null has no offline
      // unlock path (resetExpiredQuotaWindow returns false when reset_at is null).
      // Mark quotaVerifyRequired so ActiveQuotaRefresher proactively re-validates.
      if (!entry.quotaVerifyRequired) {
        const hasNullLockedPrimary =
          quota.rate_limit.limit_reached === true && quota.rate_limit.reset_at == null;
        const hasNullLockedBucket =
          quota.rate_limits_by_limit_id != null &&
          Object.values(quota.rate_limits_by_limit_id).some(
            (l) => l.limit_reached === true && l.reset_at == null,
          );
        if (hasNullLockedPrimary || hasNullLockedBucket) {
          entry.quotaVerifyRequired = true;
          this.schedulePersist();
        }
      }
    }
  }

  toInfo(entry: AccountEntry): AccountInfo {
    const payload = decodeJwtPayload(entry.token);
    const exp = payload?.exp;
    const info: AccountInfo = {
      id: entry.id,
      email: entry.email,
      accountId: entry.accountId,
      organizationId: entry.organizationId ?? null,
      accountIdSource: entry.accountIdSource ?? null,
      userId: entry.userId,
      label: entry.label,
      codexFingerprintMode: entry.codexFingerprintMode === "session" ? "session" : "off",
      maxConcurrent: normalizeMaxConcurrent(entry.maxConcurrent),
      creditFallback: entry.creditFallback === true,
      creditFallbackActive: isServingFromCredits(entry),
      creditFallbackSuspendedUntil: activeSuspension(entry),
      planType: entry.planType,
      status: entry.status,
      usage: { ...entry.usage },
      addedAt: entry.addedAt,
      expiresAt:
        typeof exp === "number"
          ? new Date(exp * 1000).toISOString()
          : null,
    };
    if (entry.cachedQuota) {
      info.quota = entry.cachedQuota;
      info.quotaFetchedAt = entry.quotaFetchedAt;
      if (entry.quotaVerifyRequired) {
        info.quotaVerifyRequired = entry.quotaVerifyRequired;
      }
    }
    return info;
  }

  // ── Persistence ───────────────────────────────────────────────────

  schedulePersist(): void {
    if (this.persistDisabled) return;
    if (this.persistBatchDepth > 0) {
      this.persistDirty = true;
      return;
    }
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persistNow();
    }, 1000);
  }

  persistNow(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.persistDisabled) return;
    if (this.persistBatchDepth > 0) {
      this.persistDirty = true;
      return;
    }
    this.persistence.save([...this.accounts.values()]);
  }

  destroy(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.persistNow();
  }
}
