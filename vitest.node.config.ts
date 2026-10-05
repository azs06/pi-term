import { defineConfig } from "vitest/config";

/** Runner tests run in plain Node, against the real filesystem and shell. */
export default defineConfig({ test: { include: ["runner/**/*.test.ts", "test/node/**/*.test.ts"] } });
