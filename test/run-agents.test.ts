/**
 * Contract tests for the allow-list as the CLI enforces it: no write without a
 * valid list that names the writer, one recorded bootstrap, and recorded additions.
 * Uses the shared fake fleet and in-memory object store; no Archil API is called.
 */
import { describe, expect, it } from "vitest";
import { AGENTS_FILE_KEY, formatAgentsFile } from "../src/agents.ts";
import { HARNESS_AT as AT, makeHarness, runJson, writtenText } from "./harness.ts";

const TOKEN = `ghp_${"a".repeat(36)}`;
const INIT = ["agents", "init", "--agent", "agent-a", "--machine", "laptop-1", "--file", "agents.json"];
const ADD = ["agents", "add", "--agent", "agent-a", "--machine", "laptop-1", "--add", "agent-c", "--source", "rules doc v2"];
const CHECK_IN = ["check-in", "--agent", "agent-a", "--machine", "laptop-1", "--doing", "writing docs", "--source", "kb/notes.md"];

/** What a person hands to `agents init`: the list and where the decision is recorded. */
const body = (agents: string[], source = "rules doc"): string => `${JSON.stringify({ version: 1, source, agents }, null, 2)}\n`;

describe("without an allow-list", () => {
  it("every write stops before touching the disk, and the message says how to bootstrap", async () => {
    const harness = makeHarness({ agents: null });
    await expect(runJson(CHECK_IN, harness)).rejects.toThrow(
      'there is no allow-list at memory/shared/agents.json; an agent creates it once with "agents init"',
    );
    expect(harness.writes).toEqual([]);
    expect(harness.calls.filter((call) => !call.startsWith("list ") && call !== "get memory/shared/agents.json")).toEqual([]);
  });

  it("agents list reports that it is absent, marked as data", async () => {
    expect(await runJson(["agents", "list"], makeHarness({ agents: null }))).toEqual({ type: "agents-list", treatAs: "data", present: false });
  });

  it("agents init stores the list once, stamped with its writer", async () => {
    const harness = makeHarness({ agents: null, localBody: body(["agent-a", "agent-b"]) });
    expect(await runJson(INIT, harness)).toEqual({ type: "agents-init", key: AGENTS_FILE_KEY, agents: ["agent-a", "agent-b"] });
    expect(JSON.parse(writtenText(harness, AGENTS_FILE_KEY))).toEqual({
      version: 1,
      source: "rules doc",
      agents: ["agent-a", "agent-b"],
      updatedAt: AT,
      by: "agent-a",
      machine: "laptop-1",
    });
  });

  it("agents init refuses a list that does not name its own writer", async () => {
    const harness = makeHarness({ agents: null, localBody: body(["agent-x", "agent-b"]) });
    await expect(runJson(INIT, harness)).rejects.toThrow('the agent creating the allow-list must be on it, and "agent-a" is not');
    expect(harness.writes).toEqual([]);
  });

  it("agents init refuses a file that is not the right shape", async () => {
    const harness = makeHarness({ agents: null, localBody: '{"agents": ["agent-a"]}' });
    await expect(runJson(INIT, harness)).rejects.toThrow("the file is not a valid allow-list");
    expect(harness.writes).toEqual([]);
  });

  it("agents init refuses a token in the source field of an otherwise valid file", async () => {
    const harness = makeHarness({ agents: null, localBody: body(["agent-a"], `see ${TOKEN}`) });
    await expect(runJson(INIT, harness)).rejects.toThrow('the allow-list: secret rule "github-token" on line 3');
    expect(harness.writes).toEqual([]);
  });

  it("agents init refuses a token-shaped machine name, which the file itself never carries", async () => {
    const harness = makeHarness({ agents: null, localBody: body(["agent-a"]) });
    await expect(runJson(["agents", "init", "--agent", "agent-a", "--machine", TOKEN, "--file", "agents.json"], harness)).rejects.toThrow(
      'the allow-list: secret rule "github-token"',
    );
    expect(harness.writes).toEqual([]);
  });
});

describe("with an allow-list", () => {
  it("agents list returns it, marked as data", async () => {
    expect(await runJson(["agents", "list"], makeHarness())).toMatchObject({
      type: "agents-list",
      treatAs: "data",
      present: true,
      file: { agents: ["agent-a", "agent-b"] },
    });
  });

  it("agents init does not run a second time", async () => {
    const harness = makeHarness();
    await expect(runJson(INIT, harness)).rejects.toThrow('the allow-list already exists with 2 agents; use "agents add"');
    expect(harness.writes).toEqual([]);
  });

  it("a listed agent adds a new one, and the list records who did and why", async () => {
    const harness = makeHarness();
    expect(await runJson(ADD, harness)).toEqual({ type: "agents-add", key: AGENTS_FILE_KEY, agents: ["agent-a", "agent-b", "agent-c"] });
    expect(JSON.parse(writtenText(harness, AGENTS_FILE_KEY))).toEqual({
      version: 1,
      source: "rules doc v2",
      updatedAt: AT,
      by: "agent-a",
      machine: "laptop-1",
      agents: ["agent-a", "agent-b", "agent-c"],
    });
  });

  it("a listed agent cannot smuggle a secret in through the source", async () => {
    const harness = makeHarness();
    await expect(runJson([...ADD.slice(0, -1), `see ${TOKEN}`], harness)).rejects.toThrow('the allow-list: secret rule "github-token"');
    expect(harness.writes).toEqual([]);
  });

  it("an agent that is not on the list cannot add itself", async () => {
    const harness = makeHarness({ agents: ["agent-b"] });
    await expect(runJson(ADD, harness)).rejects.toThrow('agent "agent-a" is not in memory/shared/agents.json');
    expect(harness.writes).toEqual([]);
  });

  it("adding an agent that is already listed changes nothing", async () => {
    const harness = makeHarness();
    await expect(runJson([...ADD.slice(0, 6), "--add", "agent-b", "--source", "rules doc v2"], harness)).rejects.toThrow(
      'agent "agent-b" is already on the allow-list',
    );
    expect(harness.writes).toEqual([]);
  });

  it("a malformed list stops every write, and agents list says so, marked as data", async () => {
    for (const argv of [CHECK_IN, INIT, ADD]) {
      const harness = makeHarness({ raw: "{not json", localBody: body(["agent-a", "agent-b"]) });
      await expect(runJson(argv, harness), argv.join(" ")).rejects.toThrow("exists but is not a valid file");
      expect(harness.writes).toEqual([]);
    }
    expect(await runJson(["agents", "list"], makeHarness({ raw: "{not json" }))).toMatchObject({
      type: "agents-list",
      treatAs: "data",
      present: false,
      reason: "the allow-list at memory/shared/agents.json exists but is not a valid file",
    });
  });
});
