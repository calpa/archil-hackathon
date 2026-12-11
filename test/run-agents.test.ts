/**
 * Contract tests for the allow-list as the CLI enforces it: no write without a
 * valid list that names the writer, one recorded bootstrap, and recorded additions.
 * Uses the shared fake fleet and in-memory object store; no Archil API is called.
 */
import { describe, expect, it } from "vitest";
import { AGENTS_FILE_KEY, formatAgentsFile } from "../src/agents.ts";
import { parseCommand } from "../src/cli.ts";
import { execute } from "../src/run.ts";
import { HARNESS_AT as AT, makeHarness } from "./harness.ts";

const INIT = ["agents", "init", "--agent", "agent-a", "--machine", "laptop-1", "--file", "agents.json"];
const ADD = ["agents", "add", "--agent", "agent-a", "--machine", "laptop-1", "--add", "agent-c", "--source", "rules doc v2"];
const CHECK_IN = ["check-in", "--agent", "agent-a", "--machine", "laptop-1", "--doing", "writing docs", "--source", "kb/notes.md"];

/** What a person hands to `agents init`: the list and where the decision is recorded. */
const body = (agents: string[]): string => `${JSON.stringify({ version: 1, source: "rules doc", agents }, null, 2)}\n`;
/** What `agents init` stores for that body: the same list, stamped with who wrote it. */
const initialised = (agents: string[]): string =>
  formatAgentsFile({ version: 1, source: "rules doc", agents, updatedAt: AT, by: "agent-a", machine: "laptop-1" });

describe("without an allow-list", () => {
  it("every write stops before touching the disk, and the message says how to bootstrap", async () => {
    const { deps, writes, calls } = makeHarness({ agents: null });
    await expect(execute(parseCommand(CHECK_IN), deps)).rejects.toThrow(
      'there is no allow-list at memory/shared/agents.json; an agent creates it once with "agents init"',
    );
    expect(writes).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("agents list reports that it is absent", async () => {
    const { deps } = makeHarness({ agents: null });
    expect(await execute(parseCommand(["agents", "list"]), deps)).toEqual({ type: "agents-list", present: false });
  });

  it("agents init stores the list once, stamped with its writer", async () => {
    const { deps, writes } = makeHarness({ agents: null, localBody: body(["agent-a", "agent-b"]) });
    expect(await execute(parseCommand(INIT), deps)).toEqual({ type: "agents-init", key: AGENTS_FILE_KEY, agents: ["agent-a", "agent-b"] });
    expect(writes).toEqual([[AGENTS_FILE_KEY, initialised(["agent-a", "agent-b"])]]);
    expect(JSON.parse(initialised(["agent-a", "agent-b"]))).toEqual({
      version: 1,
      source: "rules doc",
      agents: ["agent-a", "agent-b"],
      updatedAt: AT,
      by: "agent-a",
      machine: "laptop-1",
    });
  });

  it("agents init refuses a list that does not name its own writer", async () => {
    const { deps, writes } = makeHarness({ agents: null, localBody: body(["agent-x", "agent-b"]) });
    await expect(execute(parseCommand(INIT), deps)).rejects.toThrow('the agent creating the allow-list must be on it, and "agent-a" is not');
    expect(writes).toEqual([]);
  });

  it("agents init refuses a file that is not the right shape", async () => {
    const { deps, writes } = makeHarness({ agents: null, localBody: '{"agents": ["agent-a"]}' });
    await expect(execute(parseCommand(INIT), deps)).rejects.toThrow("the file is not a valid allow-list");
    expect(writes).toEqual([]);
  });
});

describe("with an allow-list", () => {
  it("agents list returns it", async () => {
    const { deps } = makeHarness();
    expect(await execute(parseCommand(["agents", "list"]), deps)).toMatchObject({
      type: "agents-list",
      present: true,
      file: { agents: ["agent-a", "agent-b"] },
    });
  });

  it("agents init does not run a second time", async () => {
    const { deps, writes } = makeHarness();
    await expect(execute(parseCommand(INIT), deps)).rejects.toThrow('the allow-list already exists with 2 agents; use "agents add"');
    expect(writes).toEqual([]);
  });

  it("a listed agent adds a new one, and the list records who did and why", async () => {
    const { deps, writes } = makeHarness();
    expect(await execute(parseCommand(ADD), deps)).toEqual({ type: "agents-add", key: AGENTS_FILE_KEY, agents: ["agent-a", "agent-b", "agent-c"] });
    expect(writes).toHaveLength(1);
    expect(writes[0]?.[0]).toBe(AGENTS_FILE_KEY);
    expect(JSON.parse(String(writes[0]?.[1]))).toEqual({
      version: 1,
      source: "rules doc v2",
      updatedAt: AT,
      by: "agent-a",
      machine: "laptop-1",
      agents: ["agent-a", "agent-b", "agent-c"],
    });
  });

  it("an agent that is not on the list cannot add itself", async () => {
    const { deps, writes } = makeHarness({ agents: ["agent-b"] });
    await expect(execute(parseCommand(ADD), deps)).rejects.toThrow('agent "agent-a" is not in memory/shared/agents.json');
    expect(writes).toEqual([]);
  });

  it("adding an agent that is already listed changes nothing", async () => {
    const { deps, writes } = makeHarness();
    await expect(execute(parseCommand([...ADD.slice(0, 6), "--add", "agent-b", "--source", "rules doc v2"]), deps)).rejects.toThrow(
      'agent "agent-b" is already on the allow-list',
    );
    expect(writes).toEqual([]);
  });

  it("a malformed list stops every write, including init and add", async () => {
    for (const argv of [CHECK_IN, INIT, ADD]) {
      const { deps, writes } = makeHarness({ raw: "{not json", localBody: body(["agent-a", "agent-b"]) });
      await expect(execute(parseCommand(argv), deps), argv.join(" ")).rejects.toThrow("exists but is not a valid file");
      expect(writes).toEqual([]);
    }
  });
});
