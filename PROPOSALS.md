# Project Proposals

Evaluation criteria: real operational value, clear use of Archil's differentiating capabilities, feasibility within the hackathon window, and demo impact.

## 1. Agent Fleet Shared Memory

**Problem.** Agents running on different machines lose context between sessions. Git-based synchronization is delayed and conflict-prone, while databases and key-value stores cannot naturally hold executable workspaces or binary intermediate artifacts.

**Approach.** Use a single Archil disk as the fleet's shared `memory/` and `workspace/` layer. Agents read shared state when they start, write important findings immediately, and use serverless exec for coordination or compute-heavy work close to the data.

**Archil capabilities demonstrated.** Object API, serverless exec, conditional mounts, and concurrent access from multiple clients.

**Validation already completed.** Read/write consistency, stable exec latency of about 300 ms, and an end-to-end SQLite handoff demo.

**Demo.** One agent creates a SQLite intermediate artifact and another agent continues the workflow from a different machine without copying the database.

## 2. Forkable CI Workbenches

**Problem.** Agents need isolated environments for risky experiments. Running tests directly in a production workspace can corrupt useful state, while conventional CI often starts from a clean checkout rather than a realistic copy of the working environment.

**Approach.** Fork a disk into a test copy, mount it in a sandbox, run the experiment, and merge or discard the result. This can also integrate with CI runner previews.

**Archil capabilities demonstrated.** Disk fork, sandbox lifecycle, branches, checkpoints, and checkpoint diffs.

**Demo.** Fork a workspace, delete or mutate important files inside the copy, prove the source workspace is unchanged, then inspect the checkpoint diff.

## 3. Checkpoint Rollback for Risky Agent Operations

**Problem.** Agents sometimes perform destructive migrations or batch edits. When an operation fails halfway, restoring the previous state can be difficult.

**Approach.** Automatically checkpoint a disk before high-risk operations and expose a small wrapper such as `withCheckpoint(disk, async () => riskyOperation())`. If the operation fails, roll back to the checkpoint.

**Archil capabilities demonstrated.** Branch and checkpoint APIs, copy-on-write semantics, and checkpoint diffs.

**Demo.** Run an intentionally failing migration, then restore the workspace in seconds.

## Architecture correction from validation-004

Branch and checkpoint operations are most useful for sandbox root disks through the programmatic workflow. A shared mounted disk is better treated as the collaboration layer, while sandbox root disks act as forkable experiment layers.

The resulting two-layer architecture is:

1. **Shared mounted disk:** cross-machine workspace and handoff coordination.
2. **Sandbox root disk:** isolated, forkable experimental state.

Measured checkpoint and branch creation were about 13 ms and 33 ms respectively, independent of disk size. `archil diff` can audit changes between checkpoints.

## Recommended order

Proposal 1 is the strongest primary submission because it demonstrates a capability that is difficult to reproduce with object storage, git, or a conventional database: a live POSIX workspace shared by agents on different machines. Proposal 2 is the most visually compelling extension. Proposal 3 is the smallest fallback and can also be folded into Proposal 1 as a safety feature.
