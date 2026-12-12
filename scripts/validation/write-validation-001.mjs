import { Archil } from "disk";
import { ARCHIL_API_KEY, ARCHIL_DISK_ID, ARCHIL_REGION } from "./config.mjs";

const client = new Archil({ apiKey: ARCHIL_API_KEY, region: ARCHIL_REGION });
const disk = await client.disks.get(ARCHIL_DISK_ID);

const note = `# Archil validation 001: initial benchmark (2026-12-09)

## Environment
- Developer-plan disk in aws-us-east-1
- Remote client on a Taiwan network connection

## Results
| Measurement | Value | Interpretation |
| --- | --- | --- |
| exec latency, five trivial commands | 297-302 ms | Acceptable for agent tool calls |
| object API write of 1 MB | 3.6 s (0.3 MB/s) | Suitable only for small control-plane files |
| object API read of 1 MB | 30 s (0.03 MB/s) | Bulk reads should not use the remote object API |
| disk write inside exec | 238 MB/s | Fast local-path access from the execution environment |
| disk read inside exec | 2.5 GB/s | Very fast, helped by local caching |

## Architectural conclusion
Run compute-heavy work inside exec or a sandbox. Use the object API for small coordination artifacts such as session notes, memory entries, and state files. Large files should be produced or downloaded inside the execution environment rather than uploaded from outside.

## Cost
This round used about eight exec calls and several object operations, far below the validation budget.
`;

await disk.putObject("memory/validation-001-benchmark.md", note);
console.log("validation-001 written to memory/");
