/**
 * Fleet Shared Workspace: a cross-machine shared working environment for an agent fleet.
 *
 * A semantic layer on top of an Archil disk:
 * - `workspace/`  cross-machine shared project area (disk IO inside exec runs at local speed)
 * - `memory/handoffs/`  agent handoff notes (append-only, timestamp-ordered)
 * - `agents/<id>/status.json`  per-agent heartbeat state
 *
 * Design principles:
 * - All write boundaries validate with zod first (bad input is rejected before it is written)
 * - All read boundaries validate with zod too (corrupt data on disk fails fast instead of polluting downstream consumers)
 * - Object keys are append-only: history is never rewritten, keeping the layout audit-friendly
 */
import { Archil, type Disk } from "disk";
import {
  agentIdSchema,
  agentStatusSchema,
  artifactClaimSchema,
  artifactPathSchema,
  execCommandSchema,
  fleetConfigSchema,
  handoffNoteSchema,
  parseHandoffKey,
  topicSchema,
  workspaceSubdirSchema,
  type AgentStatus,
  type ArtifactClaim,
  type ExecResult,
  type FleetConfig,
  type HandoffNote,
} from "./schemas.ts";
import { claimObjectKey, lockNameForPath, sortAndFilterHandoffs } from "./concurrency.ts";

const HANDOFFS_PREFIX = "memory/handoffs/";
const AGENTS_PREFIX = "agents/";
const DISK_ROOT = "/mnt/archil/disk";

