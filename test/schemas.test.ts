/**
 * Contract tests for schemas.ts — zod boundary behavior is the quality core of this project.
 * All tests are pure logic and never call the Archil API (zero cost, CI-friendly).
 */
import { describe, expect, it } from "vitest";
import {
  agentIdSchema,
  agentStatusSchema,
  artifactClaimSchema,
  artifactPathSchema,
  execCommandSchema,
  fleetConfigSchema,
  handoffNoteSchema,
  isoFromHandoffStamp,
  parseHandoffKey,
  topicSchema,
  workspaceSubdirSchema,
} from "../src/schemas.ts";

describe("agentIdSchema", () => {
  it("accepts valid agent ids", () => {
    for (const ok of ["agent-a", "worker-2", "agent-b"]) expect(agentIdSchema.parse(ok)).toBe(ok);
  });
  it("rejects uppercase, path characters, and too-short ids", () => {
    for (const bad of ["Agent", "../evil", "x", "has space", "ägent"])
      expect(agentIdSchema.safeParse(bad).success).toBe(false);
  });
});

describe("topicSchema", () => {
  it("accepts kebab-case", () => {
    expect(topicSchema.parse("exp1-pipeline")).toBe("exp1-pipeline");
  });
  it("rejects path traversal and slashes", () => {
    for (const bad of ["../etc", "a/b", "UPPER", "x"])
      expect(topicSchema.safeParse(bad).success).toBe(false);
  });
});

describe("fleetConfigSchema", () => {
  const base = { apiKey: "k", region: "aws-us-east-1", diskId: "dsk-0000000000000000" };
  it("accepts a correct configuration", () => {
    expect(fleetConfigSchema.parse(base).diskId).toBe(base.diskId);
  });
  it("rejects malformed diskIds", () => {
    for (const bad of ["dsk-", "resources", "dsk-XYZ0000000000000", "dsk-000000000000000"])
      expect(fleetConfigSchema.safeParse({ ...base, diskId: bad }).success).toBe(false);
  });
  it("rejects an empty apiKey", () => {
    expect(fleetConfigSchema.safeParse({ ...base, apiKey: "" }).success).toBe(false);
  });
});

describe("agentStatusSchema", () => {
  it("accepts a valid heartbeat", () => {
    const s = { agent: "agent-a", machine: "machine-a", doing: "testing", at: new Date().toISOString() };
    expect(agentStatusSchema.parse(s).agent).toBe("agent-a");
  });
  it("rejects non-ISO timestamps and over-long doing strings", () => {
    const s = { agent: "agent-a", machine: "machine-a", doing: "x".repeat(201), at: "not-a-date" };
    expect(agentStatusSchema.safeParse(s).success).toBe(false);
  });
});

describe("handoffNoteSchema", () => {
  it("accepts a complete note shape", () => {
    const n = { agent: "agent-b", topic: "exp1-done", content: "# ok", writtenAt: "2026-12-09T09:06:22.000Z", key: "memory/handoffs/x.md" };
    expect(handoffNoteSchema.parse(n).topic).toBe("exp1-done");
  });
  it("rejects filename-style timestamps", () => {
    const n = { agent: "agent-b", topic: "exp1-done", content: "# ok", writtenAt: "2026-12-09T09-06-22-000Z", key: "memory/handoffs/x.md" };
    expect(handoffNoteSchema.safeParse(n).success).toBe(false);
  });
});

describe("handoff key parsing", () => {
  it("restores a filename-safe timestamp to ISO form", () => {
    expect(isoFromHandoffStamp("2026-12-09T09-06-22-123Z")).toBe("2026-12-09T09:06:22.123Z");
  });
  it("parses keys written by FleetWorkspace", () => {
    expect(parseHandoffKey("memory/handoffs/2026-12-09T09-06-22-123Z_agent-a_exp1-pipeline.md")).toEqual({
      agent: "agent-a",
      topic: "exp1-pipeline",
      writtenAt: "2026-12-09T09:06:22.123Z",
      key: "memory/handoffs/2026-12-09T09-06-22-123Z_agent-a_exp1-pipeline.md",
    });
  });
  it("skips clutter and invalid identities", () => {
    for (const bad of [
      "memory/handoffs/random.md",
      "memory/handoffs/2026-12-09T09-06-22-123Z_Agent_exp1.md",
      "memory/handoffs/2026-12-09T09-06-22-123Z_agent-a_exp1_pipeline.md",
    ]) expect(parseHandoffKey(bad)).toBeNull();
  });
});

describe("workspaceSubdirSchema", () => {
  it("accepts an empty string and clean relative paths", () => {
    for (const ok of ["", "exp1", "exp1/nested-output"]) expect(workspaceSubdirSchema.parse(ok)).toBe(ok);
  });
  it("rejects path traversal and shell metacharacters", () => {
    for (const bad of ["../etc", "exp1/../etc", "exp1;rm", "exp1$(id)", "/tmp", "exp1/", "exp 1"])
      expect(workspaceSubdirSchema.safeParse(bad).success).toBe(false);
  });
});

describe("execCommandSchema", () => {
  it("rejects empty commands and commands over 100 KiB", () => {
    expect(execCommandSchema.safeParse("").success).toBe(false);
    expect(execCommandSchema.safeParse("x".repeat(100 * 1024 + 1)).success).toBe(false);
  });
});

describe("artifactPathSchema", () => {
  it("accepts clean workspace-relative file paths", () => {
    for (const ok of ["exp1/pipeline.db", "render.exr", "a/b/c-d_e.f"])
      expect(artifactPathSchema.parse(ok)).toBe(ok);
  });
  it("rejects empty, directory-like, traversal, and unsafe paths", () => {
    for (const bad of ["", "exp1/", "/abs", "../etc", "exp1/../etc", "a b.txt", "exp1;rm", "exp1$(id)"])
      expect(artifactPathSchema.safeParse(bad).success).toBe(false);
  });
});

describe("artifactClaimSchema", () => {
  it("accepts a complete claim", () => {
    const c = { path: "exp1/pipeline.db", agent: "agent-a", acquiredAt: "2026-12-10T09:00:00.000Z" };
    expect(artifactClaimSchema.parse(c).agent).toBe("agent-a");
  });
  it("records where a claim came from, and still reads a claim written before that was recorded", () => {
    const old = { path: "exp1/pipeline.db", agent: "agent-a", acquiredAt: "2026-12-10T09:00:00.000Z" };
    expect(artifactClaimSchema.parse(old)).toEqual(old);
    expect(artifactClaimSchema.parse({ ...old, machine: "laptop-1", source: "kb/exp1.md" })).toMatchObject({ machine: "laptop-1", source: "kb/exp1.md" });
    expect(artifactClaimSchema.safeParse({ ...old, machine: "has spaces" }).success).toBe(false);
  });
  it("rejects missing fields and bad timestamps", () => {
    expect(artifactClaimSchema.safeParse({ path: "exp1/pipeline.db", agent: "agent-a" }).success).toBe(false);
    expect(
      artifactClaimSchema.safeParse({ path: "exp1/pipeline.db", agent: "agent-a", acquiredAt: "soon" }).success,
    ).toBe(false);
  });
});
