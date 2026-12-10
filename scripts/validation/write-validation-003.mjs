import { Archil } from "disk";
import { ARCHIL_API_KEY, ARCHIL_DISK_ID, ARCHIL_REGION } from "./config.mjs";

const client = new Archil({ apiKey: ARCHIL_API_KEY, region: ARCHIL_REGION });
const disk = await client.disks.get(ARCHIL_DISK_ID);

await disk.putObject("memory/validation-003-fleet-workspace.md", `# Archil validation 003: fleet workspace MVP (2026-12-09)

## End-to-end demo succeeded
- agent-a created a SQLite database with 1,000 seed rows inside exec and wrote a handoff note
- agent-b read the handoff, opened the same pipeline.db, and completed the aggregation
- the workflow completed in about five seconds without copying the database between machines

## Core argument
Git, relational databases, and key-value stores do not naturally hand off a mutable binary artifact like a SQLite database with internal state. A shared POSIX disk can. That is the reason Fleet Shared Workspace exists: it shares working state, not just notes.

## MVP API
FleetWorkspace exposes writeHandoff, listHandoffs, checkIn, fleetStatus, and execInWorkspace.
`);

console.log("validation-003 written");
