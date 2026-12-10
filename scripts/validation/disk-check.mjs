import { Archil } from "disk";
import { hostname } from "node:os";
import { ARCHIL_API_KEY, ARCHIL_DISK_ID, ARCHIL_REGION } from "./config.mjs";

const client = new Archil({ apiKey: ARCHIL_API_KEY, region: ARCHIL_REGION });

const disk = await client.disks.get(ARCHIL_DISK_ID);
console.log("disk:", disk.name, "| region:", disk.region ?? "?", "| status ok");

const stamp = `Written by ${hostname()} at ${new Date().toISOString()}\n`;
await disk.putObject("workspace/archil-check.txt", stamp);
await disk.putObject("memory/first-note.md", `# Archil persistence check\n\n${stamp}`);
console.log("object API write: ok");

const back = new TextDecoder().decode(await disk.getObject("workspace/archil-check.txt"));
console.log("readback match:", back === stamp);

const started = Date.now();
const result = await client.exec({
  disks: { disk: { disk: ARCHIL_DISK_ID, conditional: true } },
  command: "cat /mnt/archil/disk/workspace/archil-check.txt && echo '---' && ls /mnt/archil/disk/ && uname -sr",
});
console.log(`exec exit ${result.exitCode} in ${Date.now() - started}ms:`);
console.log(result.stdout.trim());
