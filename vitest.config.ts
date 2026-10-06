import { readFileSync, writeFileSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

/**
 * The test pool bundles an older wrangler that rejects Durable Object-managed containers, so tests load wrangler.jsonc
 * without its `containers` block and the Box binding. Nothing else differs: without a Box there is no cloud machine
 * unless a test supplies a fake one.
 */
function testConfig(): string {
	const text = readFileSync("./wrangler.jsonc", "utf8");
	// Comments out, keeping "//" inside strings (URLs).
	const json = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*/g, (_match, string) => string ?? "");
	const config = JSON.parse(json);
	delete config.containers;
	config.durable_objects.bindings = config.durable_objects.bindings.filter((binding: { name: string }) => binding.name !== "BOX");
	delete config.$schema;
	writeFileSync("./.wrangler.test.json", `${JSON.stringify(config, null, "\t")}\n`);
	return "./.wrangler.test.json";
}

export default defineConfig({
	plugins: [cloudflareTest({ wrangler: { configPath: testConfig() } })],
	test: { include: ["test/**/*.test.ts"], exclude: ["test/node/**"], testTimeout: 20_000 },
});
