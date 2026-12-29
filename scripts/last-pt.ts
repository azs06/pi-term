/**
 * The last released pt, on this machine, against the Worker of this checkout (`wrangler dev --local`): it pairs, connects,
 * logs in, chats, and runs a command reads and writes a file for the agent, and logs out. CI does it on every pull request
 * (.github/workflows/last-pt.yml).
 *
 *   node scripts/last-pt.ts                          the release cli/release.json names, checked with cli/release-keys.json
 *   node scripts/last-pt.ts --archive <file>         one built here (npm run build:pt), which nothing checks
 *
 * Everything it makes is in a folder of its own under the home folder: every command may use the temp folders.
 */
import { equal, match, ok } from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import release from "../cli/release.json" with { type: "json" };
import { checkArchive, MANIFEST, type ReleaseKey, releaseUrl, SIGNATURE, verifyManifest } from "../cli/releases.ts";
import { startWorker } from "../test/node/fixtures/dev-worker.ts";
import { repoOf } from "./github-releases.ts";

/** Downloads the release's archive for `platform` from `url` into `dir`, and checks it. */
export async function fetchRelease(url: string, version: string, platform: string, dir: string, keys?: readonly ReleaseKey[]): Promise<string> {
	const get = async (name: string) => {
		const response = await fetch(`${url}/${name}`);
		if (!response.ok) throw new Error(`${url}/${name}: HTTP ${response.status}`);
		return Buffer.from(await response.arrayBuffer());
	};
	const { manifest, signedBy } = verifyManifest(await get(MANIFEST), await get(SIGNATURE), keys);
	if (manifest.version !== version) throw new Error(`the release of ${version} holds ${manifest.version}`);
	const file = manifest.files.find((each) => each.platform === platform);
	if (file === undefined) throw new Error(`pt ${version} has nothing for ${platform}`);
	const path = join(dir, file.name);
	writeFileSync(path, await get(file.name));
	await checkArchive(path, file);
	console.log(`ok  pt ${version} is signed by the ${signedBy} key`);
	return path;
}

/** Throws at the first thing that doesn't work. */
async function tryOut(archive: string, dir: string): Promise<void> {
	execFileSync("tar", ["-xzf", archive, "-C", dir]);
	const home = join(dir, "user");
	for (const folder of [home, join(home, "code")]) mkdirSync(folder);
	const worker = await startWorker(dir);
	const children: ChildProcess[] = [];
	const start = (...args: string[]) => {
		const child = spawn(join(dir, "pt/pt"), args, { cwd: "/", env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", PI_TERM_NOTES_SYNC: "off", PI_TERM_RELAY: "" }, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
		children.push(child);
		const run = { child, out: "", code: new Promise<number | null>((done) => child.once("close", done)) };
		for (const stream of [child.stdout, child.stderr]) stream.on("data", (text) => (run.out += text));
		return run;
	};
	const pt = async (...args: string[]) => {
		const run = start(...args);
		equal(await run.code, 0, `pt ${args.join(" ")}: ${run.out}`);
		return run.out;
	};
	const until = async (what: string, there: () => boolean | Promise<boolean>) => {
		for (const end = Date.now() + 60_000; !(await there()); await new Promise((done) => setTimeout(done, 200))) if (Date.now() > end) throw new Error(`waited a minute for ${what}`);
	};
	/** Runs it, and approves the code it shows as the app does. */
	const approved = async (args: readonly string[], path: string, body: object) => {
		const run = start(...args);
		const code = () => /ode: {2}(\S{4}-\S{4})/.exec(run.out)?.[1];
		await until(`a code from pt ${args[0]}: ${run.out}`, () => code() !== undefined || run.child.exitCode !== null);
		ok(code(), `pt ${args.join(" ")}: ${run.out}`);
		await worker.app(path, "POST", { code: code(), ...body });
		equal(await run.code, 0, `pt ${args.join(" ")}: ${run.out}`);
	};
	let runner: ReturnType<typeof start> | undefined;
	try {
		// Never without --no-service: that would be the service of whoever runs this.
		await approved(["onboard", worker.url, "--no-service", "--grant", "~/code"], "/pairing/approve", { name: "last", preset: "personal" });
		runner = start("runtime", "run");
		await until("the runner to connect", async () => ((await worker.app("/runners")) as { runnerId: string; online?: boolean }[]).some((each) => each.runnerId === "last" && each.online));
		console.log("ok  its runner pairs and connects");
		await approved(["login", worker.url], "/cli-logins/approve", {});
		match(await pt("send", "Hi"), /Hello from the agent\./);
		console.log("ok  pt logs in and chats");

		const tool = (name: string, args: object) => pt("send", `${name} ${JSON.stringify(args)}`);
		await tool("use_machine", { machine: "last" });
		await tool("write", { path: join(home, "code/a.txt"), content: "written by the agent" });
		equal(readFileSync(join(home, "code/a.txt"), "utf8"), "written by the agent");
		match(await tool("read", { path: join(home, "code/a.txt") }), /written by the agent/);
		match(await tool("bash", { command: `cat ${join(home, "code/a.txt")} | tr a-z A-Z; echo made > ${join(home, "code/b.txt")}` }), /WRITTEN BY THE AGENT/);
		equal(readFileSync(join(home, "code/b.txt"), "utf8"), "made\n");
		console.log("ok  the agent writes and reads a file and runs a command there");
		match(await pt("machines"), /last/);
		await pt("logout");
		console.log("ok  pt lists the machines and logs out");
	} catch (error) {
		throw new Error(`${error instanceof Error ? error.message : String(error)}\nThe runner said:\n${runner?.out ?? ""}\nThe Worker said:\n${worker.log().slice(-4000)}`, { cause: error });
	} finally {
		await Promise.all(children.filter(({ exitCode, signalCode }) => exitCode === null && signalCode === null).map((child) => new Promise((done) => (child.once("close", done), child.kill()))));
		await worker.stop();
	}
}

if (import.meta.main) {
	const { values } = parseArgs({ options: { archive: { type: "string" } } });
	const { version } = release as { version: string | null };
	if (values.archive === undefined && version === null) console.log("Skipped: no pt is released yet (cli/release.json)");
	else {
		const dir = realpathSync(mkdtempSync(join(homedir(), ".pi-term-last-pt-")));
		try {
			const repo = () => repoOf(execFileSync("git", ["config", "remote.origin.url"], { cwd: import.meta.dirname, encoding: "utf8" }));
			await tryOut(values.archive === undefined ? await fetchRelease(releaseUrl(repo(), version!), version!, `${process.platform}-${process.arch}`, dir) : resolve(values.archive), dir);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
}
