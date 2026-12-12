/**
 * Contract tests for the on-disk allow-list: what a person writes, what gets
 * stored, and how an absent file is told apart from a malformed one. No Archil API is called.
 */
import { describe, expect, it } from "vitest";
import {
  AGENTS_FILE_KEY,
  formatAgentsFile,
  parseAgentsFile,
  parseAgentsFileBody,
  readAgentsFile,
  type AgentsFile,
  type AgentsFileBody,
} from "../src/agents.ts";
import type { ObjectsLike } from "../src/objects.ts";

const BODY: AgentsFileBody = { version: 1, source: "rules doc", agents: ["agent-a", "agent-b"] };
const STORED: AgentsFile = { ...BODY, updatedAt: "2026-01-01T00:00:00.000Z", by: "agent-a", machine: "laptop-1" };

/** An in-memory object store that already holds the allow-list file, when `text` is given. */
function storeWith(text?: string): ObjectsLike {
  const encoder = new TextEncoder();
  const objects = new Map<string, Uint8Array>();
  if (text !== undefined) objects.set(AGENTS_FILE_KEY, encoder.encode(text));
  return {
    put: async (key, body) => {
      objects.set(key, typeof body === "string" ? encoder.encode(body) : body);
    },
    get: async (key) => objects.get(key) ?? new Uint8Array(),
    list: async (prefix) => [...objects.keys()].filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/")),
  };
}

describe("parseAgentsFileBody", () => {
  it("accepts the list a person writes, and ignores keys it does not know", () => {
    expect(parseAgentsFileBody(JSON.stringify(BODY))).toEqual(BODY);
    expect(parseAgentsFileBody(formatAgentsFile(STORED))).toEqual(BODY);
  });
});

describe("parseAgentsFile", () => {
  it("accepts a stored file and returns it shaped", () => {
    expect(parseAgentsFile(formatAgentsFile(STORED))).toEqual(STORED);
  });

  it("returns null for a bare list and for anything else that is not the stored shape", () => {
    const bad = [
      "not json",
      "[]",
      JSON.stringify(BODY),
      JSON.stringify({ ...STORED, version: 2 }),
      JSON.stringify({ ...STORED, agents: [] }),
      JSON.stringify({ ...STORED, agents: ["agent-a", "agent-a"] }),
      JSON.stringify({ ...STORED, agents: ["Agent-A"] }),
      JSON.stringify({ ...STORED, source: "" }),
      JSON.stringify({ ...STORED, updatedAt: "yesterday" }),
      JSON.stringify({ ...STORED, machine: "has space" }),
      JSON.stringify({ version: 1, source: "rules doc", agents: ["agent-a"], updatedAt: STORED.updatedAt, machine: "laptop-1" }),
    ];
    for (const text of bad) expect(parseAgentsFile(text), text).toBeNull();
  });
});

describe("readAgentsFile", () => {
  it("tells an absent file, a malformed one, and a valid one apart", async () => {
    expect(await readAgentsFile(storeWith())).toEqual({ state: "absent" });
    expect(await readAgentsFile(storeWith("{oops"))).toEqual({
      state: "malformed",
      reason: "the allow-list at memory/shared/agents.json exists but is not a valid file",
    });
    expect(await readAgentsFile(storeWith(formatAgentsFile(STORED)))).toEqual({ state: "ok", file: STORED });
  });

  it("does not mistake a neighbouring file for the allow-list", async () => {
    const store = storeWith();
    await store.put(`${AGENTS_FILE_KEY}.bak`, "x");
    await store.put("memory/shared/nested/agents.json", "x");
    expect(await readAgentsFile(store)).toEqual({ state: "absent" });
  });
});
