// claim 審查探針 v8（2026-12-11，對 6b30831 驗過；claim 是候選目錄加 python3 os.rename，不依賴 GNU coreutils，mac 可直接跑）
// 假 disk 模組：本機暫存根目錄當磁碟，物件 API 讀寫檔案；exec 把命令裡的 /mnt/archil/disk 換成根目錄後
// 交給真的 bash，所以 mkdir、mv、grep、rm -rf 的行為跟磁碟上一樣。不打 Archil API。
// 用法：放到 test/ 之下，執行 npx vitest run test/claim-probe.test.ts --silent=false
//       （vitest 5 預設藏起通過測試的 console.log）
// 性質：log 型探針，沒有 expect，P 開頭的每一行都要人工讀。
//       有掛鉤或注入的案（P14b、P24、P25、P27）同一行都帶觸發證據；假磁碟證不了的尾段標 fake_only。
// 對應：P1 P21 P23 P2 P3 handoff、P4 P5 P7 P8 讀取與快取、P9 P10 強制破鎖、P11 exec 包裝、
//       P12 P15 withSandbox、P13 P14 P14b P18 P24 P27 release、P19 P25 P26 claim
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
  /** 命令字串替換，模擬同一個 shell 裡兩道指令之間發生的事，或指令內部失敗 */
  inject: null as { find: string; replace: string } | null,
  /** 第二個替換點，雙重交錯用；疊在第一個之後 */
  inject2: null as { find: string; replace: string } | null,
  /** 命令執行前的掛鉤，模擬兩趟來回之間發生的事 */
  beforeExec: null as ((command: string) => void) | null,
  /** 物件寫入前的掛鉤 */
  beforePut: null as (() => Promise<void>) | null,
  getCalls: 0,
  putCalls: 0,
  execCalls: 0,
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
      h.putCalls += 1;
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
        h.execCalls += 1;
        if (h.failExec && command.includes(h.failExec)) throw new Error("ECONNRESET on exec");
        h.beforeExec?.(command);
        const once = h.inject ? command.replace(h.inject.find, h.inject.replace) : command;
        const patched = h.inject2 ? once.replace(h.inject2.find, h.inject2.replace) : once;
        const r = spawnSync("bash", ["-c", patched.replaceAll(h.diskRoot, h.root)], {
          encoding: "utf8",
          env: { ...process.env },
        });
        return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.status ?? 1 };
      };
    },
  };
});

const CFG = { apiKey: "k", region: "aws-us-east-1", diskId: "dsk-0000000000000000" };
const lockPath = () => join(h.root, h.lockKey);
const lockDir = () => `${h.diskRoot}/memory/locks/${LOCK_NAME}`;
const markerPath = () => join(h.root, "memory/p-marker.txt");
/** 直接讀鎖目錄裡的 owner 檔，不經物件 API */
const lockOwnerText = () => (existsSync(join(lockPath(), "owner")) ? readFileSync(join(lockPath(), "owner"), "utf8").trim() : null);
const leftovers = () => readdirSync(join(h.root, "memory/locks")).filter((n) => n.includes(".releasing-")).length;
/** 還沒發布的候選目錄數 */
const candLeft = () => readdirSync(join(h.root, "memory/locks")).filter((n) => n.includes(".claiming-")).length;
const marker = () => (existsSync(markerPath()) ? readFileSync(markerPath(), "utf8").trim().split("\n").join(" | ") : "hook did not run");
const ownerOf = async (f: FleetWorkspace) => (await f.artifactOwner(ARTIFACT))?.agent ?? null;
const outcome = (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => `threw: ${String(e)}`);
const claimJson = (agent: string) => JSON.stringify({ path: ARTIFACT, agent, acquiredAt: new Date().toISOString() });
/** 先清掉原路徑，再以 agent 重新 claim（模擬 force 破鎖加重領），並把當下原路徑的 owner 寫進 marker */
const reclaimSnippet = (agent: string) =>
  `rm -rf '${lockDir()}'; mkdir '${lockDir()}' && printf '%s' '${agent}' > '${lockDir()}/owner' && ` +
  `printf '%s' '${claimJson(agent)}' > '${lockDir()}/claim.json'; ` +
  `echo "path_owner=$(cat '${lockDir()}/owner' 2>/dev/null)" >> '${h.diskRoot}/memory/p-marker.txt'; `;
