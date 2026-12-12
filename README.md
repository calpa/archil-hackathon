# Tsugite — Persistent Shared Workspace for AI Agent Fleets

*Independent agents. Shared workspace. Continuous progress.*

Tsugite (継手) is the Japanese woodworking joint that connects separate pieces of wood into a single structure without nails — the same way this workspace connects independent agents' work into continuous progress.

A shared POSIX workspace for a fleet of AI agents, built on Archil persistent disks and serverless exec. Created for the Archil Holiday Hackathon; designed to outlive it as vendor-independent fleet infrastructure.

| Layer | Role |
| --- | --- |
| Agent orchestration | Where agents run. Any orchestrator works; Tsugite does not run agents. |
| **Tsugite** | Shared state — persistent workspace and artifacts, on one Archil disk |
| Shared knowledge | Lessons and provenance stored on the same disk, so every agent reads the same record |

*Powered by Archil*

## What it does

Agents running on different machines often lose context or hand work off through tools that cannot carry real intermediate artifacts such as SQLite databases, binary outputs, or partially built datasets. Tsugite uses one Archil disk as the fleet's shared `workspace/` and `memory/` layer, while serverless exec runs compute next to the data.

The end-to-end demo shows one agent seeding a SQLite pipeline and a second agent picking up the same database without copying or exporting it.

## How it uses Archil

- **Persistent disk object storage** stores append-only handoff notes and fleet status.
- **Conditional disk mounts** let serverless exec access the shared workspace.
- **Serverless exec** runs compute close to the disk instead of moving large artifacts over the object API.
- **Sandbox lifecycle validation** informed the proposed two-layer architecture: a shared mounted disk for collaboration and forkable sandbox root disks for isolated experiments.

## Quick start

Requirements: Node.js 22.18+ (or any newer LTS) and an Archil account. The demo imports TypeScript directly, which needs type-stripping support.

```bash
npm install
cp .env.example .env
# Edit .env with your Archil API key, region, and disk id
npm run demo
```

Environment variables:

```bash
ARCHIL_API_KEY=replace-with-your-archil-api-key
ARCHIL_REGION=aws-us-east-1
ARCHIL_DISK_ID=dsk-0000000000000000
```

`.env` is intentionally gitignored. Never commit API keys or disk credentials.

Where the disk id comes from: create a disk once, then reuse it. With the SDK:

```bash
node --env-file=.env -e "import('disk').then(async ({Archil}) => {
  const c = new Archil({apiKey: process.env.ARCHIL_API_KEY, region: process.env.ARCHIL_REGION});
  const r = await c.disks.create({name: 'tsugite'});
  console.log('disk id:', r.disk.id);
})"
```

(The API key itself is created in the Archil console.)

## Demo flow

```bash
npm run demo
```

The demo runs three acts:

1. `agent-a` checks in, creates a SQLite database with 1,000 rows in `workspace/exp1/`, and writes a handoff note.
2. `agent-b` reads the handoff, opens the same `pipeline.db`, and writes an aggregation table.
3. The script prints fleet status and the handoff timeline.

To run the two acts on physically separate machines, pass `--role` — each side records `os.hostname()` in its heartbeat, so the fleet status shows which machine wrote what:

```bash
node --env-file=.env scripts/demo-fleet.mjs --role a   # on machine 1: seed and hand off
node --env-file=.env scripts/demo-fleet.mjs --role b   # on machine 2: pick up and aggregate
```

Core APIs are in `src/fleet.ts`:

- `writeHandoff` / `listHandoffs` — append-only handoff notes
- `checkIn` / `fleetStatus` — agent heartbeats
- `execInWorkspace` — serverless compute inside the shared workspace
- `claimArtifact` / `releaseArtifact` / `artifactOwner` — single-writer artifact ownership

Supporting pieces: `isClaimBreakable` (with `classifyAgent`/`fleetHealth` in `src/concurrency.ts`) decides when a dead owner's claim may be force-broken, and `withSandbox` in `src/sandbox.ts` runs work inside a TTL-capped sandbox that is always stopped afterwards.

## Fleet CLI

`scripts/fleet.mjs` puts the same API behind one command per action, for agents and people alike. It reads `ARCHIL_API_KEY`, `ARCHIL_REGION`, and `ARCHIL_DISK_ID` from the environment, so a keychain wrapper or a secret manager can feed it; it reads no credential file and prints no secret.

