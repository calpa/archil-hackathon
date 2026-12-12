/**
 * Contract tests for the mirror planner: what is skipped, what is refused, and
 * how a local path becomes an object key. Uses a throwaway directory on disk.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_MIRROR_LIMITS, planMirror } from "../src/mirror.ts";

const encoder = new TextEncoder();
const sha256 = (text: string): string => createHash("sha256").update(encoder.encode(text)).digest("hex");

let root: string;
const write = (relPath: string, body: string | Uint8Array): void => {
  const file = path.join(root, relPath);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
};

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "tsugite-mirror-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("planMirror", () => {
  it("maps files to keys under the prefix in a deterministic order", () => {
    write("b.md", "second\n");
    write("a.md", "first\n");
    write("nested/deep/c.md", "third\n");
    const plan = planMirror(root, "kb/github-mirror/team");
    expect(plan.refused).toEqual([]);
    expect(plan.files.map((file) => file.key)).toEqual([
      "kb/github-mirror/team/a.md",
      "kb/github-mirror/team/b.md",
      "kb/github-mirror/team/nested/deep/c.md",
    ]);
    expect(plan.files[0]?.sha256).toBe(sha256("first\n"));
    expect(plan.files[0]?.bytes).toBe(6);
  });

  it("skips dot files, version control, dependencies, build output, and symlinks", () => {
    write("keep.md", "kept\n");
    write(".hidden.md", "dot file\n");
    write(".env", "SECRET=value\n");
    write(".git/config", "[core]\n");
    write("node_modules/pkg/index.js", "module\n");
    write("dist/out.js", "built\n");
    symlinkSync(path.join(root, "keep.md"), path.join(root, "link.md"));
    const plan = planMirror(root, "p");
    expect(plan.refused).toEqual([]);
    expect(plan.files.map((file) => file.relPath)).toEqual(["keep.md"]);
  });

  it("refuses, with a reason, anything that must not reach the shared disk", () => {
    write("secret.md", `token ghp_${"a".repeat(36)}\n`);
    write("data.bin", new Uint8Array([1, 0, 2]));
    write("latin.txt", new Uint8Array([0xe9, 0x74, 0xe9]));
    write("empty.md", "");
    write("with space.md", "name the key cannot hold\n");
    const plan = planMirror(root, "p");
    expect(plan.files).toEqual([]);
    const reasons = Object.fromEntries(plan.refused.map((refusal) => [refusal.relPath, refusal.reason]));
    expect(reasons["secret.md"]).toBe('secret rule "github-token" on line 1');
    expect(reasons["data.bin"]).toBe("the file is not text");
    expect(reasons["latin.txt"]).toBe("the file is not UTF-8");
    expect(reasons["empty.md"]).toBe("the file is empty");
    expect(reasons["with space.md"]).toBe("the file name has characters an object key does not allow");
  });

  it("plans nested directories and stays within the default limits", () => {
    write("keep.md", "kept\n");
    write("new/note.md", "new\n");
    const plan = planMirror(root, "kb/github-mirror/team");
    expect(plan.files.map((file) => file.key)).toEqual(["kb/github-mirror/team/keep.md", "kb/github-mirror/team/new/note.md"]);
    expect(DEFAULT_MIRROR_LIMITS.maxFiles).toBeGreaterThan(plan.files.length);
  });

  it("enforces the size and count limits", () => {
    write("a.md", "aaaa\n");
    write("b.md", "bbbb\n");
    const tooBig = planMirror(root, "p", { ...DEFAULT_MIRROR_LIMITS, maxFileBytes: 4 });
    expect(tooBig.files).toEqual([]);
    expect(tooBig.refused.map((refusal) => refusal.reason)).toEqual([
      "the file is larger than the limit of 4 bytes",
      "the file is larger than the limit of 4 bytes",
    ]);
    const tooMuch = planMirror(root, "p", { ...DEFAULT_MIRROR_LIMITS, maxTotalBytes: 7 });
    expect(tooMuch.files.map((file) => file.relPath)).toEqual(["a.md"]);
    expect(tooMuch.refused).toEqual([{ relPath: "b.md", reason: "the mirror would exceed 7 bytes in total" }]);
    const tooMany = planMirror(root, "p", { ...DEFAULT_MIRROR_LIMITS, maxFiles: 1 });
    expect(tooMany.files.map((file) => file.relPath)).toEqual(["a.md"]);
    expect(tooMany.refused).toEqual([{ relPath: "b.md", reason: "more than 1 files" }]);
  });

  it("plans nothing for a directory with no mirrorable file", () => {
    write(".only-dot.md", "x\n");
    expect(planMirror(root, "p")).toEqual({ files: [], refused: [] });
  });
});
