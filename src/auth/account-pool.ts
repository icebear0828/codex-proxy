/**
 * AccountPool — facade composing AccountRegistry (state + CRUD) and
 * AccountLifecycle (acquire locks + rotation).
 *
 * All 31 public methods delegate to the sub-modules.
 * External importers see the exact same API — zero migration needed.
 */

import { getConfig } from "../config.js";
import { createFsPersistence } from "./account-persistence.js";
import { AccountRegistry, type RateLimit429Options } from "./account-registry.js";
import { AccountLifecycle } from "./account-lifecycle.js";
import { isServingFromCredits } from "./quota-skip.js";
import type { AccountPersistence, PersistenceLoadHealth } from "./account-persistence.js";
import type { AccountCapacitySummary, AccountConcurrencySnapshot, AcquireSlotOwner } from "./account-lifecycle.js";
import type { CodexTokenMetadata } from "./token-metadata.js";
import type { RotationStrategyName } from "./rotation-strategy.js";
import type {
  AccountEntry,
  AccountInfo,
  AcquiredAccount,
  CodexFingerprintMode,
  CodexQuota,
} from "./types.js";

/**
 * How long credit fallback stays off after upstream rejects an account without
 * saying when to retry. Matches the active quota refresher's per-account gap,
 * so a fresh credit balance is usually known by the time it lifts.
 */
export const CREDIT_FALLBACK_SUSPEND_SECONDS = 30 * 60;

export interface PersistenceHealth {
  ok: boolean;
  reason?: "load_failed_quarantined" | "load_failed_unquarantined";
  message?: string;
  quarantined?: boolean;
  backupPath?: string | null;
}

export class AccountPool {
  private registry: AccountRegistry;
  private lifecycle: AccountLifecycle;
  private persistenceHealth: PersistenceLoadHealth | null = null;
  private _onExpired?: (entryId: string) => void;

  constructor(options?: {
    persistence?: AccountPersistence;
    rotationStrategy?: RotationStrategyName;
    initialToken?: string | null;
    rateLimitBackoffSeconds?: number;
  }) {
    const persistence = options?.persistence ?? createFsPersistence();

    const needsConfig =
      options?.rotationStrategy === undefined ||
      options?.initialToken === undefined ||
      options?.rateLimitBackoffSeconds === undefined;
    const config = needsConfig ? getConfig() : undefined;

    const strategyName = options?.rotationStrategy ?? config!.auth.rotation_strategy;
    this.rateLimitBackoffSeconds =
      options?.rateLimitBackoffSeconds ?? config!.auth.rate_limit_backoff_seconds;

    // Load persisted entries. When loadFailed=true, the file on disk was
    // unparseable and has been quarantined; we must not write the empty
    // in-memory map back over the (now renamed) original. The registry's
    // persistDisabled flag keeps schedulePersist/persistNow as no-ops
    // until the user restores a healthy accounts.json and restarts.
    const loaded = persistence.load();
    if (loaded.loadFailed === true) {
      // Default to assuming quarantine succeeded if the persistence
      // implementation didn't report — older/mocked impls predate the
      // health field. The file-based createFsPersistence always reports.
      this.persistenceHealth = loaded.health ?? { quarantined: true, backupPath: null, store: "accounts.json" };
    }
    this.registry = new AccountRegistry(persistence, loaded.entries, {
      persistDisabled: loaded.loadFailed === true,
    });
    this.lifecycle = new AccountLifecycle(this.registry, strategyName);

    // Override with initial token if set
    const initialToken =
      options?.initialToken !== undefined
        ? options.initialToken
        : config!.auth.jwt_token;
    if (initialToken) {
      this.addAccount(initialToken);
    }
    const envToken = process.env.CODEX_JWT_TOKEN;
    if (envToken) {
      this.addAccount(envToken);
    }
  }

  private rateLimitBackoffSeconds: number;

