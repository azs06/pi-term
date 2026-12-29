/**
 * `pt update` (docs/pt-cli/phase-1.md, section 5): puts a newer release in place of the installed one, or goes back to the
 * one before, and has the runner start again from it.
 *
 * Until `current` is switched, by one rename, the machine is as it was. From then on it is the new version's, unless its
 * runner doesn't come up: then `current` is switched back. Killed in between, the next `pt update` ends what was begun.
 * What the release is, is decided by the signed manifest alone (cli/releases.ts).
 */
import { type ChildProcess, spawn } from "node:child_process";
import { lstatSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CHECKOUT } from "../runner/root.ts";
import { type Answer, askRunner, type Drain, drainRunner, stopRunner } from "../runner/status.ts";
import { SIGNALS } from "./ask.ts";
import { download, fetchSmall } from "./download.ts";
import published from "./release.json" with { type: "json" };
import { newestUrl, releaseUrl } from "./release-address.ts";
import { acceptRelease, MANIFEST, RELEASE_KEYS, type ReleaseKey, SIGNATURE } from "./releases.ts";
import { startUp } from "./runtime.ts";
import { compareVersions, parseVersion } from "./semver.ts";
import { currentRelease, DATA, type Host, type Manager, managerFor, readService, type Release, runtimeHome, type Service, thisHost } from "./service.ts";
import { addVersion, lock, makeStage, prepareSwitch, prune, readHistory, releaseIn, unlock, versionBefore, writeHistory } from "./versions.ts";

export const UPDATE_USAGE = `usage: pt update [<version>] [--now]
       pt update --check | --rollback [--now]`;

/** Where releases come from. Tests have their own. */
export type Source = {
	readonly repo: string | undefined;
	readonly keys: readonly ReleaseKey[];
	/** The address that says which version is the newest. */
	readonly newest: (repo: string) => string;
	/** The folder of a version's files. */
	readonly release: (repo: string, version: string) => string;
	/** How long the runner is waited for. */
	readonly waitMs?: number;
};
const PUBLISHED: Source = { repo: (published as { repo?: string }).repo, keys: RELEASE_KEYS, newest: newestUrl, release: releaseUrl };

export type UpdateOptions = {
	readonly version?: string;
	readonly check?: boolean;
	readonly rollback?: boolean;
	/** Without waiting for what the runner still does. */
	readonly now?: boolean;
};

const WAIT_MS = 2 * 60_000;
/** A new version that isn't up by then is taken back. */
const NEW_UP_MS = 30_000;
/** For what is run of a new version before it is used. */
const TRY_MS = 2 * 60_000;

type UpdateHost = Host & { readonly foreign?: string };

export async function update(host: UpdateHost, options: UpdateOptions = {}, source: Source = PUBLISHED): Promise<void> {
	const { home, say } = host;
	if (lstatSync(join(home, DATA, "current"), { throwIfNoEntry: false }) === undefined) throw new Error("pt isn't installed here: there is nothing to update. The install script installs it");
	const installed = currentRelease(home);
	if (options.check) {
		const newest = await newestVersion(host, source);
		if (newest === undefined) say("No pt is released yet.");
		else if (!newer(newest, installed.version)) say(`pt ${installed.version} is installed, and ${newest === installed.version ? "is the newest" : `${newest} is the newest`}.`);
		else say(`pt ${newest} is out, and ${installed.version} is installed. To update: pt update${readHistory(home).rolledBack === newest ? ` ${newest} (it was rolled back here)` : ""}`);
		return;
	}
	lock(home);
	const stage = makeStage(home);
	try {
		// Read again: another update may have ended while this one waited for the lock.
		await (options.rollback ? rollBack : goOn)(host, currentRelease(home), stage, options, source);
	} finally {
		rmSync(stage, { recursive: true, force: true });
		unlock();
	}
}

const newer = (version: string, than: string) => {
	const [one, other] = [parseVersion(version), parseVersion(than)];
	return one !== undefined && (other === undefined || compareVersions(one, other) > 0);
};

/** The newest version as the repo has it. A wrong answer can only hide a release: whatever is installed must be signed, and newer. */
async function newestVersion(host: Host, { repo, newest }: Source): Promise<string | undefined> {
	if (repo === undefined) throw new Error("this pt doesn't know where its releases are");
	const text = (await fetchSmall(host, newest(repo))).toString("utf8");
	let version: unknown;
	try {
		({ version } = JSON.parse(text) as { version?: unknown });
	} catch {
		// Said below.
	}
	if (version === null) return undefined;
	const parsed = typeof version === "string" ? parseVersion(version) : undefined;
	// No text of a stranger's into the terminal.
	if (parsed === undefined || parsed.pre.length > 0) throw new Error(`${newest(repo)} names no release`);
	return version as string;
}

