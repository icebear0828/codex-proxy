/**
 * AccountLifecycle — owns acquire locks and rotation strategy.
 *
 * Handles: acquire, release, lock management, rotation strategy.
 * Uses AccountRegistry for entry access (no circular dep — one-way reference).
 */

import { getServiceTierAccountRule } from "./service-tier-routing.js";
import { getConfig } from "../config.js";
import { getModelPlanTypes, isPlanFetched } from "../models/model-store.js";
import { hasReachedCachedQuota, isServingFromCredits } from "./quota-skip.js";
import { getRotationStrategy } from "./rotation-strategy.js";
import type { RotationStrategy, RotationState, RotationStrategyName } from "./rotation-strategy.js";
import type { AccountRegistry } from "./account-registry.js";
import type { AccountEntry, AcquiredAccount } from "./types.js";
import { isCfChallengeCooldownActive } from "./cf-challenge-cooldown.js";
import { resolveAccountMaxConcurrent, resolveGlobalMaxConcurrent } from "./account-concurrency.js";

const ACQUIRE_LOCK_TTL_MS = 5 * 60 * 1000; // 5 minutes

export interface AccountCapacitySummary {
  max_concurrent_per_account: number;
  total_slots: number;
  used_slots: number;
  available_slots: number;
}

export interface AccountConcurrencySnapshot {
  entryId: string;
  status: AccountEntry["status"];
  /** In-flight requests currently holding a slot. */
  active: number;
  /** Effective cap (per-account override or global default). */
  max: number;
}

/**
 * One in-flight request holding a slot on an account.
 *
 * `owner` identifies the request that took the slot (any object the caller
 * keeps for the request's lifetime — the proxy routes use their per-request
 * release guard), so release frees that exact slot instead of whichever slot
 * happens to be oldest. Releasing "the oldest" let a request that never
 * released hand its age to every newer slot on the account: the stale-slot TTL
 * then never fired while traffic kept flowing, and leaked slots piled up until
 * the pool reported no capacity.
 */
interface AccountSlot {
  acquiredAt: number;
  owner?: object;
  /** Short diagnostic label (request id / route) logged if the slot goes stale. */
  label?: string;
}

export interface AcquireSlotOwner {
  /** Identity of the request taking the slot; pass the same object to release. */
  owner?: object;
  /** Diagnostic label logged if the slot is auto-released as stale. */
  ownerLabel?: string;
}

const MAX_STALE_LABELS_LOGGED = 5;

/** A slot auto-released as stale while its request was still holding it. */
interface ReclaimedSlot {
  acquiredAt: number;
  reclaimedAt: number;
  label?: string;
}

export class AccountLifecycle {
  /** Per-account active slots. Each entry = one in-flight request. */
  private acquireLocks: Map<string, AccountSlot[]> = new Map();
  /**
   * Owned slots reclaimed as stale, by owner then entry. When the owner later
   * releases, the reclaimed slot was a long-running request rather than a
   * leak, and the release says so. Weakly keyed so an owner that truly leaked
   * never pins memory.
   */
  private reclaimedSlots: WeakMap<object, Map<string, ReclaimedSlot>> = new WeakMap();
  private strategy: RotationStrategy;
  private rotationState: RotationState = { roundRobinIndex: 0 };
  private registry: AccountRegistry;

  constructor(registry: AccountRegistry, strategyName: RotationStrategyName) {
    this.registry = registry;
    this.strategy = getRotationStrategy(strategyName);
  }

  private slotCount(entryId: string): number {
    return this.acquireLocks.get(entryId)?.length ?? 0;
  }

  private pushSlot(entryId: string, owner?: object, label?: string): void {
    const slot: AccountSlot = { acquiredAt: Date.now() };
    if (owner) {
      slot.owner = owner;
      this.reclaimedSlots.get(owner)?.delete(entryId);
    }
    if (label) slot.label = label;
    const slots = this.acquireLocks.get(entryId);
    if (slots) {
      slots.push(slot);
    } else {
      this.acquireLocks.set(entryId, [slot]);
    }
  }

  /**
   * Free one slot on `entryId`: the slot `owner` took, else the oldest slot
   * taken without an owner (callers that never pass one). Another request's
   * owned slot is never freed, so a release whose slot is already gone —
   * cleared by a status change or reclaimed as stale — cannot hide a leak.
   */
  private popSlot(entryId: string, owner?: object): void {
    const slots = this.acquireLocks.get(entryId);
    let idx = owner && slots ? slots.findIndex((slot) => slot.owner === owner) : -1;
    if (owner && idx < 0) this.logLateRelease(entryId, owner);
    if (!slots) return;
    if (idx < 0) idx = slots.findIndex((slot) => slot.owner === undefined);
    if (idx < 0) return;
    slots.splice(idx, 1);
    if (slots.length === 0) this.acquireLocks.delete(entryId);
  }

