/**
 * Pure logic for artifact ownership and fleet health.
 *
 * Concurrency model: the shared disk is POSIX, so a directory rename inside
 * exec is the atomic publish primitive for claims — owner and claim document
 * are written inside a private candidate directory first, then the directory
 * is renamed onto the lock path, so observers never see a half-written lock.
 * Everything in this module is the pure, testable half of that protocol —
 * path encoding, staleness classification, and time arithmetic. No function
 * here touches the network.
 */
import { sinceTimestampSchema, type AgentStatus, type ArtifactClaim, type HandoffNote } from "./schemas.ts";

/**
 * Encode a workspace-relative artifact path as a single flat filename for the
 * lock directory. Slashes become `%2F`.
 *
 * Injectivity note: artifactPathSchema restricts every segment to
 * `[A-Za-z0-9._-]+`, which excludes `%` entirely — so `%2F` can never appear
 * in a valid unencoded path and the encoding is injective over the valid
 * input domain. Callers must validate paths with artifactPathSchema first
 * (FleetWorkspace does).
 *
 * @example lockNameForPath("exp1/pipeline.db") === "exp1%2Fpipeline.db.lock"
 */
export function lockNameForPath(path: string): string {
  return `${path.replace(/\//g, "%2F")}.lock`;
}

/** Decode a lock directory name back to the artifact path; null if it is not a lock name. */
export function pathFromLockName(lockName: string): string | null {
  if (!lockName.endsWith(".lock")) return null;
  const encoded = lockName.slice(0, -".lock".length);
  if (!encoded) return null;
  return encoded.replace(/%2F/g, "/");
}

/** Object key of the claim document inside a lock directory (workspace-relative). */
export function claimObjectKey(path: string): string {
  return `memory/locks/${lockNameForPath(path)}/claim.json`;
}

/**
 * Fleet-agreed timing defaults (decided 2026-12-11, documented in README):
 * an agent holding a lock checks in every HEARTBEAT_INTERVAL_MS; missing
 * HEARTBEAT_INTERVAL_MS x 3 heartbeats reads as stale, x 10 as dead; a claim
 * younger than DEFAULT_MIN_CLAIM_AGE_MS is never broken, however dead its
 * owner looks. Callers may still override every value — these are defaults,
 * not constants of the protocol.
 */
export const HEARTBEAT_INTERVAL_MS = 60_000;
export const DEFAULT_STALE_AFTER_MS = 180_000;
export const DEFAULT_DEAD_AFTER_MS = 600_000;
export const DEFAULT_MIN_CLAIM_AGE_MS = 600_000;

export type AgentHealth = "live" | "stale" | "dead";

export interface ClassifiedAgent {
  status: AgentStatus;
  health: AgentHealth;
  /** Milliseconds since the agent's last heartbeat, clamped at zero. */
  silentMs: number;
}

/**
 * Classify one agent's heartbeat freshness against an injected clock.
 * - live: heartbeat within `staleAfterMs`
 * - stale: within `deadAfterMs` but past `staleAfterMs` — its claims may be broken with caution
 * - dead: past `deadAfterMs` — its claims should be broken before reusing its artifacts
 *
 * Clock discipline: heartbeats are stamped with the *writer's* clock and judged
 * with the *reader's* clock. Fleet machines are expected to be NTP-synced;
 * `skewToleranceMs` absorbs the residual skew so a live agent on a slightly
 * fast machine never reads as dead, and a heartbeat a few seconds "in the
 * future" reads as fresh rather than corrupt. Silence is clamped at zero.
 */
export function classifyAgent(
  status: AgentStatus,
  now: Date,
  staleAfterMs: number = DEFAULT_STALE_AFTER_MS,
  deadAfterMs: number = DEFAULT_DEAD_AFTER_MS,
  skewToleranceMs = 0,
): ClassifiedAgent {
  const silentMs = Math.max(0, now.getTime() - Date.parse(status.at) - skewToleranceMs);
  const health: AgentHealth = silentMs <= staleAfterMs ? "live" : silentMs <= deadAfterMs ? "stale" : "dead";
  return { status, health, silentMs };
}

/** Classify every agent heartbeat in the fleet. Same clock discipline as classifyAgent. */
export function fleetHealth(
  statuses: AgentStatus[],
  now: Date,
  staleAfterMs: number = DEFAULT_STALE_AFTER_MS,
  deadAfterMs: number = DEFAULT_DEAD_AFTER_MS,
  skewToleranceMs = 0,
): ClassifiedAgent[] {
  return statuses.map((status) => classifyAgent(status, now, staleAfterMs, deadAfterMs, skewToleranceMs));
}

/**
 * Filter and sort handoff notes: newest first, optionally only those strictly
 * newer than `since`. `since` is validated with sinceTimestampSchema (a
 * timezone offset is allowed) and compared numerically by Date.parse, so
 * offset forms like `2026-12-11T06:31:00+08:00` mean the same instant as
 * their UTC rendering — a bare string comparison would silently drop or
 * misorder notes. Invalid input throws instead of returning a wrong list.
 * The comparison clock is the writer's; treat `since` as approximate when
 * fleet machines are not NTP-synced.
 */
export function sortAndFilterHandoffs(notes: HandoffNote[], since?: string): HandoffNote[] {
  const sinceMs = since === undefined ? undefined : Date.parse(sinceTimestampSchema.parse(since));
  return notes
    .filter((note) => sinceMs === undefined || Date.parse(note.writtenAt) > sinceMs)
    .sort((x, y) => y.writtenAt.localeCompare(x.writtenAt));
}

/**
 * Decide whether a claim may be broken. Two conditions must both hold:
 * - the owner is dead (or has no heartbeat record at all) — stale owners get
 *   the benefit of the doubt because a slow agent is still a correct owner
 * - the claim is at least `minAgeMs` old, so a brand-new claim whose owner
 *   has not yet written its first heartbeat is never broken
 */
export function isClaimBreakable(
  claim: ArtifactClaim,
  ownerHealth: AgentHealth | null,
  now: Date,
  minAgeMs: number = DEFAULT_MIN_CLAIM_AGE_MS,
): boolean {
  const ownerGone = ownerHealth === null || ownerHealth === "dead";
  const claimAgeMs = now.getTime() - Date.parse(claim.acquiredAt);
  return ownerGone && claimAgeMs >= minAgeMs;
}
