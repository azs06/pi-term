/** The author's own PiTerm is in this repo's configuration, and nowhere in what runs: a machine must be told whose it is. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../..");

it("no shipped code names the deployment's own address", () => {
	const configs = ["wrangler.jsonc", "apps/wrangler.jsonc", "apps/demos.wrangler.jsonc"].map((file) => readFileSync(join(ROOT, file), "utf8")).join("\n");
	const hosts = [...new Set([...configs.matchAll(/https:\/\/([a-z0-9.-]+)|"pattern": "([^"]+)"/g)].map(([, url, pattern]) => (url ?? pattern)!))].filter((host) => /\.workers\.dev$/.test(host) || configs.includes(`"pattern": "${host}"`));
	expect(hosts.length).toBeGreaterThan(2);
	const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", "cli", "runner", "src", "public", "scripts", "extensions", "cloud", "evals", "apps", "package.json"], { cwd: ROOT, encoding: "utf8", maxBuffer: 1e8 })
		.split("\n")
		.filter((file) => file !== "" && !/\.test\.tsx?$|wrangler\.jsonc$|\.(png|ico|woff2|jpg|webp)$/.test(file));
	expect(files).toContain("runner/pair.ts");
	const naming = files.filter((file) => {
		const text = readFileSync(join(ROOT, file), "utf8");
		return hosts.some((host) => text.includes(host));
	});
	expect(naming).toEqual([]);
});
