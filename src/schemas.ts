/**
 * zod contracts for the Tsugite fleet workspace.
 * Every cross-machine boundary value—whether written to or read from the disk—
 * is validated here so malformed data cannot silently poison downstream agents.
 */
import { z } from "zod";
import { machineSchema, sourceSchema } from "./labels.ts";

/** Agent identity: starts with a lowercase letter and contains only lowercase letters, digits, and hyphens. */
export const agentIdSchema = z
  .string()
  .min(2)
  .max(32)
  .regex(/^[a-z][a-z0-9-]*$/, "agent id must be lowercase alphanumeric with hyphens");

/** Handoff topic: kebab-case, safe for use in object keys, and free of path separators. */
export const topicSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, "topic must be kebab-case");

/** Agent heartbeat written to agents/<id>/status.json. */
export const agentStatusSchema = z.object({
  agent: agentIdSchema,
  machine: z.string().min(1).max(64),
  doing: z.string().max(200),
  at: z.iso.datetime(),
});
export type AgentStatus = z.infer<typeof agentStatusSchema>;

/** Parsed handoff note returned by listHandoffs. */
export const handoffNoteSchema = z.object({
  agent: agentIdSchema,
  topic: topicSchema,
  content: z.string(),
  writtenAt: z.iso.datetime(),
  key: z.string().min(1),
});
export type HandoffNote = z.infer<typeof handoffNoteSchema>;

/** Relative subdirectory accepted by execInWorkspace: no traversal, whitespace, shell metacharacters, or leading/trailing slash. */
export const workspaceSubdirSchema = z
  .string()
  .max(160)
  .refine(
    (value) =>
      value === "" ||
      value
        .split("/")
        .every((segment) => segment !== "." && segment !== ".." && /^[A-Za-z0-9._-]+$/.test(segment)),
    "workspace subdirectory must be a clean relative path",
  );

/** Shell command body accepted by execInWorkspace; Archil exec accepts at most 100 KiB per command. */
export const execCommandSchema = z.string().min(1).max(100 * 1024);

const cleanRelativePath = (value: string): boolean =>
  value.length > 0 &&
  value
    .split("/")
    .every((segment) => segment !== "." && segment !== ".." && /^[A-Za-z0-9._-]+$/.test(segment));

/**
 * Workspace-relative artifact path (e.g. `exp1/pipeline.db`).
 * Same character discipline as workspaceSubdirSchema, but never empty and never
 * ending in a slash: an artifact is a file, not a directory.
 */
export const artifactPathSchema = z
  .string()
  .min(1)
  .max(200)
  .refine(
    (value) => !value.startsWith("/") && !value.endsWith("/") && cleanRelativePath(value),
    "artifact path must be a clean workspace-relative file path",
  );

/**
 * Ownership claim for a workspace artifact. Stored as JSON inside the artifact's
 * lock directory; single-writer safety for SQLite-class artifacts depends on it.
 */
export const artifactClaimSchema = z.object({
  path: artifactPathSchema,
  agent: agentIdSchema,
  acquiredAt: z.iso.datetime(),
  /**
   * Where the claim came from. Optional on purpose: a claim written before
   * these were recorded is still a valid claim, not a broken one.
   */
  machine: machineSchema.optional(),
  source: sourceSchema.optional(),
});
export type ArtifactClaim = z.infer<typeof artifactClaimSchema>;

const HANDOFF_FILE_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)_([a-z][a-z0-9-]*)_([a-z0-9][a-z0-9-]*)(\.[a-z0-9]{6})?\.md$/;

/** Convert writeHandoff's filename-safe timestamp back to an ISO timestamp. */
export function isoFromHandoffStamp(stamp: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/.test(stamp)) return null;
  return `${stamp.slice(0, 11)}${stamp.slice(11, 13)}:${stamp.slice(14, 16)}:${stamp.slice(17, 19)}.${stamp.slice(20)}`;
}

/**
 * Parse a handoff object key. Returning null means the object is not a handoff
 * written by FleetWorkspace, so readers can skip unrelated files without failing the whole list.
 */
export function parseHandoffKey(key: string): Pick<HandoffNote, "agent" | "topic" | "writtenAt" | "key"> | null {
  const base = key.split("/").pop() ?? "";
  const match = HANDOFF_FILE_RE.exec(base);
  if (!match) return null;
  const stamp = match[1];
  const agent = match[2];
  const topic = match[3];
  if (!stamp || !agent || !topic) return null;
  const writtenAt = isoFromHandoffStamp(stamp);
  if (!writtenAt) return null;
  const parsed = z
    .object({ agent: agentIdSchema, topic: topicSchema, writtenAt: z.iso.datetime() })
    .safeParse({ agent, topic, writtenAt });
  return parsed.success ? { ...parsed.data, key } : null;
}

/**
 * ISO 8601 timestamp accepted for `since` filters. A timezone offset is allowed
 * (`2026-12-11T06:31:00+08:00`); comparison is numeric, so offset forms and UTC
 * forms order correctly against each other.
 */
export const sinceTimestampSchema = z.iso.datetime({ offset: true });

/** FleetWorkspace constructor configuration. diskId must use Archil's dsk- plus 16 hex characters format. */
export const fleetConfigSchema = z.object({
  apiKey: z.string().min(1),
  region: z.string().min(1),
  diskId: z.string().regex(/^dsk-[0-9a-f]{16}$/, "disk id looks like dsk- followed by 16 hex chars"),
});
export type FleetConfig = z.infer<typeof fleetConfigSchema>;

/** Result shape returned by execInWorkspace. */
export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}
