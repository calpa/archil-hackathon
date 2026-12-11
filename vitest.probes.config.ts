import { defineConfig } from "vitest/config";

// The adversarial probes are a regression document run on demand: they drive a
// real local shell against a fake disk (no Archil calls, writes stay inside a
// temp directory) and print log-style P-lines meant to be read by hand.
export default defineConfig({
  test: {
    include: ["scripts/validation/**/*.test.ts"],
    silent: false,
  },
});