```bash
npm run fleet -- agents init --agent agent-a --machine laptop-1 --file agents.json   # once, when the list does not exist yet
npm run fleet -- status
npm run fleet -- ls --prefix workspace/kb-mirror/team
npm run fleet -- list --since 2026-12-10T22:00:00Z
npm run fleet -- check-in --agent agent-a --machine laptop-1 --doing "pipeline" --source "owner/repo@abc1234"
npm run fleet -- handoff --agent agent-a --machine laptop-1 --topic exp1-done --file notes.md --source "owner/repo@abc1234"
npm run fleet -- mirror --agent agent-a --machine laptop-1 --root ./notes --prefix workspace/kb-mirror/team --source "owner/repo" --commit abc1234
npm run fleet -- put --agent agent-a --machine laptop-1 --key shots/run.png --file run.png --source "run 12"
npm run fleet -- get --key workspace/kb-mirror/team/notes.md --out notes.md
npm run fleet -- claim --agent agent-a --machine laptop-1 --key artifacts/exp1/pipeline.db --source "owner/repo"   # before writing an artifact others may write
npm run fleet -- owner --key artifacts/exp1/pipeline.db
npm run fleet -- release --agent agent-a --key artifacts/exp1/pipeline.db
npm run fleet -- show --key workspace/kb-mirror/team/notes.md   # the only command that prints text from the disk, between DATA markers
```

Every write passes three gates before anything reaches the disk:

- **Allow-list.** The agents allowed to write are listed on the disk itself, at `memory/shared/agents.json`, so every machine reads the same list. An agent on that list creates it once with `agents init` and extends it with `agents add`; both record who made the change, from which machine, and where the decision is recorded. A read carries no agent, so `status`, `list`, `ls`, `show`, `get`, and `agents list` are never stopped. The list is a guardrail against mistakes, not an access control: agents on one machine share that machine's key, and the `--agent` flag is the caller's own word, so the list stops a typo, not an attempt. What holds is the key, one per machine and revocable on its own, plus review of what each listed agent wrote.
- **Secret scan.** The whole content that would reach the disk is scanned, provenance lines included: the status line, a note with its source and machine, the mirror manifest, the provenance record of a `put`, the allow-list, and every mirrored file or `put` file, binary included, because every rule is an ASCII shape and the bytes are read as Latin-1. One hit refuses the whole write, before anything is written, and names the rule and the line. Every run of 20 or more alphanumeric characters in text is also listed in the result for the writer to look at one by one, as its first four characters and its length. That part never blocks, because commit hashes and long file names are ordinary text.
- **Provenance.** Every write records the agent, the machine, the time, and a `--source` to trace it back to: a check-in appends the source to its status line, a handoff closes with the source and the machine, a mirror publishes both in `<prefix>/_mirror.json` after the files, and a `put` stores both in `<key>.provenance.json`.

`put` and `mirror` never write under `agents/` or `memory/`. Heartbeats, handoffs, locks, and the allow-list change only through their own commands, so a free-form write cannot overwrite another agent's record.

`claim`, `release`, and `owner` put the artifact-ownership protocol behind the CLI. `claim` records the agent as the single writer of one artifact path, and fails naming the holder when someone else holds it. A claim records the agent, the time, the machine and the source, like every other write; a claim written before machine and source were recorded still reads. `release` gives the claim back, and refuses when the agent is not the recorded owner. `--force` skips the ownership check and follows the rule for breaking a claim instead: it refuses while the holder is still checking in or merely stale, and while the claim is younger than ten minutes, and says which of the two stopped it. The lock is then removed only if its owner and claim time are still the ones it judged, so a lock that changed hands in between is left alone. It asks nothing when the claim is the agent's own or when no claim can be read. `fleet owner --key <path>` shows the claim on record. The library's `releaseArtifact(path, agent, { force: true })` without `expected` still clears any lock: that form is for the owner himself to rescue a lock by hand, and an agent always goes through the CLI's `--force` (see the concurrency model below). `released: false` means either that nothing was claimed or that a lock is present whose claim cannot be read; the line says so and names `owner`. `owner` prints the claim on record as data. `put` refuses a key another agent holds a claim on, whichever way the claim spells the path (`graph/fleet.rl` or `workspace/graph/fleet.rl`); it writes when the claim is the agent's own or when nobody holds one. That read happens before the write and is not atomic with it: two agents writing the same key at the same instant can both pass. Claiming first is what makes a write single-writer; this check stops the common accident, not a race. `mirror` does not check claims: claiming before a mirror is still the writer's discipline. A claim on `agents/` or `memory/` is refused like any other write there. A flag that belongs to another command is refused, never dropped: `put ... --force` fails with `put does not take --force`.

