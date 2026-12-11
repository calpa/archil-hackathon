/**
 * Contract tests for the fleet CLI's command surface: parsing and validation.
 * Pure logic; no Archil API is called.
 */
import { describe, expect, it } from "vitest";
import { CliError, parseCommand, USAGE } from "../src/cli.ts";

const CHECK_IN = ["check-in", "--agent", "agent-a", "--machine", "laptop-1", "--doing", "writing docs", "--source", "kb/notes.md"];

describe("parseCommand", () => {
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

  it("parses the read commands, with and without a filter", () => {
    expect(parseCommand(["status"])).toEqual({ type: "status" });
    expect(parseCommand(["list"])).toEqual({ type: "list", since: undefined });
    expect(parseCommand(["list", "--since", "2026-12-10T22:00:00"])).toEqual({ type: "list", since: "2026-12-10T22:00:00" });
    expect(parseCommand(["get", "--key", "kb/a.md", "--out", "a.md"])).toEqual({ type: "get", key: "kb/a.md", out: "a.md" });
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
    ];
    for (const argv of bad) expect(() => parseCommand(argv), argv.join(" ")).toThrow(CliError);
  });

  it("prints the whole surface for a bare or unknown command", () => {
    expect(() => parseCommand([])).toThrow(USAGE);
    expect(() => parseCommand(["agents"])).toThrow(USAGE);
  });
});
