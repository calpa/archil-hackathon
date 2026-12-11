/**
 * Contract tests for the write commands: the gates every write passes (allow-list,
 * secret scan over the whole written text, provenance) and the shape of each result.
 * Uses the shared fake fleet and in-memory object store; no Archil API is called.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HARNESS_AT as AT, type Harness, makeHarness, runJson, writtenText } from "./harness.ts";

const encoder = new TextEncoder();
const sha256 = (body: string): string => createHash("sha256").update(body).digest("hex");
const TOKEN = `ghp_${"a".repeat(36)}`;
const FOOTER = "\n\n---\nsource: abc1234\nmachine: laptop-1\n";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "tsugite-writes-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const CHECK_IN = ["check-in", "--agent", "agent-a", "--machine", "laptop-1", "--doing", "writing docs", "--source", "kb/notes.md"];
const HANDOFF_HEAD = ["handoff", "--agent", "agent-a", "--machine", "laptop-1", "--topic", "exp1-done"];
const mirrorArgs = (): string[] => ["mirror", "--agent", "agent-a", "--machine", "laptop-1", "--root", dir, "--prefix", "workspace/kb-mirror/team", "--source", "owner/repo"];
const PUT = ["put", "--agent", "agent-a", "--machine", "laptop-1", "--key", "shots/a.png", "--file", "a.png", "--source", "run 12"];

/** The calls that reached the workspace or the object store; reading the allow-list is not one of them. */
function fleetCalls(harness: Harness): string[] {
  return harness.calls.filter((call) => !call.startsWith("list ") && call !== "get memory/shared/agents.json");
}

/** Nothing reached the disk, whichever path it would have taken. */
function expectNothingWritten(harness: Harness): void {
  expect(harness.writes).toEqual([]);
  expect(fleetCalls(harness)).toEqual([]);
}

describe("check-in", () => {
  it("records where the agent is and what it is doing, with the source", async () => {
    const harness = makeHarness();
    expect(await runJson(CHECK_IN, harness)).toMatchObject({ type: "check-in", object: "agents/agent-a/status.json", at: AT });
    expect(fleetCalls(harness)).toEqual(["check-in agent-a laptop-1 writing docs (source: kb/notes.md)"]);
  });

  it("stops before any write when the agent is not on the allow-list", async () => {
    const harness = makeHarness({ agents: ["someone-else"] });
    await expect(runJson(CHECK_IN, harness)).rejects.toThrow('agent "agent-a" is not in memory/shared/agents.json');
    expectNothingWritten(harness);
  });

  it("refuses a status line that would not fit the contract", async () => {
    const harness = makeHarness();
    await expect(
      runJson(["check-in", "--agent", "agent-a", "--machine", "m", "--doing", "x".repeat(180), "--source", "kb/notes.md"], harness),
    ).rejects.toThrow("shorten --doing");
  });

  it("refuses a secret in the status line, wherever it is put", async () => {
    const attempts = [
      ["check-in", "--agent", "agent-a", "--machine", "laptop-1", "--doing", `use ${TOKEN}`, "--source", "kb/notes.md"],
      ["check-in", "--agent", "agent-a", "--machine", "laptop-1", "--doing", "writing docs", "--source", `see ${TOKEN}`],
      ["check-in", "--agent", "agent-a", "--machine", "key-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", "--doing", "writing docs", "--source", "kb/notes.md"],
    ];
    for (const argv of attempts) {
      const harness = makeHarness();
      await expect(runJson(argv, harness), argv.join(" ")).rejects.toThrow('the status line: secret rule');
      expectNothingWritten(harness);
    }
  });
});

