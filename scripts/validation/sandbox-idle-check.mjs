import { Archil } from "disk";
import { ARCHIL_API_KEY, ARCHIL_REGION } from "./config.mjs";

// Does onTimeout "delete" apply when the idle TTL runs out, as it does when
// the hard TTL runs out? The SDK says the action covers either TTL; this
// measures it. A sandbox is created with a short idle TTL, no process is
// ever attached to it, and its status is read back after the idle TTL.
// Costs well under $0.01 and removes the sandbox at the end.

const IDLE_SECONDS = 60;
const client = new Archil({ apiKey: ARCHIL_API_KEY, region: ARCHIL_REGION });
const startedAt = Date.now();
const log = (...args) => console.log(`[+${((Date.now() - startedAt) / 1000).toFixed(0)}s]`, ...args);
const sleep = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

async function statusOf(id) {
  try {
    return (await client.sandboxes.get(id)).status;
  } catch (error) {
    return `not readable (status ${error.status ?? "?"}, code ${error.code ?? "?"})`;
  }
}

log(`creating a sandbox with idleTtlSeconds ${IDLE_SECONDS} and onTimeout "delete"…`);
const sandbox = await client.sandboxes.create({
  name: `idle-check-${Date.now().toString(36)}`,
  vcpuCount: 1,
  memSizeMiB: 512,
  maxTtlSeconds: IDLE_SECONDS * 5,
  idleTtlSeconds: IDLE_SECONDS,
  onTimeout: "delete",
});
log("created", sandbox.id, "status:", sandbox.status);

try {
  for (const waitAt of [IDLE_SECONDS + 20, IDLE_SECONDS * 2 + 20]) {
    const secondsLeft = waitAt - (Date.now() - startedAt) / 1000;
    if (secondsLeft > 0) await sleep(secondsLeft);
    log(`after ${waitAt}s without a connection:`, await statusOf(sandbox.id));
  }
} finally {
  // Leave nothing behind, whatever the platform did with the idle TTL.
  try {
    const latest = await client.sandboxes.get(sandbox.id);
    if (latest.status === "running" || latest.status === "paused") await latest.stop();
    if (latest.status !== "deleting" && latest.status !== "deleted") {
      await latest.delete();
      log("removed what was left");
    }
  } catch (error) {
    log("nothing left to remove:", error.status ?? "", error.code ?? "");
  }
}
