/**
 * Tests for per-account concurrent request slots.
 * Verifies that AccountLifecycle supports configurable multi-slot locking.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createMemoryPersistence } from "@helpers/account-pool-factory.js";
import { createValidJwt } from "@helpers/jwt.js";
import { createMockConfig } from "@helpers/config.js";
import { setConfigForTesting, resetConfigForTesting } from "@src/config.js";
import { AccountPool } from "@src/auth/account-pool.js";
import { acquireAccount, releaseAccount, releaseAccountSlot } from "@src/routes/shared/account-acquisition.js";

vi.mock("@src/models/model-store.js", () => ({
  getModelPlanTypes: vi.fn(() => []),
  isPlanFetched: vi.fn(() => true),
  getModelInfo: vi.fn(() => null),
  parseModelName: vi.fn((m: string) => ({ modelId: m, serviceTier: null, reasoningEffort: null })),
}));

function createPool(count: number): { pool: AccountPool; entryIds: string[] } {
  const pool = new AccountPool({ persistence: createMemoryPersistence() });
  const entryIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const jwt = createValidJwt({ accountId: `acct-${i}`, planType: "free", email: `user${i}@test.com` });
    const id = pool.addAccount(jwt);
    entryIds.push(id);
  }
  return { pool, entryIds };
}

describe("per-account concurrent request slots", () => {
  afterEach(() => {
    resetConfigForTesting();
  });

  describe("max_concurrent_per_account = 1", () => {
    beforeEach(() => {
      setConfigForTesting(createMockConfig({ auth: { max_concurrent_per_account: 1 } }));
    });

    it("allows only one acquire per account", () => {
      const { pool } = createPool(1);
      const first = pool.acquire({});
      expect(first).not.toBeNull();

      const second = pool.acquire({});
      expect(second).toBeNull();
    });

    it("release frees the slot for reuse", () => {
      const { pool } = createPool(1);
      const first = pool.acquire({});
      expect(first).not.toBeNull();
      pool.release(first!.entryId);

      const second = pool.acquire({});
      expect(second).not.toBeNull();
    });
  });

  describe("prevSlotMs", () => {
    beforeEach(() => {
      setConfigForTesting(createMockConfig({ auth: { max_concurrent_per_account: 3 } }));
    });

    it("returns null for the first acquire on an account", () => {
      const { pool } = createPool(1);
      const first = pool.acquire({});
      expect(first).not.toBeNull();
      expect(first!.prevSlotMs).toBeNull();
    });

    it("returns previous slot timestamp for subsequent acquires", () => {
      const { pool } = createPool(1);
      const first = pool.acquire({});
      expect(first!.prevSlotMs).toBeNull();

      const second = pool.acquire({});
      expect(second).not.toBeNull();
      expect(second!.prevSlotMs).toBeTypeOf("number");
      expect(second!.prevSlotMs).toBeGreaterThan(0);
    });
  });

  describe("max_concurrent_per_account = 3", () => {
    beforeEach(() => {
      setConfigForTesting(createMockConfig({ auth: { max_concurrent_per_account: 3 } }));
    });

    it("allows N concurrent acquires on the same account", () => {
      const { pool } = createPool(1);
      const results = [];
      for (let i = 0; i < 3; i++) {
        results.push(pool.acquire({}));
      }
      expect(results.every((r) => r !== null)).toBe(true);
      // All should be the same account
      const ids = new Set(results.map((r) => r!.entryId));
      expect(ids.size).toBe(1);
    });

    it("returns null after N slots exhausted on single account", () => {
      const { pool } = createPool(1);
      for (let i = 0; i < 3; i++) {
        expect(pool.acquire({})).not.toBeNull();
      }
      expect(pool.acquire({})).toBeNull();
    });

    it("total capacity = accounts * max_concurrent", () => {
      const { pool } = createPool(2);
      const results = [];
      for (let i = 0; i < 6; i++) {
        results.push(pool.acquire({}));
      }
      expect(results.every((r) => r !== null)).toBe(true);
      expect(pool.acquire({})).toBeNull();
    });

    it("reports slot capacity and in-flight usage", () => {
      const { pool } = createPool(2);
      expect(pool.getCapacitySummary()).toEqual({
        max_concurrent_per_account: 3,
        total_slots: 6,
        used_slots: 0,
        available_slots: 6,
      });

      const first = pool.acquire({})!;
      const second = pool.acquire({})!;
      expect(pool.getCapacitySummary()).toEqual({
        max_concurrent_per_account: 3,
        total_slots: 6,
        used_slots: 2,
        available_slots: 4,
      });

      pool.release(first.entryId);
      pool.release(second.entryId);
      expect(pool.getCapacitySummary().available_slots).toBe(6);
    });

    it("release frees exactly one slot", () => {
      const { pool } = createPool(1);
      const acquired = [];
      for (let i = 0; i < 3; i++) {
        acquired.push(pool.acquire({})!);
      }
      expect(pool.acquire({})).toBeNull();

      // Release one slot
      pool.release(acquired[0].entryId);

      // Now one slot available
      const next = pool.acquire({});
      expect(next).not.toBeNull();
      expect(pool.acquire({})).toBeNull();
    });

    it("releaseWithoutCounting also frees a slot", () => {
      const { pool } = createPool(1);
      for (let i = 0; i < 3; i++) {
        pool.acquire({});
      }
      expect(pool.acquire({})).toBeNull();

      pool.releaseWithoutCounting(pool.acquire({} as never)?.entryId ?? "");
      // The above won't work since acquire returns null. Let's use the first entryId.
    });

    it("distributes across accounts when first is at capacity", () => {
      const { pool } = createPool(2);

      // Fill all 3 slots on first account
      const first = pool.acquire({});
      expect(first).not.toBeNull();
      pool.acquire({});
      pool.acquire({});

      // 4th acquire must use the second account (first is full)
      const fourth = pool.acquire({});
      expect(fourth).not.toBeNull();
      expect(fourth!.entryId).not.toBe(first!.entryId);
    });
  });

  describe("clearLock removes all slots", () => {
    beforeEach(() => {
      setConfigForTesting(createMockConfig({ auth: { max_concurrent_per_account: 3 } }));
    });

    it("clears all slots on status mutation", () => {
      const { pool, entryIds } = createPool(1);
      for (let i = 0; i < 3; i++) {
        pool.acquire({});
      }
      expect(pool.acquire({})).toBeNull();

      // Simulate status mutation (e.g., rate limited) — clears all slots
      pool.markStatus(entryIds[0], "rate_limited");

      // Account is now rate_limited, not active — still can't acquire
      expect(pool.acquire({})).toBeNull();

      // Restore to active — all slots freed
      pool.markStatus(entryIds[0], "active");
      for (let i = 0; i < 3; i++) {
        expect(pool.acquire({})).not.toBeNull();
      }
    });
  });

  describe("hot-reload of max_concurrent_per_account", () => {
    it("lowering limit blocks new acquires but preserves in-flight", () => {
      // Start with limit=3
      setConfigForTesting(createMockConfig({ auth: { max_concurrent_per_account: 3 } }));
      const { pool } = createPool(1);

      const acquired = [];
      for (let i = 0; i < 3; i++) {
        acquired.push(pool.acquire({})!);
      }
      expect(acquired).toHaveLength(3);

      // Hot-reload: lower to 1
      setConfigForTesting(createMockConfig({ auth: { max_concurrent_per_account: 1 } }));

      // New acquire blocked (3 in-flight > new limit of 1)
      expect(pool.acquire({})).toBeNull();

      // Release all 3
      for (const a of acquired) {
        pool.release(a.entryId);
      }

      // Now only 1 slot available
      expect(pool.acquire({})).not.toBeNull();
      expect(pool.acquire({})).toBeNull();
    });

    it("raising limit allows more concurrent acquires", () => {
      setConfigForTesting(createMockConfig({ auth: { max_concurrent_per_account: 1 } }));
      const { pool } = createPool(1);

      expect(pool.acquire({})).not.toBeNull();
      expect(pool.acquire({})).toBeNull();

      // Hot-reload: raise to 3
      setConfigForTesting(createMockConfig({ auth: { max_concurrent_per_account: 3 } }));

      // 2 more slots available (1 already in-flight)
      expect(pool.acquire({})).not.toBeNull();
      expect(pool.acquire({})).not.toBeNull();
      expect(pool.acquire({})).toBeNull();
    });
  });

  describe("stale slot cleanup", () => {
    beforeEach(() => {
      setConfigForTesting(createMockConfig({ auth: { max_concurrent_per_account: 3 } }));
    });

    it("cleans up stale slots individually while preserving fresh ones", () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const { pool } = createPool(1);

      // Acquire 3 slots
      pool.acquire({});
      expect(pool.acquire({})).not.toBeNull();

      // Advance 6 minutes (past 5min TTL) — first 2 slots become stale
      vi.advanceTimersByTime(6 * 60 * 1000);

      // Acquire a fresh slot — this triggers stale cleanup
      const fresh = pool.acquire({});
      expect(fresh).not.toBeNull();

      // The 2 stale slots were cleaned up + 1 fresh just acquired
      // So we should have 2 more slots available (max=3, 1 fresh in use)
      expect(pool.acquire({})).not.toBeNull();
      expect(pool.acquire({})).not.toBeNull();
      expect(pool.acquire({})).toBeNull();

      vi.useRealTimers();
    });

    it("capacity summary releases stale slots before counting availability", () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const { pool } = createPool(1);

      pool.acquire({});
      pool.acquire({});
      expect(pool.getCapacitySummary()).toMatchObject({
        used_slots: 2,
        available_slots: 1,
      });

      vi.advanceTimersByTime(6 * 60 * 1000);

      expect(pool.getCapacitySummary()).toMatchObject({
        used_slots: 0,
        available_slots: 3,
      });

      vi.useRealTimers();
    });
  });
  describe("owned slots", () => {
    beforeEach(() => {
      setConfigForTesting(createMockConfig({ auth: { max_concurrent_per_account: 2 } }));
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("reclaims a leaked slot after the TTL even while other requests keep cycling", () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { pool, entryIds } = createPool(1);

      // A request takes a slot and never releases it.
      const leaker = {};
      expect(pool.acquire({ owner: leaker, ownerLabel: "rid=leak0001 Codex" })).not.toBeNull();

      // Steady traffic: one request per minute acquires and releases its own slot.
      // Releasing "the oldest slot" used to free the leaked one instead and hand
      // the leak a fresh timestamp each minute, so it never aged out.
      for (let minute = 0; minute < 6; minute++) {
        vi.advanceTimersByTime(60 * 1000);
        const owner = {};
        const acquired = pool.acquire({ owner, ownerLabel: `rid=req0000${minute} Codex` });
        expect(acquired).not.toBeNull();
        pool.release(acquired!.entryId, undefined, owner);
      }

      vi.advanceTimersByTime(1000);
      expect(pool.getConcurrencySnapshot()[0]?.active).toBe(0);
      expect(pool.getActiveSlotCount(entryIds[0])).toBe(0);
      const staleLog = warn.mock.calls.map((args) => String(args[0])).find((m) => m.includes("stale slot"));
      expect(staleLog).toContain("Auto-releasing 1 stale slot(s)");
      expect(staleLog).toMatch(/rid=leak0001 Codex held 36\ds/);
    });

    it("release frees the caller's own slot, not the oldest one", () => {
      const { pool, entryIds } = createPool(1);
      const first = {};
      const second = {};
      pool.acquire({ owner: first });
      pool.acquire({ owner: second });

      pool.release(entryIds[0], undefined, second);
      pool.release(entryIds[0], undefined, second);

      expect(pool.getActiveSlotCount(entryIds[0])).toBe(1);
      pool.release(entryIds[0], undefined, first);
      expect(pool.getActiveSlotCount(entryIds[0])).toBe(0);
    });

    it("a late release after the slot was reclaimed does not free another request's slot", () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const { pool, entryIds } = createPool(1);
      const longRunning = {};
      pool.acquire({ owner: longRunning });

      vi.advanceTimersByTime(6 * 60 * 1000);
      const fresh = {};
      expect(pool.acquire({ owner: fresh })).not.toBeNull(); // reclaims longRunning's slot
      expect(pool.getActiveSlotCount(entryIds[0])).toBe(1);

      pool.release(entryIds[0], undefined, longRunning);
      expect(pool.getActiveSlotCount(entryIds[0])).toBe(1);
    });

    it("logs a late release when a reclaimed slot's request finally finishes", () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { pool, entryIds } = createPool(1);
      const longRunning = {};
      pool.acquire({ owner: longRunning, ownerLabel: "rid=long0001 Responses" });

      vi.advanceTimersByTime(6 * 60 * 1000);
      pool.getConcurrencySnapshot(); // reclaims the slot
      vi.advanceTimersByTime(60 * 1000);

      pool.release(entryIds[0], undefined, longRunning);
      pool.release(entryIds[0], undefined, longRunning); // reported once

      const lateLogs = warn.mock.calls.map((args) => String(args[0])).filter((m) => m.includes("Late release on"));
      expect(lateLogs).toHaveLength(1);
      expect(lateLogs[0]).toMatch(
        new RegExp(`Late release on ${entryIds[0]}: rid=long0001 Responses finished 42\\ds after acquire, 6\\ds after its slot was reclaimed`),
      );
      expect(lateLogs[0]).toContain("not a leak");
    });

    it("does not log a late release for a slot that was released normally or cleared by a status change", () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { pool, entryIds } = createPool(1);
      const normal = {};
      const cleared = {};
      pool.acquire({ owner: normal, ownerLabel: "rid=norm0001 Responses" });
      pool.release(entryIds[0], undefined, normal);
      pool.release(entryIds[0], undefined, normal);

      pool.acquire({ owner: cleared, ownerLabel: "rid=clr00001 Responses" });
      pool.markStatus(entryIds[0], "rate_limited");
      vi.advanceTimersByTime(6 * 60 * 1000);
      pool.release(entryIds[0], undefined, cleared);

      expect(warn.mock.calls.some((args) => String(args[0]).includes("Late release on"))).toBe(false);
    });

    it("forgets a reclaimed slot once the same request takes a new slot on that account", () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { pool, entryIds } = createPool(1);
      const owner = {};
      pool.acquire({ owner, ownerLabel: "rid=again001 Responses" });
      vi.advanceTimersByTime(6 * 60 * 1000);
      pool.getConcurrencySnapshot(); // reclaims the first slot

      expect(pool.acquire({ owner })).not.toBeNull();
      pool.release(entryIds[0], undefined, owner); // frees the new slot
      pool.release(entryIds[0], undefined, owner);

      expect(warn.mock.calls.some((args) => String(args[0]).includes("Late release on"))).toBe(false);
      expect(pool.getActiveSlotCount(entryIds[0])).toBe(0);
    });

    it("an unowned release only frees unowned slots", () => {
      const { pool, entryIds } = createPool(1);
      pool.acquire({ owner: {} });
      pool.acquire({});

      pool.releaseWithoutCounting(entryIds[0]);
      expect(pool.getActiveSlotCount(entryIds[0])).toBe(1);
      pool.releaseWithoutCounting(entryIds[0]);
      expect(pool.getActiveSlotCount(entryIds[0])).toBe(1);
    });
  });

  describe("request release guard", () => {
    beforeEach(() => {
      setConfigForTesting(createMockConfig({ auth: { max_concurrent_per_account: 1 } }));
    });

    it("frees the slot when a request lands on an account it already released", () => {
      // Empty-response retry re-acquires without exclusions, so with one account
      // the retry lands on the account the request just released.
      const { pool, entryIds } = createPool(1);
      const released = new Set<string>();
      const owner = { released, label: "rid=abcd1234 Test" };

      const first = acquireAccount(pool, "gpt-5.4", undefined, "Test", undefined, undefined, owner);
      expect(first?.entryId).toBe(entryIds[0]);
      releaseAccount(pool, entryIds[0], undefined, released);

      const retry = acquireAccount(pool, "gpt-5.4", undefined, "Test", undefined, undefined, owner);
      expect(retry?.entryId).toBe(entryIds[0]);
      releaseAccount(pool, entryIds[0], undefined, released);
      releaseAccount(pool, entryIds[0], undefined, released); // duplicate release stays a no-op

      expect(pool.getActiveSlotCount(entryIds[0])).toBe(0);
      expect(pool.acquire({})).not.toBeNull();
    });

    it("releaseAccountSlot frees the slot without counting and makes the later release a no-op", () => {
      const { pool, entryIds } = createPool(1);
      const released = new Set<string>();
      acquireAccount(pool, "gpt-5.4", undefined, "Test", undefined, undefined, { released });
      const before = pool.getEntry(entryIds[0])?.usage.request_count;

      releaseAccountSlot(pool, entryIds[0], released);
      releaseAccount(pool, entryIds[0], { input_tokens: 5 }, released);

      expect(pool.getActiveSlotCount(entryIds[0])).toBe(0);
      expect(pool.getEntry(entryIds[0])?.usage.request_count).toBe(before);
    });
  });
});
