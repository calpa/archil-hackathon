// miku 審查探針 v2（2026-12-10，對 db06654 驗過）
// 假 disk 模組：本機暫存根目錄當磁碟，物件 API 讀寫檔案；exec 把命令裡的 /mnt/archil/disk 換成根目錄後
// 交給真的 bash，所以 mkdir、grep、rm -rf 的行為跟磁碟上一樣。不打 Archil API。
// 用法：放到 test/ 之下，執行 npx vitest run test/miku-probe.test.ts --silent=false
//       （vitest 5 預設藏起通過測試的 console.log）
// 性質：log 型探針，沒有 expect，P 開頭的每一行都要人工讀。
// 對應：P1 同毫秒覆寫、P2 與 P21 since 游標、P23 後碼長度、P3 抓全部內文、P4 單筆讀取失敗、
//       P5 disk() 快取、P6 P16 P17 P19 claim 的 rollback 與進行中的鎖、P7 fleetStatus 吞錯、
//       P8 exitCode、P9 P10 強制破鎖、P11 exec 包裝、P12 withSandbox 型別、P13 P14 P14b P18 release、
//       P15 idleTtlSeconds
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { isClaimBreakable } from "../../src/concurrency.ts";
import { FleetWorkspace } from "../../src/fleet.ts";
import { withSandbox } from "../../src/sandbox.ts";
import { parseHandoffKey } from "../../src/schemas.ts";

const LOCK_NAME = "exp1%2Fpipeline.db.lock";
const ARTIFACT = "exp1/pipeline.db";

const h = vi.hoisted(() => ({
  diskRoot: "/mnt/archil/disk",
  lockKey: "memory/locks/exp1%2Fpipeline.db.lock",
  root: "",
  failGetDisk: false,
  /** 物件 key 含這個子字串時讀取失敗 */
  failGetKey: null as string | null,
  /** 物件 key 等於這個值時寫入失敗 */
  failPutKey: null as string | null,
  /** 命令含這個子字串時 exec 拒絕，模擬網路錯誤 */
  failExec: null as string | null,
  /** 命令字串替換，模擬同一個 shell 裡兩道指令之間被搶占 */
  inject: null as { find: string; replace: string } | null,
  /** 命令執行前的掛鉤，模擬兩趟來回之間發生的事 */
  beforeExec: null as ((command: string) => void) | null,
  /** 物件寫入前的掛鉤，模擬 mkdir 成功之後、claim.json 落地之前發生的事 */
  beforePut: null as (() => Promise<void>) | null,
  getCalls: 0,
  hookFires: 0,
}));

// vi.mock 工廠會被提升到靜態 import 之前，拿不到頂層 import 的綁定，只能在工廠裡動態載入內建模組
vi.mock("disk", async () => {
  const { spawnSync } = await import("node:child_process");
  const { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } = await import("node:fs");
  const { dirname, join, relative, sep } = await import("node:path");

  const pathOf = (key: string) => join(h.root, key);
  const listKeys = (prefix: string): string[] => {
    const dir = pathOf(prefix);
    if (!existsSync(dir)) return [];
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]));
    return walk(dir)
      .map((p) => relative(h.root, p).split(sep).join("/"))
      .sort();
  };

  class FakeDisk {
    async putObject(key: string, body: string | Uint8Array) {
      await h.beforePut?.();
      if (key === h.failPutKey) throw new Error("ECONNRESET on put");
      mkdirSync(dirname(pathOf(key)), { recursive: true });
      writeFileSync(pathOf(key), body);
      return {};
    }
    async getObject(key: string) {
      h.getCalls += 1;
      if (h.failGetKey && key.includes(h.failGetKey)) throw new Error("ECONNRESET on get");
      if (!existsSync(pathOf(key))) throw new Error("NoSuchKey 404");
      return new TextEncoder().encode(readFileSync(pathOf(key), "utf8"));
    }
    async listObjects(prefix = "") {
      const keys = listKeys(prefix);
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
        if (h.failExec && command.includes(h.failExec)) throw new Error("ECONNRESET on exec");
        h.beforeExec?.(command);
        const patched = h.inject ? command.replace(h.inject.find, h.inject.replace) : command;
        const r = spawnSync("bash", ["-c", patched.replaceAll(h.diskRoot, h.root)], { encoding: "utf8" });
        return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.status ?? 1 };
      };
    },
  };
});