/** Convert an ISO timestamp into a filename-safe form (colons and dots become hyphens). */
function stampOf(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

/**
 * Shared-workspace client. One instance corresponds to one disk;
 * the connection is lazily initialized on the first operation.
 *
 * @example
 * ```ts
 * const fleet = new FleetWorkspace({
 *   apiKey: process.env.ARCHIL_API_KEY!,
 *   region: "aws-us-east-1",
 *   diskId: "dsk-0000000000000000",
 * });
 * await fleet.writeHandoff("agent-a", "exp1-pipeline", "# Handoff notes");
 * ```
 */
export class FleetWorkspace {
  private readonly client: Archil;
  private diskPromise?: Promise<Disk>;
  /** Archil disk id (`dsk-` followed by 16 hex characters). */
  readonly diskId: string;

  /**
   * @param config Connection configuration; validated with zod, malformed input throws a ZodError immediately.
   */
  constructor(config: FleetConfig) {
    const parsed = fleetConfigSchema.parse(config);
    this.client = new Archil({ apiKey: parsed.apiKey, region: parsed.region });
    this.diskId = parsed.diskId;
  }

  /** Lazily acquire the Disk handle (each instance connects at most once). */
  private disk(): Promise<Disk> {
    return (this.diskPromise ??= this.client.disks.get(this.diskId));
  }

  /**
   * Write a handoff note (append-only).
   *
   * @param agent Agent id (lowercase alphanumeric with hyphens)
   * @param topic Topic (kebab-case, used in the object key)
   * @param content Markdown content
   * @returns The written object key, e.g. `memory/handoffs/2026-12-09T09-00-00-000Z_agent-a_exp1.md`
   */
  async writeHandoff(agent: string, topic: string, content: string): Promise<string> {
    const a = agentIdSchema.parse(agent);
    const t = topicSchema.parse(topic);
    const key = `${HANDOFFS_PREFIX}${stampOf(new Date())}_${a}_${t}.md`;
    await (await this.disk()).putObject(key, content);
    return key;
  }

  /**
   * List handoff notes (newest first).
   * Corrupt or unexpected items on the disk are silently skipped rather than
   * failing the whole batch: the availability of the handoff list matters more
   * than the integrity of any single note.
   *
   * @param since ISO 8601 UTC timestamp; only notes strictly newer are returned.
   *        Compared as a string against writtenAt (valid UTC ISO sorts correctly
   *        as strings). Stamped on the writer's clock — treat as approximate
   *        when fleet machines are not NTP-synced. See sortAndFilterHandoffs.
   */
  async listHandoffs(since?: string): Promise<HandoffNote[]> {
    const disk = await this.disk();
    const out: HandoffNote[] = [];
    for await (const page of disk.listObjectsPages(HANDOFFS_PREFIX, { recursive: false })) {
      for (const obj of page.objects) {
        if (!obj.key.endsWith(".md")) continue;
        const parsedKey = parseHandoffKey(obj.key);
        if (!parsedKey) continue;
        const note: HandoffNote = {
          ...parsedKey,
          content: new TextDecoder().decode(await disk.getObject(obj.key)),
        };
        const checked = handoffNoteSchema.safeParse(note);
        if (checked.success) out.push(checked.data);
      }
    }
    return sortAndFilterHandoffs(out, since);
  }

  /**
   * Agent heartbeat: overwrites `agents/<id>/status.json`.
   * This is the only non-append-only write — a status only cares about its latest value.
   *
   * @param agent Agent id
   * @param machine Machine the agent is on
   * @param doing What the agent is working on (up to 200 characters)
   */
  async checkIn(agent: string, machine: string, doing: string): Promise<void> {
    const status: AgentStatus = agentStatusSchema.parse({
      agent: agentIdSchema.parse(agent),
      machine,
      doing,
      at: new Date().toISOString(),
    });
    await (await this.disk()).putObject(`${AGENTS_PREFIX}${status.agent}/status.json`, JSON.stringify(status, null, 2));
  }

  /**
   * Read the heartbeats of every fleet agent. Corrupt status.json files are skipped
   * (same availability principle as listHandoffs).
   */
  async fleetStatus(): Promise<AgentStatus[]> {
    const disk = await this.disk();
    const { objects } = await disk.listObjects(AGENTS_PREFIX, { recursive: true });
    const out: AgentStatus[] = [];
    for (const obj of objects) {
      if (!obj.key.endsWith("status.json")) continue;
      try {
        const parsed = agentStatusSchema.safeParse(JSON.parse(new TextDecoder().decode(await disk.getObject(obj.key))));
        if (parsed.success) out.push(parsed.data);
      } catch {
        // Bad JSON: skip, same reasoning as above
      }
    }
    return out;
  }

  /**
   * Execute a shell command inside the shared workspace (serverless exec).
   *
   * Notes (inherent exec limitations):
   * - Each call is a fresh container and shell: cd/env/background processes do not persist across calls
   * - Single-call limit of 5 minutes, stdin is /dev/null, command body is limited to 100 KiB
   * - Disk IO inside the container is local-speed (measured 238 MB/s); heavy computation belongs here
   *
   * @param command Shell command body
   * @param subdir Subdirectory under workspace (defaults to the workspace root)
   */
  async execInWorkspace(command: string, subdir = ""): Promise<ExecResult> {
    const safeCommand = execCommandSchema.parse(command);
    const safeSubdir = workspaceSubdirSchema.parse(subdir);
    const dir = `${DISK_ROOT}/workspace${safeSubdir ? `/${safeSubdir}` : ""}`;
    return this.client.exec({
      disks: { disk: { disk: this.diskId, conditional: true } },
      command: `mkdir -p '${dir}' && cd '${dir}' && { ${safeCommand}\n} < /dev/null`,
    });
  }

  /**
   * Claim exclusive ownership of a workspace artifact before writing it.
   *
   * SQLite-class artifacts must never have two concurrent writers: file locks
   * are unreliable across independent exec containers, so ownership is
   * coordinated explicitly. The atomic primitive is `mkdir` inside exec —
   * it either creates the lock directory or fails because it already exists,
   * with no read-modify-write window.
   *
   * Protocol for writers: claim → write → handoff (or release). Never write
   * an artifact you do not own.
   *
   * @returns `{ acquired: true, claim }` on success, or `{ acquired: false, owner }`
   *          where owner is the current claim if one is recorded
   */
  async claimArtifact(
    path: string,
    agent: string,
  ): Promise<{ acquired: true; claim: ArtifactClaim } | { acquired: false; owner: ArtifactClaim | null }> {
    const safePath = artifactPathSchema.parse(path);
    const safeAgent = agentIdSchema.parse(agent);
    const lockDir = `${DISK_ROOT}/workspace/.locks/${lockNameForPath(safePath)}`;
    const result = await this.client.exec({
      disks: { disk: { disk: this.diskId, conditional: true } },
      command: `mkdir -p '${DISK_ROOT}/workspace/.locks' && mkdir '${lockDir}' 2>/dev/null && echo ACQUIRED || echo HELD`,
    });
    if (!result.stdout.includes("ACQUIRED")) {
      return { acquired: false, owner: await this.artifactOwner(safePath) };
    }
    const claim: ArtifactClaim = artifactClaimSchema.parse({
      path: safePath,
      agent: safeAgent,
      acquiredAt: new Date().toISOString(),
    });
    await (await this.disk()).putObject(claimObjectKey(safePath), JSON.stringify(claim, null, 2));
    return { acquired: true, claim };
  }

  /**
   * Read the current ownership claim of an artifact, or null when it is
   * unclaimed or the claim document is missing/corrupt.
   */
  async artifactOwner(path: string): Promise<ArtifactClaim | null> {
    const safePath = artifactPathSchema.parse(path);
    try {
      const raw = new TextDecoder().decode(await (await this.disk()).getObject(claimObjectKey(safePath)));
      const parsed = artifactClaimSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  /**
   * Release an artifact claim. Only the recorded owner may release it —
   * passing another agent's id is an error, not a no-op, because silent
   * failure here would hide protocol bugs. To break a dead owner's claim,
   * check fleet health first (see `classifyAgent`/`isClaimBreakable` in
   * concurrency.ts) and pass `force: true`.
   *
   * @returns true when the lock was removed, false when there was nothing to release
   */
  async releaseArtifact(path: string, agent: string, options: { force?: boolean } = {}): Promise<boolean> {
    const safePath = artifactPathSchema.parse(path);
    const safeAgent = agentIdSchema.parse(agent);
    const owner = await this.artifactOwner(safePath);
    if (!owner) {
      // No claim document: either unclaimed, or the owner died between mkdir and
      // writing the claim. With force, still try to remove the lock directory.
      if (!options.force) return false;
    } else if (owner.agent !== safeAgent && !options.force) {
      throw new Error(`artifact ${safePath} is owned by ${owner.agent}, not ${safeAgent}`);
    }
    const lockDir = `${DISK_ROOT}/workspace/.locks/${lockNameForPath(safePath)}`;
    const result = await this.client.exec({
      disks: { disk: { disk: this.diskId, conditional: true } },
      command: `rm -rf '${lockDir}' && echo RELEASED`,
    });
    return result.stdout.includes("RELEASED");
  }
}
