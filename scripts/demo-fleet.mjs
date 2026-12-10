/**
 * End-to-end demo: two agents on different machines hand off a real SQLite
 * intermediate artifact through the shared workspace. The important point is
 * that the database never has to be exported, copied, or checked into git.
 */
import { FleetWorkspace } from "../src/fleet.ts";

for (const name of ["ARCHIL_API_KEY", "ARCHIL_REGION", "ARCHIL_DISK_ID"]) {
  if (!process.env[name]) throw new Error(`${name} is required; copy .env.example to .env and fill it in`);
}

const fleet = new FleetWorkspace({
  apiKey: process.env.ARCHIL_API_KEY,
  region: process.env.ARCHIL_REGION,
  diskId: process.env.ARCHIL_DISK_ID,
});

console.log("=== Act 1: agent-a starts the data pipeline ===");
await fleet.checkIn("agent-a", "machine-a", "building the SQLite intermediate artifact");
const claimA = await fleet.claimArtifact("exp1/pipeline.db", "agent-a");
if (!claimA.acquired) throw new Error(`pipeline.db is already owned by ${claimA.owner?.agent ?? "unknown"}`);
console.log("agent-a claimed exp1/pipeline.db");
const contention = await fleet.claimArtifact("exp1/pipeline.db", "agent-b");
console.log(`concurrent claim while owned: acquired=${contention.acquired} (must be false)`);
let result = await fleet.execInWorkspace(
  "mkdir -p exp1 && cd exp1 && python3 -c \"import sqlite3; db=sqlite3.connect('pipeline.db'); db.execute('create table if not exists raw(id integer primary key, val text)'); db.executemany('insert into raw(val) values (?)', [(f'row{i}',) for i in range(1000)]); db.commit(); print('seeded 1000 rows')\" && ls -la pipeline.db"
);
if (result.exitCode !== 0) throw new Error(`seed failed (exit ${result.exitCode}): ${result.stderr.slice(-200)}`);
console.log(result.stdout.trim());
await fleet.writeHandoff(
  "agent-a",
  "exp1-pipeline",
  `# Handoff: exp1 data pipeline\n\nCreated workspace/exp1/pipeline.db with 1,000 seed rows.\nNext step: run the aggregation and write the summary table.`
);
await fleet.releaseArtifact("exp1/pipeline.db", "agent-a");
console.log("agent-a released the artifact with the handoff\n");

console.log("=== Act 2: agent-b picks up the same workspace ===");
await fleet.checkIn("agent-b", "machine-b", "continuing exp1 from the shared disk");
const notes = await fleet.listHandoffs();
const latest = notes[0];
if (!latest) throw new Error("no handoff note found after agent-a wrote one");
console.log(`latest handoff: ${latest.agent} / ${latest.topic}`);
console.log(`${latest.content.split("\n")[1]}\n`);
const claimB = await fleet.claimArtifact("exp1/pipeline.db", "agent-b");
if (!claimB.acquired) throw new Error("agent-b could not claim the artifact after the handoff");
result = await fleet.execInWorkspace(
  "cd exp1 && python3 -c \"import sqlite3; db=sqlite3.connect('pipeline.db'); n=db.execute('select count(*) from raw').fetchone()[0]; db.execute('create table if not exists summary(cnt integer, done_at text)'); db.execute(\\\"insert into summary values (?, datetime('now'))\\\", (n,)); db.commit(); print(f'aggregated {n} rows into summary')\""
);
if (result.exitCode !== 0) throw new Error(`aggregation failed (exit ${result.exitCode}): ${result.stderr.slice(-200)}`);
console.log(result.stdout.trim());
await fleet.releaseArtifact("exp1/pipeline.db", "agent-b");
await fleet.writeHandoff(
  "agent-b",
  "exp1-done",
  `# exp1 complete\n\nPicked up the shared pipeline.db, completed the aggregation, and wrote the summary table.\nThe SQLite intermediate artifact crossed the machine boundary without any copying.`
);

console.log("\n=== Act 3: fleet status ===");
console.log(JSON.stringify(await fleet.fleetStatus(), null, 1).slice(0, 500));
console.log("\n=== Handoff timeline ===");
for (const note of await fleet.listHandoffs()) console.log(`${note.writtenAt.slice(0, 19)}  ${note.agent.padEnd(8)} ${note.topic}`);