  /** The owner released a slot that was reclaimed as stale: it was long-running, not leaked. */
  private logLateRelease(entryId: string, owner: object): void {
    const byEntry = this.reclaimedSlots.get(owner);
    const reclaimed = byEntry?.get(entryId);
    if (!byEntry || !reclaimed) return;
    byEntry.delete(entryId);
    const secondsSince = (ms: number) => Math.round((Date.now() - ms) / 1000);
    console.warn(
      `[AccountPool] Late release on ${entryId}: ${reclaimed.label ?? "unlabeled"} finished ` +
        `${secondsSince(reclaimed.acquiredAt)}s after acquire, ` +
        `${secondsSince(reclaimed.reclaimedAt)}s after its slot was reclaimed as stale — long-running request, not a leak`,
    );
  }

  private cleanupStaleSlots(nowMs: number): void {
    for (const [id, slots] of this.acquireLocks) {
      const stale = slots.filter((slot) => nowMs - slot.acquiredAt > ACQUIRE_LOCK_TTL_MS);
      if (stale.length === 0) continue;
      const fresh = slots.filter((slot) => nowMs - slot.acquiredAt <= ACQUIRE_LOCK_TTL_MS);
      const holders = stale
        .slice(0, MAX_STALE_LABELS_LOGGED)
        .map((slot) => `${slot.label ?? "unlabeled"} held ${Math.round((nowMs - slot.acquiredAt) / 1000)}s`);
      if (stale.length > MAX_STALE_LABELS_LOGGED) holders.push(`+${stale.length - MAX_STALE_LABELS_LOGGED} more`);
      for (const slot of stale) {
        if (!slot.owner) continue;
        let byEntry = this.reclaimedSlots.get(slot.owner);
        if (!byEntry) {
          byEntry = new Map();
          this.reclaimedSlots.set(slot.owner, byEntry);
        }
        byEntry.set(id, {
          acquiredAt: slot.acquiredAt,
          reclaimedAt: nowMs,
          ...(slot.label ? { label: slot.label } : {}),
        });
      }
      console.warn(
        `[AccountPool] Auto-releasing ${stale.length} stale slot(s) for ${id}: ${holders.join(", ")} ` +
          `(a later "Late release" line means the request was just long-running; none means it leaked)`,
      );
      if (fresh.length === 0) {
        this.acquireLocks.delete(id);
      } else {
        this.acquireLocks.set(id, fresh);
      }
    }
  }

  acquire(
    options?: {
      model?: string;
      serviceTier?: string | null;
      excludeIds?: string[];
      preferredEntryId?: string;
    } & AcquireSlotOwner,
  ): AcquiredAccount | null {
    const nowMs = Date.now();
    const now = new Date(nowMs);

    const entries = this.registry.getAllEntries();
    for (const entry of entries) {
      this.registry.refreshStatus(entry, now);
    }

    this.cleanupStaleSlots(nowMs);

    const config = getConfig();
    const globalMax = resolveGlobalMaxConcurrent(config.auth.max_concurrent_per_account);
    const skipExhausted = config.quota?.skip_exhausted === true;
    const excludeSet = options?.excludeIds?.length ? new Set(options.excludeIds) : null;

    const available = entries.filter(
      (a) =>
        a.status === "active" &&
        this.slotCount(a.id) < resolveAccountMaxConcurrent(a, globalMax) &&
        (!excludeSet || !excludeSet.has(a.id)) &&
        !isCfChallengeCooldownActive(a.id) &&
        (!skipExhausted || !hasReachedCachedQuota(a, options?.model)),
    );

    if (available.length === 0) return null;

    let candidates = available;
    if (options?.model) {
      const preferredPlans = getModelPlanTypes(options.model);
      if (preferredPlans.length > 0) {
        const planSet = new Set(preferredPlans);
        const matched = available.filter((a) => {
          if (!a.planType) return false;
          if (planSet.has(a.planType)) return true;
          return !isPlanFetched(a.planType);
        });
        if (matched.length > 0) {
          candidates = matched;
        } else {
          return null;
        }
      }
    }

    const rule = getServiceTierAccountRule(options?.serviceTier);
    if (rule) {
      candidates = candidates.filter((account) =>
        (!rule.plan_types || (account.planType != null && rule.plan_types.includes(account.planType))) &&
        (!rule.account_ids || rule.account_ids.includes(account.id)) &&
        !rule.exclude_account_ids?.includes(account.id),
      );
      if (candidates.length === 0) {
        const tier = options?.serviceTier ?? config.model.default_service_tier ?? "default";
        if (rule.fallback_to_default && tier !== "default") {
          const fallback = this.acquire({ ...options, serviceTier: "default" });
          return fallback ? { ...fallback, serviceTier: "default" } : null;
        }
        return null;
      }
    }

    // Credit fallback is a last resort: bill credits only when no account with
    // remaining plan quota can take this request.
    const onPlanQuota = candidates.filter((a) => !isServingFromCredits(a, options?.model));
    if (onPlanQuota.length > 0) candidates = onPlanQuota;

    // Tier-based filtering: when configured, restrict to the highest available tier
    const tierPriority = config.auth.tier_priority;
    if (tierPriority && tierPriority.length > 0) {
      const tierOrder = new Map(tierPriority.map((t, i) => [t, i]));
      let bestIdx = Infinity;
      for (const c of candidates) {
        const idx = c.planType != null ? (tierOrder.get(c.planType) ?? Infinity) : Infinity;
        if (idx < bestIdx) bestIdx = idx;
      }
      if (bestIdx < Infinity) {
        const bestTier = tierPriority[bestIdx];
        const tierFiltered = candidates.filter((c) => c.planType === bestTier);
        if (tierFiltered.length > 0) candidates = tierFiltered;
      }
    }

    // Session affinity: prefer the account that owns the conversation
    let selected: AccountEntry;
    if (options?.preferredEntryId) {
      const preferred = candidates.find((a) => a.id === options.preferredEntryId);
      selected = preferred ?? this.strategy.select(candidates, this.rotationState);
    } else {
      selected = this.strategy.select(candidates, this.rotationState);
    }
    const prevSlots = this.acquireLocks.get(selected.id);
    const prevSlotMs = prevSlots?.[prevSlots.length - 1]?.acquiredAt ?? null;
    this.pushSlot(selected.id, options?.owner, options?.ownerLabel);
    return {
      entryId: selected.id,
      token: selected.token,
      accountId: selected.accountId,
      codexFingerprintMode: selected.codexFingerprintMode === "session" ? "session" : "off",
      prevSlotMs,
    };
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
    this.popSlot(entryId, owner);
    this.registry.recordUsage(entryId, usage);
  }

