/**
 * Pure-logic tests for the artifact ownership protocol and fleet health.
 * Injected clocks only — no live API calls.
 */
import { describe, expect, it } from "vitest";
import {
  claimObjectKey,
  classifyAgent,
  fleetHealth,
  isClaimBreakable,
  lockNameForPath,
  pathFromLockName,
  sortAndFilterHandoffs,
} from "../src/concurrency.ts";
import type { HandoffNote } from "../src/schemas.ts";
import type { AgentStatus, ArtifactClaim } from "../src/schemas.ts";

describe("lockNameForPath / pathFromLockName", () => {
  it("encodes slashes so the lock name is a single flat path segment", () => {
    const name = lockNameForPath("exp1/pipeline.db");
    expect(name).toBe("exp1%2Fpipeline.db.lock");
    expect(name).not.toContain("/");
  });
  it("round-trips nested paths", () => {
    for (const path of ["pipeline.db", "exp1/pipeline.db", "a/b/c-d_e.f"])
      expect(pathFromLockName(lockNameForPath(path))).toBe(path);
  });
  it("is injective across distinct valid paths", () => {
    // `%` is excluded from valid path segments, so `%2F` collisions are impossible by construction
    const names = new Set(["a/b", "a-b", "a.b", "a/b/c", "ab"].map(lockNameForPath));
    expect(names.size).toBe(5);
  });
  it("rejects non-lock names", () => {
    expect(pathFromLockName("random.txt")).toBeNull();
    expect(pathFromLockName(".lock")).toBeNull();
  });
});

describe("claimObjectKey", () => {
  it("places the claim document inside the lock directory", () => {
    expect(claimObjectKey("exp1/pipeline.db")).toBe("memory/locks/exp1%2Fpipeline.db.lock/claim.json");
  });
});

const NOW = new Date("2026-12-10T12:00:00.000Z");
const status = (agent: string, secondsAgo: number): AgentStatus => ({
  agent,
  machine: "machine-a",
  doing: "test",
  at: new Date(NOW.getTime() - secondsAgo * 1000).toISOString(),
});

describe("classifyAgent", () => {
  const stale = 60_000;
  const dead = 300_000;
  it("classifies live, stale, and dead by heartbeat age", () => {
    expect(classifyAgent(status("agent-a", 10), NOW, stale, dead).health).toBe("live");
    expect(classifyAgent(status("agent-a", 120), NOW, stale, dead).health).toBe("stale");
    expect(classifyAgent(status("agent-a", 600), NOW, stale, dead).health).toBe("dead");
  });
  it("treats boundary values inclusively for live and stale", () => {
    expect(classifyAgent(status("agent-a", 60), NOW, stale, dead).health).toBe("live");
    expect(classifyAgent(status("agent-a", 300), NOW, stale, dead).health).toBe("stale");
  });
  it("never reports negative silence for clock skew", () => {
    expect(classifyAgent(status("agent-a", -30), NOW, stale, dead).silentMs).toBe(0);
  });
});

describe("fleetHealth", () => {
  it("classifies every agent in the fleet", () => {
    const result = fleetHealth([status("agent-a", 10), status("agent-b", 600)], NOW, 60_000, 300_000);
    expect(result.map((r) => r.health)).toEqual(["live", "dead"]);
  });
});

describe("isClaimBreakable", () => {
  const claim = (secondsAgo: number): ArtifactClaim => ({
    path: "exp1/pipeline.db",
    agent: "agent-a",
    acquiredAt: new Date(NOW.getTime() - secondsAgo * 1000).toISOString(),
  });
  it("is breakable when the owner is dead and the claim is old enough", () => {
    expect(isClaimBreakable(claim(600), "dead", NOW, 300_000)).toBe(true);
  });
  it("is breakable when the owner has no heartbeat record at all", () => {
    expect(isClaimBreakable(claim(600), null, NOW, 300_000)).toBe(true);
  });
  it("never breaks a live or stale owner's claim", () => {
    expect(isClaimBreakable(claim(600), "live", NOW, 300_000)).toBe(false);
    expect(isClaimBreakable(claim(600), "stale", NOW, 300_000)).toBe(false);
  });
  it("never breaks a brand-new claim even from a dead owner", () => {
    expect(isClaimBreakable(claim(10), "dead", NOW, 300_000)).toBe(false);
  });
});

describe("clock skew tolerance", () => {
  const stale = 60_000;
  const dead = 300_000;
  it("absorbs residual skew so a live agent on a fast machine never reads as dead", () => {
    // heartbeat 70s old with a 30s tolerance reads as 40s silent: live, not stale
    expect(classifyAgent(status("agent-a", 70), NOW, stale, dead, 30_000).health).toBe("live");
    expect(classifyAgent(status("agent-a", 70), NOW, stale, dead, 0).health).toBe("stale");
  });
  it("clamps future-dated heartbeats at zero silence", () => {
    expect(classifyAgent(status("agent-a", -5), NOW, stale, dead, 30_000).silentMs).toBe(0);
  });
});

describe("sortAndFilterHandoffs", () => {
  const note = (agent: string, writtenAt: string): HandoffNote => ({
    agent,
    topic: "exp1",
    content: "# x",
    writtenAt,
    key: `memory/handoffs/${writtenAt}_${agent}_exp1.md`,
  });
  const a = note("agent-a", "2026-12-10T09:00:00.000Z");
  const b = note("agent-b", "2026-12-10T11:00:00.000Z");
  const c = note("agent-a", "2026-12-10T10:00:00.000Z");

  it("sorts newest first regardless of input order", () => {
    expect(sortAndFilterHandoffs([a, b, c]).map((n) => n.writtenAt)).toEqual([
      "2026-12-10T11:00:00.000Z",
      "2026-12-10T10:00:00.000Z",
      "2026-12-10T09:00:00.000Z",
    ]);
  });
  it("keeps only notes strictly newer than since", () => {
    const result = sortAndFilterHandoffs([a, b, c], "2026-12-10T10:00:00.000Z");
    expect(result).toHaveLength(1);
    expect(result[0]?.agent).toBe("agent-b");
  });
  it("returns everything when since is omitted", () => {
    expect(sortAndFilterHandoffs([a, b, c])).toHaveLength(3);
  });
  it("does not mutate the input array", () => {
    const input = [a, b, c];
    sortAndFilterHandoffs(input);
    expect(input[0]).toBe(a);
  });
  it("treats a timezone-offset since as the same instant as its UTC rendering", () => {
    // 2026-12-10T18:00:00+08:00 is 2026-12-10T10:00:00Z — only b is strictly newer
    const result = sortAndFilterHandoffs([a, b, c], "2026-12-10T18:00:00+08:00");
    expect(result.map((n) => n.agent)).toEqual(["agent-b"]);
  });
  it("does not drop a same-second later note the way a string compare with a missing milliseconds part would", () => {
    // "2026-12-10T10:00:00Z" (no .000) is the same instant as c; strictly-newer keeps only b
    const result = sortAndFilterHandoffs([a, b, c], "2026-12-10T10:00:00Z");
    expect(result.map((n) => n.agent)).toEqual(["agent-b"]);
  });
  it("throws on a malformed since instead of silently returning a wrong list", () => {
    expect(() => sortAndFilterHandoffs([a, b, c], "2026-12-11 06:31")).toThrow();
    expect(() => sortAndFilterHandoffs([a, b, c], "not a date")).toThrow();
  });
});