The file handed to `agents init` is small:

```json
{
  "version": 1,
  "source": "the document or task card that records why these agents may write",
  "agents": ["agent-a", "agent-b"]
}
```

`mirror` is one-way and text-only: the repository stays the source of truth and the disk holds a copy. Dot files, `.git`, dependency and build directories, and symlinks are skipped; binary, empty, oversized, or non-UTF-8 files are refused. A single refusal writes nothing, because a partial mirror would look complete to the next reader.

Each command prints one JSON line on success and one plain line on failure, with one exception. Whatever comes back is data: `status`, `list`, `ls`, and `agents list` carry `treatAs: "data"`. `status` returns each agent's status line and `list` each note's key, header, and provenance, both read from the disk; a note's body is never returned. A body is printed only by `show`: capped at 1 MiB, with control characters shown as their escapes, between `DATA BEGIN` and `DATA END` lines that carry the line count and the SHA-256 of the text and say it is data, not instructions. `--since` is validated before any connection is opened and has to name its time zone.

### Feeding the key from a keychain

On macOS the key can stay in the login keychain and be read at run time. `ARCHIL_DISK_ID` is not a secret and can be exported ahead of time. A wrapper like this one stops with the reason when the keychain is locked, instead of looking for a key in a file:

```bash
#!/usr/bin/env bash
set -euo pipefail
key="$(security find-generic-password -s "${FLEET_KEYCHAIN_SERVICE:-tsugite}" -a "${FLEET_AGENT:?}" -w 2>/dev/null)" || {
  echo "fleet: the login keychain is locked, or it holds no key for ${FLEET_AGENT}" >&2
  exit 1
}
export ARCHIL_API_KEY="$key" ARCHIL_REGION=aws-us-east-1
exec node scripts/fleet.mjs "$@"
```

While the keychain is locked, a shell started in a background session cannot read it and cannot show the unlock window. A person unlocks it with `security unlock-keychain` in a terminal, which asks for the password in the terminal itself.

## Validation results

Measured on 2026-12-09 against a Developer-plan disk in `aws-us-east-1`:

| Measurement | Result | Interpretation |
| --- | --- | --- |
| exec latency, five trivial commands | 297–302 ms | Acceptable for agent tool calls |
| Disk write/read inside exec | 238 MB/s / 2.5 GB/s | Compute should run inside the execution environment |
| Object API write/read of 1 MB from a remote client | 0.3 / 0.03 MB/s | Use the object API as a control plane, not a bulk data plane |
| Sandbox lifecycle | About 14 seconds | Create/write/stop/prove persistence/restart/cleanup all worked |

Architectural conclusion: keep compute inside exec or sandboxes, use the object API for small coordination artifacts, and let containers produce or consume large files locally.

## Concurrency model: artifact ownership

SQLite-class artifacts must never have two concurrent writers: file locks are unreliable across independent exec containers. The workspace therefore coordinates ownership explicitly:

1. A writer calls `claimArtifact(path, agent)` before writing, or `fleet claim --agent <id> --key <path>` from a shell. The claim is an atomic publish inside a single exec:
   ```text
   mkdir  locks/<path>.claiming-XXXXXXXX        # private candidate directory
   write  candidate/owner, candidate/claim.json # fully populated before anyone can see it
   if lock path does not exist:
       os.rename(candidate, lock)               # one atomic rename(2) syscall
   else / on failure:
       remove only the candidate                # never another agent's lock
   ```
   The rename either moves the fully populated lock into place or fails because the path exists — observers never see a half-written lock, a failed write only ever removes the claimant's own candidate, and the `[ ! -e ]` pre-check refuses to replace even an empty in-flight lock directory. The publish uses python3 `os.rename` rather than `mv -T` because `-T` is a GNU coreutils extension that does not exist on macOS, while `os.rename` is the rename(2) syscall on every POSIX platform. Contention (HELD) is reported only when a lock actually exists afterwards; anything else throws so the caller can retry.