/** release 指令：grep 驗過身分之後、mv 之前 */
const afterPreCheck = (agent: string) => ({ find: "2>/dev/null && [ ! -e '", replace: `2>/dev/null; ${reclaimSnippet(agent)}[ ! -e '` });
/** release 指令：grep 驗身分之前 */
const beforeCheck = (caller: string, agent: string) => ({
  find: `if grep -Fxq '${caller}'`,
  replace: `if ${reclaimSnippet(agent)}grep -Fxq '${caller}'`,
});

beforeEach(() => {
  h.root = mkdtempSync(join(tmpdir(), "claim-ws-"));
  h.failGetDisk = false;
  h.failGetKey = null;
  h.failPutKey = null;
  h.failExec = null;
  h.inject = null;
  h.inject2 = null;
  h.beforeExec = null;
  h.beforePut = null;
  h.getCalls = 0;
  h.putCalls = 0;
  h.execCalls = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(h.root, { recursive: true, force: true });
});

describe("claim review probe v8", () => {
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

  it("P23 handoff suffix is always 6 chars", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
    // 0.5 以前會讓 toString(36).slice(2, 8) 只剩 1 個字
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const f = new FleetWorkspace(CFG);
    const key = await f.writeHandoff("agent-a", "t1", "x");
    const notes = await f.listHandoffs();
    console.log(`P23 key=${key} suffix_len=${key.slice(key.lastIndexOf(".") - 6, key.lastIndexOf(".")).length} parse_ok=${parseHandoffKey(key) !== null} notes_listed=${notes.length}`);
  });

  it("P2 since precision", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00.500Z"));
    const f = new FleetWorkspace(CFG);
    await f.writeHandoff("agent-a", "t1", "x");
    const [note] = await f.listHandoffs();
    if (!note) throw new Error("no note");
    const cursor = (await f.listHandoffs(note.writtenAt)).length;
    console.log(`P2 writtenAt=${note.writtenAt} cursor(ms)=${cursor}`);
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
    const out = await f.listHandoffs("2999-01-01T00:00:00.000Z");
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

  it("P19 claim is one exec: mkdir, owner, claim.json together", async () => {
    const f = new FleetWorkspace(CFG);
    const r = await f.claimArtifact(ARTIFACT, "agent-a");
    // 假磁碟裡 exec 寫的檔案立刻被物件 API 讀到；真實平台是否如此要 live 驗證
    console.log(
      `P19 acquired=${r.acquired} exec_calls=${h.execCalls} put_calls=${h.putCalls} owner_file=${lockOwnerText()} owner_read_via_object_api=${await ownerOf(f)} (fake_only)`,
    );
  });

  it("P25a candidate write fails (claim.json write fails)", async () => {
    const f = new FleetWorkspace(CFG);
    // 這一版起 claim.json 由 python3 從 base64 寫出，字串結尾變成 "<base64>' 2>/dev/null; then if [ ! -e '"；注入點跟著移到那裡
    h.inject = { find: "' 2>/dev/null; then if [ ! -e '", replace: `' 2>/dev/null && { echo injected-25a > '${h.diskRoot}/memory/p-marker.txt'; false; }; then if [ ! -e '` };
    // c28b82d 起，候選目錄寫失敗印 ERROR：client 丟例外，只清自己的候選目錄
    const first = await outcome(f.claimArtifact(ARTIFACT, "agent-a"));
    h.inject = null;
    // 後續動作之前先量，之後量到的是別人 claim 之後的狀態
    const dirLeft = existsSync(lockPath());
    const candAfter = candLeft();
    const retry = await f.claimArtifact(ARTIFACT, "agent-a");
    console.log(
      `P25a marker=${marker()} first=${first} lock_dir_left_after_rollback=${dirLeft} cand_left_after_failure=${candAfter} same_agent_retry_acquired=${retry.acquired}`,
    );
  });

  it("P30 a source holding a quote and a command stays data: claim.json comes from base64, nothing else runs", async () => {
    const f = new FleetWorkspace(CFG);
    const source = `kb/x.md'; echo INJECTED > '${h.diskRoot}/memory/p-injected.txt; echo '`;
    const r = await f.claimArtifact(ARTIFACT, "agent-a", { machine: "laptop-1", source });
    const injected = existsSync(join(h.root, "memory/p-injected.txt"));
    const onDisk = existsSync(join(lockPath(), "claim.json")) ? readFileSync(join(lockPath(), "claim.json"), "utf8") : null;
    console.log(
      `P30 acquired=${String(r.acquired)} injected_file_exists=${injected} claim_json_byte_equal=${onDisk === JSON.stringify(r.acquired ? r.claim : null)} exec_calls=${h.execCalls}`,
    );
  });

  it("P25b candidate write fails (owner write fails)", async () => {
    const f = new FleetWorkspace(CFG);
    h.inject = { find: `&& printf '%s' 'agent-a' > '`, replace: `&& { echo injected-25b > '${h.diskRoot}/memory/p-marker.txt'; false; } && printf '%s' 'agent-a' > '` };
    const first = await outcome(f.claimArtifact(ARTIFACT, "agent-a"));
    h.inject = null;
    // 後續動作之前先量，之後量到的是別人 claim 之後的狀態
    const dirLeft = existsSync(lockPath());
    const candAfter = candLeft();
    const byOther = await f.claimArtifact(ARTIFACT, "agent-b");
    console.log(
      `P25b marker=${marker()} first=${first} lock_dir_left_after_rollback=${dirLeft} cand_left_after_failure=${candAfter} other_acquired=${byOther.acquired}`,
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

  it("P31 force with expected: the claim changes hands after the check and before the removal", async () => {
    // 判斷（讀 owner、看 fleet status）跟刪除是兩趟來回：這裡在刪除那個 exec 一開始換掉鎖，看 force 會不會刪到新的活鎖
    const later = "2026-12-11T17:00:00.000Z";
    const reclaimFirst = (agent: string, at: string) => ({
      find: "if grep -Fxq '",
      replace:
        `rm -rf '${lockDir()}'; mkdir '${lockDir()}' && printf '%s' '${agent}' > '${lockDir()}/owner' && ` +
        `printf '%s' '${JSON.stringify({ path: ARTIFACT, agent, acquiredAt: at })}' > '${lockDir()}/claim.json'; if grep -Fxq '`,
    });
    const f = new FleetWorkspace(CFG);
    const first = await f.claimArtifact(ARTIFACT, "agent-a");
    if (!first.acquired) throw new Error("P31 setup: the first claim was not acquired");
    const judgedNow = async () => {
      const owner = await f.artifactOwner(ARTIFACT);
      if (owner === null) throw new Error("P31 setup: no claim on record");
      return { agent: owner.agent, acquiredAt: owner.acquiredAt };
    };
    const force = (expected: { agent: string; acquiredAt: string }) => f.releaseArtifact(ARTIFACT, "agent-c", { force: true, expected });

    // a. 對照：中間沒事發生
    const a = await outcome(force(await judgedNow()));
    const aLeft = existsSync(lockPath());

    // b. 同一個人重新 claim（時間換了）
    const again = await f.claimArtifact(ARTIFACT, "agent-a");
    h.inject = reclaimFirst("agent-a", later);
    const b = await outcome(force(await judgedNow()));
    h.inject = null;
    const bLeft = existsSync(lockPath());
    const bOwner = await f.artifactOwner(ARTIFACT);

    // c. 別人拿到新的 claim
    h.inject = reclaimFirst("agent-b", later);
    const c = await outcome(force(await judgedNow()));
    h.inject = null;
    const cLeft = existsSync(lockPath());
    const cOwner = await f.artifactOwner(ARTIFACT);
    console.log(
      `P31 a_unchanged=${a} a_lock_left=${aLeft} | b_same_owner_later=${b} b_lock_left=${bLeft} b_owner_after=${bOwner?.agent}@${bOwner?.acquiredAt.slice(11, 19)} | c_other_agent=${c} c_lock_left=${cLeft} c_owner_after=${cOwner?.agent} first_claim_acquired=${first.acquired} second_claim_acquired=${again.acquired}`,
    );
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
    console.log(`P13 force_release_of_nothing=${r} (documented as true)`);
  });

  it("P14 release: unclaimed, non-owner, owner", async () => {
    const f = new FleetWorkspace(CFG);
    const unclaimed = await f.releaseArtifact(ARTIFACT, "agent-a");
    await f.claimArtifact(ARTIFACT, "agent-a");
    const nonOwner = await f.releaseArtifact(ARTIFACT, "agent-b").then(
      () => "released",
      (e: unknown) => `threw: ${String(e)}`,
    );
    const ownerAfterAttempt = lockOwnerText();
    const leftoversAfterAttempt = leftovers();
    const owner = await f.releaseArtifact(ARTIFACT, "agent-a");
    console.log(
      `P14 unclaimed=${unclaimed} non_owner=${nonOwner} lock_owner_after_attempt=${ownerAfterAttempt} leftovers_after_attempt=${leftoversAfterAttempt} owner_release=${owner} owner_after_release=${await ownerOf(f)} leftovers=${leftovers()}`,
    );
  });

  it("P14b owner releases; a force-break plus re-claim lands between the pre-check and the mv", async () => {
    const f = new FleetWorkspace(CFG);
    await f.claimArtifact(ARTIFACT, "agent-a");
    h.inject = afterPreCheck("agent-b");
    // 564f3cb 起，mv 之後在 relDir 再驗一次：不是自己的就還原，client 丟例外
    const a = await f.releaseArtifact(ARTIFACT, "agent-a").then(
      () => "released",
      (e: unknown) => `threw: ${String(e)}`,
    );
    h.inject = null;
    const pathOwner = lockOwnerText();
    const c = await f.claimArtifact(ARTIFACT, "agent-c");
    console.log(`P14b marker=${marker()} a_release=${a} lock_owner_now=${pathOwner} c_acquired=${c.acquired} leftovers=${leftovers()}`);
  });

  it("P14c owner releases; B re-claims before the mv and C claims before the restore (double interleaving)", async () => {
    const f = new FleetWorkspace(CFG);
    await f.claimArtifact(ARTIFACT, "agent-a");
    h.inject = afterPreCheck("agent-b");
    // 再驗失敗的分支：原路徑仍空才還原；在還原之前讓 C 佔住原路徑
    h.inject2 = { find: "else if [ ! -e '", replace: `else ${reclaimSnippet("agent-c")}if [ ! -e '` };
    const a = await f.releaseArtifact(ARTIFACT, "agent-a").then(
      () => "released",
      (e: unknown) => `threw: ${String(e)}`,
    );
    h.inject = null;
    h.inject2 = null;
    const pathOwner = lockOwnerText();
    console.log(
      `P14c marker=${marker()} a_release=${a} lock_owner_now=${pathOwner} leftovers_with_stranded_lock=${leftovers()}`,
    );
  });

  it("P24 non-owner calls release; a third agent claims right before the ownership check", async () => {
    const a = new FleetWorkspace(CFG);
    const b = new FleetWorkspace(CFG);
    const c = new FleetWorkspace(CFG);
    const aResult = await a.claimArtifact(ARTIFACT, "agent-a");
    h.inject = beforeCheck("agent-b", "agent-c");
    const bResult = await b.releaseArtifact(ARTIFACT, "agent-b").then(
      () => "released",
      (e: unknown) => `threw: ${String(e)}`,
    );
    h.inject = null;
    const pathOwner = lockOwnerText();
    const cResult = await c.claimArtifact(ARTIFACT, "agent-c");
    console.log(
      `P24 marker=${marker()} a_was_told_acquired=${aResult.acquired} b_release=${bResult} lock_owner_now=${pathOwner} c_acquired=${cResult.acquired} leftovers=${leftovers()}`,
    );
  });

  it("P27 releasing dir name collides with a leftover: release refuses instead of nesting", async () => {
    // Math.random 回 0 時 randomSuffix(8) 是 aaaaaaaa，可以造出同名的殘留目錄
    vi.spyOn(Math, "random").mockReturnValue(0);
    const f = new FleetWorkspace(CFG);
    await f.claimArtifact(ARTIFACT, "agent-a");
    // 模擬上一次 release 在 mv 之後、rm 之前死掉留下的目錄
    mkdirSync(join(h.root, "memory/locks", `${LOCK_NAME}.releasing-aaaaaaaa`), { recursive: true });
    const first = await f.releaseArtifact(ARTIFACT, "agent-a");
    const ownerAtRoot = existsSync(join(lockPath(), "owner"));
    const nestedOwner = existsSync(join(lockPath(), LOCK_NAME, "owner"));
    const second = await f.releaseArtifact(ARTIFACT, "agent-a");
    console.log(
      `P27 a_release=${first} owner_file_at_lock_root=${ownerAtRoot} nested_owner_file=${nestedOwner} second_attempt=${second}`,
    );
  });

  it("P18 owner file written with a trailing newline (other client style)", async () => {
    const f = new FleetWorkspace(CFG);
    await f.claimArtifact(ARTIFACT, "agent-a");
    writeFileSync(join(lockPath(), "owner"), "agent-a\n");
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
  it("P28a another agent claims normally while a claim is still in its candidate directory (there is no lock to break yet)", async () => {
    const f = new FleetWorkspace(CFG);
    h.inject = { find: "then if [ ! -e '", replace: `then ${reclaimSnippet("agent-b")}if [ ! -e '` };
    const a = await f.claimArtifact(ARTIFACT, "agent-a");
    // 後續動作之前先量
    const ownerFile = lockOwnerText();
    const claimAgent = await ownerOf(f);
    const candAfter = candLeft();
    h.inject = null;
    const bRelease = await outcome(f.releaseArtifact(ARTIFACT, "agent-b"));
    console.log(
      `P28a marker=${marker()} a_acquired=${a.acquired} a_sees_owner=${a.acquired ? "n/a" : JSON.stringify(a.owner)} owner_file_after=${ownerFile} claim_via_object_api=${claimAgent} b_release_without_force=${bRelease} cand_left=${candAfter}`,
    );
  });

  it("P28b same interleave, then the first claimer's owner write fails: only its own candidate is removed", async () => {
    const f = new FleetWorkspace(CFG);
    h.inject = { find: "memory/locks'; rm -rf '", replace: `memory/locks'; ${reclaimSnippet("agent-b")}rm -rf '` };
    // 第一個 claimer 的 owner 寫入失敗，走到候選目錄的 else 分支
    h.inject2 = { find: `&& printf '%s' 'agent-a' > '`, replace: `&& false && printf '%s' 'agent-a' > '` };
    const a = await outcome(f.claimArtifact(ARTIFACT, "agent-a"));
    h.inject = null;
    h.inject2 = null;
    // 後續動作之前先量
    const bLockSurvives = lockOwnerText() === "agent-b";
    const claimAgent = await ownerOf(f);
    const candAfter = candLeft();
    const c = await f.claimArtifact(ARTIFACT, "agent-c");
    console.log(
      `P28b marker=${marker()} a=${a} b_lock_survives=${bLockSurvives} claim_via_object_api=${claimAgent} c_acquired=${c.acquired} cand_left=${candAfter}`,
    );
  });

  it("P29c publish step fails while nobody holds the lock (locks dir made read-only)", async () => {
    const f = new FleetWorkspace(CFG);
    h.inject = { find: "then if [ ! -e '", replace: `then chmod 555 '${h.diskRoot}/memory/locks' && echo injected-29c > '${h.diskRoot}/memory/p-marker.txt'; if [ ! -e '` };
    const a = await outcome(f.claimArtifact(ARTIFACT, "agent-a"));
    h.inject = null;
    // 後續動作之前先量：沒有人持有鎖
    const lockExists = existsSync(lockPath());
    const candAfterFailure = candLeft();
    chmodSync(join(h.root, "memory/locks"), 0o755);
    const retry = await f.claimArtifact(ARTIFACT, "agent-a");
    console.log(
      `P29c marker=${marker()} a=${a} lock_exists=${lockExists} cand_left_after_failure=${candAfterFailure} retry_acquired_after_chmod_back=${retry.acquired}`,
    );
  });

  it("P29d mixed versions: a legacy mkdir-first claimant's empty lock dir exists before the pre-check", async () => {
    const f = new FleetWorkspace(CFG);
    // 舊版 client 已經 mkdir 出空的鎖目錄，還沒寫 owner
    h.inject = { find: "then if [ ! -e '", replace: `then mkdir '${lockDir()}' 2>/dev/null && echo legacy_mkdir > '${h.diskRoot}/memory/p-marker.txt'; if [ ! -e '` };
    // 發布之後，舊版 client 接著把自己的 owner 與 claim.json 寫進同一個目錄
    h.inject2 = { find: "then echo ACQUIRED; else rm -rf '", replace: `then printf '%s' 'legacy' > '${lockDir()}/owner' && printf '%s' '${claimJson("legacy")}' > '${lockDir()}/claim.json' && echo legacy_acquired > '${h.diskRoot}/memory/p-marker.txt'; echo ACQUIRED; else rm -rf '` };
    const a = await f.claimArtifact(ARTIFACT, "agent-a");
    h.inject = null;
    h.inject2 = null;
    console.log(
      `P29d marker=${marker()} a_acquired=${a.acquired} owner_file_after=${lockOwnerText()} claim_via_object_api=${await ownerOf(f)} cand_left=${candLeft()}`,
    );
  });

  it("P29e mixed versions, residual window: a legacy mkdir lands between the pre-check and the mv", async () => {
    const f = new FleetWorkspace(CFG);
    h.inject = { find: "] && python3 -c", replace: `] && mkdir '${lockDir()}' 2>/dev/null && python3 -c` };
    // 發布之後，舊版 client 接著把自己的 owner 與 claim.json 寫進同一個目錄
    h.inject2 = { find: "then echo ACQUIRED; else rm -rf '", replace: `then printf '%s' 'legacy' > '${lockDir()}/owner' && printf '%s' '${claimJson("legacy")}' > '${lockDir()}/claim.json' && echo legacy_acquired > '${h.diskRoot}/memory/p-marker.txt'; echo ACQUIRED; else rm -rf '` };
    const a = await f.claimArtifact(ARTIFACT, "agent-a");
    h.inject = null;
    h.inject2 = null;
    console.log(
      `P29e marker=${marker()} a_acquired=${a.acquired} owner_file_after=${lockOwnerText()} claim_via_object_api=${await ownerOf(f)} cand_left=${candLeft()}`,
    );
  });

  it("P29f contention disappears between the failed publish and the post-check", async () => {
    const f = new FleetWorkspace(CFG);
    // 發布前 B 已經持有，所以預先檢查過不了
    h.inject = { find: "then if [ ! -e '", replace: `then ${reclaimSnippet("agent-b")}if [ ! -e '` };
    // 清掉候選目錄之後、檢查鎖路徑之前，B 放掉了鎖
    h.inject2 = { find: "2>/dev/null; if [ -e '", replace: `2>/dev/null; rm -rf '${lockDir()}' && echo b_released >> '${h.diskRoot}/memory/p-marker.txt'; if [ -e '` };
    const a = await outcome(f.claimArtifact(ARTIFACT, "agent-a"));
    h.inject = null;
    h.inject2 = null;
    const retry = await f.claimArtifact(ARTIFACT, "agent-a");
    console.log(
      `P29f marker=${marker()} a=${a} retry_acquired=${retry.acquired} owner_after_retry=${lockOwnerText()} cand_left=${candLeft()}`,
    );
  });
});