  // ── Lifecycle (acquire/release) ───────────────────────────────────

  /**
   * Take a slot on an account. Pass `owner` (an object kept for the request's
   * lifetime) and hand the same object to {@link release} so the request frees
   * its own slot; `ownerLabel` names the request if the slot is later
   * auto-released as stale.
   */
  acquire(
    options?: {
      model?: string;
      serviceTier?: string | null;
      excludeIds?: string[];
      preferredEntryId?: string;
    } & AcquireSlotOwner,
  ): AcquiredAccount | null {
    return this.lifecycle.acquire(options);
  }

  release(
    entryId: string,
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cached_tokens?: number;
      estimated_cost_usd?: number;
      image_input_tokens?: number;
      image_output_tokens?: number;
      image_request_attempted?: boolean;
      image_request_succeeded?: boolean;
    },
    owner?: object,
  ): void {
    this.lifecycle.release(entryId, usage, owner);
  }

  releaseWithoutCounting(entryId: string, owner?: object): void {
    this.lifecycle.releaseWithoutCounting(entryId, owner);
  }

  /** Fast check: is there at least one active account not in the exclude list? */
  hasAvailableAccounts(excludeIds?: string[]): boolean {
    return this.registry.hasAvailableAccounts(excludeIds);
  }

  setRotationStrategy(name: "least_used" | "round_robin" | "sticky"): void {
    this.lifecycle.setRotationStrategy(name);
  }

  getDistinctPlanAccounts(): Array<{
    planType: string;
    entryId: string;
    token: string;
    accountId: string | null;
  }> {
    return this.lifecycle.getDistinctPlanAccounts();
  }

  // ── CRUD ──────────────────────────────────────────────────────────

  addAccount(
    token: string,
    refreshToken?: string | null,
    metadata?: Partial<CodexTokenMetadata>,
  ): string {
    return this.registry.addAccount(token, refreshToken, metadata);
  }

  async withPersistenceBatch<T>(fn: () => Promise<T>): Promise<T> {
    this.registry.beginPersistenceBatch();
    try {
      return await fn();
    } finally {
      this.registry.endPersistenceBatch();
    }
  }

  removeAccount(id: string): boolean {
    this.lifecycle.clearLock(id);
    this.evictWsPool(id);
    return this.registry.removeAccount(id);
  }

  updateToken(entryId: string, newToken: string, refreshToken?: string): void {
    this.registry.updateToken(entryId, newToken, refreshToken);
    // The new access_token doesn't take effect on already-open WebSocket
    // sessions (the upstream auth header is captured at handshake), so any
    // pooled WS for this entry is now using a stale credential. Evict so the
    // next request opens a fresh WS with the refreshed token.
    this.evictWsPool(entryId);
  }

  /** Drop any pooled WebSocket connections for `entryId`. Used by status
   *  mutations and token refresh to prevent in-flight reuse from carrying
   *  stale auth or routing into a backend the account is no longer welcome
   *  on. Lazy-imports ws-pool so this module doesn't pull the proxy layer
   *  into bootstrap when the pool isn't otherwise reachable. */
  private evictWsPool(entryId: string): void {
    // Avoid hard import: account-pool is also exercised in unit tests that
    // never touch the WS layer, and dynamic resolution keeps that contract.
    void import("../proxy/ws-pool.js")
      .then((mod) => mod.getWsPool().evictByEntryId(entryId))
      .catch(() => { /* pool unavailable in this build/test context — ignore */ });
  }

  setLabel(entryId: string, label: string | null): boolean {
    return this.registry.setLabel(entryId, label);
  }

  setCodexFingerprintMode(entryId: string, mode: CodexFingerprintMode): boolean {
    const changed = this.registry.setCodexFingerprintMode(entryId, mode);
    if (changed) this.evictWsPool(entryId);
    return changed;
  }

  /**
   * Set a per-account concurrency cap. `null` reverts to the global
   * `auth.max_concurrent_per_account`. In-flight requests are not
   * interrupted; a lowered cap applies to the next acquire.
   */
  setMaxConcurrent(entryId: string, maxConcurrent: number | null): boolean {
    return this.registry.setMaxConcurrent(entryId, maxConcurrent);
  }

  /** Opt an account in/out of serving from credits once its weekly window is exhausted. */
  setCreditFallback(entryId: string, enabled: boolean): boolean {
    return this.registry.setCreditFallback(entryId, enabled);
  }

  /** Live per-account concurrency (in-flight vs. effective cap). */
  getConcurrencySnapshot(): AccountConcurrencySnapshot[] {
    return this.lifecycle.getConcurrencySnapshot();
  }

  /** In-flight request count for an account (slots currently held). */
  getActiveSlotCount(entryId: string): number {
    return this.lifecycle.getActiveSlotCount(entryId);
  }

  // ── Status mutations (coordinate registry + lifecycle lock clear) ─

  /** Register a callback invoked when an account is marked "expired" (e.g. 401 from upstream). */
  onExpired(cb: (entryId: string) => void): void {
    this._onExpired = cb;
  }

  markStatus(entryId: string, status: AccountEntry["status"]): void {
    if (this.registry.markStatus(entryId, status)) {
      this.lifecycle.clearLock(entryId);
      // Status transitions to expired/banned/disabled make the account
      // unusable; reusing a pooled WS would just hit the same wall on the
      // upstream side. Evict so the pool doesn't hold a doomed connection.
      if (status !== "active") this.evictWsPool(entryId);
    }
    if (status === "expired" && this._onExpired) {
      this._onExpired(entryId);
    }
  }

  /**
   * Single source of truth for "this account just got 429'd". Writes the
   * retry-after hint into cachedQuota.rate_limit (primary bucket); pool
   * exclusion flows through {@link hasReachedCachedQuota}. See
   * AccountRegistry.applyRateLimit429 for full semantics, including when a
   * lock may run to the window's own reset_at.
   */
  applyRateLimit429(
    entryId: string,
    options?: RateLimit429Options,
  ): void {
    if (this.registry.applyRateLimit429(entryId, this.rateLimitBackoffSeconds, options)) {
      // An account billing its credits stays in rotation even though its
      // windows read 100% (every successful response's headers say so), so
      // keep its in-flight slots and pooled connections.
      const entry = this.registry.getEntry(entryId);
      if (entry && isServingFromCredits(entry)) return;
      this.lifecycle.clearLock(entryId);
      this.evictWsPool(entryId);
    }
  }

  /**
   * Upstream refused a request on an account with credit fallback enabled
   * (credits ran out, spend cap reached, ...): stop billing it until upstream's
   * retry hint, or {@link CREDIT_FALLBACK_SUSPEND_SECONDS} when none was given.
   */
  suspendCreditFallback(entryId: string, retryAfterSec?: number): boolean {
    const seconds = retryAfterSec != null && retryAfterSec > 0 ? retryAfterSec : CREDIT_FALLBACK_SUSPEND_SECONDS;
    return this.registry.suspendCreditFallback(entryId, Date.now() / 1000 + seconds);
  }

  applyAdditionalRateLimit429(
    entryId: string,
    limitId: string,
    options?: RateLimit429Options,
  ): void {
    if (this.registry.applyAdditionalRateLimit429(entryId, limitId, this.rateLimitBackoffSeconds, options)) {
      this.lifecycle.clearLock(entryId);
      this.evictWsPool(entryId);
    }
  }

  // ── Quota / usage ─────────────────────────────────────────────────

  recordEmptyResponse(entryId: string): void {
    this.registry.recordEmptyResponse(entryId);
  }

  updateCachedQuota(entryId: string, quota: CodexQuota): void {
    this.registry.updateCachedQuota(entryId, quota);
  }

  syncRateLimitWindow(
    entryId: string,
    newResetAt: number | null,
    limitWindowSeconds: number | null,
  ): void {
    this.registry.syncRateLimitWindow(entryId, newResetAt, limitWindowSeconds);
  }

  resetUsage(entryId: string): boolean {
    return this.registry.resetUsage(entryId);
  }

  // ── Query ─────────────────────────────────────────────────────────

  getAccounts(): AccountInfo[] {
    return this.registry.getAccounts();
  }

  getEntry(entryId: string): AccountEntry | undefined {
    return this.registry.getEntry(entryId);
  }

  getAllEntries(): AccountEntry[] {
    return this.registry.getAllEntries();
  }

  isAuthenticated(): boolean {
    return this.registry.isAuthenticated();
  }

  /** @deprecated Use getAccounts() instead. */
  getUserInfo(): { email?: string; accountId?: string; planType?: string } | null {
    return this.registry.getUserInfo();
  }

  /** @deprecated Use getAccounts() instead. */
  getProxyApiKey(): string | null {
    return this.registry.getProxyApiKey();
  }

  validateProxyApiKey(key: string): boolean {
    return this.registry.validateProxyApiKey(key);
  }

  /** @deprecated Use removeAccount() instead. */
  clearToken(): void {
    this.lifecycle.clearAllLocks();
    this.registry.clearToken();
  }

  getPoolSummary(): {
    total: number;
    active: number;
    expired: number;
    quota_exhausted: number;
    rate_limited: number;
    refreshing: number;
    disabled: number;
    banned: number;
  } {
    return this.registry.getPoolSummary();
  }

  getCapacitySummary(): AccountCapacitySummary {
    return this.lifecycle.getCapacitySummary();
  }

  // ── Persistence ───────────────────────────────────────────────────

  persistNow(): void {
    this.registry.persistNow();
  }

  /**
   * True when account persistence failed to load at startup and
   * was quarantined. While disabled, all schedulePersist/persistNow calls
   * are no-ops — in-memory CRUD still works for the running session, but
   * nothing reaches disk until the user restores a healthy file and
   * restarts the process. Dashboard surfaces this via the
   * `persistence_health` field on GET /auth/accounts.
   */
  isPersistDisabled(): boolean {
    return this.registry.isPersistDisabled();
  }

  /**
   * Returns a structured health snapshot for the dashboard. `quarantined`
   * distinguishes the happy case (rename succeeded, user should recover
   * from the `.bak`) from the rare case where the rename itself failed
   * (original file still on disk, no `.bak` exists) — the user-facing
   * recovery instructions differ between the two.
   */
  getPersistenceHealth(): PersistenceHealth {
    if (!this.isPersistDisabled()) return { ok: true };
    const health = this.persistenceHealth;
    const store = health?.store ?? "accounts.json";
    if (health?.quarantined === false) {
      return {
        ok: false,
        reason: "load_failed_unquarantined",
        quarantined: false,
        backupPath: null,
        message:
          `${store} failed to load at startup. The proxy tried to move it aside but the rename failed — the original file is still on disk. ` +
          `Auto-save is paused for this session. Inspect data/${store} manually and restart the app once it parses cleanly.`,
      };
    }
    return {
      ok: false,
      reason: "load_failed_quarantined",
      quarantined: true,
      backupPath: health?.backupPath ?? null,
      message:
        `${store} failed to load at startup and was quarantined (see data/ for ${store}.corrupt-*.bak). ` +
        "Auto-save is paused until you restore the file and restart the app. Imports in this session live in memory only.",
    };
  }

  /**
   * Read a single account's refresh token directly from the active persistence backend.
   * Used by RefreshScheduler to detect cross-process RT updates before refreshing.
   * Returns null if not found or on read error.
   */
  readEntryRTFromDisk(entryId: string): string | null {
    return this.registry.readEntryRTFromDisk(entryId);
  }

  destroy(): void {
    this.registry.destroy();
  }
}
