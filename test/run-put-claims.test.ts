/**
 * Contract tests for `put` next to an ownership claim: it writes over an
 * artifact only when no other agent holds a claim on it. Uses the shared
 * fake fleet; no Archil API is called.
 */
import { describe, expect, it } from "vitest";
import { HARNESS_AT, makeHarness, runJson, runRefusal } from "./harness.ts";

const KEY = "workspace/graph/fleet.rl";
const PUT = ["put", "--agent", "agent-a", "--machine", "laptop-1", "--key", KEY, "--file", "fleet.rl", "--source", "kb/graph.md"];

describe("put and claims", () => {
  it("refuses an artifact another agent holds a claim on, whichever way the claim spells the path", async () => {
    for (const path of ["graph/fleet.rl", KEY]) {
      const harness = makeHarness();
      harness.claims.set(path, { path, agent: "agent-c", acquiredAt: HARNESS_AT });
      const line = await runRefusal(PUT, harness);
      expect(line, path).toBe(
        `refused, nothing written: "${KEY}" is claimed by agent-c since ${HARNESS_AT}; write it after a release, or claim it yourself once it is free ("fleet claim --agent agent-a --machine <name> --key ${path} --source <where>")`,
      );
      expect(harness.writes, path).toEqual([]);
    }
  });

  it("writes when the claim is the agent's own, and when nobody holds one", async () => {
    const own = makeHarness();
    own.claims.set("graph/fleet.rl", { path: "graph/fleet.rl", agent: "agent-a", acquiredAt: HARNESS_AT });
    expect((await runJson(PUT, own)).key).toBe(KEY);
    expect(own.writes.map(([key]) => key)).toEqual([KEY, `${KEY}.provenance.json`]);

    const free = makeHarness();
    await runJson(PUT, free);
    expect(free.writes).toHaveLength(2);
  });
});