async function goOn(host: UpdateHost, installed: Release, stage: string, options: UpdateOptions, source: Source): Promise<void> {
	const { home, say } = host;
	const runner = await findRunner(host);
	const { trying, rolledBack } = readHistory(home);
	if (runner.how !== "none" && (trying === basename(installed.root) || (typeof runner.answer === "object" && runner.answer.root !== installed.root))) {
		say(`pt ${installed.version} is installed, but this machine's runner doesn't run it yet.`);
		await switchTo(host, stage, installed, installed, runner, options, source);
		tidy(host, stage, installed);
		return runner.how === "service" ? say("Now it does.") : undefined;
	}
	tidy(host, stage, installed);
	const version = options.version ?? (await newestVersion(host, source));
	if (version === undefined) return say("No pt is released yet.");
	if (options.version === undefined) {
		if (!newer(version, installed.version)) return say(`pt ${installed.version} is the newest.`);
		if (version === rolledBack) return say(`pt ${version} is the newest, but was rolled back here. To install it all the same: pt update ${version}`);
	}
	const staged = await getRelease(host, version, installed, stage, source);
	await tryOut(host, staged, version, installed, stage, runner);
	const release = addVersion(home, stage, staged, version, installed);
	await switchTo(host, stage, installed, release, runner, options, source);
	tidy(host, stage, release);
	say(`Updated pt ${installed.version} to ${version}.`);
}

function tidy({ home, say }: Host, stage: string, current: Release): void {
	try {
		prune(home, stage, current);
	} catch (error) {
		say(`Warning: older versions are still there: ${(error as Error).message}`);
	}
}

async function rollBack(host: UpdateHost, installed: Release, stage: string, options: UpdateOptions, source: Source): Promise<void> {
	const { home, say } = host;
	const runner = await findRunner(host);
	const { rolledBack } = readHistory(home);
	// A rollback that was killed before its runner started again is ended: this is not to go back one more.
	const left = typeof runner.answer === "object" && runner.answer.version === rolledBack ? releaseIn(home, basename(runner.answer.root)) : undefined;
	const begun = left !== undefined && left.root !== installed.root;
	const [from, to] = begun ? [left, installed] : [installed, versionBefore(home, installed)];
	if (to === undefined) throw new Error(`there is no version before pt ${installed.version} here to go back to`);
	const { code, out } = await runApart(host, join(to.root, "pt"), ["--version"]);
	if (code !== 0 || out.trim() !== to.version) throw new Error(`pt ${to.version} doesn't run, so ${installed.version} stays: ${out.trim() || `exit ${code}`}`);
	writeHistory(home, { rolledBack: from.version });
	try {
		await switchTo(host, stage, from, to, runner, options, source);
	} catch (error) {
		if (currentRelease(home).root === from.root) writeHistory(home, { rolledBack: begun ? undefined : rolledBack });
		throw error;
	}
	say(`Back to pt ${to.version}.`);
}

/** The release's pt, checked and unpacked in the staging folder. Nothing of it has run. */
async function getRelease(host: Host, version: string, installed: Release, stage: string, { repo, keys, release }: Source): Promise<string> {
	if (repo === undefined) throw new Error("this pt doesn't know where its releases are");
	if (parseVersion(version) === undefined) throw new Error(`not a version such as 0.2.0: ${version}`);
	if (keys.length === 0) throw new Error("this pt has no release keys, so it can't check a release");
	const from = release(repo, version);
	const [manifest, signature] = [await fetchSmall(host, `${from}/${MANIFEST}`), await fetchSmall(host, `${from}/${SIGNATURE}`)];
	const { manifest: signed, file } = acceptRelease({ manifest, signature, installed: installed.version, platform: `${process.platform}-${process.arch}`, keys });
	if (signed.version !== version) throw new Error(`${from} has pt ${signed.version}, not ${version}`);
	host.say(`Downloading pt ${version} (${Math.round(file.size / 1e6)} MB)...`);
	const archive = join(stage, "pt.tar.gz");
	await download(host, `${from}/${file.name}`, archive, file.sha256, file.size);
	const { code, out } = await runApart(host, "tar", ["-xzf", archive, "-C", stage]);
	if (code !== 0) throw new Error(`could not unpack pt ${version}: ${out.trim() || `exit ${code}`}`);
	rmSync(archive);
	return join(stage, "pt");
}

