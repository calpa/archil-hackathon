import { Archil } from "disk";
import { ARCHIL_API_KEY, ARCHIL_REGION } from "./config.mjs";

// What does delete() answer for a sandbox that no longer exists? The usual
// way to hit that is a TTL that ran out first and let the platform delete
// the sandbox. withSandbox treats that answer as "already removed", and
// this check is where the answer comes from. Costs well under $0.01.

const client = new Archil({ apiKey: ARCHIL_API_KEY, region: ARCHIL_REGION });
const startedAt = Date.now();
const log = (...args) => console.log(`[+${((Date.now() - startedAt) / 1000).toFixed(0)}s]`, ...args);

const describe = (error) => `status ${error.status ?? "?"}, code ${error.code ?? "?"}, message ${String(error.message ?? error).slice(0, 120)}`;

log("creating a sandbox…");
const sandbox = await client.sandboxes.create({ name: `delete-twice-check-${Date.now().toString(36)}`, vcpuCount: 1, memSizeMiB: 512, maxTtlSeconds: 120, onTimeout: "delete" });
log("created", sandbox.id, "status:", sandbox.status);

await sandbox.delete();
log("deleted once");
try {
  await client.sandboxes.get(sandbox.id);
  log("still readable after the first delete");
} catch (error) {
  log("get after the first delete:", describe(error));
}

try {
  await sandbox.delete();
  log("second delete: resolved (treated as removed)");
} catch (error) {
  log("second delete:", describe(error));
}
