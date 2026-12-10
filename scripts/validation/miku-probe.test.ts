// miku 審查探針（2026-12-10，對 e2b3f12 驗過）：用 vi.mock 的假 disk 模組重現回饋裡的 bug，不打 Archil API。
// 用法：放到 test/ 之下，執行 npx vitest run test/miku-probe.test.ts --silent=false
//       （vitest 5 預設藏起通過測試的 console.log，沒加 --silent=false 看不到 P 開頭的數據）
// 性質：全部是 log 型探針，沒有 expect，修好前後都會通過，要比對 P1 到 P15 的輸出。
//       P12 只給 tsc 看（work 拿不到 exec 是型別錯）。
// 對應：P1 writeHandoff 同毫秒覆寫、P2 since 精度、P3 listHandoffs 抓全部內文、P4 單筆失敗整份 reject、
//       P5 disk() 快取 rejection、P6 孤兒鎖、P7 fleetStatus 吞錯、P8 exitCode 不丟例外、P9 force 不做檢查、
//       P10 無心跳的 claim 可破、P11 exec 包裝在本機 bash 的行為、P12 withSandbox 型別、P13 force 於無主回 true、
//       P14 release 交錯、P15 idleTtlSeconds 被丟棄
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, it, vi } from "vitest";
import { isClaimBreakable } from "../../src/concurrency.ts";
import { FleetWorkspace } from "../../src/fleet.ts";
import { withSandbox } from "../../src/sandbox.ts";

const h = vi.hoisted(() => ({
  store: new Map<string, string>(),
  locks: new Set<string>() as Set<string>,
  failGetDisk: false,
  failPutKey: null as string | null,
  failGetKey: null as string | null,
  execCommands: [] as string[],
  getCalls: 0,
  exitCode: 0,
  beforeRm: null as (() => void) | null,
}));

vi.mock("disk", () => {
  class FakeDisk {
    async putObject(key: string, body: string) {
      if (key === h.failPutKey) throw new Error("ECONNRESET on put");
      h.store.set(key, String(body));
      return {};
    }
    async getObject(key: string) {
      h.getCalls += 1;
      if (key === h.failGetKey) throw new Error("ECONNRESET on get");
      if (!h.store.has(key)) throw new Error("NoSuchKey 404");
      return new TextEncoder().encode(h.store.get(key));
    }
    async listObjects(prefix = "") {
      const keys = [...h.store.keys()].filter((k) => k.startsWith(prefix));
      return {
        objects: keys.map((key) => ({ key, size: 0 })),
        commonPrefixes: [],
        isTruncated: false,
        keyCount: keys.length,
      };
    }
    async *listObjectsPages(prefix = "") {
      yield await this.listObjects(prefix);
    }
  }
  return {
    Archil: class {
      disks = {
        get: async () => {
          if (h.failGetDisk) throw new Error("ECONNRESET on disks.get");
          return new FakeDisk();
        },
      };
      exec = async ({ command }: { command: string }) => {
        h.execCommands.push(command);
        const mk = /mkdir '([^']+)' 2>\/dev\/null/.exec(command);
        if (mk?.[1]) {
          if (h.locks.has(mk[1])) return { stdout: "HELD\n", stderr: "", exitCode: 0 };
          h.locks.add(mk[1]);
          return { stdout: "ACQUIRED\n", stderr: "", exitCode: 0 };
        }
        const rm = /rm -rf '([^']+)'/.exec(command);
        if (rm?.[1]) {
          h.beforeRm?.();
          h.locks.delete(rm[1]);
          return { stdout: "RELEASED\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "boom", exitCode: h.exitCode };
      };
    },
  };
});

const CFG = { apiKey: "k", region: "aws-us-east-1", diskId: "dsk-0000000000000000" };

beforeEach(() => {
  h.store.clear();
  h.locks.clear();
  h.failGetDisk = false;
  h.failPutKey = null;
  h.failGetKey = null;
  h.execCommands.length = 0;
  h.getCalls = 0;
  h.exitCode = 0;
});

