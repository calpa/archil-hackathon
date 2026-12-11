/**
 * The three `agents` commands, and the check every other write starts with.
 * The allow-list is read from the disk on each write, so a change made on one
 * machine holds on all of them without any setting to repeat.
 */
import { AGENTS_FILE_KEY, formatAgentsFile, parseAgentsFileBody, readAgentsFile, type AgentsFile } from "./agents.ts";
import { CliError, type Command } from "./cli.ts";
import type { ObjectsLike } from "./objects.ts";
import type { RunDeps, RunResult } from "./run.ts";
import { refuseSecrets } from "./secrets.ts";

export type AgentsCommand = Extract<Command, { type: "agents-list" | "agents-init" | "agents-add" }>;

/** A valid allow-list that names the writer. `agents init` is the one write that runs without one. */
export async function requireListed(command: Command & { agent: string }, objects: ObjectsLike): Promise<AgentsFile> {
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

export async function executeAgentsCommand(command: AgentsCommand, deps: RunDeps, at: string): Promise<RunResult> {
  const json = (value: Record<string, unknown>): RunResult => ({ output: "json", value });
  switch (command.type) {
    case "agents-list": {
      const state = await readAgentsFile(deps.objects);
      if (state.state === "ok") return json({ type: command.type, treatAs: "data", present: true, file: state.file });
      return state.state === "absent"
        ? json({ type: command.type, treatAs: "data", present: false })
        : json({ type: command.type, treatAs: "data", present: false, reason: state.reason });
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
      const text = formatAgentsFile(file);
      refuseSecrets(text, "the allow-list");
      await deps.objects.put(AGENTS_FILE_KEY, text);
      return json({ type: command.type, key: AGENTS_FILE_KEY, agents: file.agents });
    }
    case "agents-add": {
      const file = await requireListed(command, deps.objects);
      if (file.agents.includes(command.add)) throw new CliError(`agent "${command.add}" is already on the allow-list`);
      const next: AgentsFile = {
        ...file,
        updatedAt: at,
        source: command.source,
        by: command.agent,
        machine: command.machine,
        agents: [...file.agents, command.add],
      };
      const text = formatAgentsFile(next);
      refuseSecrets(text, "the allow-list");
      await deps.objects.put(AGENTS_FILE_KEY, text);
      return json({ type: command.type, key: AGENTS_FILE_KEY, agents: next.agents });
    }
  }
}