  releaseWithoutCounting(entryId: string, owner?: object): void {
    this.popSlot(entryId, owner);
  }

  /** Live per-account slot usage for dashboards. */
  getConcurrencySnapshot(): AccountConcurrencySnapshot[] {
    this.cleanupStaleSlots(Date.now());
    const globalMax = resolveGlobalMaxConcurrent(getConfig().auth.max_concurrent_per_account);
    return this.registry.getAllEntries().map((entry) => ({
      entryId: entry.id,
      status: entry.status,
      active: this.slotCount(entry.id),
      max: resolveAccountMaxConcurrent(entry, globalMax),
    }));
  }

  /** Number of in-flight requests currently holding a slot on this entry. */
  getActiveSlotCount(entryId: string): number {
    return this.slotCount(entryId);
  }

  /** Clear all slots for an entry (called by facade on status mutations). */
  clearLock(entryId: string): void {
    this.acquireLocks.delete(entryId);
  }

  clearAllLocks(): void {
    this.acquireLocks.clear();
  }

  setRotationStrategy(name: RotationStrategyName): void {
    this.strategy = getRotationStrategy(name);
    this.rotationState.roundRobinIndex = 0;
  }

  getDistinctPlanAccounts(): Array<{
    planType: string;
    entryId: string;
    token: string;
    accountId: string | null;
  }> {
    const now = new Date();
    const config = getConfig();
    const globalMax = resolveGlobalMaxConcurrent(config.auth.max_concurrent_per_account);
    const skipExhausted = config.quota?.skip_exhausted === true;
    const entries = this.registry.getAllEntries();
    for (const entry of entries) {
      this.registry.refreshStatus(entry, now);
    }

    const available = entries.filter(
      (a: AccountEntry) =>
        a.status === "active" &&
        this.slotCount(a.id) < resolveAccountMaxConcurrent(a, globalMax) &&
        a.planType &&
        !isCfChallengeCooldownActive(a.id) &&
        (!skipExhausted || !hasReachedCachedQuota(a)),
    );

    const byPlan = new Map<string, AccountEntry[]>();
    for (const a of available) {
      const plan = a.planType!;
      let group = byPlan.get(plan);
      if (!group) {
        group = [];
        byPlan.set(plan, group);
      }
      group.push(a);
    }

    const result: Array<{ planType: string; entryId: string; token: string; accountId: string | null }> = [];
    for (const [plan, group] of byPlan) {
      const selected = this.strategy.select(group, this.rotationState);
      this.pushSlot(selected.id, undefined, "model-fetch");
      result.push({
        planType: plan,
        entryId: selected.id,
        token: selected.token,
        accountId: selected.accountId,
      });
    }

    return result;
  }

  getCapacitySummary(): AccountCapacitySummary {
    const nowMs = Date.now();
    const now = new Date(nowMs);
    const config = getConfig();
    const globalMax = resolveGlobalMaxConcurrent(config.auth.max_concurrent_per_account);
    const skipExhausted = config.quota?.skip_exhausted === true;

    const entries = this.registry.getAllEntries();
    for (const entry of entries) {
      this.registry.refreshStatus(entry, now);
    }
    this.cleanupStaleSlots(nowMs);

    let totalSlots = 0;
    let usedSlots = 0;
    let availableSlots = 0;

    for (const entry of entries) {
      if (entry.status !== "active") continue;
      if (skipExhausted && hasReachedCachedQuota(entry)) continue;

      const accountMax = resolveAccountMaxConcurrent(entry, globalMax);
      const used = Math.min(this.slotCount(entry.id), accountMax);
      totalSlots += accountMax;
      usedSlots += used;
      availableSlots += accountMax - used;
    }

    return {
      max_concurrent_per_account: globalMax,
      total_slots: totalSlots,
      used_slots: usedSlots,
      available_slots: availableSlots,
    };
  }
}
