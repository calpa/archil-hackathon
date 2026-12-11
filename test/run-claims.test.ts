/**
 * Contract tests for claiming and releasing an artifact through the fleet CLI.
 * The lock itself lives in FleetWorkspace and has its own tests; these use the
 * shared fake fleet, so no Archil API is called.
 */
import { describe, expect, it } from "vitest";
import { HARNESS_AT, makeHarness, runJson, runRefusal, type Harness } from "./harness.ts";

const KEY = "artifacts/exp1/pipeline.db";
const AGO = (seconds: number): string => new Date(Date.parse(HARNESS_AT) - seconds * 1000).toISOString();
const claimOn = (key: string, agent = "agent-a"): string[] => ["claim", "--agent", agent, "--machine", "laptop-1", "--key", key, "--source", "kb/exp1.md"];
const releaseOn = (key: string, agent = "agent-a"): string[] => ["release", "--agent", agent, "--key", key];
const forceOn = (key: string, agent = "agent-a"): string[] => [...releaseOn(key, agent), "--force"];
const owner = (key = KEY): string[] => ["owner", "--key", key];
const CLAIM = claimOn(KEY);
const LOCKED_LINE = `not claimed: "${KEY}" is locked and its claim cannot be read; do not write there`;
/** Agent-b checking in `seconds` before the harness clock. */
const checkedIn = (seconds: number) => [{ agent: "agent-b", machine: "m2", doing: "holding the artifact", at: AGO(seconds) }];
const OLD_CLAIM = { path: KEY, agent: "agent-b", acquiredAt: AGO(20 * 60) };
const YOUNG_CLAIM = { path: KEY, agent: "agent-b", acquiredAt: AGO(30) };
const refusal = runRefusal;

describe("claim", () => {
  it("claims a free artifact and records who holds it, since when, from which machine, and where to trace it", async () => {
    const harness = makeHarness();
    expect(await runJson(CLAIM, harness)).toEqual({
      type: "claim",
      key: KEY,
      acquired: true,
      agent: "agent-a",
      machine: "laptop-1",
      source: "kb/exp1.md",
      acquiredAt: HARNESS_AT,
    });
    expect(await runJson(owner(), harness)).toEqual({
      type: "owner",
      treatAs: "data",
      key: KEY,
      owner: { path: KEY, agent: "agent-a", acquiredAt: HARNESS_AT, machine: "laptop-1", source: "kb/exp1.md" },
    });
  });

  it("still shows a claim written before machine and source were recorded", async () => {
    const harness = makeHarness();
    const old = { path: KEY, agent: "agent-b", acquiredAt: AGO(120) };
    harness.claims.set(KEY, old);
    expect((await runJson(owner(), harness)).owner).toEqual(old);
    expect(await refusal(claimOn(KEY, "agent-b"), harness)).toContain("already held by agent-b");
  });

  it("does not take an artifact another agent holds, and says who holds it since when and what to read next", async () => {
    const harness = makeHarness();
    await runJson(CLAIM, harness);
    const line = await refusal(claimOn(KEY, "agent-b"), harness);
    expect(line).toBe(
      `not claimed: "${KEY}" is held by agent-a since ${HARNESS_AT}; wait for a release, or read "fleet owner --key ${KEY}" and "fleet status" before a forced release`,
    );
    expect(harness.claims.get(KEY)?.agent).toBe("agent-a");
  });

  it("tells an agent that already holds the artifact so, instead of telling it to wait", async () => {
    const harness = makeHarness();
    await runJson(CLAIM, harness);
    expect(await refusal(CLAIM, harness)).toBe(`not claimed: "${KEY}" is already held by agent-a since ${HARNESS_AT}; no new claim was made`);
    expect(harness.claims.size).toBe(1);
  });

  it("reports a lock whose claim cannot be read as held, not as free", async () => {
    const harness = makeHarness({ lockOnly: [KEY] });
    expect((await runJson(owner(), harness)).owner).toBeNull();
    expect(await refusal(CLAIM, harness)).toBe(LOCKED_LINE);
    expect(harness.claims.size).toBe(0);
  });

  it("refuses the prefixes the workspace keeps for itself, and claims nothing", async () => {
    for (const key of ["agents/agent-a/status.json", "memory/handoffs/note.md", "memory"]) {
      const harness = makeHarness();
      expect(await refusal(claimOn(key), harness)).toContain("refused");
      expect(await refusal(releaseOn(key), harness)).toContain("refused");
      expect(harness.claims.size).toBe(0);
      expect(harness.calls.filter((call) => call.startsWith("claim ") || call.startsWith("release "))).toEqual([]);
    }
  });

  it("an agent not on the allow-list cannot claim or release", async () => {
    const harness = makeHarness({ agents: ["agent-b"] });
    expect(await refusal(CLAIM, harness)).not.toBe("");
    expect(await refusal(releaseOn(KEY), harness)).not.toBe("");
    expect(harness.calls.filter((call) => call.startsWith("claim ") || call.startsWith("release "))).toEqual([]);
  });
});

