import { readFileSync, writeFileSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";
import { buildShell } from "./scripts/shell-bundle.ts";

// The Worker imports the cloud workspace's shell, which is built, not committed.
await buildShell();

/**
 * The test pool bundles an older wrangler that rejects Durable Object-managed containers, so tests load wrangler.jsonc
 * without its `containers` block, the Box binding, and (likewise unknown to it) Artifacts; the remote-only AI, Browser
 * Run and Email Sending bindings are dropped too, and the compatibility date is the one the local workerd supports.
 * Tests supply a fake cloud machine, notes repo, web access, and email sender where they need one.
 */
function testConfig(): string {
	const text = readFileSync("./wrangler.jsonc", "utf8");
	// Comments out, keeping "//" inside strings (URLs).
	const json = text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*/g, (_match, string) => string ?? "");
	const config = JSON.parse(json);
	delete config.containers;
	delete config.artifacts;
	delete config.ai;
	delete config.browser;
	delete config.send_email;
	// Workers Logs mean nothing locally, and the pool's wrangler doesn't know `redact_query_string` (it warns).
	delete config.observability;
	config.compatibility_date = "2026-08-15";
	config.durable_objects.bindings = config.durable_objects.bindings.filter((binding: { name: string }) => binding.name !== "BOX");
	delete config.$schema;
	// No test serves the built app, so tests don't wait on a build; the source folder stands in for dist/.
	delete config.build;
	config.assets.directory = "./public";
	writeFileSync("./.wrangler.test.json", `${JSON.stringify(config, null, "\t")}\n`);
	return "./.wrangler.test.json";
}

export default defineConfig({
	// Tests never use the keys in .dev.vars: with ANTHROPIC_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY set, a test could
	// call Claude, OpenAI or Gemini for real, on the user's credit. RUNNER_AGENTS names the objects tests reach through
	// the Worker's runner paths (src/index.ts `agentStub`), each test its own; every other name is refused there, as in
	// production.
	plugins: [cloudflareTest({ wrangler: { configPath: testConfig() }, miniflare: { bindings: { ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "", GEMINI_API_KEY: "", RUNNER_AGENTS: "email-forged,git-route,git-push,git-branch-rules,git-ci-approval" } } })],
	// On a CI runner (2 slow cores) a timing wait can lapse (a fake cloud start not seen within its 5 s): a test gets two more
	// tries there, each from empty storage (test/setup.ts), none locally, where a failure should show.
	// Global setup runs in Node: it lists real folders with the project scripts, which workerd can't.
	test: { include: ["test/**/*.test.ts"], exclude: ["test/node/**"], globalSetup: ["./test/node/project-scans.ts"], setupFiles: ["./test/setup.ts"], testTimeout: 20_000, retry: process.env.CI ? 2 : 0 },
});
