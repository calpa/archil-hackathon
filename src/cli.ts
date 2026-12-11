/**
 * Command line surface of the fleet CLI: pure parsing and validation, no I/O.
 * Every command shape is a zod contract, so an invalid command fails before any
 * connection is opened.
 */
import { parseArgs } from "node:util";
import { z } from "zod";
import { machineSchema, sourceSchema } from "./labels.ts";
import { agentIdSchema, topicSchema } from "./schemas.ts";

/** An error meant for the person at the terminal: printed as one line, exit code 1. */
export class CliError extends Error {}

/**
 * Key prefixes that `put` and `mirror` never write to. Heartbeats, handoffs,
 * locks, and the allow-list each have their own command, so a free-form write
 * cannot overwrite another agent's record.
 */
const RESERVED_PREFIXES = ["agents", "memory"];

/** A key is reserved when it is one of these roots or lies under it. */
export function isReservedKey(key: string): boolean {
  return RESERVED_PREFIXES.some((prefix) => key === prefix || key.startsWith(`${prefix}/`));
}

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
const pathSchema = z.string().min(1);
/** Compared as a moment, so it has to name its time zone; a bare local time would silently mean something else. */
const sinceSchema = z
  .string()
  .max(40)
  .refine(
    (value) => z.iso.datetime({ offset: true }).safeParse(value).success,
    "since must be an ISO 8601 timestamp with a time zone, for example 2026-12-10T22:00:00Z",
  );

const AGENTS_SUBCOMMANDS = ["list", "init", "add"];

export const commandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("check-in"), agent: agentIdSchema, machine: machineSchema, doing: doingSchema, source: sourceSchema }),
  z.object({ type: z.literal("status") }),
  z
    .object({
      type: z.literal("handoff"),
      agent: agentIdSchema,
      machine: machineSchema,
      topic: topicSchema,
      content: contentSchema.optional(),
      file: pathSchema.optional(),
      source: sourceSchema,
    })
    .refine((value) => (value.content === undefined) !== (value.file === undefined), "handoff takes exactly one of --text or --file"),
  z.object({ type: z.literal("list"), since: sinceSchema.optional() }),
  z.object({ type: z.literal("ls"), prefix: keySchema.optional(), recursive: z.boolean().optional() }),
  z.object({ type: z.literal("show"), key: keySchema }),
  z.object({
    type: z.literal("mirror"),
    agent: agentIdSchema,
    machine: machineSchema,
    root: pathSchema,
    prefix: keySchema,
    commit: commitSchema.optional(),
    source: sourceSchema,
  }),
  z.object({ type: z.literal("get"), key: keySchema, out: pathSchema }),
  z.object({ type: z.literal("put"), agent: agentIdSchema, machine: machineSchema, key: keySchema, file: pathSchema, source: sourceSchema }),
  z.object({ type: z.literal("agents-list") }),
  z.object({ type: z.literal("agents-init"), agent: agentIdSchema, machine: machineSchema, file: pathSchema }),
  z.object({ type: z.literal("agents-add"), agent: agentIdSchema, machine: machineSchema, add: agentIdSchema, source: sourceSchema }),
  // A claim records who holds an artifact, since when, from which machine, and where to trace it back to.
  z.object({ type: z.literal("claim"), agent: agentIdSchema, machine: machineSchema, key: keySchema, source: sourceSchema, force: z.undefined() }),
  z.object({ type: z.literal("release"), agent: agentIdSchema, key: keySchema, force: z.boolean().optional() }),
  z.object({ type: z.literal("owner"), key: keySchema, force: z.undefined() }),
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
  prefix: { type: "string" },
  recursive: { type: "boolean" },
  root: { type: "string" },
  commit: { type: "string" },
  key: { type: "string" },
  out: { type: "string" },
  file: { type: "string" },
  add: { type: "string" },
  force: { type: "boolean" },
} as const;

/**
 * The options each command reads. parseArgs knows every option for every
 * command, so a flag that belongs to another command would otherwise be
 * dropped silently; it is refused instead, and a command added later without
 * an entry here refuses everything.
 */
