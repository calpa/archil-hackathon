/**
 * The command `claimArtifact` sends to exec. The claim document carries a
 * source, which is free text, so it has to travel as base64 and must never
 * appear in the shell string. The captured command is also run by a real local
 * bash with the disk root pointed at a temporary directory. No Archil API is
 * called.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ commands: [] as string[], root: "", run: false }));

vi.mock("disk", () => ({
  Archil: class {
    disks = {
      get: async () => ({
        getObject: async () => new Uint8Array(),
        listObjects: async () => ({ objects: [], commonPrefixes: [] }),
        putObject: async () => undefined,
      }),
    };
    exec = async ({ command }: { command: string }) => {
      fake.commands.push(command);
      if (!fake.run) return { stdout: "ACQUIRED", stderr: "", exitCode: 0 };
      const result = spawnSync("bash", ["-c", command.replaceAll("/mnt/archil/disk", fake.root)], { encoding: "utf8" });
      return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", exitCode: result.status ?? 1 };
    };
  },
}));

import { FleetWorkspace } from "../src/fleet.ts";

const CONFIG = { apiKey: "k", region: "aws-us-east-1", diskId: "dsk-0000000000000000" };
const PATH = "exp1/pipeline.db";
const LOCK = "memory/locks/exp1%2Fpipeline.db.lock";
const SOURCE = `kb/x.md'; echo INJECTED > '/mnt/archil/disk/memory/p-injected.txt'; echo '`;

describe("the command claimArtifact sends", () => {
  beforeEach(() => {
    fake.commands.length = 0;
    fake.run = false;
  });

  afterEach(() => {
    fake.run = false;
    if (fake.root) rmSync(fake.root, { recursive: true, force: true });
    fake.root = "";
  });

  it("carries the claim as base64, and nowhere as text", async () => {
    const result = await new FleetWorkspace(CONFIG).claimArtifact(PATH, "agent-a", { machine: "laptop-1", source: SOURCE });
    const command = fake.commands.at(-1)!;
    expect(result.acquired).toBe(true);
    if (!result.acquired) return;
    expect(command).toContain(Buffer.from(JSON.stringify(result.claim), "utf8").toString("base64"));
    expect(command).not.toContain(SOURCE);
    expect(command).not.toContain("INJECTED");
    expect(command).not.toContain("kb/x.md");
    expect(command).toContain(`printf '%s' 'agent-a' >`);
  });

  it("run by a real bash: the claim is written byte for byte and nothing from the source runs", async () => {
    fake.root = mkdtempSync(join(tmpdir(), "tsugite-claim-"));
    fake.run = true;
    const result = await new FleetWorkspace(CONFIG).claimArtifact(PATH, "agent-a", { machine: "laptop-1", source: SOURCE });
    expect(result.acquired).toBe(true);
    expect(existsSync(join(fake.root, "memory/p-injected.txt"))).toBe(false);
    expect(readFileSync(join(fake.root, LOCK, "owner"), "utf8")).toBe("agent-a");
    if (!result.acquired) return;
    expect(readFileSync(join(fake.root, LOCK, "claim.json"), "utf8")).toBe(JSON.stringify(result.claim));
    expect(JSON.parse(readFileSync(join(fake.root, LOCK, "claim.json"), "utf8"))).toMatchObject({ source: SOURCE, machine: "laptop-1" });
  });
});
