/**
 * Mirror planner: turns a local directory into the list of objects to write.
 *
 * A mirror is one-way (the repo stays the source of truth) and text-only.
 * Every file that cannot be mirrored safely is refused with a reason, and the
 * caller writes nothing when there is a single refusal: a partial mirror would
 * look complete to the next reader.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { decodeText, describeHits, findSecrets, looksBinary } from "./secrets.ts";

export interface MirrorLimits {
  maxFileBytes: number;
  maxTotalBytes: number;
  maxFiles: number;
}

export const DEFAULT_MIRROR_LIMITS: MirrorLimits = {
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 20 * 1024 * 1024,
  maxFiles: 500,
};

export interface MirrorFile {
  relPath: string;
  key: string;
  bytes: number;
  sha256: string;
  body: Uint8Array;
}

export interface MirrorRefusal {
  relPath: string;
  reason: string;
}

export interface MirrorPlan {
  files: MirrorFile[];
  refused: MirrorRefusal[];
}

const SKIP_DIRS = [".git", "node_modules", ".venv", "__pycache__", "dist", "build"];
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

function* walk(dir: string, rel: string): Generator<string> {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.includes(entry.name)) yield* walk(path.join(dir, entry.name), childRel);
    } else if (entry.isFile()) {
      yield childRel;
    }
  }
}

function planFile(root: string, relPath: string, prefix: string, maxFileBytes: number): MirrorFile | MirrorRefusal {
  const refuse = (reason: string): MirrorRefusal => ({ relPath, reason });
  const segments = relPath.split("/");
  if (segments.some((segment) => !SAFE_SEGMENT.test(segment))) {
    return refuse("the file name has characters an object key does not allow");
  }
  const body = new Uint8Array(readFileSync(path.join(root, ...segments)));
  if (body.byteLength > maxFileBytes) return refuse(`the file is larger than the limit of ${maxFileBytes} bytes`);
  if (body.byteLength === 0) return refuse("the file is empty");
  if (looksBinary(body)) return refuse("the file is not text");
  const text = decodeText(body);
  if (text === null) return refuse("the file is not UTF-8");
  const hits = findSecrets(text);
  if (hits.length > 0) return refuse(describeHits(hits));
  return {
    relPath,
    key: `${prefix}/${relPath}`,
    bytes: body.byteLength,
    sha256: createHash("sha256").update(body).digest("hex"),
    body,
  };
}

/**
 * Plan a mirror of `root` under `prefix`.
 * Dot files and dot directories, `.git`, dependency and build directories, and symlinks are skipped.
 */
export function planMirror(root: string, prefix: string, limits: MirrorLimits = DEFAULT_MIRROR_LIMITS): MirrorPlan {
  const files: MirrorFile[] = [];
  const refused: MirrorRefusal[] = [];
  let total = 0;
  for (const relPath of walk(root, "")) {
    if (files.length >= limits.maxFiles) {
      refused.push({ relPath, reason: `more than ${limits.maxFiles} files` });
      continue;
    }
    const planned = planFile(root, relPath, prefix, limits.maxFileBytes);
    if ("reason" in planned) {
      refused.push(planned);
      continue;
    }
    total += planned.bytes;
    if (total > limits.maxTotalBytes) {
      refused.push({ relPath, reason: `the mirror would exceed ${limits.maxTotalBytes} bytes in total` });
      continue;
    }
    files.push(planned);
  }
  return { files, refused };
}
