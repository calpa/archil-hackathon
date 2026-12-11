/**
 * Contract tests for the fleet CLI's command surface: parsing and validation.
 * Pure logic; no Archil API is called.
 */
import { describe, expect, it } from "vitest";
import { CliError, isReservedKey, parseCommand } from "../src/cli.ts";

const CHECK_IN = ["check-in", "--agent", "agent-a", "--machine", "laptop-1", "--doing", "writing docs", "--source", "kb/notes.md"];

describe("parseCommand", () => {
  it("parses a claim, a release (with or without --force), and a lookup of the owner", () => {
    expect(parseCommand(["claim", "--agent", "agent-a", "--key", "artifacts/exp1/pipeline.db"])).toEqual({ type: "claim", agent: "agent-a", key: "artifacts/exp1/pipeline.db" });
    expect(parseCommand(["release", "--agent", "agent-a", "--key", "artifacts/exp1/pipeline.db"])).toEqual({ type: "release", agent: "agent-a", key: "artifacts/exp1/pipeline.db" });
    expect(parseCommand(["release", "--agent", "agent-a", "--key", "artifacts/exp1/pipeline.db", "--force"])).toEqual({
      type: "release",
      agent: "agent-a",
      key: "artifacts/exp1/pipeline.db",
      force: true,
    });
    expect(parseCommand(["owner", "--key", "artifacts/exp1/pipeline.db"])).toEqual({ type: "owner", key: "artifacts/exp1/pipeline.db" });
    // A claim records who and when only: the options that describe a write are not part of it.
    expect(() => parseCommand(["claim", "--agent", "agent-a", "--machine", "laptop-1", "--key", "a/b.db", "--source", "kb/exp1.md"])).toThrow(/does not take --machine/);
    expect(() => parseCommand(["put", "--agent", "agent-a", "--machine", "laptop-1", "--key", "a/b.db", "--file", "b.db", "--source", "kb", "--topic", "exp1"])).toThrow(
      /does not take --topic/,
    );
    expect(() => parseCommand(["claim", "--agent", "agent-a", "--key", "/leading/slash.db"])).toThrow(CliError);
    expect(() => parseCommand(["claim", "--agent", "agent-a"])).toThrow(CliError);
  });

  it("--force is refused by every command but release, instead of being dropped", () => {
    const every: Record<string, string[]> = {
      "check-in": CHECK_IN,
      handoff: ["handoff", "--agent", "agent-a", "--machine", "laptop-1", "--topic", "exp1-done", "--text", "finished", "--source", "abc1234"],
      status: ["status"],
      list: ["list"],
      ls: ["ls"],
      show: ["show", "--key", "workspace/kb-mirror/team/notes.md"],
      mirror: ["mirror", "--agent", "agent-a", "--machine", "laptop-1", "--root", "./notes", "--prefix", "workspace/kb-mirror/team", "--source", "owner/repo"],
      get: ["get", "--key", "workspace/kb-mirror/team/notes.md", "--out", "notes.md"],
      put: ["put", "--agent", "agent-a", "--machine", "laptop-1", "--key", "shots/run.png", "--file", "run.png", "--source", "run 12"],
      claim: ["claim", "--agent", "agent-a", "--key", "artifacts/exp1/pipeline.db"],
      owner: ["owner", "--key", "artifacts/exp1/pipeline.db"],
      "agents-list": ["agents", "list"],
      "agents-init": ["agents", "init", "--agent", "agent-a", "--machine", "laptop-1", "--file", "agents.json"],
      "agents-add": ["agents", "add", "--agent", "agent-a", "--machine", "laptop-1", "--add", "agent-c", "--source", "the task card"],
    };
    for (const [type, argv] of Object.entries(every)) {
      // Without the flag the command parses, so the refusal below is about --force and nothing else.
      expect(parseCommand(argv).type, type).toBe(type);
      expect(() => parseCommand([...argv, "--force"]), type).toThrow(CliError);
    }
    expect(parseCommand(["release", "--agent", "agent-a", "--key", "artifacts/exp1/pipeline.db", "--force"]).type).toBe("release");
  });

  it("parses every write command with its provenance", () => {
    expect(parseCommand(CHECK_IN)).toEqual({
      type: "check-in",
      agent: "agent-a",
      machine: "laptop-1",
      doing: "writing docs",
      source: "kb/notes.md",
    });
    expect(
      parseCommand(["handoff", "--agent", "agent-a", "--machine", "laptop-1", "--topic", "exp1-done", "--text", "finished", "--source", "abc1234"]),
    ).toEqual({ type: "handoff", agent: "agent-a", machine: "laptop-1", topic: "exp1-done", content: "finished", source: "abc1234" });
    expect(
      parseCommand([
        "mirror",
        "--agent",
        "agent-a",
        "--machine",
        "laptop-1",
        "--root",
        "./notes",
        "--prefix",
        "workspace/kb-mirror/team",
        "--source",
        "owner/repo",
        "--commit",
        "0b4b9d3739b7efb40ec4786b6704c279868c3bf5",
      ]),
    ).toEqual({
      type: "mirror",
      agent: "agent-a",
      machine: "laptop-1",
      root: "./notes",
      prefix: "workspace/kb-mirror/team",
      source: "owner/repo",
      commit: "0b4b9d3739b7efb40ec4786b6704c279868c3bf5",
    });
    expect(
      parseCommand(["put", "--agent", "agent-a", "--machine", "laptop-1", "--key", "shots/a.png", "--file", "a.png", "--source", "run 12"]),
    ).toEqual({ type: "put", agent: "agent-a", machine: "laptop-1", key: "shots/a.png", file: "a.png", source: "run 12" });
  });

  it("takes a handoff from a file or from text, never both and never neither", () => {
    const fromFile = parseCommand(["handoff", "--agent", "agent-a", "--machine", "laptop-1", "--topic", "exp1", "--file", "notes.md", "--source", "abc1234"]);
    expect(fromFile).toMatchObject({ type: "handoff", file: "notes.md" });
    expect(() => parseCommand(["handoff", "--agent", "agent-a", "--machine", "laptop-1", "--topic", "exp1", "--source", "abc1234"])).toThrow(
      "handoff takes exactly one of --text or --file",
    );
    expect(() =>
      parseCommand(["handoff", "--agent", "agent-a", "--machine", "laptop-1", "--topic", "exp1", "--text", "x", "--file", "notes.md", "--source", "abc1234"]),
    ).toThrow("handoff takes exactly one of --text or --file");
  });

  it("parses the read commands, and insists that --since names its time zone", () => {
    expect(parseCommand(["status"])).toEqual({ type: "status" });
    expect(parseCommand(["list"])).toEqual({ type: "list", since: undefined });
    expect(parseCommand(["list", "--since", "2026-12-10T22:00:00Z"])).toEqual({ type: "list", since: "2026-12-10T22:00:00Z" });
    expect(parseCommand(["list", "--since", "2026-12-11T06:31:00+08:00"])).toEqual({ type: "list", since: "2026-12-11T06:31:00+08:00" });
    expect(parseCommand(["ls"])).toEqual({ type: "ls", prefix: undefined, recursive: undefined });
    expect(parseCommand(["ls", "--prefix", "workspace", "--recursive"])).toEqual({ type: "ls", prefix: "workspace", recursive: true });
    expect(parseCommand(["show", "--key", "workspace/a.md"])).toEqual({ type: "show", key: "workspace/a.md" });
    expect(parseCommand(["get", "--key", "workspace/a.md", "--out", "a.md"])).toEqual({ type: "get", key: "workspace/a.md", out: "a.md" });
  });

  it("parses the three agents subcommands and nothing else under agents", () => {
    expect(parseCommand(["agents", "list"])).toEqual({ type: "agents-list" });
    expect(
      parseCommand(["agents", "init", "--agent", "agent-a", "--machine", "laptop-1", "--file", "agents.json"]),
    ).toEqual({ type: "agents-init", agent: "agent-a", machine: "laptop-1", file: "agents.json" });
    expect(parseCommand(["agents", "add", "--agent", "agent-a", "--machine", "laptop-1", "--add", "agent-b", "--source", "rules doc"])).toEqual({
      type: "agents-add",
      agent: "agent-a",
      machine: "laptop-1",
      add: "agent-b",
      source: "rules doc",
    });
    const bad: string[][] = [
      ["agents"],
      ["agents", "remove", "--agent", "agent-a", "--add", "agent-b", "--source", "rules doc"],
      ["agents", "list", "extra"],
    ];
    for (const argv of bad) expect(() => parseCommand(argv), argv.join(" ")).toThrow(CliError);
  });

  it("refuses argv that is not exactly one valid command", () => {
    const bad: string[][] = [
      [],
      ["status", "list"],
      ["teleport"],
      ["status", "--bogus", "1"],
      ["get", "--key", "../etc/passwd", "--out", "x"],
      ["get", "--key", "/absolute/path", "--out", "x"],
      ["mirror", "--agent", "agent-a", "--machine", "m", "--root", ".", "--prefix", "kb/mirror/", "--source", "abc"],
      ["mirror", "--agent", "agent-a", "--machine", "m", "--root", ".", "--prefix", "kb", "--source", "abc", "--commit", "not-a-sha"],
      ["handoff", "--agent", "Agent-A", "--machine", "m", "--topic", "exp1", "--text", "x", "--source", "abc"],
      ["handoff", "--agent", "agent-a", "--topic", "exp1", "--text", "x", "--source", "abc"],
      ["check-in", "--agent", "agent-a", "--machine", "m", "--doing", "x"],
      ["list", "--since", "2026-12-10T22:00:00"],
      ["list", "--since", "2026-12-11 06:31"],
    ];
    for (const argv of bad) expect(() => parseCommand(argv), argv.join(" ")).toThrow(CliError);
  });

  it("answers a bare or unknown command with one line that points at --help", () => {
    expect(() => parseCommand([])).toThrow('expected exactly one command; run "fleet --help" for the usage');
    expect(() => parseCommand(["agents"])).toThrow('agents takes one of: list, init, add; run "fleet --help" for the usage');
  });
});

describe("isReservedKey", () => {
  it("holds the prefixes the workspace writes through its own commands", () => {
    for (const key of ["agents", "memory", "agents/agent-b/status.json", "memory/handoffs/x.md", "memory/shared/agents.json", "memory/locks/exp1"]) {
      expect(isReservedKey(key), key).toBe(true);
    }
    for (const key of ["workspace/a.md", "shots/run.png", "agents2/x", "memory-note.md"]) expect(isReservedKey(key), key).toBe(false);
  });
});
