import { Archil } from "disk";
import { ARCHIL_API_KEY, ARCHIL_DISK_ID, ARCHIL_REGION } from "./config.mjs";

const client = new Archil({ apiKey: ARCHIL_API_KEY, region: ARCHIL_REGION });
const disk = await client.disks.get(ARCHIL_DISK_ID);
const mount = { disks: { disk: { disk: ARCHIL_DISK_ID, conditional: true } } };

const times = [];
for (let i = 0; i < 5; i++) {
  const started = Date.now();
  await client.exec({ ...mount, command: "true" });
  times.push(Date.now() - started);
}
console.log("exec latency (5x trivial):", times.join("ms, ") + "ms");

const buffer = new Uint8Array(1024 * 1024).fill(65);
let started = Date.now();
await disk.putObject("workspace/bench-1mb.bin", buffer);
const writeMs = Date.now() - started;
started = Date.now();
const back = await disk.getObject("workspace/bench-1mb.bin");
const readMs = Date.now() - started;
console.log(`object API 1MB: write ${writeMs}ms (${(1024 / writeMs * 1000 / 1024).toFixed(1)} MB/s), read ${readMs}ms (${(1024 / readMs * 1000 / 1024).toFixed(1)} MB/s), integrity: ${back.byteLength === buffer.byteLength}`);

const result = await client.exec({
  ...mount,
  command: "dd if=/dev/zero of=/mnt/archil/disk/workspace/ddtest bs=1M count=50 2>&1 | tail -1; dd if=/mnt/archil/disk/workspace/ddtest of=/dev/null bs=1M 2>&1 | tail -1; rm /mnt/archil/disk/workspace/ddtest",
});
console.log("in-exec disk throughput:", result.stdout.trim().replace(/\n/g, " | "));

await disk.deleteObject("workspace/bench-1mb.bin");
console.log("bench file cleaned");
