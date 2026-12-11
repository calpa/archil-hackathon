/**
 * Fleet CLI: one command per fleet action, for agents and people alike.
 *
 * Connection settings come from the environment (ARCHIL_API_KEY, ARCHIL_REGION,
 * ARCHIL_DISK_ID) so a keychain wrapper or a secret manager can feed them; the
 * CLI reads no credential file and prints no secret. The list of agents allowed
 * to write lives on the disk itself, at memory/shared/agents.json.
 *
 * Every command prints one JSON line on success and one plain line on failure.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Archil } from "disk";
import { CliError, parseCommand, USAGE } from "../src/cli.ts";
import { FleetWorkspace } from "../src/fleet.ts";
import { execute } from "../src/run.ts";

try {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    console.log(USAGE);
    process.exit(0);
  }
  const command = parseCommand(argv);
  const apiKey = process.env.ARCHIL_API_KEY;
  const region = process.env.ARCHIL_REGION;
  const diskId = process.env.ARCHIL_DISK_ID;
  if (!apiKey || !region || !diskId) {
    throw new CliError("ARCHIL_API_KEY, ARCHIL_REGION and ARCHIL_DISK_ID must be set in the environment");
  }
  const client = new Archil({ apiKey, region });
  const disk = await client.disks.get(diskId);
  const result = await execute(command, {
    fleet: new FleetWorkspace({ apiKey, region, diskId }),
    objects: {
      put: (key, body) => disk.putObject(key, body),
      get: (key) => disk.getObject(key),
      list: async (prefix) => (await disk.listObjects(prefix, { recursive: false })).objects.map((object) => object.key),
    },
    readFile: (file) => new Uint8Array(readFileSync(file)),
    writeFile: (file, body) => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, body);
    },
  });
  console.log(JSON.stringify(result));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`fleet: ${message}`);
  process.exit(1);
}
