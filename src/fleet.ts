/**
 * Tsugite fleet workspace: a cross-machine shared working environment for an agent fleet.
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

/** Exactly-n-chars random lowercase-alnum suffix. Never shorter, by construction. */
function randomSuffix(length: number): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from({ length }, () => alphabet[Math.floor(Math.random() * 36)]).join("");
}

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
  private diskPromise: Promise<Disk> | undefined;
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

  /** Lazily acquire the Disk handle. Only successful connections are cached —
   *  a rejected attempt must not permanently poison the instance. */
  private disk(): Promise<Disk> {
    return (this.diskPromise ??= this.client.disks.get(this.diskId).catch((error) => {
      this.diskPromise = undefined;
      throw error;
    }));
  }

  /**
   * Write a handoff note (append-only).
   *
   * @param agent Agent id (lowercase alphanumeric with hyphens)
   * @param topic Topic (kebab-case, used in the object key)
   * @param content Markdown content
   * @returns The written object key, e.g. `memory/handoffs/2026-12-09T09-00-00-000Z_agent-a_exp1.x7k2ab.md`
   */
  async writeHandoff(agent: string, topic: string, content: string): Promise<string> {
    const a = agentIdSchema.parse(agent);
    const t = topicSchema.parse(topic);
    // Random suffix: two writes in the same millisecond must not overwrite each
    // other — append-only means nothing is ever lost, even to a clock collision.
    const suffix = randomSuffix(6);
    const key = `${HANDOFFS_PREFIX}${stampOf(new Date())}_${a}_${t}.${suffix}.md`;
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
        let content: string;
        try {
          content = new TextDecoder().decode(await disk.getObject(obj.key));
        } catch {
          // A single unreadable object must not fail the whole list — same
          // availability principle as corrupt notes.
          continue;
        }
        const note: HandoffNote = { ...parsedKey, content };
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
      // Transport errors propagate: silently dropping a live agent's heartbeat
      // is dangerous because claim-breaking treats a missing record as dead.
      // Only corrupt *data* (bad JSON, schema mismatch) is skipped.
      const raw = new TextDecoder().decode(await disk.getObject(obj.key));
      try {
        const parsed = agentStatusSchema.safeParse(JSON.parse(raw));
        if (parsed.success) out.push(parsed.data);
      } catch {
        // Bad JSON: skip this record only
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
   * coordinated explicitly. The claim is an atomic publish: the owner file
   * and claim document are written inside a private candidate directory
   * first, then renamed onto the lock path with `mv -T` inside one exec —
   * observers never see a half-written lock, and a `[ ! -e ]` pre-check
   * refuses to replace even an empty in-flight lock directory.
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
    const lockDir = `${DISK_ROOT}/memory/locks/${lockNameForPath(safePath)}`;
    const claim: ArtifactClaim = artifactClaimSchema.parse({
      path: safePath,
      agent: safeAgent,
      acquiredAt: new Date().toISOString(),
    });
    // Atomic publish: owner file and claim document are written inside a private
    // candidate directory first, then the whole directory is renamed onto the lock
    // path with `mv -T`. rename() either moves the fully populated directory into
    // place or fails because the target exists and is non-empty — observers never
    // see a half-written lock, and a claimant whose write fails only ever removes
    // its own candidate, never another agent's lock. `mv -T` is GNU coreutils
    // (verified on 9.12): without -T, mv into an existing directory would nest.
    // The publish is guarded twice: a `[ ! -e ]` pre-check refuses to replace even
    // an EMPTY lock directory (rename would otherwise replace one, which matters
    // for mixed-version fleets where a legacy mkdir-first claimant's half-written
    // lock is empty), and a failed mv is reported as HELD only when the lock path
    // actually exists afterwards — a publish that failed for environmental reasons
    // with no lock present is an error, not contention. Linux exec environment;
    // live-validation on the disk pending.
    // The owner file is plain text because grep must not depend on JSON
    // formatting — compact JSON writers (Python, CLI) produce different layouts
    // than JSON.stringify(x, null, 2). Values are charset-validated, so
    // single-quote shell embedding is safe.
    const claimJson = JSON.stringify(claim);
    const candDir = `${lockDir}.claiming-${randomSuffix(8)}`;
    const result = await this.client.exec({
      disks: { disk: { disk: this.diskId, conditional: true } },
      command: `mkdir -p '${DISK_ROOT}/memory/locks'; rm -rf '${candDir}' 2>/dev/null; if mkdir '${candDir}' 2>/dev/null && printf '%s' '${safeAgent}' > '${candDir}/owner' 2>/dev/null && printf '%s' '${claimJson}' > '${candDir}/claim.json' 2>/dev/null; then if [ ! -e '${lockDir}' ] && mv -T '${candDir}' '${lockDir}' 2>/dev/null; then echo ACQUIRED; else rm -rf '${candDir}' 2>/dev/null; if [ -e '${lockDir}' ]; then echo HELD; else echo ERROR; fi; fi; else rm -rf '${candDir}' 2>/dev/null; echo ERROR; fi`,
    });
    if (!result.stdout.includes("ACQUIRED")) {
      if (result.stdout.includes("ERROR")) {
        throw new Error(`claim for ${safePath} did not complete; this claim holds no lock, safe to retry`);
      }
      return { acquired: false, owner: await this.artifactOwner(safePath) };
    }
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
   * @returns true when the lock was removed. Non-force returns false when the lock is not
   *        held by you (or does not exist); force is idempotent cleanup and returns true whenever
   *        the path is clear afterwards, including when there was nothing to remove.
   */
  async releaseArtifact(path: string, agent: string, options: { force?: boolean } = {}): Promise<boolean> {
    const safePath = artifactPathSchema.parse(path);
    const safeAgent = agentIdSchema.parse(agent);
    const lockDir = `${DISK_ROOT}/memory/locks/${lockNameForPath(safePath)}`;
    // Compare-and-delete with rename inside a single exec. mv is atomic: once
    // the lock directory is renamed, no new claim can interfere with the
    // verification, and a failed verification restores the lock only when the
    // original path is still empty. The residual intra-shell window is
    // microseconds, not network latency. Ownership is checked against the
    // plain-text owner file, never against JSON formatting.
    // force skips the ownership check — callers must verify fleet health first.
    const relDir = `${lockDir}.releasing-${randomSuffix(8)}`;
    const command = options.force
      ? `rm -rf '${lockDir}' && echo RELEASED`
      : `if grep -Fxq '${safeAgent}' '${lockDir}/owner' 2>/dev/null && [ ! -e '${relDir}' ] && mv '${lockDir}' '${relDir}' 2>/dev/null; then if grep -Fxq '${safeAgent}' '${relDir}/owner' 2>/dev/null; then rm -rf '${relDir}' && echo RELEASED; else if [ ! -e '${lockDir}' ]; then mv '${relDir}' '${lockDir}'; fi; echo HELD; fi; else echo HELD; fi`;
    const result = await this.client.exec({
      disks: { disk: { disk: this.diskId, conditional: true } },
      command,
    });
    if (result.stdout.includes("RELEASED")) return true;
    if (!options.force) {
      // Error path only: read the owner to explain why the release was refused.
      const owner = await this.artifactOwner(safePath);
      if (owner && owner.agent !== safeAgent) {
        throw new Error(`artifact ${safePath} is owned by ${owner.agent}, not ${safeAgent}`);
      }
    }
    return false;
  }
}
