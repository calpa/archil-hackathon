/**
 * Command line surface of the fleet CLI: pure parsing and validation, no I/O.
 * Every command shape is a zod contract, so an invalid command fails before any
 * connection is opened.
 */
import { parseArgs } from "node:util";
import { z } from "zod";
import { agentIdSchema, topicSchema } from "./schemas.ts";

/** An error meant for the person at the terminal: printed as one line, exit code 1. */
export class CliError extends Error {}

/** Machine label recorded with every write, so a reader knows where it came from. */
export const machineSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "machine must be a short label: letters, digits, dot, underscore, hyphen");

/**
 * Provenance: where a reader can trace a write back to. A repo path or commit,
 * or an object key on the disk. Required for every write.
 */
export const sourceSchema = z.string().min(3).max(200);

/** Object key or key prefix on the disk: a clean relative path, no leading or trailing slash. */
export const keySchema = z
  .string()
  .min(1)
  .max(240)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.endsWith("/") &&
      value.split("/").every((segment) => segment !== "." && segment !== ".." && /^[A-Za-z0-9._-]+$/.test(segment)),
    "object key must be a clean relative path: letters, digits, dot, underscore, hyphen, separated by slashes",
  );

const doingSchema = z.string().min(1).max(200);
const contentSchema = z.string().min(1).max(64 * 1024);
const commitSchema = z.string().regex(/^[0-9a-f]{7,40}$/, "commit must be a hex sha");

export const commandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("check-in"), agent: agentIdSchema, machine: machineSchema, doing: doingSchema, source: sourceSchema }),
  z.object({ type: z.literal("status") }),
  z
    .object({
      type: z.literal("handoff"),
      agent: agentIdSchema,
      topic: topicSchema,
      machine: machineSchema,
      content: contentSchema.optional(),
      file: z.string().min(1).optional(),
      source: sourceSchema,
    })
    .refine((value) => (value.content === undefined) !== (value.file === undefined), "handoff takes exactly one of --text or --file"),
  z.object({ type: z.literal("list"), since: z.string().min(1).max(40).optional() }),
  z.object({
    type: z.literal("mirror"),
    agent: agentIdSchema,
    machine: machineSchema,
    root: z.string().min(1),
    prefix: keySchema,
    commit: commitSchema.optional(),
    source: sourceSchema,
  }),
  z.object({ type: z.literal("get"), key: keySchema, out: z.string().min(1) }),
  z.object({
    type: z.literal("put"),
    agent: agentIdSchema,
    machine: machineSchema,
    key: keySchema,
    file: z.string().min(1),
    source: sourceSchema,
  }),
]);
export type Command = z.infer<typeof commandSchema>;

const OPTIONS = {
  agent: { type: "string" },
  machine: { type: "string" },
  doing: { type: "string" },
  topic: { type: "string" },
  text: { type: "string" },
  source: { type: "string" },
  since: { type: "string" },
  root: { type: "string" },
  prefix: { type: "string" },
  commit: { type: "string" },
  key: { type: "string" },
  out: { type: "string" },
  file: { type: "string" },
} as const;

export const USAGE = `fleet <command> [options]

  check-in  --agent <id> --machine <name> --doing <text> --source <where>
  status
  handoff   --agent <id> --machine <name> --topic <kebab-case> (--file <path> | --text <text>) --source <where>
  list      [--since <iso>]
  mirror    --agent <id> --machine <name> --root <dir> --prefix <key prefix> --source <where> [--commit <sha>]
  get       --key <object key> --out <file>
  put       --agent <id> --machine <name> --key <object key> --file <path> --source <where>

Environment: ARCHIL_API_KEY, ARCHIL_REGION, ARCHIL_DISK_ID, and FLEET_AGENTS
(comma-separated agent ids allowed to write). Nothing is read from a file and
nothing secret is printed.`;

function describe(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`)
    .join("; ");
}

/** Parse argv into a validated command, or throw a CliError that says what is wrong. */
export function parseCommand(argv: readonly string[]): Command {
  let positionals: string[];
  let values: Record<string, string | undefined>;
  try {
    const parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
    positionals = parsed.positionals;
    values = parsed.values as Record<string, string | undefined>;
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : String(error));
  }
  const [type, ...rest] = positionals;
  if (!type || rest.length > 0) throw new CliError(`expected exactly one command\n${USAGE}`);
  const result = commandSchema.safeParse({
    type,
    agent: values.agent,
    machine: values.machine,
    doing: values.doing,
    topic: values.topic,
    content: values.text,
    source: values.source,
    since: values.since,
    root: values.root,
    prefix: values.prefix,
    commit: values.commit,
    key: values.key,
    out: values.out,
    file: values.file,
  });
  if (!result.success) throw new CliError(describe(result.error));
  return result.data;
}

/** Only an agent id on the allow-list may write; the list lives in the environment, never in the repo. */
export function assertWriter(command: Command, allowedAgents: readonly string[]): void {
  if (!("agent" in command)) return;
  if (!allowedAgents.includes(command.agent)) {
    throw new CliError(`agent "${command.agent}" is not in FLEET_AGENTS, so it may not write`);
  }
}
