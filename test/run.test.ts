/**
 * Contract tests for the command executor: the three gates every write passes
 * (allow-list, secret scan, provenance) and the shape of each result.
 * A fake fleet and fake object store record every call; no Archil API is called.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliError, parseCommand } from "../src/cli.ts";
import { execute, type RunDeps } from "../src/run.ts";

const encoder = new TextEncoder();
const AT = "2026-01-01T00:00:00.000Z";

function makeDeps(allowedAgents: string[] = ["agent-a"], localBody: string | Uint8Array = "local body\n") {
  const writes: Array<[string, string | Uint8Array]> = [];
  const calls: string[] = [];
  const saved = new Map<string, Uint8Array>();
  const deps: RunDeps = {
    fleet: {
      checkIn: async (agent, machine, doing) => {
        calls.push(`check-in ${agent} ${machine} ${doing}`);
      },
      writeHandoff: async (agent, topic, content) => {
        calls.push(`handoff ${agent} ${topic}: ${content}`);
        return `memory/handoffs/2026-01-01T00-00-00-000Z_${agent}_${topic}.abc123.md`;
      },
      listHandoffs: async (since) => {
        calls.push(`list ${since}`);
        return [{ key: "memory/handoffs/k.md", agent: "agent-b", topic: "exp1", writtenAt: AT }];
      },
      fleetStatus: async () => [{ agent: "agent-b", machine: "m2", doing: "idle", at: AT }],
    },
    objects: {
      put: async (key, body) => {
        writes.push([key, body]);
      },
      get: async (key) => {
        calls.push(`get ${key}`);
        return encoder.encode("from the disk\n");
      },
    },
    allowedAgents,
    readFile: () => (typeof localBody === "string" ? encoder.encode(localBody) : localBody),
    writeFile: (file, body) => {
      saved.set(file, body);
    },
    now: () => new Date(AT),
  };
  return { deps, writes, calls, saved };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "tsugite-run-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const CHECK_IN = ["check-in", "--agent", "agent-a", "--machine", "laptop-1", "--doing", "writing docs", "--source", "kb/notes.md"];

describe("check-in", () => {
  it("records where the agent is and what it is doing, with the source", async () => {
    const { deps, calls } = makeDeps();
    const result = await execute(parseCommand(CHECK_IN), deps);
    expect(calls).toEqual(["check-in agent-a laptop-1 writing docs (source: kb/notes.md)"]);
    expect(result).toMatchObject({ type: "check-in", object: "agents/agent-a/status.json", at: AT });
  });

  it("stops before any write when the agent is not on the allow-list", async () => {
    const { deps, calls } = makeDeps(["someone-else"]);
    await expect(execute(parseCommand(CHECK_IN), deps)).rejects.toThrow(CliError);
    expect(calls).toEqual([]);
  });

  it("refuses a status line that would not fit the contract", async () => {
    const { deps } = makeDeps();
    const doing = "x".repeat(180);
    const command = parseCommand(["check-in", "--agent", "agent-a", "--machine", "m", "--doing", doing, "--source", "kb/notes.md"]);
    await expect(execute(command, deps)).rejects.toThrow("shorten --doing");
  });
});

describe("handoff", () => {
  it("appends the source to the note and returns the object key", async () => {
    const { deps, calls } = makeDeps();
    const result = await execute(
      parseCommand(["handoff", "--agent", "agent-a", "--machine", "laptop-1", "--topic", "exp1-done", "--text", "finished  \n", "--source", "abc1234"]),
      deps,
    );
    expect(calls).toEqual(["handoff agent-a exp1-done: finished\n\n---\nsource: abc1234\nmachine: laptop-1\n"]);
    expect(result).toMatchObject({ type: "handoff", key: "memory/handoffs/2026-01-01T00-00-00-000Z_agent-a_exp1-done.abc123.md" });
  });

  it("refuses a note that carries a secret, and writes nothing", async () => {
    const { deps, calls } = makeDeps();
    await expect(
      execute(
        parseCommand(["handoff", "--agent", "agent-a", "--machine", "laptop-1", "--topic", "oops", "--text", `use ghp_${"a".repeat(36)}`, "--source", "abc1234"]),
        deps,
      ),
    ).rejects.toThrow('secret rule "github-token" on line 1');
    expect(calls).toEqual([]);
  });

  it("reads the note from a file when --file is given", async () => {
    const { deps, calls } = makeDeps(["agent-a"], "from a file\n");
    await execute(
      parseCommand(["handoff", "--agent", "agent-a", "--machine", "laptop-1", "--topic", "exp1", "--file", "notes.md", "--source", "abc1234"]),
      deps,
    );
    expect(calls).toEqual(["handoff agent-a exp1: from a file\n\n---\nsource: abc1234\nmachine: laptop-1\n"]);
  });
});

describe("list and status", () => {
  it("passes the filter through and summarises what came back", async () => {
    const { deps, calls } = makeDeps();
    expect(await execute(parseCommand(["list", "--since", AT]), deps)).toMatchObject({
      type: "list",
      count: 1,
      notes: [{ topic: "exp1", agent: "agent-b" }],
    });
    expect(await execute(parseCommand(["status"]), deps)).toMatchObject({ type: "status", agents: [{ agent: "agent-b", machine: "m2" }] });
    expect(calls).toEqual([`list ${AT}`]);
  });
});

describe("mirror", () => {
  it("writes the files first and the provenance manifest last", async () => {
    mkdirSync(path.join(dir, "nested"));
    writeFileSync(path.join(dir, "a.md"), "first\n");
    writeFileSync(path.join(dir, "nested", "b.md"), "second\n");
    const { deps, writes } = makeDeps();
    const result = await execute(
      parseCommand([
        "mirror",
        "--agent",
        "agent-a",
        "--machine",
        "laptop-1",
        "--root",
        dir,
        "--prefix",
        "kb/github-mirror/team",
        "--source",
        "owner/repo",
        "--commit",
        "0b4b9d3",
      ]),
      deps,
    );
    expect(writes.map(([key]) => key)).toEqual([
      "kb/github-mirror/team/a.md",
      "kb/github-mirror/team/nested/b.md",
      "kb/github-mirror/team/_mirror.json",
    ]);
    const manifest = JSON.parse(String(writes[2]?.[1]));
    expect(manifest).toMatchObject({ agent: "agent-a", machine: "laptop-1", at: AT, source: "owner/repo", commit: "0b4b9d3" });
    expect(manifest.files).toEqual([
      { key: "kb/github-mirror/team/a.md", bytes: 6, sha256: createHash("sha256").update("first\n").digest("hex") },
      { key: "kb/github-mirror/team/nested/b.md", bytes: 7, sha256: createHash("sha256").update("second\n").digest("hex") },
    ]);
    expect(result).toMatchObject({ type: "mirror", written: 3, bytes: 13, manifest: "kb/github-mirror/team/_mirror.json" });
  });

  it("writes nothing at all when one file is refused", async () => {
    writeFileSync(path.join(dir, "clean.md"), "clean\n");
    writeFileSync(path.join(dir, "bad.md"), `ghp_${"a".repeat(36)}\n`);
    const { deps, writes } = makeDeps();
    await expect(
      execute(
        parseCommand(["mirror", "--agent", "agent-a", "--machine", "m", "--root", dir, "--prefix", "p", "--source", "owner/repo"]),
        deps,
      ),
    ).rejects.toThrow("refused, nothing written: bad.md (secret rule \"github-token\" on line 1)");
    expect(writes).toEqual([]);
  });

  it("refuses an empty directory instead of publishing an empty manifest", async () => {
    const { deps, writes } = makeDeps();
    await expect(
      execute(parseCommand(["mirror", "--agent", "agent-a", "--machine", "m", "--root", dir, "--prefix", "p", "--source", "owner/repo"]), deps),
    ).rejects.toThrow("nothing to mirror");
    expect(writes).toEqual([]);
  });
});

describe("put and get", () => {
  const PUT = ["put", "--agent", "agent-a", "--machine", "laptop-1", "--key", "shots/a.png", "--file", "a.png", "--source", "run 12"];

  it("stores the file and a provenance record next to it", async () => {
    const { deps, writes } = makeDeps();
    const result = await execute(parseCommand(PUT), deps);
    expect(writes.map(([key]) => key)).toEqual(["shots/a.png", "shots/a.png.provenance.json"]);
    expect(writes[0]?.[1]).toEqual(encoder.encode("local body\n"));
    expect(JSON.parse(String(writes[1]?.[1]))).toEqual({
      agent: "agent-a",
      machine: "laptop-1",
      at: AT,
      source: "run 12",
      bytes: 11,
      sha256: createHash("sha256").update("local body\n").digest("hex"),
    });
    expect(result).toMatchObject({ type: "put", key: "shots/a.png", bytes: 11, provenance: "shots/a.png.provenance.json" });
  });

  it("refuses text with a secret but accepts a binary file", async () => {
    const { deps, writes } = makeDeps(["agent-a"], `ghp_${"a".repeat(36)}\n`);
    await expect(execute(parseCommand(PUT), deps)).rejects.toThrow('secret rule "github-token" on line 1');
    expect(writes).toEqual([]);
    const binary = makeDeps(["agent-a"], new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]));
    await expect(execute(parseCommand(PUT), binary.deps)).resolves.toMatchObject({ type: "put", bytes: 5 });
  });

  it("copies an object out to a local file", async () => {
    const { deps, saved, calls } = makeDeps();
    const out = path.join(dir, "out", "note.md");
    const result = await execute(parseCommand(["get", "--key", "kb/a.md", "--out", out]), deps);
    expect(calls).toEqual(["get kb/a.md"]);
    expect(saved.get(out)).toEqual(encoder.encode("from the disk\n"));
    expect(result).toMatchObject({ type: "get", key: "kb/a.md", bytes: 14 });
  });
});
