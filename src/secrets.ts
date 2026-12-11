/**
 * Secret detection for everything the fleet CLI writes to the shared disk.
 *
 * A hit means "stop and look", not "this is certainly a credential": the CLI
 * refuses the whole write and names the rule and the line, so a human decides.
 * The rules are deliberately broad; the cost of a false stop is one shortened
 * file, the cost of a miss is a credential on a shared disk.
 *
 * Next to the blocking rules there is one reporting rule: any run of 20 or
 * more alphanumeric characters is listed for the writer to look at one by one.
 * It never blocks, because commit hashes and long file names are ordinary text.
 */
import { CliError } from "./cli.ts";

export interface SecretHit {
  rule: string;
  line: number;
}

export interface ReviewToken {
  line: number;
  /** The first four characters and the length, never the whole run. */
  preview: string;
}

interface Rule {
  name: string;
  pattern: RegExp;
}

const RULES: readonly Rule[] = [
  { name: "private-key-block", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "archil-key", pattern: /\bkey-[A-Za-z0-9][A-Za-z0-9_-]{15,}/ },
  { name: "openai-key", pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/ },
  { name: "anthropic-key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: "github-token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})/ },
  { name: "huggingface-token", pattern: /\bhf_[A-Za-z0-9]{30,}/ },
  { name: "google-api-key", pattern: /\bAIza[0-9A-Za-z_-]{35}/ },
  { name: "aws-access-key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "slack-token", pattern: /\bxox[abpr]-[A-Za-z0-9-]{10,}/ },
  { name: "telegram-bot-token", pattern: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/ },
  {
    name: "assigned-secret",
    pattern:
      /\b[A-Z][A-Z0-9_]*(?:API_KEY|API_TOKEN|SECRET|PASSWORD|PASSWD|ACCESS_TOKEN|PRIVATE_TOKEN)\s*=\s*["']?[^\s"']{12,}/,
  },
];

const LONG_RUN = /[A-Za-z0-9_-]{20,}/g;

/** Values that are template text, not credentials: an example file must not be refused. */
const PLACEHOLDER = /^(?:replace|your|<|\$\{|xxx|changeme|example|todo|dummy|fake)/i;

/** Report every rule that matches, with the 1-based line it matched on. */
export function findSecrets(text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  text.split("\n").forEach((line, index) => {
    for (const rule of RULES) {
      const match = rule.pattern.exec(line);
      if (!match) continue;
      if (rule.name === "assigned-secret") {
        const value = match[0].slice(match[0].indexOf("=") + 1).replace(/^["'\s]+/, "");
        if (PLACEHOLDER.test(value)) continue;
      }
      hits.push({ rule: rule.name, line: index + 1 });
    }
  });
  return hits;
}

/** Runs of 20 or more alphanumeric characters, for the writer to look at; the preview never shows the whole run. */
export function findLongTokens(text: string): ReviewToken[] {
  const found: ReviewToken[] = [];
  text.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(LONG_RUN)) {
      found.push({ line: index + 1, preview: `${match[0].slice(0, 4)}…(${match[0].length})` });
    }
  });
  return found;
}

/** A NUL byte in the leading sample is the practical test for "not text". */
export function looksBinary(body: Uint8Array): boolean {
  return body.subarray(0, 8000).includes(0);
}

/** Strict UTF-8 decode: anything that is not valid UTF-8 returns null. */
export function decodeText(body: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return null;
  }
}

/**
 * Scan any content, binary included: every rule is an ASCII shape, so the bytes
 * are read as Latin-1 and a token is found in a binary file as well.
 */
export function findSecretsInBytes(body: Uint8Array): SecretHit[] {
  return findSecrets(new TextDecoder("latin1").decode(body));
}

/** Long runs in text-like content; binary content has none to report. */
export function findLongTokensInBytes(body: Uint8Array): ReviewToken[] {
  if (looksBinary(body)) return [];
  const text = decodeText(body);
  return text === null ? [] : findLongTokens(text);
}

/** The reason the CLI prints when refusing content, e.g. `secret rule "github-token" on line 12`. */
export function describeHits(hits: readonly SecretHit[]): string {
  return hits.map((hit) => `secret rule "${hit.rule}" on line ${hit.line}`).join(", ");
}

/** Refuse text that carries a secret; `what` names the field or object in the message. Nothing is written. */
export function refuseSecrets(text: string, what: string): void {
  const hits = findSecrets(text);
  if (hits.length > 0) throw new CliError(`refused, nothing written: ${what}: ${describeHits(hits)}`);
}

const CONTROL = /[\x00-\x08\x0b\x0c\x0d-\x1f\x7f-\x9f]/g;

/**
 * Text read from the disk, with every control character except newline and tab
 * shown as its escape (`\x1b`), so a file cannot drive the terminal it is printed on.
 */
export function escapeControl(text: string): string {
  return text.replace(CONTROL, (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`);
}
