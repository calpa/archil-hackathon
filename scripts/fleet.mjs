/**
 * Fleet CLI: one command per fleet action, for agents and people alike.
 *
 * Connection settings come from the environment (ARCHIL_API_KEY, ARCHIL_REGION,
 * ARCHIL_DISK_ID) so a keychain wrapper or a secret manager can feed them; the
 * CLI reads no credential file and prints no secret. The list of agents allowed
 * to write lives on the disk itself, at memory/shared/agents.json.
 *
 * A command prints one JSON line on success, except `show`, which prints text
 * read from the disk between markers that say it is data. A failure prints one
 * plain line.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Archil } from "disk";
import { ZodError } from "zod";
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
  // Opened on first use: a command that only reads through the workspace API never needs it.
  /** @type {Promise<import("disk").Disk> | undefined} */
  let diskPromise;
  /** @returns {Promise<import("disk").Disk>} */
  const disk = () => (diskPromise ??= client.disks.get(diskId));
  const result = await execute(command, {
    fleet: new FleetWorkspace({ apiKey, region, diskId }),
    objects: {
      put: async (key, body) => (await disk()).putObject(key, body),
      get: async (key) => (await disk()).getObject(key),
      list: async (prefix, recursive = false) => {
        const page = await (await disk()).listObjects(prefix, { recursive });
        return [...page.objects.map((object) => object.key), ...page.commonPrefixes];
      },
    },
    readFile: (file) => new Uint8Array(readFileSync(file)),
    writeFile: (file, body) => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, body);
    },
  });
  if (result.output === "data") process.stdout.write(result.text);
  else console.log(JSON.stringify(result.value));
} catch (error) {
  const message =
    error instanceof ZodError
      ? error.issues.map((issue) => issue.message).join("; ")
      : error instanceof Error
        ? error.message
        : String(error);
  console.error(`fleet: ${message}`);
  process.exit(1);
}
