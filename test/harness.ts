/**
 * Test harness shared by the executor tests: a fake fleet and an in-memory
 * object store that record every call. No Archil API is involved.
 */
import { AGENTS_FILE_KEY, formatAgentsFile } from "../src/agents.ts";
import { parseCommand } from "../src/cli.ts";
import type { ObjectsLike } from "../src/objects.ts";
import { execute, type RunDeps } from "../src/run.ts";

const encoder = new TextEncoder();

/** One claim as the workspace API returns it. */
export interface HarnessClaim {
  path: string;
  agent: string;
  acquiredAt: string;
  machine?: string;
  source?: string;
}

export interface Harness {
  deps: RunDeps;
  writes: Array<[string, string | Uint8Array]>;
  calls: string[];
  saved: Map<string, Uint8Array>;
  /** Claims on record: a test can seed one to play another agent that holds a lock. */
  claims: Map<string, HarnessClaim>;
}

export interface HarnessOptions {
  /** The agents the allow-list names; `null` leaves the allow-list absent. Defaults to `["agent-a", "agent-b"]`. */
  agents?: string[] | null;
  /** Raw text stored as the allow-list file instead of a generated one, for the malformed cases. */
  raw?: string;
  /** What `readFile` returns, as text or as bytes. */
  localBody?: string | Uint8Array;
  /** Objects already on the disk before the command runs. */
  stored?: Record<string, string>;
  /** Artifact paths that hold a lock with no readable claim document. */
  lockOnly?: string[];
  /** What `fleet status` reports; defaults to one idle agent-b checked in at `HARNESS_AT`. */
  statuses?: Array<{ agent: string; machine: string; doing: string; at: string }>;
  /** Runs whenever `fleet status` is read, to change the disk underneath a command mid-flight. */
  onStatus?: () => void;
}

export const HARNESS_AT = "2026-01-01T00:00:00.000Z";

/** One handoff as the workspace API returns it, closed the way this CLI closes its notes. */
export const HARNESS_NOTE = {
  key: "memory/handoffs/2026-01-01T00-00-00-000Z_agent-b_exp1.abc123.md",
  agent: "agent-b",
  topic: "exp1",
  writtenAt: HARNESS_AT,
  content: "# exp1\n\nthe text of the note\n\n---\nsource: kb/exp1.md\nmachine: m2\n",
};

export function makeHarness(options: HarnessOptions = {}): Harness {
  const agents = options.agents === undefined ? ["agent-a", "agent-b"] : options.agents;
  const objects = new Map<string, Uint8Array>();
  const storeText = (key: string, body: string | Uint8Array): void => {
    objects.set(key, typeof body === "string" ? encoder.encode(body) : body);
  };
  if (options.raw !== undefined) storeText(AGENTS_FILE_KEY, options.raw);
  else if (agents !== null) {
    storeText(
      AGENTS_FILE_KEY,
      formatAgentsFile({ version: 1, updatedAt: HARNESS_AT, source: "rules doc", by: "agent-a", machine: "laptop-1", agents }),
    );
  }
  for (const [key, body] of Object.entries(options.stored ?? {})) storeText(key, body);
  const writes: Array<[string, string | Uint8Array]> = [];
  const calls: string[] = [];
  const claims = new Map<string, HarnessClaim>();
  const lockOnly = new Set(options.lockOnly ?? []);
  const saved = new Map<string, Uint8Array>();
  const store: ObjectsLike = {
    put: async (key, body) => {
      writes.push([key, body]);
      storeText(key, body);
    },
    get: async (key) => {
      calls.push(`get ${key}`);
      return objects.get(key) ?? encoder.encode("from the disk\n");
    },
    list: async (prefix, recursive = false) => {
      calls.push(`list ${prefix}${recursive ? " recursive" : ""}`);
      const under = [...objects.keys()].filter((key) => key.startsWith(prefix));
      if (recursive) return under;
      const names = new Set<string>();
      for (const key of under) {
        const rest = key.slice(prefix.length);
        const cut = rest.indexOf("/");
        names.add(cut === -1 ? key : `${prefix}${rest.slice(0, cut + 1)}`);
      }
      return [...names];
    },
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
        return [HARNESS_NOTE];
      },
      fleetStatus: async () => {
        options.onStatus?.();
        return options.statuses ?? [{ agent: "agent-b", machine: "m2", doing: "idle", at: HARNESS_AT }];
      },
      // The real lock is a directory rename inside one exec; here it is a map with the same three outcomes.
      claimArtifact: async (path, agent, provenance = {}) => {
        calls.push(`claim ${path} ${agent}`);
        const owner = claims.get(path) ?? null;
        if (owner !== null || lockOnly.has(path)) return { acquired: false, owner };
        const claim: HarnessClaim = { path, agent, acquiredAt: HARNESS_AT, ...provenance };
        claims.set(path, claim);
        return { acquired: true, claim };
      },
      artifactOwner: async (path) => {
        calls.push(`owner ${path}`);
        return claims.get(path) ?? null;
      },
      releaseArtifact: async (path, agent, options = {}) => {
        const forced = options.force === true;
        calls.push(`release ${path} ${agent}${forced ? " force" : ""}`);
        const expected = options.expected;
        const now = claims.get(path);
        if (forced && expected !== undefined && (now?.agent !== expected.agent || now?.acquiredAt !== expected.acquiredAt)) {
          throw new Error(`lock for ${path} changed hands before the forced release; nothing was removed, read the claim again`);
        }
        const owner = now;
        if (owner === undefined) {
          // A lock with no readable claim stays unless force is used, as the real lock directory does.
          if (forced) lockOnly.delete(path);
          return forced;
        }
        if (owner.agent !== agent && !forced) throw new Error(`${agent} does not hold the claim on ${path}: ${owner.agent} does`);
        claims.delete(path);
        return true;
      },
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
  return { deps, writes, calls, saved, claims };
}

/** Run one command and return its JSON line; marked text is a programming error here. */
export async function runJson(argv: readonly string[], harness: Harness): Promise<Record<string, unknown>> {
  const result = await execute(parseCommand(argv), harness.deps);
  if (result.output !== "json") throw new Error("expected one JSON line and got marked text");
  return result.value;
}

/** Run one command and return the marked text it prints. */
export async function runData(argv: readonly string[], harness: Harness): Promise<string> {
  const result = await execute(parseCommand(argv), harness.deps);
  if (result.output !== "data") throw new Error("expected marked text and got one JSON line");
  return result.text;
}

/** Run a command that must be refused and return the line it failed with. */
export async function runRefusal(argv: readonly string[], harness: Harness): Promise<string> {
  try {
    await execute(parseCommand(argv), harness.deps);
  } catch (error) {
    if (error instanceof Error) return error.message;
    throw error;
  }
  throw new Error("expected the command to be refused");
}

/** The text of what a command wrote to one key. */
export function writtenText(harness: Harness, key: string): string {
  const body = harness.writes.find(([written]) => written === key)?.[1];
  if (body === undefined) throw new Error(`nothing was written to ${key}`);
  return typeof body === "string" ? body : new TextDecoder().decode(body);
}
