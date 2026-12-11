/**
 * Executes one command against the fleet workspace.
 *
 * Every write passes three gates before anything reaches the disk: the agent is
 * on the allow-list kept on the disk, the content holds no secret, and the write
 * carries its provenance (agent, machine, time, and where to trace it back to).
 */
import { createHash } from "node:crypto";
import { AGENTS_FILE_KEY, formatAgentsFile, parseAgentsFileBody, readAgentsFile, type AgentsFile } from "./agents.ts";
import { CliError, type Command } from "./cli.ts";
import { DEFAULT_MIRROR_LIMITS, planMirror, type MirrorLimits } from "./mirror.ts";
import type { FleetLike, ObjectsLike } from "./objects.ts";
import {
  decodeText,
  describeHits,
  findLongTokens,
  findLongTokensInBytes,
  findSecrets,
  findSecretsInBytes,
} from "./secrets.ts";

export type { FleetLike, ObjectsLike };

export interface RunDeps {
  fleet: FleetLike;
  objects: ObjectsLike;
  readFile(file: string): Uint8Array;
  writeFile(file: string, body: Uint8Array): void;
  now?: () => Date;
  limits?: MirrorLimits;
}

const MAX_DOING = 200;
const MAX_REVIEW = 50;

/** A valid allow-list that names the writer. `agents init` is the one write that runs without one. */
async function requireListed(command: Command & { agent: string }, objects: ObjectsLike): Promise<AgentsFile> {
  const state = await readAgentsFile(objects);
  if (state.state === "absent") {
    throw new CliError(`there is no allow-list at ${AGENTS_FILE_KEY}; an agent creates it once with "agents init"`);
  }
  if (state.state === "malformed") throw new CliError(state.reason);
  if (!state.file.agents.includes(command.agent)) {
    throw new CliError(`agent "${command.agent}" is not in ${AGENTS_FILE_KEY}, so it may not write`);
  }
  return state.file;
}

/** At most 50 long runs in the output, with the true total next to them. */
function reviewOf<T>(tokens: readonly T[]): { review: T[]; reviewTotal: number } {
  return { review: tokens.slice(0, MAX_REVIEW), reviewTotal: tokens.length };
}

