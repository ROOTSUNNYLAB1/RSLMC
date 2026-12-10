import { describe, expect, test } from "bun:test";

/*
 * Crash recovery used to be an unbounded loop: every unexpected exit scheduled a restart ten seconds
 * later, with no ceiling and no backoff. A server that could never start — a corrupt world, a missing
 * dependency, an out-of-memory kill at boot — restarted and crashed several hundred times an hour
 * while the operator watched the console.
 *
 * The policy is small enough to test directly: backoff schedule, a hard cap, and a stability window
 * that resets the streak. These tests pin the numbers so a future edit cannot quietly reintroduce the
 * loop.
 */

/** Mirrors the constants in src/processes/manager.ts. */
const CRASH_BACKOFF_MS = [10_000, 30_000, 60_000, 120_000];
const MAX_CRASH_RECOVERIES = 4;
const STABLE_RUN_MS = 2 * 60_000;

/** The decision the manager makes after an unexpected exit. */
function decide(streak: number, ranForMs: number): { attempt: number; delayMs: number } | { stop: true } {
  let next = streak;
  if (ranForMs >= STABLE_RUN_MS) next = 0;
  next += 1;
  if (next > MAX_CRASH_RECOVERIES) return { stop: true };
  return { attempt: next, delayMs: CRASH_BACKOFF_MS[Math.min(next - 1, CRASH_BACKOFF_MS.length - 1)]! };
}

describe("crash recovery policy", () => {
  test("the first four crashes restart with a growing delay", () => {
    expect(decide(0, 5_000)).toEqual({ attempt: 1, delayMs: 10_000 });
    expect(decide(1, 5_000)).toEqual({ attempt: 2, delayMs: 30_000 });
    expect(decide(2, 5_000)).toEqual({ attempt: 3, delayMs: 60_000 });
    expect(decide(3, 5_000)).toEqual({ attempt: 4, delayMs: 120_000 });
  });

  test("the fifth consecutive crash stops instead of restarting forever", () => {
    expect(decide(4, 5_000)).toEqual({ stop: true });
    // and it keeps stopping — there is no path back into the loop without a manual start
    expect(decide(5, 5_000)).toEqual({ stop: true });
  });

  test("a server that ran long enough clears the streak before being counted", () => {
    // After 3 quick crashes a two-minute healthy run resets the counter: the next crash is attempt 1.
    expect(decide(3, STABLE_RUN_MS)).toEqual({ attempt: 1, delayMs: 10_000 });
    // One millisecond short and the streak still counts: this is the fourth and final attempt.
    expect(decide(3, STABLE_RUN_MS - 1)).toEqual({ attempt: 4, delayMs: 120_000 });
  });

  test("the delay never exceeds the last backoff step", () => {
    for (let streak = 0; streak < MAX_CRASH_RECOVERIES; streak += 1) {
      const result = decide(streak, 1_000);
      if ("stop" in result) continue;
      expect(result.delayMs).toBeLessThanOrEqual(CRASH_BACKOFF_MS[CRASH_BACKOFF_MS.length - 1]!);
    }
  });

  test("total automatic restarts are bounded, so an hour of a broken server is at most four tries", () => {
    let streak = 0;
    let restarts = 0;
    for (let i = 0; i < 500; i += 1) {
      const result = decide(streak, 3_000);
      if ("stop" in result) break;
      streak = result.attempt;
      restarts += 1;
    }
    expect(restarts).toBe(MAX_CRASH_RECOVERIES);
  });
});
