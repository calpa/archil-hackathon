/**
 * Contract tests for claiming and releasing an artifact through the fleet CLI.
 * The lock itself lives in FleetWorkspace and has its own tests; these use the
 * shared fake fleet, so no Archil API is called.
 */
import { describe, expect, it } from "vitest";
import { CliError } from "../src/cli.ts";
import { HARNESS_AT, makeHarness, runJson, type Harness } from "./harness.ts";

const KEY = "artifacts/exp1/pipeline.db";
const CLAIM = ["claim", "--agent", "agent-a", "--machine", "laptop-1", "--key", KEY, "--source", "kb/exp1.md"];
const release = (agent: string, ...extra: string[]): string[] => ["release", "--agent", agent, "--machine", "laptop-1", "--key", KEY, "--source", "kb/exp1.md", ...extra];
const claimOn = (key: string, agent = "agent-a"): string[] => ["claim", "--agent", agent, "--machine", "laptop-1", "--key", key, "--source", "kb/exp1.md"];
const releaseOn = (key: string, agent = "agent-a"): string[] => ["release", "--agent", agent, "--machine", "laptop-1", "--key", key, "--source", "kb/exp1.md"];
const owner = (key = KEY): string[] => ["owner", "--key", key];

/** Run a command that must be refused and return the line it failed with. */
async function refusal(argv: readonly string[], harness: Harness): Promise<string> {
  try {
    await runJson(argv, harness);
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error("expected the command to be refused");
}

describe("claim", () => {
  it("claims a free artifact and records who holds it since when", async () => {
    const harness = makeHarness();
    expect(await runJson(CLAIM, harness)).toEqual({ type: "claim", key: KEY, acquired: true, agent: "agent-a", acquiredAt: HARNESS_AT });
    expect(await runJson(owner(), harness)).toEqual({
      type: "owner",
      treatAs: "data",
      key: KEY,
      owner: { path: KEY, agent: "agent-a", acquiredAt: HARNESS_AT },
    });
  });

  it("does not take an artifact another agent holds, and says who holds it since when", async () => {
    const harness = makeHarness();
    await runJson(CLAIM, harness);
    const line = await refusal(claimOn(KEY, "agent-b"), harness);
    expect(line).toBe(`not claimed: "${KEY}" is held by agent-a since ${HARNESS_AT}; wait for a release, or check "fleet status" before a forced release`);
    expect(harness.claims.get(KEY)?.agent).toBe("agent-a");
  });

  it("reports a lock whose claim cannot be read as held, not as free", async () => {
    const harness = makeHarness({ lockOnly: [KEY] });
    expect((await runJson(owner(), harness)).owner).toBeNull();
    const line = await refusal(CLAIM, harness);
    expect(line).toBe(`not claimed: "${KEY}" is locked and its claim cannot be read; do not write there`);
    expect(harness.calls).not.toContain(`release ${KEY} agent-a`);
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

  it("an agent not on the allow-list cannot claim, release, or hold anything", async () => {
    const harness = makeHarness({ agents: ["agent-b"] });
    expect(await refusal(CLAIM, harness)).not.toBe("");
    expect(await refusal(release("agent-a"), harness)).not.toBe("");
    expect(harness.calls.filter((call) => call.startsWith("claim ") || call.startsWith("release "))).toEqual([]);
  });
});

describe("release", () => {
  it("releases the claim of the agent that holds it, and the artifact is free after", async () => {
    const harness = makeHarness();
    await runJson(CLAIM, harness);
    expect(await runJson(release("agent-a"), harness)).toEqual({ type: "release", key: KEY, agent: "agent-a", released: true, forced: false });
    expect((await runJson(owner(), harness)).owner).toBeNull();
  });

  it("does not release another agent's claim, however it is asked", async () => {
    const harness = makeHarness();
    await runJson(CLAIM, harness);
    expect(await refusal(release("agent-b"), harness)).toContain("does not hold the claim");
    expect(harness.claims.get(KEY)?.agent).toBe("agent-a");
  });

  it("says released false when there was no claim to remove", async () => {
    const harness = makeHarness();
    expect(await runJson(release("agent-a"), harness)).toEqual({ type: "release", key: KEY, agent: "agent-a", released: false, forced: false });
  });

  it("--force clears whichever claim is there, and is content with none", async () => {
    const harness = makeHarness({ lockOnly: [KEY] });
    expect(await runJson(release("agent-a", "--force"), harness)).toEqual({ type: "release", key: KEY, agent: "agent-a", released: true, forced: true });
    expect(await runJson(release("agent-a", "--force"), harness)).toMatchObject({ released: true, forced: true });
    expect((await runJson(CLAIM, harness)).acquired).toBe(true);
  });
});
