/**
 * TTL-enforced sandbox lifecycle.
 *
 * Cost validation showed the real cost killer of this architecture is sandbox
 * lifetime: a 2 vCPU / 4 GiB sandbox left running 24/7 costs about $137/month,
 * while every validation round so far cost less than $0.01 combined. The rule
 * of this module is simple: no code path may create a sandbox without a hard
 * lifetime, and every sandbox is deleted when its work is done.
 *
 * Archil natively supports `maxTtlSeconds` / `idleTtlSeconds` / `onTimeout` at
 * creation time, so enforcement here is a strict contract over a platform
 * feature rather than a client-side timer that can be lost with the process.
 */
import { z } from "zod";

/** Hard cap on any sandbox lifetime in this project: one hour. */
export const MAX_SANDBOX_TTL_SECONDS = 3600;

/** Minimum sensible lifetime; anything shorter is almost certainly a mistake. */
export const MIN_SANDBOX_TTL_SECONDS = 60;

/**
 * Default sandbox lifetime: 15 minutes (fleet-agreed 2026-12-11, documented in
 * README). Fifteen minutes covers a realistic work session while bounding the
 * blast radius of a forgotten sandbox at about $0.05 (about $137 a month if one
 * were left on continuously, the figure the README quotes).
 */
export const DEFAULT_SANDBOX_TTL_SECONDS = 900;

/**
 * Specification for a TTL-enforced sandbox. `ttlSeconds` defaults to
 * DEFAULT_SANDBOX_TTL_SECONDS (15 minutes, fleet-agreed): a caller who does
 * not think about lifetime still gets a hard one. Passing an explicit value
 * is the way to run shorter or longer, never longer than one hour.
 */
export const sandboxSpecSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-]*$/, "sandbox name must be kebab-case"),
  vcpuCount: z.number().int().min(1).max(32).default(2),
  memSizeMiB: z.number().int().min(256).max(65536).default(4096),
  ttlSeconds: z
    .number()
    .int()
    .min(MIN_SANDBOX_TTL_SECONDS)
    .max(MAX_SANDBOX_TTL_SECONDS)
    .default(DEFAULT_SANDBOX_TTL_SECONDS),
  /**
   * What the platform does when a sandbox's TTL runs out. "delete" is the
   * default here: a stopped or paused sandbox costs no compute, but its root
   * filesystem is billed for storage until something deletes it, and a client
   * that crashed never gets to do that. Pass "pause" only when something will
   * resume the sandbox.
   */
  onTimeout: z.enum(["pause", "delete"]).default("delete"),
  /**
   * Seconds without a direct process connection before the sandbox's timeout
   * action runs, the same `onTimeout` as for the hard TTL. Zero disables it.
   * Left to the platform unless set; its own default is 30 minutes.
   */
  idleTtlSeconds: z.number().int().min(0).optional(),
  diskId: z.string().regex(/^dsk-[0-9a-f]{16}$/).optional(),
});
export type SandboxSpec = z.infer<typeof sandboxSpecSchema>;

/**
 * Minimal structural interface of the SDK pieces withSandbox needs, so tests
 * can inject fakes. `delete` is optional: a sandbox without it is stopped.
 */
export interface SandboxLike {
  stop(): Promise<unknown>;
  delete?(): Promise<unknown>;
  exec(command: string): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

export interface SandboxFactoryLike {
  create(request: Record<string, unknown>): Promise<SandboxLike>;
}

/**
 * Create a sandbox with a hard lifetime, run `work` against it, and delete it
 * afterwards, including when `work` throws. The TTL is enforced twice: once
 * in the platform request (`maxTtlSeconds`, with the timeout action set to
 * delete unless the spec says pause) and once by the finally block, so
 * neither a crashed client nor a forgotten call leaves a sandbox behind.
 * Mounted disks are kept by the platform when a sandbox is deleted; only the
 * sandbox's own root filesystem goes.
 *
 * Removing the sandbox can fail. When it fails because the sandbox is
 * already gone, the platform answering 404 after a TTL ran out, that counts
 * as removed. For any other failure: if the work fails, its error is the one
 * thrown, with the removal's error on it as `cleanupError`, so the caller
 * can see the sandbox may still exist; if the work succeeds, the removal's
 * error is thrown, since the sandbox is still there.
 *
 * @returns whatever `work` returns
 * @throws ZodError when the spec's TTL is out of range, before anything is created
 */
export async function withSandbox<T>(
  factory: SandboxFactoryLike,
  input: z.input<typeof sandboxSpecSchema>,
  work: (sandbox: SandboxLike) => Promise<T>,
): Promise<T> {
  const spec = sandboxSpecSchema.parse(input);
  const sandbox = await factory.create({
    name: spec.name,
    vcpuCount: spec.vcpuCount,
    memSizeMiB: spec.memSizeMiB,
    maxTtlSeconds: spec.ttlSeconds,
    onTimeout: spec.onTimeout,
    ...(spec.idleTtlSeconds !== undefined ? { idleTtlSeconds: spec.idleTtlSeconds } : {}),
    ...(spec.diskId ? { mounts: [{ disk: spec.diskId }] } : {}),
  });
  let failed = false;
  let workError: (Error & { cleanupError?: unknown }) | undefined;
  try {
    return await work(sandbox);
  } catch (error) {
    failed = true;
    if (error instanceof Error) workError = error;
    throw error;
  } finally {
    // Nothing resumes a sandbox made here, so nothing is kept for later. A
    // sandbox without delete() (an older SDK, or a fake) is stopped instead.
    // The removal can fail. The usual case is a TTL that ran out first and
    // let the platform delete the sandbox: that is a removal, not a failure,
    // and nothing here may turn work that succeeded into a failure that
    // never happened, nor hide why work failed.
    try {
      if (sandbox.delete) await sandbox.delete();
      else await sandbox.stop();
    } catch (cleanupError) {
      if (!alreadyGone(cleanupError)) {
        if (!failed) throw cleanupError;
        if (workError !== undefined) workError.cleanupError = cleanupError;
      }
    }
  }
}

/**
 * True when removing the sandbox failed only because it no longer exists.
 * The platform answers 404, `Sandbox not found`, both to a read and to a
 * second delete (measured on 2026-12-12 by
 * scripts/validation/sandbox-delete-twice-check.mjs).
 */
function alreadyGone(error: unknown): boolean {
  return typeof error === "object" && error !== null && "status" in error && (error as { status?: unknown }).status === 404;
}
