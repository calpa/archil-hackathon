/**
 * Contract tests for secrets.ts: the rules that stop a write before it reaches the shared disk,
 * and the one reporting rule that never stops it.
 * Every value below is synthetic; no real credential appears here.
 */
import { describe, expect, it } from "vitest";
import {
  decodeText,
  describeHits,
  escapeControl,
  findLongTokens,
  findLongTokensInBytes,
  findSecrets,
  findSecretsInBytes,
  looksBinary,
} from "../src/secrets.ts";

const encoder = new TextEncoder();

describe("findSecrets", () => {
  it("names the rule and the line for each credential shape", () => {
    // Synthetic values, built from letters outside the hex alphabet: a fixture shaped like a
    // real key (for example `key-` followed by 32 hex characters) trips GitHub push protection.
    const cases: Array<[string, string]> = [
      ["archil-key", "key-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"],
      ["openai-key", "sk-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"],
      ["anthropic-key", "sk-ant-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"],
      ["github-token", `ghp_${"a".repeat(36)}`],
      ["github-token", `github_pat_${"a".repeat(30)}`],
      ["huggingface-token", `hf_${"a".repeat(34)}`],
      ["google-api-key", `AIza${"a".repeat(35)}`],
      ["aws-access-key", `AKIA${"A".repeat(16)}`],
      ["slack-token", `xoxb-${"a".repeat(20)}`],
      ["telegram-bot-token", `123456789:${"a".repeat(35)}`],
      ["private-key-block", "-----BEGIN RSA PRIVATE KEY-----"],
      ["assigned-secret", "DEPLOY_API_TOKEN=abcdefghijklmnop1234"],
      ["assigned-secret", 'DB_PASSWORD = "abcdefghijklmnop1234"'],
    ];
    for (const [rule, line] of cases) {
      expect(
        findSecrets(line).map((hit) => hit.rule),
        line,
      ).toContain(rule);
    }
  });

  it("reports the 1-based line the match is on", () => {
    const text = "first line is clean\nsecond line has ghp_" + "a".repeat(36);
    expect(findSecrets(text)).toEqual([{ rule: "github-token", line: 2 }]);
  });

  it("lets ordinary prose and template values through", () => {
    const clean = [
      "Set ARCHIL_API_KEY in the environment before running the demo.",
      "An Archil key starts with key- and is 36 characters long.",
      "ARCHIL_API_KEY=replace-with-your-archil-api-key",
      "ARCHIL_DISK_ID=dsk-0123456789abcdef0123",
      "The token was rotated; see the runbook for the steps.",
    ].join("\n");
    expect(findSecrets(clean)).toEqual([]);
  });
});

describe("describeHits", () => {
  it("reads as one reason per hit", () => {
    expect(describeHits([{ rule: "github-token", line: 12 }, { rule: "archil-key", line: 14 }])).toBe(
      'secret rule "github-token" on line 12, secret rule "archil-key" on line 14',
    );
  });
});

describe("byte helpers", () => {
  it("treats a NUL byte in the leading sample as binary", () => {
    expect(looksBinary(encoder.encode("plain text\n"))).toBe(false);
    expect(looksBinary(new Uint8Array([65, 0, 66]))).toBe(true);
  });

  it("returns null for bytes that are not UTF-8", () => {
    expect(decodeText(encoder.encode("繁體中文"))).toBe("繁體中文");
    expect(decodeText(new Uint8Array([0xff, 0xfe]))).toBeNull();
  });

  it("finds a token in binary content too: every rule is an ASCII shape", () => {
    const binary = new Uint8Array([0x89, 0x00, ...encoder.encode(`ghp_${"a".repeat(36)}`), 0x00]);
    expect(findSecretsInBytes(binary)).toHaveLength(1);
    expect(findSecretsInBytes(encoder.encode(`ghp_${"a".repeat(36)}`))).toHaveLength(1);
    expect(findSecretsInBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]))).toEqual([]);
  });
});

describe("findLongTokens", () => {
  it("lists every run of 20 or more characters by line, as a preview and a length, never the run itself", () => {
    const sha = "0b4b9d3739b7efb40ec4786b6704c279868c3bf5";
    const name = "a_file_name_with_underscores_and_dashes_too";
    const text = `short words only here\ncommit ${sha} merged\nand ${name}.md`;
    expect(findLongTokens(text)).toEqual([
      { line: 2, preview: `0b4b…(${sha.length})` },
      { line: 3, preview: `a_fi…(${name.length})` },
    ]);
  });

  it("finds nothing in ordinary prose or in binary content", () => {
    expect(findLongTokens("the pipeline finished and the notes are in the folder")).toEqual([]);
    expect(findLongTokensInBytes(new Uint8Array([0, ...encoder.encode("x".repeat(40))]))).toEqual([]);
  });
});

describe("escapeControl", () => {
  it("shows every control character except newline and tab as its escape, and leaves the rest alone", () => {
    expect(escapeControl("a\x1b[2Jb\x07c\x7fd\u009be\tf\rg\n")).toBe("a\\x1b[2Jb\\x07c\\x7fd\\x9be\tf\\x0dg\n");
    expect(escapeControl("plain 繁體中文 text, 100%\n")).toBe("plain 繁體中文 text, 100%\n");
  });
});