/** Runs the new pt where it is: it must start, and nothing that works with the installed one may fail with it. */
async function tryOut(host: Host, staged: string, version: string, installed: Release, stage: string, { stateDir, service }: Runner): Promise<void> {
	const { code, out } = await runApart(host, join(staged, "pt"), ["--version"]);
	if (code !== 0 || out.trim() !== version) throw new Error(`pt ${version} doesn't run here, so ${installed.version} stays: ${out.trim() || `exit ${code}`}`);
	const check = async (root: string, scratch: string) => {
		const { code: ended, out: said } = await runApart(host, join(root, "pt"), ["update", "--self-check", stateDir, join(stage, scratch)], service?.env.PATH);
		return ended === 0 ? said.split("\n").filter((line) => line !== "") : [`check: ${said.trim().split("\n").at(-1) || `exit ${ended}`}`];
	};
	const wrong = await check(staged, "check-new");
	if (wrong.length === 0) return;
	const part = (line: string) => line.slice(0, line.indexOf(":"));
	const before = (await check(installed.root, "check-old")).map(part);
	const worse = wrong.filter((line) => !before.includes(part(line)));
	if (worse.length > 0) throw new Error(`pt ${version} doesn't work here, so ${installed.version} stays:\n${worse.join("\n")}`);
}

/** Runs a program of a release, or tar, without the service manager's care for whose HOME it is. */
function runApart(host: Host, program: string, args: readonly string[], path = host.env.PATH): Promise<{ readonly code: number | null; readonly out: string }> {
	return new Promise((done, fail) => {
		let child: ChildProcess;
		// In a group of its own: a Ctrl-C is pt's to act on, and a timeout ends its children too.
		const kill = () => {
			try {
				process.kill(-child.pid!, "SIGKILL");
			} catch {
				// It has ended.
			}
		};
		child = spawn(program, args, { cwd: "/", detached: true, env: { ...host.env, PATH: path }, stdio: ["ignore", "pipe", "pipe"] });
		const timer = setTimeout(() => {
			kill();
			fail(new Error(`${basename(program)} did not end in ${TRY_MS / 1000} seconds`));
		}, TRY_MS);
		const stop = () => {
			kill();
			fail(new Error("interrupted"));
		};
		if (host.signal?.aborted) stop();
		host.signal?.addEventListener("abort", stop, { once: true });
		let out = "";
		for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => (out += chunk));
		child.once("error", (error) => {
			clearTimeout(timer);
			fail(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			host.signal?.removeEventListener("abort", stop);
			done({ code, out });
		});
	});
}

type Runner = {
	/** `service`: pt's own service runs it; `hand`: it is `pt runtime run`'s; `none`: there is none, or it isn't pt's to touch. */
	readonly how: "service" | "hand" | "none";
	readonly stateDir: string;
	readonly service: Service | undefined;
	readonly answer: Answer | undefined;
	readonly manager: Manager;
	readonly pid?: number;
};

async function findRunner(host: UpdateHost): Promise<Runner> {
	const service = readService(host);
	const stateDir = runtimeHome(host, service);
	const manager = managerFor(host);
	const answer = await askRunner(stateDir);
	const facts = { service, stateDir, manager, answer, ...(typeof answer === "object" && { pid: answer.pid }) };
	if (service?.kind === "release" && host.foreign === undefined) {
		const { active, pid } = await manager.state();
		if (active && (typeof answer !== "object" || answer.pid === pid)) return { ...facts, how: "service", pid };
	}
	if (typeof answer === "object" && dirname(answer.root) === dirname(currentRelease(host.home).root)) return { ...facts, how: "hand" };
	return { ...facts, how: "none" };
}

/**
 * Switches `current` from `from` to `to`, which may be the same after an update that was killed, and has the runner run it.
 * Throws with `from` in use again when `to` doesn't come up.
 */
