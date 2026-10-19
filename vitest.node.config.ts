import { defineConfig } from "vitest/config";

/** Runner tests run in plain Node, against the real filesystem and shell. */
// The git-backed notes tests run 2-3x slower beside the rest of the suite (and its browser), past the 5 s default.
export default defineConfig({ test: { include: ["runner/**/*.test.ts", "test/node/**/*.test.ts"], testTimeout: 20_000 } });
