/**
 * TTL-enforced sandbox lifecycle.
 *
 * Cost validation showed the real cost killer of this architecture is sandbox
 * lifetime: a 2 vCPU / 4 GiB sandbox left running 24/7 costs about $137/month,
 * while every validation round so far cost less than $0.01 combined. The rule
 * of this module is simple: no code path may create a sandbox without a hard
 * lifetime, and every sandbox is stopped when its work is done.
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
 * Specification for a TTL-enforced sandbox. `ttlSeconds` is required — unlike
 * the platform API, this project treats a missing lifetime as a bug.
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
    .max(MAX_SANDBOX_TTL_SECONDS),
  onTimeout: z.enum(["pause", "delete"]).default("pause"),
  /** Seconds without a direct process connection before the platform pauses the sandbox. Zero disables. */
  idleTtlSeconds: z.number().int().min(0).optional(),
  diskId: z.string().regex(/^dsk-[0-9a-f]{16}$/).optional(),
});
export type SandboxSpec = z.infer<typeof sandboxSpecSchema>;

/** Minimal structural interface of the SDK pieces withSandbox needs, so tests can inject fakes. */
export interface SandboxLike {
  stop(): Promise<unknown>;
  exec(command: string): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

export interface SandboxFactoryLike {
  create(request: Record<string, unknown>): Promise<SandboxLike>;
}

/**
 * Create a sandbox with a hard lifetime, run `work` against it, and stop it
 * afterwards — including when `work` throws. The TTL is enforced twice: once
 * in the platform request (`maxTtlSeconds`) and once by the finally-stop, so
 * neither a crashed client nor a forgotten call can leak cost.
 *
 * @returns whatever `work` returns
 * @throws ZodError when the spec has no valid TTL, before anything is created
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
  try {
    return await work(sandbox);
  } finally {
    await sandbox.stop();
  }
}
