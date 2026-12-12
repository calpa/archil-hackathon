import { Archil } from "disk";
import { ARCHIL_API_KEY, ARCHIL_DISK_ID, ARCHIL_REGION } from "./config.mjs";

const client = new Archil({ apiKey: ARCHIL_API_KEY, region: ARCHIL_REGION });
const startedAt = Date.now();
const log = (...args) => console.log(`[+${((Date.now() - startedAt) / 1000).toFixed(0)}s]`, ...args);

// A name of its own for this run. The account is shared, and a kept sandbox
// with the same name, an old one left stopped, makes the platform refuse
// the name with 409.
const name = `lifecycle-check-${Date.now().toString(36)}`;
log("creating sandbox", name, "…");
const sandbox = await client.sandboxes.create({
  name,
  vcpuCount: 2,
  memSizeMiB: 4096,
  mounts: [{ disk: ARCHIL_DISK_ID }],
  // Cost discipline: every sandbox in this repo carries a hard lifetime and
  // is deleted when it is over; a stopped or paused one still costs storage.
  // See src/sandbox.ts: withSandbox enforces the same contract for application code.
  maxTtlSeconds: 900,
  idleTtlSeconds: 300,
  onTimeout: "delete",
});
log("created", sandbox.id, "status:", sandbox.status);

const writeResult = await sandbox.exec("echo 'sandbox-write-test' > /mnt/archil/workspace/sandbox-proof.txt && cat /mnt/archil/workspace/sandbox-proof.txt");
log("write+read in sandbox:", writeResult.stdout.trim(), "exit", writeResult.exitCode);

await sandbox.stop();
log("stopped, status:", (await client.sandboxes.get(sandbox.id)).status ?? "n/a");

const disk = await client.disks.get(ARCHIL_DISK_ID);
const proof = new TextDecoder().decode(await disk.getObject("workspace/sandbox-proof.txt"));
log("persistence proof via object API:", JSON.stringify(proof.trim()));

await sandbox.start();
log("restarted");
const readResult = await sandbox.exec("cat /mnt/archil/workspace/sandbox-proof.txt");
log("re-read after restart:", readResult.stdout.trim());

await sandbox.stop();
// The check is done with the sandbox: delete it, so nothing is left behind.
// Its root filesystem goes. The mounted disk is expected to stay, and the
// proof file on it is read back here to make that a measurement.
await sandbox.delete();
const afterDelete = new TextDecoder().decode(await disk.getObject("workspace/sandbox-proof.txt"));
if (afterDelete !== proof) {
  throw new Error("the proof file on the mounted disk changed after the sandbox was deleted");
}
log("mounted disk still readable after the sandbox is deleted:", JSON.stringify(afterDelete.trim()));
await disk.deleteObject("workspace/sandbox-proof.txt");
log("deleted + cleaned. total elapsed:", ((Date.now() - startedAt) / 1000).toFixed(0) + "s");
