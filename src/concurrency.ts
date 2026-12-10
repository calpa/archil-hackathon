/**
 * Pure logic for artifact ownership and fleet health.
 *
 * Concurrency model: the shared disk is POSIX, so `mkdir` inside exec is the
 * atomic primitive for claims. Everything in this module is the pure,
 * testable half of that protocol — path encoding, staleness classification,
 * and time arithmetic. No function here touches the network.
 */
import type { AgentStatus, ArtifactClaim } from "./schemas.ts";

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
  return `workspace/.locks/${lockNameForPath(path)}/claim.json`;
}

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
 */
export function classifyAgent(
  status: AgentStatus,
  now: Date,
  staleAfterMs: number,
  deadAfterMs: number,
): ClassifiedAgent {
  const silentMs = Math.max(0, now.getTime() - Date.parse(status.at));
  const health: AgentHealth = silentMs <= staleAfterMs ? "live" : silentMs <= deadAfterMs ? "stale" : "dead";
  return { status, health, silentMs };
}

/** Classify every agent heartbeat in the fleet. */
export function fleetHealth(
  statuses: AgentStatus[],
  now: Date,
  staleAfterMs: number,
  deadAfterMs: number,
): ClassifiedAgent[] {
  return statuses.map((status) => classifyAgent(status, now, staleAfterMs, deadAfterMs));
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
  minAgeMs: number,
): boolean {
  const ownerGone = ownerHealth === null || ownerHealth === "dead";
  const claimAgeMs = now.getTime() - Date.parse(claim.acquiredAt);
  return ownerGone && claimAgeMs >= minAgeMs;
}
