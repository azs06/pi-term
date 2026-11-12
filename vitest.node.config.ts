import { defineConfig } from "vitest/config";

/** Runner tests run in plain Node, against the real filesystem and shell. */
// The git-backed notes tests run 2-3x slower beside the rest of the suite (and its browser), past the 5 s default.
// On a CI runner (2 slow cores) a timing wait can lapse: a test gets two more tries there, none locally, where a failure should show.
export default defineConfig({ test: { include: ["runner/**/*.test.ts", "test/node/**/*.test.ts"], testTimeout: 20_000, retry: process.env.CI ? 2 : 0 } });