const CFG = { apiKey: "k", region: "aws-us-east-1", diskId: "dsk-0000000000000000" };
const lockPath = () => join(h.root, h.lockKey);
const ownerOf = async (f: FleetWorkspace) => (await f.artifactOwner(ARTIFACT))?.agent ?? null;
const outcome = (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => `threw: ${String(e)}`);

beforeEach(() => {
  h.root = mkdtempSync(join(tmpdir(), "miku-ws-"));
  h.failGetDisk = false;
  h.failGetKey = null;
  h.failPutKey = null;
  h.failExec = null;
  h.inject = null;
  h.beforeExec = null;
  h.beforePut = null;
  h.getCalls = 0;
  h.hookFires = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(h.root, { recursive: true, force: true });
});

describe("miku review probe v2", () => {
  it("P1 same-millisecond handoff collision", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
    const f = new FleetWorkspace(CFG);
    const [k1, k2] = await Promise.all([
      f.writeHandoff("agent-a", "t1", "first"),
      f.writeHandoff("agent-a", "t1", "second"),
    ]);
    const notes = await f.listHandoffs();
    console.log(`P1 keys_equal=${k1 === k2} notes_kept=${notes.length} contents=${JSON.stringify(notes.map((n) => n.content))}`);
  });

  it("P21 since cursor misses a same-millisecond batch", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
    const f = new FleetWorkspace(CFG);
    await f.writeHandoff("agent-a", "t1", "first");
    const [seen] = await f.listHandoffs();
    if (!seen) throw new Error("no note");
    // 消費者先把游標設成第一筆的 writtenAt，同毫秒的第二筆這時才落地
    await f.writeHandoff("agent-a", "t2", "second");
    const afterCursor = (await f.listHandoffs(seen.writtenAt)).length;
    const onDisk = (await f.listHandoffs()).length;
    console.log(`P21 cursor=${seen.writtenAt} same_ms_notes_on_disk=${onDisk} returned_after_cursor=${afterCursor}`);
  });

  it("P23 handoff suffix shorter than 6 chars makes the note invisible", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
    // (0.5).toString(36) 是 "0.i"，slice(2, 8) 只剩 1 個字
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const f = new FleetWorkspace(CFG);
    const key = await f.writeHandoff("agent-a", "t1", "x");
    const notes = await f.listHandoffs();
    const oldOk = parseHandoffKey("memory/handoffs/2026-12-10T12-00-00-000Z_agent-a_t1.md") !== null;
    const newOk = parseHandoffKey("memory/handoffs/2026-12-10T12-00-00-000Z_agent-a_t1.abc123.md") !== null;
    console.log(
      `P23 key=${key} parse_ok=${parseHandoffKey(key) !== null} notes_listed=${notes.length} old_key_parses=${oldOk} new_key_parses=${newOk}`,
    );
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
    console.log(`P2 writtenAt=${note.writtenAt} cursor(ms)=${cursor} since_at_second_precision=${secondPrecision}`);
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
    console.log(`P3 notes_returned=${out.length} getObject_calls=${h.getCalls}`);
  });

  it("P4 one failing body read", async () => {
    const f = new FleetWorkspace(CFG);
    await f.writeHandoff("agent-a", "t1", "a");
    await f.writeHandoff("agent-a", "t2", "b");
    h.failGetKey = "_agent-a_t1.";
    const result = await f.listHandoffs().then(
      (v) => `resolved notes=${v.map((n) => n.content).join(",")}`,
      (e: unknown) => `rejected: ${String(e)}`,
    );
    console.log(`P4 listHandoffs=${result}`);
  });

  it("P5 transient disks.get failure", async () => {
    const f = new FleetWorkspace(CFG);
    h.failGetDisk = true;
    const first = await outcome(f.checkIn("agent-a", "m", "x"));
    h.failGetDisk = false;
    const same = await outcome(f.checkIn("agent-a", "m", "x"));
    console.log(`P5 first=${first} | same_instance_after_recovery=${same}`);
  });

  it("P6 claim: putObject failure after mkdir rolls the lock back", async () => {
    const f = new FleetWorkspace(CFG);
    h.failPutKey = `${h.lockKey}/claim.json`;
    const first = await outcome(f.claimArtifact(ARTIFACT, "agent-a"));
    const lockLeft = existsSync(lockPath());
    h.failPutKey = null;
    const retry = await f.claimArtifact(ARTIFACT, "agent-b");
    console.log(`P6 first=${first} lock_left_after_rollback=${lockLeft} retry_by_other_acquired=${retry.acquired}`);
  });

  it("P16 rollback itself fails: lock stays and the error gives no hint", async () => {
    const f = new FleetWorkspace(CFG);
    h.failPutKey = `${h.lockKey}/claim.json`;
    h.failExec = "rm -rf";
    const first = await outcome(f.claimArtifact(ARTIFACT, "agent-a"));
    h.failExec = null;
    h.failPutKey = null;
    const lockLeft = existsSync(lockPath());
    const other = await f.claimArtifact(ARTIFACT, "agent-b");
    const own = await f.releaseArtifact(ARTIFACT, "agent-a");
    const forced = await f.releaseArtifact(ARTIFACT, "agent-a", { force: true });
    const after = await f.claimArtifact(ARTIFACT, "agent-b");
    console.log(
      `P16 first=${first} lock_left=${lockLeft} other=${JSON.stringify(other)} own_release_without_force=${own} force_release=${forced} claim_after_force=${after.acquired}`,
    );
  });

  it("P17 rollback removes a lock that was force-broken and re-claimed meanwhile", async () => {
    const f = new FleetWorkspace(CFG);
    h.failPutKey = `${h.lockKey}/claim.json`;
    // A 的 rollback 指令送達之前，B 強制破鎖並重新 claim（這裡直接寫檔模擬 B）
    let bLockBeforeRollback = false;
    h.beforeExec = (command) => {
      if (command !== `rm -rf '${h.diskRoot}/memory/locks/${LOCK_NAME}'`) return;
      h.hookFires += 1;
      mkdirSync(lockPath(), { recursive: true });
      writeFileSync(
        join(lockPath(), "claim.json"),
        JSON.stringify({ path: ARTIFACT, agent: "agent-b", acquiredAt: new Date().toISOString() }, null, 2),
      );
      bLockBeforeRollback = existsSync(lockPath());
    };
    const first = await outcome(f.claimArtifact(ARTIFACT, "agent-a"));
    h.beforeExec = null;
    h.failPutKey = null;
    const bLockSurvives = existsSync(lockPath());
    const c = await f.claimArtifact(ARTIFACT, "agent-c");
    console.log(
      `P17 hook_fires=${h.hookFires} a=${first} b_lock_before_rollback=${bLockBeforeRollback} b_lock_survives=${bLockSurvives} c_acquired=${c.acquired}`,
    );
  });

  it("P19a an in-flight claim is indistinguishable from an orphan lock (tail is fake-only)", async () => {
    const a = new FleetWorkspace(CFG);
    const b = new FleetWorkspace(CFG);
    const c = new FleetWorkspace(CFG);
    // A 的 mkdir 成功之後、claim.json 寫入之前，B 來 claim，並且照孤兒鎖強制清掉
    let bView = "";
    h.beforePut = async () => {
      bView = JSON.stringify(await b.claimArtifact(ARTIFACT, "agent-b"));
      await b.releaseArtifact(ARTIFACT, "agent-b", { force: true });
    };
    const aResult = await a.claimArtifact(ARTIFACT, "agent-a");
    h.beforePut = null;
    const cResult = await c.claimArtifact(ARTIFACT, "agent-c");
    // 尾段取決於平台怎麼把物件 key 對應成 exec 看到的目錄，假磁碟證不了，只供參考
    console.log(
      `P19a b_sees=${bView} a_acquired=${aResult.acquired} fake_only_tail=lock_dir:${existsSync(lockPath())},claim_doc:${await ownerOf(a)},c_acquired:${cResult.acquired}`,
    );
  });

  it("P19b in-flight claim: force-break plus re-claim inside the window tells two agents acquired:true (tail is fake-only)", async () => {
    const a = new FleetWorkspace(CFG);
    const b = new FleetWorkspace(CFG);
    const c = new FleetWorkspace(CFG);
    let fired = false;
    let bView = "";
    let bAcquired = "";
    h.beforePut = async () => {
      if (fired) return;
      fired = true;
      bView = JSON.stringify(await b.claimArtifact(ARTIFACT, "agent-b"));
      await b.releaseArtifact(ARTIFACT, "agent-b", { force: true });
      bAcquired = String((await b.claimArtifact(ARTIFACT, "agent-b")).acquired);
    };
    const aResult = await a.claimArtifact(ARTIFACT, "agent-a");
    h.beforePut = null;
    const cResult = await c.claimArtifact(ARTIFACT, "agent-c");
    // 兩份 claim.json 誰後寫、C 看到什麼，取決於平台與競態，假磁碟證不了，只供參考
    console.log(
      `P19b b_sees=${bView} b_acquired_after_force=${bAcquired} a_acquired=${aResult.acquired} fake_only_tail=claim_doc:${await ownerOf(a)},c_acquired:${cResult.acquired}`,
    );
  });

  it("P7 fleetStatus on transport error", async () => {
    const f = new FleetWorkspace(CFG);
    await f.checkIn("agent-a", "m", "x");
    h.failGetKey = "agents/agent-a/status.json";
    console.log(`P7 fleetStatus=${await outcome(f.fleetStatus())}`);
  });

  it("P8 execInWorkspace on non-zero exit", async () => {
    const f = new FleetWorkspace(CFG);
    const r = await f.execInWorkspace("echo boom >&2; exit 3").then(
      (v) => `resolved exitCode=${v.exitCode} stderr=${JSON.stringify(v.stderr.trim())}`,
      (e: unknown) => `threw: ${String(e)}`,
    );
    console.log(`P8 ${r}`);
  });

  it("P9 force release bypasses a live owner", async () => {
    const f = new FleetWorkspace(CFG);
    await f.claimArtifact(ARTIFACT, "agent-a");
    const r = await f.releaseArtifact(ARTIFACT, "agent-b", { force: true });
    const re = await f.claimArtifact(ARTIFACT, "agent-b");
    console.log(`P9 forced_by_other_agent=${r} then_reclaim_acquired=${re.acquired}`);
  });

  it("P10 claim without checkIn is breakable", async () => {
    const f = new FleetWorkspace(CFG);
    const c = await f.claimArtifact(ARTIFACT, "agent-a");
    const statuses = await f.fleetStatus();
    if (!c.acquired) throw new Error("not acquired");
    const now = new Date(Date.parse(c.claim.acquiredAt) + 301_000);
    console.log(
      `P10 heartbeats=${statuses.length} breakable_after_minAge=${isClaimBreakable(c.claim, null, now, 300_000)}`,
    );
  });

  it("P11 exec wrapper runs locally (bash -c) for demo and edge commands", async () => {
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
      const r = await f.execInWorkspace(cmd, subdir);
      console.log(
        `P11 ${name}: exitCode=${r.exitCode} out=${JSON.stringify(r.stdout.trim().slice(0, 70))} err=${JSON.stringify(r.stderr.trim().slice(0, 80))}`,
      );
    }
  });

  it("P13 releaseArtifact(force) on a never-claimed artifact", async () => {
    const f = new FleetWorkspace(CFG);
    const r = await f.releaseArtifact(ARTIFACT, "agent-a", { force: true });
    console.log(`P13 force_release_of_nothing=${r} (documented as true since db06654)`);
  });

  it("P14 release: ownership check and delete in one exec", async () => {
    const f = new FleetWorkspace(CFG);
    const unclaimed = await f.releaseArtifact(ARTIFACT, "agent-a");
    await f.claimArtifact(ARTIFACT, "agent-a");
    const nonOwner = await f.releaseArtifact(ARTIFACT, "agent-b").then(
      () => "released",
      (e: unknown) => `threw: ${String(e)}`,
    );
    const ownerAfterAttempt = await ownerOf(f);
    const owner = await f.releaseArtifact(ARTIFACT, "agent-a");
    console.log(
      `P14 unclaimed=${unclaimed} non_owner=${nonOwner} owner_after_attempt=${ownerAfterAttempt} owner_release=${owner} owner_after_release=${await ownerOf(f)}`,
    );
  });

  it("P14b release: a force-break sneaks in between grep and rm inside the one exec", async () => {
    const f = new FleetWorkspace(CFG);
    await f.claimArtifact(ARTIFACT, "agent-a");
    const lockDir = `${h.diskRoot}/memory/locks/${LOCK_NAME}`;
    const markerPath = join(h.root, "memory/p14b-marker.txt");
    const bClaim = JSON.stringify({ path: ARTIFACT, agent: "agent-b", acquiredAt: new Date().toISOString() }, null, 2);
    // 在 grep 之後、rm 之前，B 強制破鎖並重新 claim；marker 記下 A 的 rm 之前 B 的鎖在不在
    h.inject = {
      find: "; then rm -rf '",
      replace: `; then rm -rf '${lockDir}'; mkdir '${lockDir}'; printf '%s' '${bClaim}' > '${lockDir}/claim.json'; echo "b_lock_before_a_rm=$( [ -d '${lockDir}' ] && echo present || echo missing )" > '${h.diskRoot}/memory/p14b-marker.txt'; rm -rf '`,
    };
    const a = await f.releaseArtifact(ARTIFACT, "agent-a");
    h.inject = null;
    const marker = existsSync(markerPath) ? readFileSync(markerPath, "utf8").trim() : "hook did not run";
    // C 的 claim 之前先量，之後量到的會是 C 的結果
    const lockAfterA = existsSync(lockPath());
    const ownerAfterA = await ownerOf(f);
    const c = await f.claimArtifact(ARTIFACT, "agent-c");
    console.log(
      `P14b marker=${marker} a_release=${a} lock_after_a_release=${lockAfterA} owner_after_a_release=${ownerAfterA} c_acquired=${c.acquired}`,
    );
  });

  it("P18 claim.json written by another client (compact JSON) blocks the owner's release", async () => {
    const f = new FleetWorkspace(CFG);
    await f.claimArtifact(ARTIFACT, "agent-a");
    // 模擬 Python 或 CLI 客戶端寫出的 claim.json：冒號後面沒有空白
    writeFileSync(
      join(lockPath(), "claim.json"),
      JSON.stringify({ path: ARTIFACT, agent: "agent-a", acquiredAt: new Date().toISOString() }),
    );
    const r = await f.releaseArtifact(ARTIFACT, "agent-a").then(
      (v) => `released=${v}`,
      (e: unknown) => `threw: ${String(e)}`,
    );
    console.log(`P18 owner_release=${r} lock_left=${existsSync(lockPath())}`);
  });

  it("P12 type-level and runtime: withSandbox work can exec", async () => {
    const seen: unknown[] = [];
    await withSandbox(
      {
        create: async () => ({
          stop: async () => {},
          exec: async (c: string) => ({ stdout: c, stderr: "", exitCode: 0 }),
        }),
      },
      { name: "x", ttlSeconds: 60 },
      async (s) => {
        seen.push(await s.exec("ls"));
      },
    );
    console.log(`P12 work_exec_runtime=${JSON.stringify(seen[0])}`);
  });

  it("P15 withSandbox forwards idleTtlSeconds", async () => {
    const requests: Record<string, unknown>[] = [];
    const factory = {
      create: async (request: Record<string, unknown>) => {
        requests.push(request);
        return { stop: async () => {}, exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
      },
    };
    const base = { name: "exp-worker", ttlSeconds: 600 };
    await withSandbox(factory, { ...base, idleTtlSeconds: 300 }, async () => null);
    await withSandbox(factory, { ...base, idleTtlSeconds: 0 }, async () => null);
    await withSandbox(factory, base, async () => null);
    console.log(
      `P15 idle_300_forwarded=${"idleTtlSeconds" in requests[0]!} idle_0_forwarded=${requests[1]!.idleTtlSeconds} absent_when_omitted=${!("idleTtlSeconds" in requests[2]!)}`,
    );
  });
});
