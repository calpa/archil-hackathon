/**
 * Labels recorded with every write, so a reader knows which machine a write
 * came from and where to trace it back to.
 */
import { z } from "zod";

/** Machine label: a short name with no spaces or shell metacharacters. */
export const machineSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "machine must be a short label: letters, digits, dot, underscore, hyphen");

/** Provenance: a repo path or commit, a task card, or an object key on the disk. Required for every write. */
export const sourceSchema = z.string().min(3).max(200);
