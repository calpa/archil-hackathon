import { Archil } from "disk";
import { ARCHIL_API_KEY, ARCHIL_DISK_ID, ARCHIL_REGION } from "./config.mjs";

const client = new Archil({ apiKey: ARCHIL_API_KEY, region: ARCHIL_REGION });
const disk = await client.disks.get(ARCHIL_DISK_ID);

await disk.putObject("memory/validation-004-branches-architecture.md", `# Archil validation 004: branch/checkpoint architecture (2026-12-09)

## Findings
1. The SDK exposes createBranch and listBranches on Disk, but no general programmatic createCheckpoint for mounted disks.
2. Checkpoints are created either through the CLI on a mounted filesystem or automatically for a sandbox root disk when the sandbox stops.
3. The shared disk used in this project is a mounted collaboration disk, not a sandbox root disk, so it should not be treated as the primary checkpointable experiment layer.
4. Measured checkpoint and branch creation were about 13 ms and 33 ms, independent of disk size.
5. archil diff can produce a git-compatible diff between checkpoints, which is useful for auditing agent changes.

## Architectural conclusion: two layers
- Shared mounted disk: cross-machine workspace and handoff coordination
- Sandbox root disk: forkable, checkpointable experiment state

The correct fork workflow is to work on a sandbox root disk, stop to leave a checkpoint, create a branch, and mount that branch in a new sandbox. This matches the fan-out model in which each agent or CI job receives its own writable fork.
`);

console.log("validation-004 written");
