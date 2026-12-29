import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Metafile } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildBundle } from "../scripts/build-pt.ts";
import { smoke, withHome } from "../scripts/smoke-pt.ts";
import { PROTOCOL } from "../src/runner/protocol.ts";
import { probeBubblewrap } from "./access.ts";

const RUNNER = import.meta.dirname;
const CLI = join(RUNNER, "../cli");

/** Source files of a folder, without its tests. */
const sources = (folder: string) => readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts")).map((file) => join(folder, file));

/**
 * The runner and pt are released without this repo (docs/pt-cli/phase-1.md): what they import is what a release holds,
 * and what a machine depends on. Adding to these lists is a decision, not a detail.
 */
describe("what the runner and pt may import", () => {
	const imports = (text: string) =>
		[...text.matchAll(/^(?:import|export)\s(?:[^"';]*?\sfrom\s)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']/gm)].map((found) => found[1] ?? found[2] ?? "");

	const SHARED = ["../src/runner/protocol.ts", "../public/app/state.js"];
	const PACKAGES = ["@earendil-works/chord", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-durable"];

	it("is read from every form of import", () => {
		expect(imports(`import "a";\nimport { x,\n\ty } from "b";\nexport * from 'c';\nconst d = await import("d");`)).toEqual(["a", "b", "c", "d"]);
	});

	it("nothing of the Worker's or the web app's but the protocol and the state reducer, and no other package", () => {
		const others: string[] = [];
		for (const file of [...sources(RUNNER), ...sources(CLI)]) {
			for (const name of imports(readFileSync(file, "utf8"))) {
				if (name.startsWith("./") || name.startsWith("node:") || SHARED.includes(name)) continue;
				if (name.startsWith("../runner/") && file.startsWith(CLI)) continue; // one release
				if (!PACKAGES.some((pack) => name === pack || name.startsWith(`${pack}/`))) others.push(`${file}: ${name}`);
			}
		}
		expect(others).toEqual([]);
	});
});

const linux = process.platform === "linux" ? probeBubblewrap() : undefined;
const sandboxed = it.runIf(process.platform === "darwin" || linux?.ok);

describe("the runner as a bundle", () => {
	/** A home of its own, under the real one: the temp folders are open to every command, so nothing there shows a denial. */
	let home: string;
	let bundle: string;
	let metafile: Metafile;

	beforeAll(async () => {
		home = mkdtempSync(join(homedir(), ".pi-term-bundle-test-"));
		bundle = join(home, ".local/share/pi-term/versions/0.0.0");
		for (const folder of [bundle, join(home, "granted"), join(home, "private"), join(home, ".config/pi-term")]) mkdirSync(folder, { recursive: true });
		for (const folder of [".local", ".local/share", ".local/share/pi-term", ".config", ".config/pi-term"]) chmodSync(join(home, folder), 0o700);
		metafile = await buildBundle(bundle, { version: "0.0.0", commit: "none", protocol: PROTOCOL, platform: "test" }, {
			entryPoints: { trial: "trial" },
			plugins: [
				{
					name: "trial",
					setup(plugin) {
						plugin.onResolve({ filter: /^trial$/ }, () => ({ path: "trial", namespace: "trial" }));
						plugin.onLoad({ filter: /.*/, namespace: "trial" }, () => ({ contents: TRIAL, loader: "ts", resolveDir: RUNNER }));
					},
				},
			],
		});
		// A release brings its own Node; the one running the tests stands in for it, so that they download nothing.
		mkdirSync(join(bundle, "node/bin"), { recursive: true });
		symlinkSync(process.execPath, join(bundle, "node/bin/node"));
		writeFileSync(join(home, "private/secret"), "secret");
		writeFileSync(join(home, ".config/pi-term/access.jsonc"), JSON.stringify({ folders: [{ path: "~/granted", access: "read-write" }] }));
	}, 60_000);

	afterAll(() => rmSync(home, { recursive: true, force: true }));

	const start = (file: string, from = bundle) => {
		const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PI_TERM_RUNNER: "bundle-test" };
		for (const key of ["PI_TERM_HOME", "PI_TERM_URL", "PI_TERM_RUNNER_TOKEN"]) delete env[key];
		return spawnSync(process.execPath, [join(from, file)], { cwd: "/", env, encoding: "utf8", timeout: 30_000 });
	};

	it("doesn't load the runner to start pt", () => {
		const loaded = new Set([Object.keys(metafile.outputs).find((file) => file.endsWith("/pt.js"))!]);
		// A set also visits what is added on the way.
		for (const file of loaded) for (const each of metafile.outputs[file].imports) if (each.kind === "import-statement" && !each.external) loaded.add(each.path);
		expect([...loaded].reduce((size, file) => size + metafile.outputs[file].bytes, 0)).toBeLessThan(10_000);
	});

	// Starts, connects, runs the tools and relays requests (scripts/smoke-pt.ts, whose own limits are shorter, so that it
	// is what says why). It expects the system's pasta on Linux too.
	const complete = it.runIf(process.platform === "darwin" || (linux?.ok && linux.pastaTool?.origin === "system"));
	complete("works as a release does", () => withHome((other) => smoke(bundle, other)), 180_000);

	sandboxed("runs the file helper confined: the grant only, and never the bundle", () => {
		const ran = start("trial.js");
		expect(ran.status, ran.stderr).toBe(0);
		expect(JSON.parse(ran.stdout.trim().split("\n").at(-1)!)).toEqual({ manifest: true, wrote: true, read: "hello", secret: false, planted: false });
	});

	sandboxed("keeps a bundle put inside a granted folder read-only", () => {
		const moved = join(home, "granted/bundle");
		cpSync(bundle, moved, { recursive: true });
		const ran = start("trial.js", moved);
		expect(ran.status, ran.stderr).toBe(0);
		expect(JSON.parse(ran.stdout.trim().split("\n").at(-1)!)).toMatchObject({ wrote: true, planted: false });
	});
});

/** Run in the bundle: the helper's answers for a granted file, one outside the grants, and the bundle's own folder. */
const TRIAL = `
import { homedir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AccessControl } from "./access.ts";
import { confinedFiles } from "./confined-files.ts";
import { sandboxToolsManifest } from "./sandbox-tools.ts";
const state = join(homedir(), ".config/pi-term");
const helper = confinedFiles(new AccessControl(join(state, "access.jsonc"), state)).helper();
const call = (method: any, ...args: unknown[]) => helper.call(method, "/", args, BACKGROUND_CONTEXT) as Promise<any>;
const file = join(homedir(), "granted/a.txt");
const wrote = (await call("writeFile", file, "hello")).ok === true;
const read = (await call("readTextFile", file)).value;
const secret = (await call("readTextFile", join(homedir(), "private/secret"))).ok === true;
const planted = (await call("writeFile", join(import.meta.dirname, "planted.js"), "x")).ok === true;
console.log(JSON.stringify({ manifest: sandboxToolsManifest().version !== undefined, wrote, read, secret, planted }));
process.exit(0);
`;