describe("handoff", () => {
  it("closes with the source and the machine, lists long runs for review, and returns the object key", async () => {
    const harness = makeHarness();
    const result = await runJson(
      [...HANDOFF_HEAD, "--text", "done in 0b4b9d3739b7efb40ec4786b6704c279868c3bf5  \n", "--source", "abc1234"],
      harness,
    );
    expect(fleetCalls(harness)).toEqual([`handoff agent-a exp1-done: done in 0b4b9d3739b7efb40ec4786b6704c279868c3bf5${FOOTER}`]);
    expect(result).toMatchObject({
      type: "handoff",
      key: "memory/handoffs/2026-01-01T00-00-00-000Z_agent-a_exp1-done.abc123.md",
      review: [{ line: 1, preview: "0b4b…(40)" }],
      reviewTotal: 1,
    });
  });

  it("reads the note from a file when --file is given", async () => {
    const harness = makeHarness({ localBody: "from a file\n" });
    await runJson([...HANDOFF_HEAD.slice(0, -1), "exp1", "--file", "notes.md", "--source", "abc1234"], harness);
    expect(fleetCalls(harness)).toEqual([`handoff agent-a exp1: from a file${FOOTER}`]);
  });

  it("refuses a --file that is not text", async () => {
    const harness = makeHarness({ localBody: new Uint8Array([0x66, 0x00, 0x6f]) });
    await expect(
      runJson([...HANDOFF_HEAD.slice(0, -1), "exp1", "--file", "notes.md", "--source", "abc1234"], harness),
    ).rejects.toThrow("is not a text file");
    expectNothingWritten(harness);
  });

  it("refuses a secret in the note or in its source, and writes nothing", async () => {
    for (const argv of [
      [...HANDOFF_HEAD, "--text", `use ${TOKEN}`, "--source", "abc1234"],
      [...HANDOFF_HEAD, "--text", "finished", "--source", `see ${TOKEN}`],
    ]) {
      const harness = makeHarness();
      await expect(runJson(argv, harness), argv.join(" ")).rejects.toThrow('the note with its source and machine: secret rule "github-token"');
      expectNothingWritten(harness);
    }
  });
});

describe("mirror", () => {
  const writeTree = (): void => {
    mkdirSync(path.join(dir, "nested"));
    writeFileSync(path.join(dir, "a.md"), "first\n");
    writeFileSync(path.join(dir, "nested", "b.md"), "see 3f4a5b6c7d8e9f0a1b2c3d4e\n");
  };

  it("writes the files first and the provenance manifest last, and lists long runs per file", async () => {
    writeTree();
    const harness = makeHarness();
    const result = await runJson([...mirrorArgs(), "--commit", "0b4b9d3"], harness);
    expect(harness.writes.map(([key]) => key)).toEqual([
      "workspace/kb-mirror/team/a.md",
      "workspace/kb-mirror/team/nested/b.md",
      "workspace/kb-mirror/team/_mirror.json",
    ]);
    expect(JSON.parse(writtenText(harness, "workspace/kb-mirror/team/_mirror.json"))).toMatchObject({
      agent: "agent-a",
      machine: "laptop-1",
      at: AT,
      source: "owner/repo",
      commit: "0b4b9d3",
      files: [
        { key: "workspace/kb-mirror/team/a.md", bytes: 6, sha256: sha256("first\n") },
        { key: "workspace/kb-mirror/team/nested/b.md", bytes: 29, sha256: sha256("see 3f4a5b6c7d8e9f0a1b2c3d4e\n") },
      ],
    });
    expect(result).toMatchObject({
      type: "mirror",
      written: 3,
      bytes: 35,
      manifest: "workspace/kb-mirror/team/_mirror.json",
      review: [{ file: "nested/b.md", line: 1, preview: "3f4a…(24)" }],
      reviewTotal: 1,
    });
  });

  it("refuses a secret in the source before the first file is written", async () => {
    writeTree();
    const harness = makeHarness();
    const argv = mirrorArgs();
    argv[argv.length - 1] = `see ${TOKEN}`;
    await expect(runJson(argv, harness)).rejects.toThrow("the mirror manifest: secret rule");
    expectNothingWritten(harness);
  });

  it("refuses a prefix the workspace holds itself", async () => {
    writeTree();
    for (const prefix of ["agents", "memory", "agents/team", "memory/shared/team", "memory/handoffs"]) {
      const harness = makeHarness();
      await expect(runJson([...mirrorArgs().slice(0, -4), "--prefix", prefix, "--source", "owner/repo"], harness), prefix).rejects.toThrow(
        "is held by the workspace itself",
      );
      expectNothingWritten(harness);
    }
  });

  it("cannot mirror a local tree onto the allow-list", async () => {
    mkdirSync(path.join(dir, "shared"));
    writeFileSync(path.join(dir, "shared", "agents.json"), '{"version": 1, "source": "x", "agents": ["agent-a"]}\n');
    const harness = makeHarness();
    await expect(
      runJson([...mirrorArgs().slice(0, -4), "--prefix", "memory", "--source", "owner/repo"], harness),
    ).rejects.toThrow("is held by the workspace itself");
    expectNothingWritten(harness);
  });

  it("writes nothing at all when one file is refused", async () => {
    writeFileSync(path.join(dir, "clean.md"), "clean\n");
    writeFileSync(path.join(dir, "bad.md"), `ghp_${"a".repeat(36)}\n`);
    const harness = makeHarness();
    await expect(runJson(mirrorArgs(), harness)).rejects.toThrow('refused, nothing written: bad.md (secret rule "github-token" on line 1)');
    expectNothingWritten(harness);
  });
});

