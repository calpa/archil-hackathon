/**
 * Tests for TTL-enforced sandbox lifecycle. The factory is a fake — these
 * tests verify the contract (TTL required, always stopped) without touching
 * the platform.
 */
import { describe, expect, it } from "vitest";
import { DEFAULT_SANDBOX_TTL_SECONDS, MAX_SANDBOX_TTL_SECONDS, sandboxSpecSchema, withSandbox, type SandboxLike } from "../src/sandbox.ts";

interface FakeCall {
  request: Record<string, unknown>;
}

function fakeFactory() {
  const calls: FakeCall[] = [];
  let stopCount = 0;
  const factory = {
    async create(request: Record<string, unknown>): Promise<SandboxLike> {
      calls.push({ request });
      return {
        async stop() {
          stopCount += 1;
        },
        async exec() {
          return { stdout: "", stderr: "", exitCode: 0 };
        },
      };
    },
  };
  return { factory, calls, stops: () => stopCount };
}

const base = { name: "exp-worker", ttlSeconds: 600 };

describe("sandboxSpecSchema", () => {
  it("defaults a missing TTL to the fleet-agreed fifteen minutes", () => {
    const parsed = sandboxSpecSchema.safeParse({ name: "exp-worker" });
    expect(parsed.success && parsed.data.ttlSeconds).toBe(900);
  });
  it("rejects lifetimes above the project cap", () => {
    expect(sandboxSpecSchema.safeParse({ ...base, ttlSeconds: MAX_SANDBOX_TTL_SECONDS + 1 }).success).toBe(false);
  });
  it("rejects absurdly short lifetimes", () => {
    expect(sandboxSpecSchema.safeParse({ ...base, ttlSeconds: 30 }).success).toBe(false);
  });
  it("applies defaults for compute shape and timeout action", () => {
    const spec = sandboxSpecSchema.parse(base);
    expect(spec.vcpuCount).toBe(2);
    expect(spec.memSizeMiB).toBe(4096);
    expect(spec.onTimeout).toBe("pause");
  });
});

describe("withSandbox", () => {
  it("passes the TTL to the platform as maxTtlSeconds", async () => {
    const { factory, calls } = fakeFactory();
    await withSandbox(factory, base, async () => "done");
    expect(calls[0]?.request.maxTtlSeconds).toBe(600);
    expect(calls[0]?.request.onTimeout).toBe("pause");
  });
  it("stops the sandbox after successful work", async () => {
    const { factory, stops } = fakeFactory();
    const result = await withSandbox(factory, base, async () => 42);
    expect(result).toBe(42);
    expect(stops()).toBe(1);
  });
  it("stops the sandbox even when work throws", async () => {
    const { factory, stops } = fakeFactory();
    await expect(
      withSandbox(factory, base, async () => {
        throw new Error("work failed");
      }),
    ).rejects.toThrow("work failed");
    expect(stops()).toBe(1);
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
  });
});

describe("withSandbox idle passthrough", () => {
  it("forwards idleTtlSeconds to the platform when given", async () => {
    const { factory, calls } = fakeFactory();
    await withSandbox(factory, { ...base, idleTtlSeconds: 120 }, async () => null);
    expect(calls[0]?.request.idleTtlSeconds).toBe(120);
  });
});