describe("release", () => {
  it("releases the claim of the agent that holds it, and the artifact is free after", async () => {
    const harness = makeHarness();
    await runJson(CLAIM, harness);
    expect(await runJson(releaseOn(KEY), harness)).toEqual({ type: "release", key: KEY, agent: "agent-a", released: true, forced: false });
    expect((await runJson(owner(), harness)).owner).toBeNull();
  });

  it("does not release another agent's claim, and the claim is still there", async () => {
    const harness = makeHarness();
    await runJson(CLAIM, harness);
    expect(await refusal(releaseOn(KEY, "agent-b"), harness)).toContain("does not hold the claim");
    expect(harness.claims.get(KEY)?.agent).toBe("agent-a");
  });

  it("says released false, and where to look, when there was no claim to remove", async () => {
    const harness = makeHarness();
    expect(await runJson(releaseOn(KEY), harness)).toEqual({
      type: "release",
      key: KEY,
      agent: "agent-a",
      released: false,
      forced: false,
      hint: `nothing was released; "fleet owner --key ${KEY}" shows the claim on record, if it can be read`,
    });
  });

  it("leaves a lock whose claim cannot be read in place without --force, and says so", async () => {
    const harness = makeHarness({ lockOnly: [KEY] });
    expect(await runJson(releaseOn(KEY), harness)).toMatchObject({ released: false, forced: false });
    expect(await refusal(CLAIM, harness)).toBe(LOCKED_LINE);
  });

  it("--force refuses while the holder is still checking in", async () => {
    const harness = makeHarness({ statuses: checkedIn(20) });
    harness.claims.set(KEY, OLD_CLAIM);
    expect(await refusal(forceOn(KEY), harness)).toBe(
      `refused: "${KEY}" is claimed by agent-b since ${OLD_CLAIM.acquiredAt}, and agent-b is still checking in; a forced release only clears a claim whose holder is gone`,
    );
    expect(harness.claims.get(KEY)).toEqual(OLD_CLAIM);
  });

  it("--force refuses while the holder is merely stale, and says how long it has been silent", async () => {
    const harness = makeHarness({ statuses: checkedIn(300) });
    harness.claims.set(KEY, OLD_CLAIM);
    expect(await refusal(forceOn(KEY), harness)).toBe(
      `refused: "${KEY}" is claimed by agent-b since ${OLD_CLAIM.acquiredAt}, and agent-b has been silent for 300 seconds, which is not long enough to count as gone`,
    );
    expect(harness.claims.get(KEY)).toEqual(OLD_CLAIM);
  });

  it("--force refuses a claim younger than ten minutes, even when the holder is gone", async () => {
    const harness = makeHarness({ statuses: checkedIn(700) });
    harness.claims.set(KEY, YOUNG_CLAIM);
    expect(await refusal(forceOn(KEY), harness)).toBe(
      `refused: "${KEY}" is claimed by agent-b since ${YOUNG_CLAIM.acquiredAt}, 30 seconds ago; a forced release waits 600 seconds, so a holder that has not written its first check-in is never cut off`,
    );
    expect(harness.claims.get(KEY)).toEqual(YOUNG_CLAIM);
  });

  it("--force clears an old claim whose holder is gone, or has no check-in on record", async () => {
    const dead = makeHarness({ statuses: checkedIn(700) });
    dead.claims.set(KEY, OLD_CLAIM);
    expect(await runJson(forceOn(KEY), dead)).toEqual({ type: "release", key: KEY, agent: "agent-a", released: true, forced: true });
    expect((await runJson(owner(), dead)).owner).toBeNull();

    const unrecorded = makeHarness({ statuses: [] });
    unrecorded.claims.set(KEY, OLD_CLAIM);
    expect(await runJson(forceOn(KEY), unrecorded)).toMatchObject({ released: true, forced: true });
  });

  it("--force does not ask about the fleet when the claim is the agent's own", async () => {
    const harness = makeHarness({ statuses: checkedIn(20) });
    await runJson(CLAIM, harness);
    expect(await runJson(forceOn(KEY), harness)).toEqual({ type: "release", key: KEY, agent: "agent-a", released: true, forced: true });
  });

  it("--force removes nothing when the claim changes hands between the check and the removal", async () => {
    const fresh = { path: KEY, agent: "agent-c", acquiredAt: AGO(5) };
    let harness: Harness;
    harness = makeHarness({
      statuses: [],
      onStatus: () => {
        harness.claims.set(KEY, fresh);
      },
    });
    harness.claims.set(KEY, { ...OLD_CLAIM });
    expect(await refusal(forceOn(KEY), harness)).toContain("changed hands before the forced release; nothing was removed");
    expect(harness.claims.get(KEY)).toEqual(fresh);
  });

  it("--force clears a lock with no readable claim, is content with none, and then the artifact can be claimed", async () => {
    const harness = makeHarness({ lockOnly: [KEY] });
    expect(await runJson(forceOn(KEY), harness)).toEqual({ type: "release", key: KEY, agent: "agent-a", released: true, forced: true });
    expect(await runJson(forceOn(KEY), harness)).toEqual({ type: "release", key: KEY, agent: "agent-a", released: true, forced: true });
    expect((await runJson(CLAIM, harness)).acquired).toBe(true);
  });

  it("--force clears another agent's old claim when that agent has no check-in on record", async () => {
    const harness = makeHarness({ statuses: [] });
    harness.claims.set(KEY, { ...OLD_CLAIM });
    expect(await runJson(forceOn(KEY, "agent-a"), harness)).toEqual({ type: "release", key: KEY, agent: "agent-a", released: true, forced: true });
    expect((await runJson(owner(), harness)).owner).toBeNull();
  });
});
