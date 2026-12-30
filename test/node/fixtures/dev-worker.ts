/** The real Worker (`wrangler dev --local`, with fixtures/worker.ts's model) and pt from its source and from a release's bundle, for the end-to-end tests. */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { buildBundle } from "../../../scripts/build-pt.ts";
import { buildShell } from "../../../scripts/shell-bundle.ts";
import { PROTOCOL } from "../../../src/runner/protocol.ts";

const ROOT = join(import.meta.dirname, "../../..");

const freePort = () =>
	new Promise<number>((resolve) => {
		const server = createServer().listen(0, "127.0.0.1", () => {
			const { port } = server.address() as AddressInfo;
			server.close(() => resolve(port));
		});
	});

/** wrangler.jsonc without what needs an account, a container or a build. */
function config(dir: string): string {
	const text = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8").replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*/g, (_match, string) => string ?? "");
	const all = JSON.parse(text);
	for (const key of ["$schema", "build", "containers", "routes", "observability", "artifacts", "ai", "browser", "send_email", "vars"]) delete all[key];
	all.durable_objects.bindings = all.durable_objects.bindings.filter((binding: { name: string }) => binding.name !== "BOX");
	all.migrations = [{ tag: "v1", new_sqlite_classes: ["AgentDO", "StorageProbeDO", "WorkspaceDO"] }];
	all.main = join(import.meta.dirname, "worker.ts");
	all.assets.directory = join(ROOT, "public");
	const path = join(dir, "wrangler.json");
	writeFileSync(path, JSON.stringify(all));
	return path;
}

/** The signed-in user's browser. */

export type DevWorker = {
	readonly url: string;
	readonly log: () => string;
	/** Asks as the signed-in user's app. */
	readonly app: (path: string, method?: string, body?: unknown) => Promise<any>;
	readonly stop: () => Promise<void>;
};

/** Keeps everything it writes in the empty folder `dir`. */
export async function startWorker(dir: string): Promise<DevWorker> {
	const [port, inspector] = [await freePort(), await freePort()];
	const url = `http://127.0.0.1:${port}`;
	writeFileSync(join(dir, "none.env"), "");
	mkdirSync(join(dir, "home"));
	// The Worker imports it, and the config's own build is left out.
	await buildShell();
	let log = "";
	const wrangler = spawn(
		join(ROOT, "node_modules/.bin/wrangler"),
		["dev", "-c", config(dir), "--local", "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(inspector), "--persist-to", join(dir, "state"), "--env-file", join(dir, "none.env"), "--show-interactive-dev-session=false", "--var", "PI_TERM_TOKEN:user", "--var", `PUBLIC_URL:${url}`],
		{ cwd: dir, env: { PATH: process.env.PATH, HOME: join(dir, "home"), CI: "1", WRANGLER_SEND_METRICS: "false" }, stdio: ["ignore", "pipe", "pipe"] },
	);
	for (const stream of [wrangler.stdout!, wrangler.stderr!]) stream.on("data", (chunk) => (log += chunk));
	const up = () => fetch(`${url}/whoami`, { headers: { authorization: "Bearer user" } }).then((response) => response.ok, () => false);
	while (!(await up())) {
		if (wrangler.exitCode !== null) throw new Error(`wrangler dev stopped:\n${log}`);
		await new Promise((resolve) => setTimeout(resolve, 300));
	}
	return {
		url,
		log: () => log,
		app: async (path, method = "GET", body) => {
			const response = await fetch(`${url}${path}`, { method, headers: { authorization: "Bearer user", origin: url, "content-type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) });
			if (response.status !== 200) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
			return response.json();
		},
		stop: async () => {
			const exited = new Promise((resolve) => wrangler.once("exit", resolve));
			if (wrangler.exitCode === null && wrangler.kill("SIGTERM")) await exited;
		},
	};
}

/** How pt is started, with what builds it in `dir`. */
export const programs: [string, (dir: string) => Promise<string[]>][] = [
	["the source", async () => [process.execPath, join(ROOT, "cli/pt.ts")]],
	[
		"a release",
		async (dir) => {
			const release = join(dir, "release");
			await buildBundle(release, { version: "0.0.0", commit: "none", protocol: PROTOCOL, platform: "test" });
			mkdirSync(join(release, "node/bin"), { recursive: true });
			symlinkSync(process.execPath, join(release, "node/bin/node"));
			return [join(release, "pt")];
		},
	],
];