const OPTIONS_OF: Record<string, readonly string[]> = {
  "check-in": ["agent", "machine", "doing", "source"],
  handoff: ["agent", "machine", "topic", "text", "file", "source"],
  status: [],
  list: ["since"],
  ls: ["prefix", "recursive"],
  show: ["key"],
  mirror: ["agent", "machine", "root", "prefix", "commit", "source"],
  get: ["key", "out"],
  put: ["agent", "machine", "key", "file", "source"],
  claim: ["agent", "machine", "key", "source"],
  release: ["agent", "key", "force"],
  owner: ["key"],
  "agents-list": [],
  "agents-init": ["agent", "machine", "file"],
  "agents-add": ["agent", "machine", "add", "source"],
};

export const USAGE = `fleet <command> [options]

  check-in  --agent <id> --machine <name> --doing <text> --source <where>
  status
  handoff   --agent <id> --machine <name> --topic <kebab-case> (--file <path> | --text <text>) --source <where>
  list      [--since <iso with time zone>]
  ls        [--prefix <key prefix>] [--recursive]
  show      --key <object key>
  mirror    --agent <id> --machine <name> --root <dir> --prefix <key prefix> --source <where> [--commit <sha>]
  get       --key <object key> --out <file>
  put       --agent <id> --machine <name> --key <object key> --file <path> --source <where>
  claim     --agent <id> --machine <name> --key <artifact path> --source <where>
  release   --agent <id> --key <artifact path> [--force]
  owner     --key <artifact path>
  agents    list
            init --agent <id> --machine <name> --file <path>
            add  --agent <id> --machine <name> --add <id> --source <where>

Environment: ARCHIL_API_KEY, ARCHIL_REGION, ARCHIL_DISK_ID, fed by a keychain
wrapper or a secret manager. The list of agents allowed to write lives on the
disk at memory/shared/agents.json. Nothing is read from a credential file and
nothing secret is printed.`;

function describe(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? `${issue.path.join(".")}: ` : ""}${issue.message}`)
    .join("; ");
}

/** Parse argv into a validated command, or throw a CliError that says what is wrong. */
export function parseCommand(argv: readonly string[]): Command {
  let positionals: string[];
  let values: Record<string, string | boolean | undefined>;
  try {
    const parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
    positionals = parsed.positionals;
    values = parsed.values as Record<string, string | boolean | undefined>;
  } catch (error) {
    throw new CliError(error instanceof Error ? error.message : String(error));
  }
  const [name, sub, ...rest] = positionals;
  let type = name;
  if (name === "agents") {
    if (sub === undefined || !AGENTS_SUBCOMMANDS.includes(sub)) {
      throw new CliError(`agents takes one of: ${AGENTS_SUBCOMMANDS.join(", ")}; run "fleet --help" for the usage`);
    }
    type = `agents-${sub}`;
  }
  if (!type || rest.length > 0 || (name !== "agents" && sub !== undefined)) {
    throw new CliError(`expected exactly one command; run "fleet --help" for the usage`);
  }
  // A flag that belongs to another command is a mistake: say so instead of dropping it.
  const reads = OPTIONS_OF[type] ?? [];
  const stray = Object.keys(OPTIONS).find((option) => values[option] !== undefined && !reads.includes(option));
  if (stray !== undefined) {
    throw new CliError(`${type} does not take --${stray}; run "fleet --help" for the usage`);
  }
  const result = commandSchema.safeParse({
    type,
    agent: values.agent,
    machine: values.machine,
    doing: values.doing,
    topic: values.topic,
    content: values.text,
    source: values.source,
    since: values.since,
    prefix: values.prefix,
    recursive: values.recursive,
    root: values.root,
    commit: values.commit,
    key: values.key,
    out: values.out,
    file: values.file,
    add: values.add,
    force: values.force,
  });
  if (!result.success) throw new CliError(describe(result.error));
  return result.data;
}