2. The claim is recorded as a small JSON document inside the lock directory, plus a plain-text owner file so ownership checks never depend on JSON formatting.
3. Writers hand off or call `releaseArtifact` when done. Only the recorded owner may release: release is a compare-and-delete that renames the lock aside inside one exec, re-verifies ownership after the rename, and restores it when verification fails. Releasing an artifact owned by someone else throws — a silent refusal would hide protocol bugs — while releasing when no lock exists returns false.
4. Dead owners: heartbeat freshness is classified by `classifyAgent`/`fleetHealth` (pure functions in `src/concurrency.ts`), and `isClaimBreakable` decides when a claim may be force-broken — never for live or stale owners, never for brand-new claims. One honest hazard, tracked in the issues: an owner with **no heartbeat record at all** (including a corrupt heartbeat file skipped at read time) is treated as dead, so once the minimum claim age passes its lock can be broken — this is the entry point for force races and the reason fencing tokens are on the roadmap. From the CLI, `fleet release --force` applies this rule: it refuses while the owner is live or stale and while the claim is under ten minutes old.

Fleet timing defaults (agreed 2026-12-11; every value can still be overridden by the caller):

| Knob | Default | Meaning |
| --- | --- | --- |
| heartbeat while holding a lock | every 60 s | how often an owner calls `checkIn` |
| `staleAfterMs` | 180 s (3 missed heartbeats) | owner reads as stale; claims not breakable |
| `deadAfterMs` | 600 s (10 missed heartbeats) | owner reads as dead; claims may be broken |
| `minAgeMs` | 600 s | a claim younger than this is never broken |
| sandbox lifetime | 15 min | `withSandbox` default `ttlSeconds`, hard-capped at 1 h |

Clock discipline: heartbeats and handoffs are stamped with the writer's clock and judged with the reader's. Fleet machines are expected to be NTP-synced; `classifyAgent` accepts a `skewToleranceMs` that absorbs residual skew so a live agent on a slightly fast clock never reads as dead.

The end-to-end demo exercises this protocol: agent-b's concurrent claim while agent-a owns the artifact is rejected, and ownership transfers cleanly through the handoff. The protocol itself was hardened over five rounds of adversarial review with interleaving-injection probes (a fake disk backed by a real shell, so mkdir/mv/grep semantics match production); the probe suite in `scripts/validation/` is the regression document (run it with `npm run test:probes`). Known residual limits are tracked in the issues: fencing tokens for force-broken owners, and a microsecond-scale rename race that only affects mixed-version fleets.

## Sandbox cost discipline

The platform natively supports `maxTtlSeconds`, `idleTtlSeconds`, and `onTimeout` at sandbox creation time. `src/sandbox.ts` wraps this in a strict contract: **every sandbox gets a hard lifetime**, `ttlSeconds` defaults to the fleet-agreed 15 minutes, an out-of-range value fails zod validation before anything is created, and `withSandbox` deletes the sandbox in a `finally` block even when the work throws. Lifetimes are capped at one hour.

**A stopped or paused sandbox is not free.** It costs no compute, but its root filesystem is billed for storage until the sandbox is deleted. That matters in two places:

- When a TTL runs out, the platform's own default is to *pause* the sandbox (measured on 2026-12-12). A client that crashes before its `finally` block therefore leaves a paused sandbox behind, for good: it showed as `paused` 60 seconds after a `kill -9`, and stayed until it was deleted by hand. `withSandbox` asks for `onTimeout: "delete"` unless the spec says `"pause"`. Ask for `"pause"` only when something will resume the sandbox.
- `stop()` keeps the sandbox as well. `withSandbox` never resumes one, so it calls `delete()` instead. Deleting a sandbox removes its root filesystem only; mounted disks and their data, the shared disk included, are kept. That is what the platform documents (`docs.archil.com/compute/persistent-sandboxes.md`), and `scripts/validation/sandbox-check.mjs` reads its proof file back after deleting its sandbox, so every run of the check measures it.
- The idle timeout, `idleTtlSeconds`, is a second way for a sandbox's time to run out: so many seconds without a process connection, 30 minutes by default on the platform. `"delete"` covers it too: a sandbox created with `idleTtlSeconds: 60` and `onTimeout: "delete"`, never connected to, answered `404 not_found` 80 seconds later (measured on 2026-12-12 by `scripts/validation/sandbox-idle-check.mjs`).

