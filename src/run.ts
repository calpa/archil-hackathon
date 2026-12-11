/**
 * Executes one command against the fleet workspace.
 *
 * Every write passes three gates before anything reaches the disk: the agent is
 * on the allow-list, the content holds no secret, and the write carries its
 * provenance (agent, machine, time, and where to trace it back to).
 */
import { createHash } from "node:crypto";
import { assertWriter, CliError, type Command } from "./cli.ts";
import { DEFAULT_MIRROR_LIMITS, planMirror, type MirrorLimits } from "./mirror.ts";
import { describeHits, findSecrets, findSecretsInBytes } from "./secrets.ts";

/** The slice of FleetWorkspace the CLI uses, so tests can pass a fake. */
export interface FleetLike {
  checkIn(agent: string, machine: string, doing: string): Promise<void>;
  writeHandoff(agent: string, topic: string, content: string): Promise<string>;
  listHandoffs(since?: string): Promise<Array<{ key: string; agent: string; topic: string; writtenAt: string }>>;
  fleetStatus(): Promise<Array<{ agent: string; machine: string; doing: string; at: string }>>;
}

/** Object access next to the workspace API, so `get`, `put`, and `mirror` do not go through a shell. */
export interface ObjectsLike {
  put(key: string, body: string | Uint8Array): Promise<unknown>;
  get(key: string): Promise<Uint8Array>;
}

export interface RunDeps {
  fleet: FleetLike;
  objects: ObjectsLike;
  allowedAgents: readonly string[];
  readFile(file: string): Uint8Array;
  writeFile(file: string, body: Uint8Array): void;
  now?: () => Date;
  limits?: MirrorLimits;
}

const MAX_DOING = 200;

export async function execute(command: Command, deps: RunDeps): Promise<Record<string, unknown>> {
  assertWriter(command, deps.allowedAgents);
  const at = (deps.now?.() ?? new Date()).toISOString();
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
      return { type: command.type, key, at };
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
      return {
        type: command.type,
        written: plan.files.length + 1,
        bytes: plan.files.reduce((sum, file) => sum + file.bytes, 0),
        manifest: manifestKey,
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
      return { type: command.type, key: command.key, bytes: body.byteLength, sha256, provenance: provenanceKey };
    }
  }
}