describe("put and get", () => {
  it("stores the file and a provenance record next to it", async () => {
    const harness = makeHarness();
    const result = await runJson(PUT, harness);
    expect(harness.writes.map(([key]) => key)).toEqual(["shots/a.png", "shots/a.png.provenance.json"]);
    expect(JSON.parse(writtenText(harness, "shots/a.png.provenance.json"))).toEqual({
      agent: "agent-a",
      machine: "laptop-1",
      at: AT,
      source: "run 12",
      bytes: 11,
      sha256: sha256("local body\n"),
    });
    expect(result).toMatchObject({ type: "put", key: "shots/a.png", bytes: 11, provenance: "shots/a.png.provenance.json", reviewTotal: 0 });
  });

  it("cannot overwrite another agent's heartbeat or the allow-list", async () => {
    for (const key of ["agents/agent-b/status.json", "memory/shared/agents.json", "memory/handoffs/x.md"]) {
      const harness = makeHarness();
      await expect(runJson([...PUT.slice(0, 5), "--key", key, "--file", "a.png", "--source", "run 12"], harness), key).rejects.toThrow(
        "is held by the workspace itself",
      );
      expectNothingWritten(harness);
    }
  });

  it("refuses a secret in the file, binary or text, or in its source, but accepts a clean binary file", async () => {
    const refused = makeHarness({ localBody: `ghp_${"a".repeat(36)}\n` });
    await expect(runJson(PUT, refused)).rejects.toThrow("the file: secret rule");
    expectNothingWritten(refused);
    const inSource = makeHarness();
    await expect(runJson([...PUT.slice(0, -1), `see ${TOKEN}`], inSource)).rejects.toThrow("the provenance record: secret rule");
    expectNothingWritten(inSource);
    const binaryWithToken = makeHarness({ localBody: new Uint8Array([0x89, 0x00, ...encoder.encode(TOKEN), 0x00]) });
    await expect(runJson(PUT, binaryWithToken)).rejects.toThrow("the file: secret rule");
    expectNothingWritten(binaryWithToken);
    const binary = makeHarness({ localBody: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]) });
    await expect(runJson(PUT, binary)).resolves.toMatchObject({ type: "put", bytes: 5, reviewTotal: 0 });
    expect(binary.writes[0]?.[1]).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]));
  });

  it("copies an object out to a local file", async () => {
    const harness = makeHarness();
    const out = path.join(dir, "out", "note.md");
    expect(await runJson(["get", "--key", "workspace/kb-mirror/team/a.md", "--out", out], harness)).toMatchObject({
      type: "get",
      key: "workspace/kb-mirror/team/a.md",
      bytes: 14,
    });
    expect(harness.saved.get(out)).toEqual(encoder.encode("from the disk\n"));
  });
});
