/**
 * The write allow-list, kept on the disk itself (`memory/shared/agents.json`)
 * so every machine reads the same list, and adding an agent is one recorded
 * write instead of a setting to repeat on each machine.
 *
 * A person writes the body (version, source, agents). The CLI stamps who wrote
 * each stored version, from which machine, and when.
 */
import { z } from "zod";
import { machineSchema } from "./labels.ts";
import type { ObjectsLike } from "./objects.ts";
import { agentIdSchema } from "./schemas.ts";

export const AGENTS_FILE_PREFIX = "memory/shared/";
export const AGENTS_FILE_KEY = `${AGENTS_FILE_PREFIX}agents.json`;

/** What a person writes: the list and where the decision to list these agents is recorded. */
export const agentsFileBodySchema = z.object({
  version: z.literal(1),
  source: z.string().min(3).max(200),
  agents: z.array(agentIdSchema).min(1).max(50),
});
export type AgentsFileBody = z.infer<typeof agentsFileBodySchema>;

/** What is stored: the body plus the provenance of the write that put it there. */
export const agentsFileSchema = agentsFileBodySchema
  .extend({
    updatedAt: z.iso.datetime(),
    by: agentIdSchema,
    machine: machineSchema,
  })
  .refine((value) => new Set(value.agents).size === value.agents.length, { path: ["agents"], message: "agents must not repeat" });
export type AgentsFile = z.infer<typeof agentsFileSchema>;

export type AgentsFileState =
  | { state: "absent" }
  | { state: "malformed"; reason: string }
  | { state: "ok"; file: AgentsFile };

function parseWith<T>(schema: z.ZodType<T>, text: string): T | null {
  try {
    const result = schema.safeParse(JSON.parse(text));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** The body of a proposed allow-list; anything that is not that shape returns null. */
export function parseAgentsFileBody(text: string): AgentsFileBody | null {
  return parseWith(agentsFileBodySchema, text);
}

/** The stored allow-list; anything that is not that shape returns null, and the caller then refuses every write. */
export function parseAgentsFile(text: string): AgentsFile | null {
  return parseWith(agentsFileSchema, text);
}

/** Read the allow-list through a listing first, so an absent file and an unreadable one are told apart. */
export async function readAgentsFile(objects: ObjectsLike): Promise<AgentsFileState> {
  if (!(await objects.list(AGENTS_FILE_PREFIX)).includes(AGENTS_FILE_KEY)) return { state: "absent" };
  const file = parseAgentsFile(new TextDecoder().decode(await objects.get(AGENTS_FILE_KEY)));
  return file === null
    ? { state: "malformed", reason: `the allow-list at ${AGENTS_FILE_KEY} exists but is not a valid file` }
    : { state: "ok", file };
}

export function formatAgentsFile(file: AgentsFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}
