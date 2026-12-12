import { defineConfig } from "vitest/config";

// `npm test` is the contract suite: hermetic, no live Archil calls, no host
// toolchain assumptions. The adversarial probes in scripts/validation/ drive a
// real local shell against a fake disk and are a regression document run on
// demand — keep them out of the default run so `npm test` stays green on a
// stock macOS machine.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
  },
});
