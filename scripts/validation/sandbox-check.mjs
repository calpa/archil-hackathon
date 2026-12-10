import { Archil } from "disk";
import { ARCHIL_API_KEY, ARCHIL_DISK_ID, ARCHIL_REGION } from "./config.mjs";

const client = new Archil({ apiKey: ARCHIL_API_KEY, region: ARCHIL_REGION });
const startedAt = Date.now();
const log = (...args) => console.log(`[+${((Date.now() - startedAt) / 1000).toFixed(0)}s]`, ...args);

log("creating sandbox…");
const sandbox = await client.sandboxes.create({
  name: "lifecycle-test",
  vcpuCount: 2,
  memSizeMiB: 4096,
  mounts: [{ disk: ARCHIL_DISK_ID }],
  // Cost discipline: every sandbox in this repo carries a hard lifetime.
  // See src/sandbox.ts — withSandbox enforces the same contract for application code.
  maxTtlSeconds: 900,
  idleTtlSeconds: 300,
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
await disk.deleteObject("workspace/sandbox-proof.txt");
log("stopped + cleaned. total elapsed:", ((Date.now() - startedAt) / 1000).toFixed(0) + "s");