async function switchTo(host: UpdateHost, stage: string, from: Release, to: Release, runner: Runner, { now = false, rollback = false }: UpdateOptions, { waitMs = WAIT_MS }: Source): Promise<void> {
	const { home, say } = host;
	const { how, stateDir, manager, pid, answer, service } = runner;
	// What the machine runs is decided by then: a full disk doesn't change that.
	const settled = (change?: { rolledBack: undefined }) => {
		try {
			writeHistory(home, { trying: undefined, ...change });
		} catch (error) {
			say(`Warning: ${(error as Error).message}`);
		}
	};
	const drain = how === "none" || now ? undefined : await quiet(host, runner, waitMs);
	try {
		const same = from.root === to.root;
		const former = same ? versionBefore(home, from) : from;
		if (host.interrupted?.()) throw new Error("interrupted: nothing was changed");
		if (!rollback) writeHistory(home, { ...(!same && { before: { ...readHistory(home).before, [basename(to.root)]: basename(from.root) } }), ...(how === "service" && { trying: basename(to.root) }) });
		const { there, back } = prepareSwitch(home, stage, former ?? from, to);
		if (!same) there();
		if (how === "service") {
			try {
				const check = (up: Answer) => {
					if (typeof up !== "object" || up.root !== to.root || up.version !== to.version) throw new Error(`the runner that came up is ${typeof up === "object" ? `pt ${up.version}` : "another one"}`);
				};
				await startUp(host, { ...manager, start: manager.restart }, stateDir, check, { upMs: NEW_UP_MS, former: pid ?? "none" });
			} catch (error) {
				const why = `the runner of pt ${to.version} didn't come up: ${(error as Error).message}.`;
				if (former === undefined) throw new Error(`${why} Why: pt runtime logs`, { cause: error });
				back();
				settled(undefined);
				try {
					await startUp({ ...host, interrupted: undefined }, { ...manager, start: manager.restart }, stateDir, undefined, { former: pid ?? "none" });
				} catch (again) {
					throw new Error(`${why}\npt ${former.version} is in use again, but its runner doesn't come up either: ${(again as Error).message}. The agent can't use this machine now. Try: pt runtime restart, or: pt doctor`, { cause: again });
				}
				throw new Error(`${why}\npt ${former.version} is in use again, and running.`, { cause: error });
			}
		} else if (how === "hand") {
			const stopped = await stopRunner(stateDir);
			say(`${stopped ? "The runner started by hand is stopped" : `Stop the runner started by hand (process ${pid})`}. To start it with pt ${to.version}: pt runtime run`);
		} else if (service?.kind === "checkout") say(`This machine's runner goes on from the checkout ${service.checkout}. To run pt's own copy instead: pt runtime install`);
		else if (answer !== undefined) say(`This machine's runner is not pt's own copy${typeof answer === "object" ? ` (${answer.root})` : ""}, and goes on.`);
		settled(rollback ? undefined : { rolledBack: undefined });
	} finally {
		drain?.end();
	}
}

/** Has the runner take no new work, and waits until it has done what it does. */
async function quiet(host: Host, { stateDir, answer }: Runner, waitMs: number): Promise<Drain | undefined> {
	const drain = await drainRunner(stateDir);
	if (drain === undefined) {
		if (answer !== undefined) host.say("This runner can't say what it still does, so it is not waited for.");
		return undefined;
	}
	const until = Date.now() + waitMs;
	let told = false;
	while (drain.busy().length > 0) {
		const doing = drain.busy().join(", ");
		const stop = host.interrupted?.() ? "interrupted: nothing was changed" : Date.now() >= until ? `this machine is still at work after ${Math.round(waitMs / 60_000)} minutes: ${doing}. Nothing was changed. To restart its runner all the same: pt update --now` : undefined;
		if (stop !== undefined) {
			drain.end();
			throw new Error(stop);
		}
		if (!told) host.say(`Waiting for this machine to finish: ${doing}`);
		told = true;
		if (!drain.held()) break;
		await host.sleep(200);
	}
	if (!drain.held()) throw new Error("the runner ended while pt waited for it. Nothing was changed: run this again");
	return drain;
}

export function parseUpdate(args: readonly string[]): UpdateOptions {
	const flags = args.filter((arg) => arg.startsWith("-"));
	const [version, ...more] = args.filter((arg) => !arg.startsWith("-"));
	const has = (flag: string) => flags.includes(flag);
	if (more.length > 0 || flags.some((flag) => !["--check", "--now", "--rollback"].includes(flag)) || (has("--check") && args.length > 1) || (has("--rollback") && version !== undefined)) throw new Error(UPDATE_USAGE);
	return { version, check: has("--check"), rollback: has("--rollback"), now: has("--now") };
}

/** `make`, `source` and `checkout` are for tests. */
export async function run(args: readonly string[], make: typeof thisHost = thisHost, source = PUBLISHED, checkout = CHECKOUT ?? ""): Promise<void> {
	if (args.length === 3 && args[0] === "--self-check") return (await import("./self-check.ts")).run(args.slice(1));
	let stopped: number | undefined;
	const stopping = new AbortController();
	const host = make((line) => console.log(line), () => stopped !== undefined, stopping.signal);
	try {
		const options = parseUpdate(args);
		if (checkout !== "") throw new Error(`this pt runs from the checkout ${checkout}: update that with git`);
		if (host.uid === 0) throw new Error("run it as yourself, without sudo");
		// Nor may writing to a terminal that closed end pt halfway.
		for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
		// As with `pt runtime`: what is under way ends, or is undone, first.
		for (const [signal, code] of SIGNALS) {
			process.on(signal, () => {
				stopped = code;
				stopping.abort();
			});
		}
		// The runner takes no program from a folder others could write to.
		process.umask(0o022);
		await update(host, options, source);
	} catch (error) {
		console.error((error as Error).message);
		process.exitCode = stopped ?? 1;
	}
}
