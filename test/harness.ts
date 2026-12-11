/**
 * Test harness shared by the executor tests: a fake fleet and an in-memory
 * object store that records every call. No Archil API is involved.
 */
import { AGENTS_FILE_KEY, formatAgentsFile } from "../src/agents.ts";
import type { ObjectsLike } from "../src/objects.ts";
import type { RunDeps } from "../src/run.ts";

const encoder = new TextEncoder();

export interface Harness {
  deps: RunDeps;
  writes: Array<[string, string | Uint8Array]>;
  calls: string[];
  saved: Map<string, Uint8Array>;
}

export interface HarnessOptions {
  /** The agents the allow-list names; `null` leaves the allow-list absent. Defaults to `["agent-a", "agent-b"]`. */
  agents?: string[] | null;
  /** Raw text stored as the allow-list file instead of a generated one, for the malformed cases. */
  raw?: string;
  /** What `readFile` returns, as text or as bytes. */
  localBody?: string | Uint8Array;
}

export const HARNESS_AT = "2026-01-01T00:00:00.000Z";

export function makeHarness(options: HarnessOptions = {}): Harness {
  const agents = options.agents === undefined ? ["agent-a", "agent-b"] : options.agents;
  const objects = new Map<string, Uint8Array>();
  if (options.raw !== undefined) objects.set(AGENTS_FILE_KEY, encoder.encode(options.raw));
  else if (agents !== null) {
    objects.set(
      AGENTS_FILE_KEY,
      encoder.encode(formatAgentsFile({ version: 1, updatedAt: HARNESS_AT, source: "rules doc", by: "agent-a", machine: "laptop-1", agents })),
    );
  }
  const writes: Array<[string, string | Uint8Array]> = [];
  const calls: string[] = [];
  const saved = new Map<string, Uint8Array>();
  const store: ObjectsLike = {
    put: async (key, body) => {
      writes.push([key, body]);
      objects.set(key, typeof body === "string" ? encoder.encode(body) : body);
    },
    get: async (key) => objects.get(key) ?? encoder.encode("from the disk\n"),
    list: async (prefix) => [...objects.keys()].filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes("/")),
  };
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
        return [{ key: "memory/handoffs/k.md", agent: "agent-b", topic: "exp1", writtenAt: HARNESS_AT }];
      },
      fleetStatus: async () => [{ agent: "agent-b", machine: "m2", doing: "idle", at: HARNESS_AT }],
    },
    objects: store,
    readFile: () => {
      const body = options.localBody ?? "local body\n";
      return typeof body === "string" ? encoder.encode(body) : body;
    },
    writeFile: (file, body) => {
      saved.set(file, body);
    },
    now: () => new Date(HARNESS_AT),
  };
  return { deps, writes, calls, saved };
}