describe("miku review probe", () => {
  it("P1 same-millisecond handoff collision", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
    const f = new FleetWorkspace(CFG);
    const [k1, k2] = await Promise.all([
      f.writeHandoff("agent-a", "t1", "first"),
      f.writeHandoff("agent-a", "t1", "second"),
    ]);
    const notes = await f.listHandoffs();
    console.log(
      `P1 keys_equal=${k1 === k2} key=${k1} notes_kept=${notes.length} contents=${JSON.stringify(notes.map((n) => n.content))}`,
    );
    vi.useRealTimers();
  });

  it("P2 since precision", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00.500Z"));
    const f = new FleetWorkspace(CFG);
    await f.writeHandoff("agent-a", "t1", "x");
    const [note] = await f.listHandoffs();
    if (!note) throw new Error("no note");
    const cursor = (await f.listHandoffs(note.writtenAt)).length;
    const secondPrecision = (await f.listHandoffs(note.writtenAt.slice(0, 19) + "Z")).length;
    const earlierMs = (await f.listHandoffs("2026-12-10T12:00:00.000Z")).length;
    console.log(
      `P2 writtenAt=${note.writtenAt} cursor(ms)=${cursor} since_at_second_precision=${secondPrecision} since_earlier_same_second=${earlierMs}`,
    );
    vi.useRealTimers();
  });

  it("P3 listHandoffs body fetch cost", async () => {
    vi.useFakeTimers();
    const base = Date.parse("2026-12-10T12:00:00.000Z");
    const f = new FleetWorkspace(CFG);
    for (let i = 0; i < 5; i++) {
      vi.setSystemTime(new Date(base + i * 1000));
      await f.writeHandoff("agent-a", `t${i}`, `body${i}`);
    }
    h.getCalls = 0;
    const out = await f.listHandoffs("2999-01-01");
    console.log(`P3 notes_returned=${out.length} getObject_calls=${h.getCalls} notes_on_disk=${h.store.size}`);
    vi.useRealTimers();
  });

  it("P4 one failing body read rejects the whole list", async () => {
    const f = new FleetWorkspace(CFG);
    await f.writeHandoff("agent-a", "t1", "a");
    await f.writeHandoff("agent-a", "t2", "b");
    h.failGetKey = [...h.store.keys()][0] ?? "";
    const result = await f.listHandoffs().then(
      () => "resolved",
      (e: unknown) => `rejected: ${String(e)}`,
    );
    console.log(`P4 listHandoffs=${result}`);
  });

  it("P5 transient disks.get failure", async () => {
    const f = new FleetWorkspace(CFG);
    h.failGetDisk = true;
    const first = await f.checkIn("agent-a", "m", "x").then(
      () => "ok",
      (e: unknown) => String(e),
    );
    h.failGetDisk = false;
    const same = await f.checkIn("agent-a", "m", "x").then(
      () => "ok",
      (e: unknown) => String(e),
    );
    const other = await new FleetWorkspace(CFG).checkIn("agent-a", "m", "x").then(
      () => "ok",
      (e: unknown) => String(e),
    );
    console.log(`P5 first=${first} | same_instance_after_recovery=${same} | new_instance=${other}`);
  });

  it("P6 claim: putObject failure after mkdir", async () => {
    const f = new FleetWorkspace(CFG);
    h.failPutKey = "workspace/.locks/exp1%2Fpipeline.db.lock/claim.json";
    const first = await f.claimArtifact("exp1/pipeline.db", "agent-a").then(
      () => "acquired",
      (e: unknown) => `threw: ${String(e)}`,
    );
    h.failPutKey = null;
    const retry = await f.claimArtifact("exp1/pipeline.db", "agent-a");
    const other = await f.claimArtifact("exp1/pipeline.db", "agent-b");
    const owner = await f.artifactOwner("exp1/pipeline.db");
    const released = await f.releaseArtifact("exp1/pipeline.db", "agent-a");
    console.log(
      `P6 first=${first} | retry_by_same=${JSON.stringify(retry)} | by_other=${JSON.stringify(other)} | owner=${JSON.stringify(owner)} | release_without_force=${released}`,
    );
  });

  it("P7 fleetStatus on transport error", async () => {
    const f = new FleetWorkspace(CFG);
    await f.checkIn("agent-a", "m", "x");
    h.failGetKey = "agents/agent-a/status.json";
    let outcome;
    try {
      outcome = `returned ${JSON.stringify(await f.fleetStatus())} (BAD: transport error swallowed)`;
    } catch {
      outcome = "threw (FIXED: transport errors propagate, live agents are never silently dropped)";
    }
    console.log(`P7 statuses_during_network_error=${outcome}`);
  });

  it("P8 execInWorkspace on non-zero exit", async () => {
    const f = new FleetWorkspace(CFG);
    h.exitCode = 1;
    const r = await f.execInWorkspace("exit 1");
    console.log(`P8 resolved_exitCode=${r.exitCode} stderr=${JSON.stringify(r.stderr)}`);
  });

  it("P9 force release bypasses a live owner", async () => {
    const f = new FleetWorkspace(CFG);
    await f.claimArtifact("exp1/pipeline.db", "agent-a");
    const r = await f.releaseArtifact("exp1/pipeline.db", "agent-b", { force: true });
    const re = await f.claimArtifact("exp1/pipeline.db", "agent-b");
    console.log(`P9 forced_by_other_agent=${r} then_reclaim_acquired=${re.acquired}`);
  });

  it("P10 claim without checkIn is breakable", async () => {
    const f = new FleetWorkspace(CFG);
    const c = await f.claimArtifact("exp1/pipeline.db", "agent-a");
    const statuses = await f.fleetStatus();
    if (!c.acquired) throw new Error("not acquired");
    const now = new Date(Date.parse(c.claim.acquiredAt) + 301_000);
    console.log(
      `P10 heartbeats=${statuses.length} breakable_after_minAge=${isClaimBreakable(c.claim, null, now, 300_000)}`,
    );
  });

  it("P11 exec wrapper runs locally (bash -c) for demo and edge commands", async () => {
    const root = mkdtempSync(join(tmpdir(), "miku-ws-"));
    const f = new FleetWorkspace(CFG);
    const act1 = `mkdir -p exp1 && cd exp1 && python3 -c "import sqlite3; db=sqlite3.connect('pipeline.db'); db.execute('create table if not exists raw(id integer primary key, val text)'); db.executemany('insert into raw(val) values (?)', [(f'row{i}',) for i in range(1000)]); db.commit(); print('seeded 1000 rows')" && ls -la pipeline.db`;
    const act2 = `cd exp1 && python3 -c "import sqlite3; db=sqlite3.connect('pipeline.db'); n=db.execute('select count(*) from raw').fetchone()[0]; db.execute('create table if not exists summary(cnt integer, done_at text)'); db.execute(\\"insert into summary values (?, datetime('now'))\\", (n,)); db.commit(); print(f'aggregated {n} rows into summary')"`;
    const cases: Array<[string, string, string]> = [
      ["act1", act1, ""],
      ["act2", act2, ""],
      ["subdir", "pwd", "exp1/sub"],
      ["comment", "echo hi # done", ""],
      ["heredoc", "cat <<'EOF'\nhello } world\nEOF", ""],
      ["background", "sleep 0.1 &", ""],
      ["trailing-backslash", "echo a \\", ""],
      ["brace", "echo 'a}b'", ""],
      ["fail-chain", "false; echo still-ran", ""],
    ];
    for (const [name, cmd, subdir] of cases) {
      h.execCommands.length = 0;
      await f.execInWorkspace(cmd, subdir);
      const wrapped = (h.execCommands[0] ?? "").replaceAll("/mnt/archil/disk", root);
      const r = spawnSync("bash", ["-c", wrapped], { encoding: "utf8" });
      console.log(
        `P11 ${name}: local_exit=${r.status} out=${JSON.stringify((r.stdout ?? "").trim().slice(0, 70))} err=${JSON.stringify((r.stderr ?? "").trim().slice(0, 80))}`,
      );
    }
  });
  it("P13 releaseArtifact(force) on a never-claimed artifact", async () => {
    const f = new FleetWorkspace(CFG);
    const r = await f.releaseArtifact("exp1/pipeline.db", "agent-a", { force: true });
    console.log(`P13 force_release_of_nothing=${r} (docstring says false when there was nothing to release)`);
  });

  it("P14 release TOCTOU: owner read and rm -rf are separate round trips", async () => {
    const f = new FleetWorkspace(CFG);
    await f.claimArtifact("exp1/pipeline.db", "agent-a");
    const lockDir = "/mnt/archil/disk/workspace/.locks/exp1%2Fpipeline.db.lock";
    // 模擬：A 讀完 owner 之後、rm -rf 送達之前，B 強制破鎖並重新 claim
    h.beforeRm = () => {
      h.locks.delete(lockDir);
      h.locks.add(lockDir);
      h.store.set(
        "workspace/.locks/exp1%2Fpipeline.db.lock/claim.json",
        JSON.stringify({
          path: "exp1/pipeline.db",
          agent: "agent-b",
          acquiredAt: new Date().toISOString(),
        }),
      );
    };
    try {
      const released = await f.releaseArtifact("exp1/pipeline.db", "agent-a");
      const ownerAfter = await f.artifactOwner("exp1/pipeline.db");
      const third = await f.claimArtifact("exp1/pipeline.db", "agent-c");
      console.log(
        `P14 a_release=${released} lock_left=${h.locks.has(lockDir)} owner_now=${ownerAfter?.agent} third_agent_acquired=${third.acquired}`,
      );
    } finally {
      h.beforeRm = null;
    }
  });

  it("P12 type-level: withSandbox work cannot exec", () => {
    const richer = {
      create: async () => ({ stop: async () => {}, exec: async (c: string) => ({ stdout: c }) }),
    };
    // 不執行，只給 tsc 看：work 拿到的是 SandboxLike（只有 stop）
    const never = () =>
      withSandbox(richer, { name: "x", ttlSeconds: 60 }, async (s) => {
        // @ts-expect-error -- SandboxLike 沒有 exec
        return s.exec("ls");
      });
    void never;
  });

  it("P15 withSandbox drops idleTtlSeconds", async () => {
    const requests: Record<string, unknown>[] = [];
    const factory = {
      create: async (request: Record<string, unknown>) => {
        requests.push(request);
        return { stop: async () => {} };
      },
    };
    // 多帶平台支援的 idleTtlSeconds：sandboxSpecSchema 沒這個欄位，zod 會靜默剝掉
    const input = { name: "exp-worker", ttlSeconds: 600, idleTtlSeconds: 300 };
    await withSandbox(factory, input, async () => null);
    const sent = requests[0] ?? {};
    console.log(
      `P15 request_keys=${JSON.stringify(Object.keys(sent).sort())} idleTtlSeconds_forwarded=${"idleTtlSeconds" in sent}`,
    );
  });
});
