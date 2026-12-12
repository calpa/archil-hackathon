/**
 * Tests for TTL-enforced sandbox lifecycle. The factory is a fake: these
 * tests verify the contract (a hard TTL, delete on timeout, always deleted
 * after the work) without touching the platform.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_SANDBOX_TTL_SECONDS, MAX_SANDBOX_TTL_SECONDS, sandboxSpecSchema, withSandbox, type SandboxLike } from "../src/sandbox.ts";

interface FakeCall {
  request: Record<string, unknown>;
}

/**
 * A factory whose sandboxes count how often they are stopped and deleted,
 * and can be told that stopping or deleting fails.
 */
function fakeFactory({ canDelete = true, deleteFails = false, deleteAlreadyGone = false, stopFails = false }: { canDelete?: boolean; deleteFails?: boolean; deleteAlreadyGone?: boolean; stopFails?: boolean } = {}) {
  const calls: FakeCall[] = [];
  let stopCount = 0;
  let deleteCount = 0;
  const factory = {
    async create(request: Record<string, unknown>): Promise<SandboxLike> {
      calls.push({ request });
      const sandbox: SandboxLike = {
        async stop() {
          stopCount += 1;
          if (stopFails) throw new Error("stop failed");
        },
        async exec() {
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      };
      if (canDelete) {
        sandbox.delete = async () => {
          deleteCount += 1;
          if (deleteFails) throw new Error("delete failed");
          // What the platform answers for a sandbox it deleted itself.
          if (deleteAlreadyGone) throw Object.assign(new Error("Sandbox not found"), { status: 404, code: "not_found" });
        };
      }
      return sandbox;
    },
  };
  return { factory, calls, stops: () => stopCount, deletes: () => deleteCount };
}

const base = { name: "exp-worker", ttlSeconds: 600 };

describe("sandboxSpecSchema", () => {
  it("defaults a missing TTL to the fleet-agreed fifteen minutes", () => {
    const parsed = sandboxSpecSchema.safeParse({ name: "exp-worker" });
    expect(parsed.success && parsed.data.ttlSeconds).toBe(DEFAULT_SANDBOX_TTL_SECONDS);
  });
  it("rejects lifetimes above the project cap", () => {
    expect(sandboxSpecSchema.safeParse({ ...base, ttlSeconds: MAX_SANDBOX_TTL_SECONDS + 1 }).success).toBe(false);
  });
  it("rejects absurdly short lifetimes", () => {
    expect(sandboxSpecSchema.safeParse({ ...base, ttlSeconds: 30 }).success).toBe(false);
  });
  it("applies defaults for compute shape and the timeout action", () => {
    const spec = sandboxSpecSchema.parse(base);
    expect(spec.vcpuCount).toBe(2);
    expect(spec.memSizeMiB).toBe(4096);
    // A paused sandbox costs storage until something deletes it, and a
    // client that crashed never does: so it is deleted when its TTL ends.
    expect(spec.onTimeout).toBe("delete");
  });
  it("keeps pause when the caller asks for it", () => {
    expect(sandboxSpecSchema.parse({ ...base, onTimeout: "pause" }).onTimeout).toBe("pause");
  });
  it("rejects any other timeout action", () => {
    expect(sandboxSpecSchema.safeParse({ ...base, onTimeout: "keep" }).success).toBe(false);
  });
});

describe("withSandbox", () => {
  it("passes the TTL to the platform as maxTtlSeconds, with delete on timeout", async () => {
    const { factory, calls } = fakeFactory();
    await withSandbox(factory, base, async () => "done");
    expect(calls[0]?.request.maxTtlSeconds).toBe(600);
    expect(calls[0]?.request.onTimeout).toBe("delete");
  });
  it("passes pause on timeout when the spec asks for it", async () => {
    const { factory, calls } = fakeFactory();
    await withSandbox(factory, { ...base, onTimeout: "pause" }, async () => null);
    expect(calls[0]?.request.onTimeout).toBe("pause");
  });
  it("deletes the sandbox after successful work", async () => {
    const { factory, deletes, stops } = fakeFactory();
    const result = await withSandbox(factory, base, async () => 42);
    expect(result).toBe(42);
    expect(deletes()).toBe(1);
    expect(stops()).toBe(0);
  });
  it("deletes the sandbox even when work throws", async () => {
    const { factory, deletes, stops } = fakeFactory();
    await expect(
      withSandbox(factory, base, async () => {
        throw new Error("work failed");
      }),
    ).rejects.toThrow("work failed");
    expect(deletes()).toBe(1);
    expect(stops()).toBe(0);
  });
  it("throws when the sandbox cannot be removed after successful work", async () => {
    const { factory, deletes } = fakeFactory({ deleteFails: true });
    await expect(withSandbox(factory, base, async () => "done")).rejects.toThrow("delete failed");
    expect(deletes()).toBe(1);
  });
  it("counts the sandbox as removed when the platform already deleted it", async () => {
    const { factory, deletes } = fakeFactory({ deleteAlreadyGone: true });
    await expect(withSandbox(factory, base, async () => "done")).resolves.toBe("done");
    expect(deletes()).toBe(1);
  });
  it("keeps the work's error alone when the platform already deleted the sandbox", async () => {
    const { factory } = fakeFactory({ deleteAlreadyGone: true });
    const error = await withSandbox(factory, base, async () => {
      throw new Error("work failed");
    }).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("work failed");
    expect((error as Error & { cleanupError?: unknown }).cleanupError).toBeUndefined();
  });
  it("keeps the work's error when the sandbox cannot be removed either, and says so on it", async () => {
    const { factory } = fakeFactory({ deleteFails: true });
    const error = await withSandbox(factory, base, async () => {
      throw new Error("work failed");
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("work failed");
    expect(((error as Error & { cleanupError?: unknown }).cleanupError as Error).message).toBe("delete failed");
  });
  it("keeps the work's error when the sandbox cannot be stopped either", async () => {
    const { factory } = fakeFactory({ canDelete: false, stopFails: true });
    const error = await withSandbox(factory, base, async () => {
      throw new Error("work failed");
    }).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("work failed");
    expect(((error as Error & { cleanupError?: unknown }).cleanupError as Error).message).toBe("stop failed");
  });
  it("throws when the sandbox cannot be stopped after successful work", async () => {
    const { factory } = fakeFactory({ canDelete: false, stopFails: true });
    await expect(withSandbox(factory, base, async () => null)).rejects.toThrow("stop failed");
  });
  it("stops the sandbox when it cannot be deleted", async () => {
    const { factory, deletes, stops } = fakeFactory({ canDelete: false });
    await withSandbox(factory, base, async () => null);
    expect(stops()).toBe(1);
    expect(deletes()).toBe(0);
  });
  it("creates nothing when the spec is invalid", async () => {
    const { factory, calls } = fakeFactory();
    await expect(withSandbox(factory, { ...base, ttlSeconds: 10 }, async () => null)).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
  it("mounts the shared disk only when a diskId is given", async () => {
    const { factory, calls } = fakeFactory();
    await withSandbox(factory, { ...base, diskId: "dsk-0000000000000000" }, async () => null);
    expect(calls[0]?.request.mounts).toEqual([{ disk: "dsk-0000000000000000" }]);
    await withSandbox(factory, base, async () => null);
    expect(calls[1]?.request.mounts).toBeUndefined();
  });
});

describe("withSandbox idle passthrough", () => {
  it("forwards idleTtlSeconds to the platform when given", async () => {
    const { factory, calls } = fakeFactory();
    await withSandbox(factory, { ...base, idleTtlSeconds: 120 }, async () => null);
    expect(calls[0]?.request.idleTtlSeconds).toBe(120);
  });
});