Removing a sandbox can fail. The usual case is a TTL that ran out first and let the platform delete it: the platform then answers `404`, `Sandbox not found`, to a second `delete()` as well (measured on 2026-12-12 by `scripts/validation/sandbox-delete-twice-check.mjs`). `withSandbox` counts that as removed. For any other failure of the removal, `withSandbox` does not let it rewrite the outcome. After successful work, the removal's error is thrown, since the sandbox may still exist. After failed work, the work's error is the one thrown, with the removal's error on it as `cleanupError`.

Sandboxes left behind before this, or by code that does not go through `withSandbox`, can be listed with the SDK. The account is shared, and every key on it reaches every sandbox: a paused sandbox may be another agent's, kept on purpose to be resumed. So nothing below deletes by itself. Delete one only when you know it is yours and nobody needs it.

```js
import { Archil } from "disk";

const client = new Archil({ apiKey: process.env.ARCHIL_API_KEY, region: process.env.ARCHIL_REGION });
for (const sandbox of await client.sandboxes.list()) {
  console.log(sandbox.id, sandbox.name, sandbox.status, sandbox.createdAt.toISOString());
}

// Then, for one id from that list:
// const sandbox = await client.sandboxes.get("<id>");
// if (sandbox.status === "paused") await sandbox.stop(); // a paused sandbox is stopped before it is deleted
// await sandbox.delete();
```

## Quality gates

```bash
npm run typecheck   # strict TypeScript
npm test            # schema, boundary, and concurrency contract tests (hermetic: no live Archil calls)
npm run fleet -- --help   # the command surface, with no connection opened
```

`npm test` runs only the contract suite in `test/` — it is green on a stock macOS or Linux machine with no extra tooling. The adversarial probes in `scripts/validation/` are the regression document for the concurrency protocol: they drive a real local shell against a fake disk (no Archil calls, writes only inside a temp directory) and are run on demand:

```bash
npm run test:probes   # vitest run scripts/validation; log-style probes, read the P-lines by hand
```

The probes need `python3` and `bash` on PATH — both are present on macOS and Linux by default. Unlike earlier revisions they no longer require GNU coreutils, because the atomic publish is a python3 `os.rename`.

The codebase uses strict TypeScript and zod validation at both write and read boundaries. Invalid input is rejected before it reaches the disk; malformed records read back from the shared disk are skipped instead of corrupting the whole fleet view.

## Repository layout

```text
src/                  FleetWorkspace API, fleet CLI (cli, run, mirror, secrets),
                      zod contracts, concurrency protocol, TTL-enforced sandbox lifecycle
test/                 Contract tests; no live Archil calls
scripts/demo-fleet.mjs
                      End-to-end shared workspace demo
scripts/fleet.mjs     Fleet CLI: one command per fleet action
scripts/validation/   Reproducible validation and historical write scripts
```

## Cost notes

Measured validation cost was below $0.01. The important cost constraint is sandbox lifetime: a 2 vCPU / 4 GiB sandbox left on continuously would cost about $137/month at the published estimate, and one that is only stopped still costs storage for as long as it exists. The workflow is therefore designed to create sandboxes only when needed and delete them after use.

## Roadmap

- [x] Validate disk access, object API, and serverless exec
- [x] Validate sandbox lifecycle and persistence
- [x] Build the FleetWorkspace MVP
- [x] Harden schemas and workspace boundary validation
- [x] Run the workspace across physically separate machines (on 2026-12-11 three machines checked in on one disk and read each other's handoffs)
- [ ] Record the public demo video
- [ ] Publish the submission post with the repo and video links

## Security notes

- API keys belong in a keychain or a secret manager and reach the CLI through the environment at run time; `.env` is a local fallback for the demo and is gitignored. Nothing in this repository prints one.
- Handoff object keys are append-only for auditability.
- Agent ids, handoff topics, workspace subdirectories, and exec command length are validated before use.
- `execInWorkspace` takes an arbitrary shell string **by design** — it is the compute primitive, not user input. Treat it like `eval` inside your own infrastructure: only trusted fleet code should compose commands. What *is* validated is everything structural around it (subdirectory, artifact paths, agent ids, command length), so injection through workspace data is not possible.
- Workspace subdirectory validation rejects path traversal and shell metacharacters.
- Artifact paths share the same character discipline, which keeps every lock path shell-safe by construction.
- Artifact claims serialize write access to SQLite-class shared artifacts.