export async function execute(command: Command, deps: RunDeps): Promise<Record<string, unknown>> {
  const at = (deps.now?.() ?? new Date()).toISOString();
  const needsList = "agent" in command && command.type !== "agents-init" && command.type !== "agents-add";
  if (needsList) await requireListed(command, deps.objects);
  switch (command.type) {
    case "check-in": {
      const doing = `${command.doing} (source: ${command.source})`;
      if (doing.length > MAX_DOING) {
        throw new CliError(`--doing plus --source is longer than ${MAX_DOING} characters; shorten --doing`);
      }
      await deps.fleet.checkIn(command.agent, command.machine, doing);
      return { type: command.type, agent: command.agent, machine: command.machine, object: `agents/${command.agent}/status.json`, at };
    }
    case "status":
      return { type: command.type, agents: await deps.fleet.fleetStatus() };
    case "handoff": {
      const content =
        command.file === undefined ? (command.content ?? "") : new TextDecoder().decode(deps.readFile(command.file));
      const hits = findSecrets(content);
      if (hits.length > 0) throw new CliError(`refused, nothing written: ${describeHits(hits)}`);
      const key = await deps.fleet.writeHandoff(
        command.agent,
        command.topic,
        `${content.trimEnd()}\n\n---\nsource: ${command.source}\nmachine: ${command.machine}\n`,
      );
      return { type: command.type, key, at, ...reviewOf(findLongTokens(content)) };
    }
    case "list": {
      const notes = await deps.fleet.listHandoffs(command.since);
      return { type: command.type, count: notes.length, notes };
    }
    case "mirror": {
      const plan = planMirror(command.root, command.prefix, deps.limits ?? DEFAULT_MIRROR_LIMITS);
      if (plan.refused.length > 0) {
        const reasons = plan.refused.map((refusal) => `${refusal.relPath} (${refusal.reason})`).join("; ");
        throw new CliError(`refused, nothing written: ${reasons}`);
      }
      if (plan.files.length === 0) throw new CliError("nothing to mirror: the directory holds no mirrorable file");
      const manifestKey = `${command.prefix}/_mirror.json`;
      for (const file of plan.files) await deps.objects.put(file.key, file.body);
      const manifest = {
        agent: command.agent,
        machine: command.machine,
        at,
        source: command.source,
        ...(command.commit === undefined ? {} : { commit: command.commit }),
        files: plan.files.map(({ key, bytes, sha256 }) => ({ key, bytes, sha256 })),
      };
      await deps.objects.put(manifestKey, `${JSON.stringify(manifest, null, 2)}\n`);
      const tokens = plan.files.flatMap((file) =>
        findLongTokens(decodeText(file.body) ?? "").map((token) => ({ file: file.relPath, ...token })),
      );
      return {
        type: command.type,
        written: plan.files.length + 1,
        bytes: plan.files.reduce((sum, file) => sum + file.bytes, 0),
        manifest: manifestKey,
        ...reviewOf(tokens),
      };
    }
    case "get": {
      const body = await deps.objects.get(command.key);
      deps.writeFile(command.out, body);
      return { type: command.type, key: command.key, out: command.out, bytes: body.byteLength };
    }
    case "put": {
      const body = deps.readFile(command.file);
      const hits = findSecretsInBytes(body);
      if (hits.length > 0) throw new CliError(`refused, nothing written: ${describeHits(hits)}`);
      const provenanceKey = `${command.key}.provenance.json`;
      const sha256 = createHash("sha256").update(body).digest("hex");
      await deps.objects.put(command.key, body);
      await deps.objects.put(
        provenanceKey,
        `${JSON.stringify({ agent: command.agent, machine: command.machine, at, source: command.source, bytes: body.byteLength, sha256 }, null, 2)}\n`,
      );
      return { type: command.type, key: command.key, bytes: body.byteLength, sha256, provenance: provenanceKey, ...reviewOf(findLongTokensInBytes(body)) };
    }
    case "agents-list": {
      const state = await readAgentsFile(deps.objects);
      if (state.state === "ok") return { type: command.type, present: true, file: state.file };
      return state.state === "absent"
        ? { type: command.type, present: false }
        : { type: command.type, present: false, reason: state.reason };
    }
    case "agents-init": {
      const state = await readAgentsFile(deps.objects);
      if (state.state === "ok") throw new CliError(`the allow-list already exists with ${state.file.agents.length} agents; use "agents add"`);
      if (state.state === "malformed") throw new CliError(state.reason);
      const body = parseAgentsFileBody(new TextDecoder().decode(deps.readFile(command.file)));
      if (body === null) throw new CliError("the file is not a valid allow-list: expected version 1, source, and agents");
      if (!body.agents.includes(command.agent)) {
        throw new CliError(`the agent creating the allow-list must be on it, and "${command.agent}" is not`);
      }
      const file: AgentsFile = { ...body, updatedAt: at, by: command.agent, machine: command.machine };
      await deps.objects.put(AGENTS_FILE_KEY, formatAgentsFile(file));
      return { type: command.type, key: AGENTS_FILE_KEY, agents: file.agents };
    }
    case "agents-add": {
      const file = await requireListed(command, deps.objects);
      if (file.agents.includes(command.add)) throw new CliError(`agent "${command.add}" is already on the allow-list`);
      const next: AgentsFile = { ...file, updatedAt: at, source: command.source, by: command.agent, machine: command.machine, agents: [...file.agents, command.add] };
      await deps.objects.put(AGENTS_FILE_KEY, formatAgentsFile(next));
      return { type: command.type, key: AGENTS_FILE_KEY, agents: next.agents };
    }
  }
}
