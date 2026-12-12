import { Archil } from "disk";
import { ARCHIL_API_KEY, ARCHIL_DISK_ID, ARCHIL_REGION } from "./config.mjs";

const client = new Archil({ apiKey: ARCHIL_API_KEY, region: ARCHIL_REGION });
const disk = await client.disks.get(ARCHIL_DISK_ID);

await disk.putObject("memory/validation-002-sandbox-lifecycle.md", `# Archil validation 002: sandbox lifecycle (2026-12-09)

The full lifecycle completed in about 14 seconds:
- create to running: about 2 seconds for a 2 vCPU / 4 GiB sandbox
- write inside the sandbox and read it back: immediately consistent
- stop, then read through the object API: persistence confirmed
- restart and read again: data still present
- stop releases the exclusive mount

Architectural conclusion: sandbox startup is cheap enough for a use-and-stop workflow, so agents do not need long-lived sandboxes. Exclusive plain mounts also imply one writer at a time; concurrent agents need conditional mounts or separate disks.
`);

console.log("validation-002 written");
