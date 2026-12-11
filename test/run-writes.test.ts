/**
 * Contract tests for the write commands: the gates every write passes (allow-list,
 * secret scan, provenance) and the shape of each result.
 * Uses the shared fake fleet and in-memory object store; no Archil API is called.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseCommand } from "../src/cli.ts";
import { execute } from "../src/run.ts";
import { HARNESS_AT as AT, makeHarness } from "./harness.ts";

const encoder = new TextEncoder();
const sha256 = (body: string): string => createHash("sha256").update(body).digest("hex");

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

describe("check-in", () => {
  it("records where the agent is and what it is doing, with the source", async () => {
    const { deps, calls } = makeHarness();
    expect(await execute(parseCommand(CHECK_IN), deps)).toMatchObject({ type: "check-in", object: "agents/agent-a/status.json", at: AT });
    expect(calls).toEqual(["check-in agent-a laptop-1 writing docs (source: kb/notes.md)"]);
  });

  it("stops before any write when the agent is not on the allow-list", async () => {
    const { deps, calls, writes } = makeHarness({ agents: ["someone-else"] });
    await expect(execute(parseCommand(CHECK_IN), deps)).rejects.toThrow('agent "agent-a" is not in memory/shared/agents.json');
    expect(calls).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("refuses a status line that would not fit the contract", async () => {
    const { deps } = makeHarness();
    const command = parseCommand(["check-in", "--agent", "agent-a", "--machine", "m", "--doing", "x".repeat(180), "--source", "kb/notes.md"]);
    await expect(execute(command, deps)).rejects.toThrow("shorten --doing");
  });
});

describe("handoff", () => {
  it("closes with the source and the machine, lists long runs for review, and returns the object key", async () => {
    const { deps, calls } = makeHarness();
    const result = await execute(
      parseCommand([...HANDOFF_HEAD, "--text", "done in 0b4b9d3739b7efb40ec4786b6704c279868c3bf5  \n", "--source", "abc1234"]),
      deps,
    );
    expect(calls).toEqual([
      "handoff agent-a exp1-done: done in 0b4b9d3739b7efb40ec4786b6704c279868c3bf5\n\n---\nsource: abc1234\nmachine: laptop-1\n",
    ]);
    expect(result).toMatchObject({
      type: "handoff",
      key: "memory/handoffs/2026-01-01T00-00-00-000Z_agent-a_exp1-done.abc123.md",
      review: [{ line: 1, preview: "0b4b…(40)" }],
      reviewTotal: 1,
    });
  });

  it("reads the note from a file when --file is given", async () => {
    const { deps, calls } = makeHarness({ localBody: "from a file\n" });
    await execute(
      parseCommand([...HANDOFF_HEAD.slice(0, -1), "exp1", "--file", "notes.md", "--source", "abc1234"]),
      deps,
    );
    expect(calls).toEqual(["handoff agent-a exp1: from a file\n\n---\nsource: abc1234\nmachine: laptop-1\n"]);
  });

  it("refuses a note that carries a secret, and writes nothing", async () => {
    const { deps, calls } = makeHarness();
    await expect(execute(parseCommand([...HANDOFF_HEAD, "--text", `use ghp_${"a".repeat(36)}`, "--source", "abc1234"]), deps)).rejects.toThrow(
      'secret rule "github-token" on line 1',
    );
    expect(calls).toEqual([]);
  });
});

describe("list and status", () => {
  it("pass the filter through, summarise what came back, and never consult the allow-list", async () => {
    const { deps, calls } = makeHarness({ agents: null });
    expect(await execute(parseCommand(["list", "--since", AT]), deps)).toMatchObject({ type: "list", count: 1, notes: [{ topic: "exp1" }] });
    expect(await execute(parseCommand(["status"]), deps)).toMatchObject({ type: "status", agents: [{ agent: "agent-b", machine: "m2" }] });
    expect(calls).toEqual([`list ${AT}`]);
  });
});

describe("mirror", () => {
  it("writes the files first and the provenance manifest last, and lists long runs per file", async () => {
    mkdirSync(path.join(dir, "nested"));
    writeFileSync(path.join(dir, "a.md"), "first\n");
    writeFileSync(path.join(dir, "nested", "b.md"), "see 3f4a5b6c7d8e9f0a1b2c3d4e\n");
    const { deps, writes } = makeHarness();
    const result = await execute(parseCommand([...mirrorArgs(), "--commit", "0b4b9d3"]), deps);
    expect(writes.map(([key]) => key)).toEqual([
      "workspace/kb-mirror/team/a.md",
      "workspace/kb-mirror/team/nested/b.md",
      "workspace/kb-mirror/team/_mirror.json",
    ]);
    const manifest = JSON.parse(String(writes[2]?.[1]));
    expect(manifest).toMatchObject({ agent: "agent-a", machine: "laptop-1", at: AT, source: "owner/repo", commit: "0b4b9d3" });
    expect(manifest.files).toEqual([
      { key: "workspace/kb-mirror/team/a.md", bytes: 6, sha256: sha256("first\n") },
      { key: "workspace/kb-mirror/team/nested/b.md", bytes: 29, sha256: sha256("see 3f4a5b6c7d8e9f0a1b2c3d4e\n") },
    ]);
    expect(result).toMatchObject({
      type: "mirror",
      written: 3,
      bytes: 35,
      manifest: "workspace/kb-mirror/team/_mirror.json",
      review: [{ file: "nested/b.md", line: 1, preview: "3f4a…(24)" }],
      reviewTotal: 1,
    });
  });

  it("writes nothing at all when one file is refused", async () => {
    writeFileSync(path.join(dir, "clean.md"), "clean\n");
    writeFileSync(path.join(dir, "bad.md"), `ghp_${"a".repeat(36)}\n`);
    const { deps, writes } = makeHarness();
    await expect(execute(parseCommand(mirrorArgs()), deps)).rejects.toThrow('refused, nothing written: bad.md (secret rule "github-token" on line 1)');
    expect(writes).toEqual([]);
  });

  it("refuses an empty directory instead of publishing an empty manifest", async () => {
    const { deps, writes } = makeHarness();
    await expect(execute(parseCommand(mirrorArgs()), deps)).rejects.toThrow("nothing to mirror");
    expect(writes).toEqual([]);
  });
});

describe("put and get", () => {
  it("stores the file and a provenance record next to it", async () => {
    const { deps, writes } = makeHarness();
    const result = await execute(parseCommand(PUT), deps);
    expect(writes.map(([key]) => key)).toEqual(["shots/a.png", "shots/a.png.provenance.json"]);
    expect(JSON.parse(String(writes[1]?.[1]))).toEqual({
      agent: "agent-a",
      machine: "laptop-1",
      at: AT,
      source: "run 12",
      bytes: 11,
      sha256: sha256("local body\n"),
    });
    expect(result).toMatchObject({ type: "put", key: "shots/a.png", bytes: 11, provenance: "shots/a.png.provenance.json", reviewTotal: 0 });
  });

  it("refuses text with a secret but accepts a binary file", async () => {
    const refused = makeHarness({ localBody: `ghp_${"a".repeat(36)}\n` });
    await expect(execute(parseCommand(PUT), refused.deps)).rejects.toThrow('secret rule "github-token" on line 1');
    expect(refused.writes).toEqual([]);
    const binary = makeHarness({ localBody: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]) });
    await expect(execute(parseCommand(PUT), binary.deps)).resolves.toMatchObject({ type: "put", bytes: 5, reviewTotal: 0 });
  });

  it("copies an object out to a local file", async () => {
    const { deps, saved } = makeHarness();
    const out = path.join(dir, "out", "note.md");
    expect(await execute(parseCommand(["get", "--key", "workspace/kb-mirror/team/a.md", "--out", out]), deps)).toMatchObject({
      type: "get",
      key: "workspace/kb-mirror/team/a.md",
      bytes: 14,
    });
    expect(saved.get(out)).toEqual(encoder.encode("from the disk\n"));
  });
});
