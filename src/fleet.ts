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
import { z } from "zod";
import {
  agentIdSchema,
  agentStatusSchema,
  artifactClaimSchema,
  artifactPathSchema,
  execCommandSchema,
  fleetConfigSchema,
  handoffNoteSchema,
  parseHandoffKey,
  sinceTimestampSchema,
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
   *
   * Cost discipline: object keys already carry the timestamp, agent, and topic
   * (see parseHandoffKey), so notes outside the `since`/`agent`/`topic` filters
   * are rejected from the listing alone — their content is never fetched. A
   * filtered listing costs one request per *matching* note, not per object.
   *
   * Corrupt or unexpected items are skipped rather than failing the whole
   * batch — availability of the list matters more than any single note — but
   * every skip is reported through `onSkip`, so callers can tell "no handoffs"
   * apart from "everything was skipped" and can spot legacy objects left behind
   * by a layout change.
   *
   * @param since ISO 8601 timestamp (a timezone offset is allowed); only notes
   *        strictly newer are returned. Validated with zod and compared
   *        numerically. Stamped on the writer's clock — treat as approximate
   *        when fleet machines are not NTP-synced. May also be passed as a
   *        plain string for backward compatibility.
   * @param options.agent / options.topic  only notes with this agent/topic are returned
   * @param options.onSkip  called with (key, reason) for every skipped object
   */
  async listHandoffs(
    since?: string | { since?: string; agent?: string; topic?: string; onSkip?: (key: string, reason: string) => void },
    optionsMaybe?: { agent?: string; topic?: string; onSkip?: (key: string, reason: string) => void },
  ): Promise<HandoffNote[]> {
    const options = typeof since === "object" && since !== null ? since : { ...(optionsMaybe ?? {}), since };
    const sinceMs = options.since === undefined ? undefined : Date.parse(sinceTimestampSchema.parse(options.since));
    const agentFilter = options.agent === undefined ? undefined : agentIdSchema.parse(options.agent);
    const topicFilter = options.topic === undefined ? undefined : topicSchema.parse(options.topic);
    const skip = (key: string, reason: string) => options.onSkip?.(key, reason);
    const disk = await this.disk();
    const out: HandoffNote[] = [];
    for await (const page of disk.listObjectsPages(HANDOFFS_PREFIX, { recursive: false })) {
      for (const obj of page.objects) {
        if (!obj.key.endsWith(".md")) {
          skip(obj.key, "not a markdown handoff object");
          continue;
        }
        const parsedKey = parseHandoffKey(obj.key);
        if (!parsedKey) {
          skip(obj.key, "key does not match the handoff layout");
          continue;
        }
        // Cheap key-level filters first: no content fetch for non-matches.
        if (agentFilter !== undefined && parsedKey.agent !== agentFilter) continue;
        if (topicFilter !== undefined && parsedKey.topic !== topicFilter) continue;
        if (sinceMs !== undefined && !(Date.parse(parsedKey.writtenAt) > sinceMs)) continue;
        let content: string;
        try {
          content = new TextDecoder().decode(await disk.getObject(obj.key));
        } catch {
          // A single unreadable object must not fail the whole list — same
          // availability principle as corrupt notes.
          skip(obj.key, "object could not be read");
          continue;
        }
        const note: HandoffNote = { ...parsedKey, content };
        const checked = handoffNoteSchema.safeParse(note);
        if (checked.success) out.push(checked.data);
        else skip(obj.key, "content failed schema validation");
      }
    }
    return sortAndFilterHandoffs(out, options.since);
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
  async fleetStatus(options: { onSkip?: (key: string, reason: string) => void } = {}): Promise<AgentStatus[]> {
    const disk = await this.disk();
    const { objects } = await disk.listObjects(AGENTS_PREFIX, { recursive: true });
    const out: AgentStatus[] = [];
    for (const obj of objects) {
      if (!obj.key.endsWith("status.json")) {
        options.onSkip?.(obj.key, "not an agent status object");
        continue;
      }
      // Transport errors propagate: silently dropping a live agent's heartbeat
      // is dangerous because claim-breaking treats a missing record as dead.
      // Only corrupt *data* (bad JSON, schema mismatch) is skipped — and reported.
      const raw = new TextDecoder().decode(await disk.getObject(obj.key));
      try {
        const parsed = agentStatusSchema.safeParse(JSON.parse(raw));
        if (parsed.success) out.push(parsed.data);
        else options.onSkip?.(obj.key, "status failed schema validation");
      } catch {
        // Bad JSON: skip this record only
        options.onSkip?.(obj.key, "status is not valid JSON");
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
   * first, then renamed onto the lock path with python3 os.rename inside one exec —
   * observers never see a half-written lock, and a `[ ! -e ]` pre-check
   * refuses to replace even an empty in-flight lock directory.
   *
   * Protocol for writers: claim → write → handoff (or release). Never write
   * an artifact you do not own.
   *
   * `provenance` records which machine made the claim and where to trace it
   * back to; both are optional so older callers are unaffected.
   *
   * @returns `{ acquired: true, claim }` on success, or `{ acquired: false, owner }`
   *          where owner is the current claim if one is recorded
   */
  async claimArtifact(
    path: string,
    agent: string,
    provenance: { machine?: string; source?: string } = {},
  ): Promise<{ acquired: true; claim: ArtifactClaim } | { acquired: false; owner: ArtifactClaim | null }> {
    const safePath = artifactPathSchema.parse(path);
    const safeAgent = agentIdSchema.parse(agent);
    const lockDir = `${DISK_ROOT}/memory/locks/${lockNameForPath(safePath)}`;
    // Machine and source go into the claim document when given; a caller that
    // gives none writes a claim that reads exactly like one from before they existed.
    const claim: ArtifactClaim = artifactClaimSchema.parse({
      path: safePath,
      agent: safeAgent,
      acquiredAt: new Date().toISOString(),
      ...(provenance.machine === undefined ? {} : { machine: provenance.machine }),
      ...(provenance.source === undefined ? {} : { source: provenance.source }),
    });
    // Atomic publish: owner file and claim document are written inside a private
    // candidate directory first, then the whole directory is renamed onto the lock
    // path with python3 os.rename. rename(2) either moves the fully populated
    // directory into place or fails because the target exists and is non-empty —
    // observers never see a half-written lock, and a claimant whose write fails
    // only ever removes its own candidate, never another agent's lock. python3 is
    // used rather than `mv -T` because -T is a GNU coreutils extension that does
    // not exist on macOS, while os.rename is exactly the rename(2) syscall on
    // every POSIX platform (the demo already relies on python3 inside exec).
    // The publish is guarded twice: a `[ ! -e ]` pre-check refuses to replace even
    // an EMPTY lock directory (rename would otherwise replace one, which matters
    // for mixed-version fleets where a legacy mkdir-first claimant's half-written
    // lock is empty), and a failed rename is reported as HELD only when the lock
    // path actually exists afterwards — a publish that failed for environmental
    // reasons with no lock present is an error, not contention.
    // The owner file is plain text because grep must not depend on JSON
    // formatting — compact JSON writers (Python, CLI) produce different layouts
    // than JSON.stringify(x, null, 2).
    // Only the owner id and the lock paths go into the shell string: those are
    // charset-validated, so single-quote embedding is safe for them. The claim
    // document is not: its source is free text and may hold quotes and command
    // substitutions, so it travels as base64 and python3 decodes it into the file.
    const claimJson = JSON.stringify(claim);
    const claimB64 = Buffer.from(claimJson, "utf8").toString("base64");
    const candDir = `${lockDir}.claiming-${randomSuffix(8)}`;
    const result = await this.client.exec({
      disks: { disk: { disk: this.diskId, conditional: true } },
      command: `mkdir -p '${DISK_ROOT}/memory/locks'; rm -rf '${candDir}' 2>/dev/null; if mkdir '${candDir}' 2>/dev/null && printf '%s' '${safeAgent}' > '${candDir}/owner' 2>/dev/null && python3 -c 'import base64,sys; open(sys.argv[1],"wb").write(base64.b64decode(sys.argv[2]))' '${candDir}/claim.json' '${claimB64}' 2>/dev/null; then if [ ! -e '${lockDir}' ] && python3 -c 'import os,sys; os.rename(sys.argv[1], sys.argv[2])' '${candDir}' '${lockDir}' 2>/dev/null; then echo ACQUIRED; else rm -rf '${candDir}' 2>/dev/null; if [ -e '${lockDir}' ]; then echo HELD; else echo ERROR; fi; fi; else rm -rf '${candDir}' 2>/dev/null; echo ERROR; fi`,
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
   * concurrency.ts) and pass `force: true`. Pass `expected` with the claim that
   * was judged, and force removes the lock only if its owner and claim time are
   * still those; a lock that changed hands in between is left alone and an
   * error says so.
   *
   * @returns true when the lock was removed. Non-force returns false when there is no lock
   *        to remove, and throws when another agent holds the lock. Force is idempotent cleanup
   *        and returns true whenever the path is clear afterwards, including when there was
   *        nothing to remove.
   */
  async releaseArtifact(
    path: string,
    agent: string,
    options: { force?: boolean; expected?: { agent: string; acquiredAt: string } } = {},
  ): Promise<boolean> {
    const safePath = artifactPathSchema.parse(path);
    const safeAgent = agentIdSchema.parse(agent);
    const lockDir = `${DISK_ROOT}/memory/locks/${lockNameForPath(safePath)}`;
    const expectedAgent = options.expected === undefined ? "" : agentIdSchema.parse(options.expected.agent);
    const expectedAt = options.expected === undefined ? "" : z.iso.datetime().parse(options.expected.acquiredAt);
    // Compare-and-delete with rename inside a single exec. mv is atomic: once
    // the lock directory is renamed, no new claim can interfere with the
    // verification, and a failed verification restores the lock only when the
    // original path is still empty. The residual intra-shell window is
    // microseconds, not network latency. Ownership is checked against the
    // plain-text owner file, never against JSON formatting.
    // force skips the ownership check — callers must verify fleet health first.
    // With `expected`, force also compares inside the same exec: the lock is
    // removed only when its owner and claim time are still what the caller read
    // and judged. A lock that changed hands in between (the owner woke and
    // released, someone else claimed) is left alone and CHANGED comes back.
    const relDir = `${lockDir}.releasing-${randomSuffix(8)}`;
    const command = options.force
      ? expectedAgent === ""
        ? `rm -rf '${lockDir}' && echo RELEASED`
        : `if grep -Fxq '${expectedAgent}' '${lockDir}/owner' 2>/dev/null && grep -q '"acquiredAt":"${expectedAt}"' '${lockDir}/claim.json' 2>/dev/null; then rm -rf '${lockDir}' && echo RELEASED; else if [ -e '${lockDir}' ]; then echo CHANGED; else echo RELEASED; fi; fi`
      : `if grep -Fxq '${safeAgent}' '${lockDir}/owner' 2>/dev/null && [ ! -e '${relDir}' ] && mv '${lockDir}' '${relDir}' 2>/dev/null; then if grep -Fxq '${safeAgent}' '${relDir}/owner' 2>/dev/null; then rm -rf '${relDir}' && echo RELEASED; else if [ ! -e '${lockDir}' ]; then mv '${relDir}' '${lockDir}'; fi; echo HELD; fi; else echo HELD; fi`;
    const result = await this.client.exec({
      disks: { disk: { disk: this.diskId, conditional: true } },
      command,
    });
    if (result.stdout.includes("CHANGED")) {
      throw new Error(`lock for ${safePath} changed hands before the forced release; nothing was removed, read the claim again`);
    }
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
