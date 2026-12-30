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
import { type Answer, askRunner, type Drain, drainRunner, REACH_MS, stopRunner } from "../runner/status.ts";
import { SIGNALS } from "./ask.ts";
import { openCopies } from "./onboard.ts";
import { download, fetchSmall } from "./download.ts";
import published from "./release.json" with { type: "json" };
import { newestUrl, releaseUrl } from "./release-address.ts";
import { acceptRelease, MANIFEST, RELEASE_KEYS, type ReleaseKey, SIGNATURE } from "./releases.ts";
import { checkMachine, startUp } from "./runtime.ts";
import { compareVersions, parseVersion } from "./semver.ts";
import { currentRelease, DATA, type Host, type Manager, managerFor, readService, type Release, runtimeHome, type Service, serviceFile, type ServiceState, thisHost } from "./service.ts";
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
		else say(`pt ${newest} is out, and ${installed.version} is installed. To update: pt update${readHistory(home).rolledBack.includes(newest) ? ` ${newest} (it was rolled back here)` : ""}`);
		return;
	}
	lock(home);
	const stage = makeStage(home);
	try {
		await (options.rollback ? rollBack : goOn)(host, stage, options, source);
		if (!options.rollback) {
			const service = readService(host);
			openCopies(host, runtimeHome(host, service), service?.checkout);
		}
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

async function goOn(host: UpdateHost, stage: string, options: UpdateOptions, source: Source): Promise<void> {
	const { home, say } = host;
	const runner = await finish(host, stage, options, source);
	const installed = currentRelease(home);
	tidy(host, stage, installed);
	const version = options.version ?? (await newestVersion(host, source));
	if (version === undefined) return say("No pt is released yet.");
	if (options.version === undefined) {
		if (!newer(version, installed.version)) return say(`pt ${installed.version} is the newest.`);
		if (readHistory(home).rolledBack.includes(version)) return say(`pt ${version} is the newest, but was rolled back here. To install it all the same: pt update ${version}`);
	} else if (version === installed.version) return say(`pt ${version} is installed already.`);
	const staged = await getRelease(host, version, installed, stage, source);
	await tryOut(host, staged, version, installed, stage, runner);
	const release = addVersion(home, stage, staged, version, installed);
	await switchTo(host, stage, { from: installed, to: release }, runner, options, source);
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

/** Has the runner run what is installed, where a switch was killed, or install.sh left that to the user. Returns the runner there is then. */
async function finish(host: UpdateHost, stage: string, options: UpdateOptions, source: Source): Promise<Runner> {
	const { home, say } = host;
	const installed = currentRelease(home);
	const runner = await findRunner(host);
	const { trying } = readHistory(home);
	const left = trying?.to === basename(installed.root) ? trying : undefined;
	const runs = typeof runner.answer === "object" ? runner.answer.root : undefined;
	if (runner.how === "none" || runs === installed.root || (runs === undefined && left === undefined)) {
		// Also of a switch that was killed before `current` moved.
		if (trying !== undefined) settled(host, installed);
		return runner;
	}
	say(`pt ${installed.version} is installed, but this machine's runner doesn't run it yet.`);
	// What runs now is what is known to work.
	const from = (runs === undefined ? releaseIn(home, left?.from) : releaseIn(home, basename(runs))) ?? versionBefore(home, installed);
	await switchTo(host, stage, { from, to: installed, begun: true }, runner, { ...options, rollback: left?.back }, source);
	if (runner.how === "service") say("Now it does.");
	return findRunner(host);
}

async function rollBack(host: UpdateHost, stage: string, options: UpdateOptions, source: Source): Promise<void> {
	const { home, say } = host;
	const installed = currentRelease(home);
	const { trying } = readHistory(home);
	// One that was killed is ended: this is not to go back one more.
	if (trying?.back && trying.to === basename(installed.root)) {
		await finish(host, stage, options, source);
		return say(`Back to pt ${installed.version}.`);
	}
	const to = versionBefore(home, installed);
	if (to === undefined) throw new Error(`there is no version before pt ${installed.version} here to go back to`);
	const runner = await findRunner(host);
	const wrong = await startsAs(host, to.root, to.version);
	if (wrong !== undefined) throw new Error(`pt ${to.version} doesn't run, so ${installed.version} stays: ${wrong}`);
	await switchTo(host, stage, { from: installed, to }, runner, options, source);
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
	const { code, all } = await runApart(host, "tar", ["-xzf", archive, "-C", stage]);
	if (code !== 0) throw new Error(`could not unpack pt ${version}: ${all || `exit ${code}`}`);
	rmSync(archive);
	return join(stage, "pt");
}

/** Undefined when the pt in `root` starts and says it is `version`; else what it does. */
async function startsAs(host: Host, root: string, version: string): Promise<string | undefined> {
	// Apart from what a shell may warn of its locale each time it starts.
	const { code, out, all } = await runApart(host, join(root, "pt"), ["--version"]);
	return code === 0 && out.trim() === version ? undefined : all || `exit ${code}`;
}

/** Runs the new pt where it is: it must start, and nothing that works with the installed one may fail with it. */
async function tryOut(host: Host, staged: string, version: string, installed: Release, stage: string, { stateDir, service }: Runner): Promise<void> {
	const other = await startsAs(host, staged, version);
	if (other !== undefined) throw new Error(`pt ${version} doesn't run here, so ${installed.version} stays: ${other}`);
	const check = async (root: string, scratch: string) => {
		const { code, out, all } = await runApart(host, join(root, "pt"), ["update", "--self-check", stateDir, join(stage, scratch)], service?.env.PATH);
		return { failed: code === 0 ? undefined : all.split("\n").at(-1) || `exit ${code}`, wrong: out.split("\n").filter((line) => line !== "") };
	};
	const { failed, wrong } = await check(staged, "check-new");
	// Whatever the installed one does: then nothing is known of the new one.
	if (failed !== undefined) throw new Error(`pt ${version} can't check itself here, so ${installed.version} stays: ${failed}`);
	if (wrong.length === 0) return;
	const part = (line: string) => line.slice(0, line.indexOf(":"));
	const before = (await check(installed.root, "check-old")).wrong.map(part);
	const worse = wrong.filter((line) => !before.includes(part(line)));
	if (worse.length > 0) throw new Error(`pt ${version} doesn't work here, so ${installed.version} stays:\n${worse.join("\n")}`);
}

/** Runs a program of a release, or tar, without the service manager's care for whose HOME it is. `out`: its stdout; `all`: with its stderr. */
function runApart(host: Host, program: string, args: readonly string[], path = host.env.PATH): Promise<{ readonly code: number | null; readonly out: string; readonly all: string }> {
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
			clearTimeout(timer);
			kill();
			fail(new Error("interrupted"));
		};
		if (host.signal?.aborted) stop();
		host.signal?.addEventListener("abort", stop, { once: true });
		let [out, all] = ["", ""];
		child.stdout!.on("data", (chunk) => (out += chunk));
		for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => (all += chunk));
		child.once("error", (error) => {
			clearTimeout(timer);
			host.signal?.removeEventListener("abort", stop);
			fail(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			host.signal?.removeEventListener("abort", stop);
			done({ code, out, all: all.trim() });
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
	const answer = await askRunner(stateDir, REACH_MS);
	const facts = { service, stateDir, manager, answer, ...(typeof answer === "object" && { pid: answer.pid }) };
	const ours = typeof answer === "object" && dirname(answer.root) === dirname(currentRelease(host.home).root);
	// The user may have changed the service's file: it is still what runs a runner of its process.
	if (host.foreign === undefined && (service?.kind === "release" || (service?.kind === "other" && ours))) {
		const { active = false, pid, ended } = (await serviceState(host, manager)) ?? {};
		// It ended for a reason that is no version's: this machine isn't paired (78), or not any more (0). launchd has it as active.
		const over = pid === undefined && (ended === "exit 0" || ended === "exit 78");
		// systemd's `failed`: it gave up on it. One that the user stopped didn't end by itself.
		const failed = ended !== undefined && !over;
		if ((active || failed) && (typeof answer === "object" ? answer.pid === pid : !over)) return { ...facts, how: "service", pid };
	}
	return { ...facts, how: ours ? "hand" : "none" };
}

/** Undefined where systemd is off, as WSL may have it: then no service runs, and what is up was started by hand. */
async function serviceState(host: Host, manager: Manager): Promise<ServiceState | undefined> {
	try {
		return await manager.state();
	} catch (error) {
		if (host.platform.wsl?.systemd.running === false) return undefined;
		// It says what to do.
		await checkMachine(host);
		throw error;
	}
}

/** Notes that the runner is up with `release`, or that there is none to wait for. A full disk changes nothing of that. */
function settled({ home, say }: Host, release: Release): void {
	try {
		writeHistory(home, { trying: undefined, rolledBack: readHistory(home).rolledBack.filter((version) => version !== release.version) });
	} catch (error) {
		say(`Warning: ${(error as Error).message}`);
	}
}

/** `begun`: `current` leads to `to` already. */
type Switch = { readonly from: Release | undefined; readonly to: Release; readonly begun?: boolean };

/** Switches `current`, and has the runner run `to`. Throws with `from` in use again when `to` doesn't come up. */
async function switchTo(host: UpdateHost, stage: string, { from, to, begun = false }: Switch, runner: Runner, { now = false, rollback = false }: UpdateOptions, { waitMs = WAIT_MS }: Source): Promise<void> {
	const { home, say } = host;
	const { how, stateDir, manager, pid, answer, service } = runner;
	// A new runner that never came up does nothing to wait for.
	const drain = how === "none" || now || (begun && answer === undefined) ? undefined : await quiet(host, runner, waitMs);
	try {
		if (host.interrupted?.()) throw new Error("interrupted: nothing was changed");
		const { there, back } = prepareSwitch(home, stage, from ?? to, to);
		const { before, rolledBack } = readHistory(home);
		writeHistory(home, {
			...(from !== undefined && { trying: { to: basename(to.root), from: basename(from.root), back: rollback } }),
			...(!begun && from !== undefined && (rollback ? { rolledBack: [...new Set([...rolledBack, from.version])] } : { before: { ...before, [basename(to.root)]: basename(from.root) } })),
		});
		if (!begun) there();
		if (how === "service") {
			try {
				const check = (up: Answer) => {
					if (typeof up !== "object" || up.root !== to.root || up.version !== to.version) throw new Error(`the runner that came up is ${typeof up === "object" ? `pt ${up.version}` : "another one"}`);
				};
				await startUp(host, { ...manager, start: manager.restart }, stateDir, check, { upMs: NEW_UP_MS, former: pid ?? "none" });
			} catch (error) {
				const why = `the runner of pt ${to.version} didn't come up: ${(error as Error).message}.`;
				if (from === undefined) throw new Error(`${why} Why: pt runtime logs`, { cause: error });
				back();
				settled(host, from);
				try {
					// The new version's runner may still answer while it is ended.
					const last = await manager.state().catch(() => undefined);
					const check = (up: Answer) => {
						if (typeof up === "object" && up.root !== from.root) throw new Error(`the runner that came up is pt ${up.version}, from ${up.root}`);
					};
					await startUp({ ...host, interrupted: undefined }, { ...manager, start: manager.restart }, stateDir, check, { former: last?.pid ?? pid ?? "none" });
				} catch (again) {
					// It may never have been stopped, if a restart was all that failed.
					const up = await askRunner(stateDir, REACH_MS);
					if (typeof up === "object" && up.root !== from.root) throw new Error(`${why}\npt ${from.version} is in use again, but this machine's runner is pt ${up.version}, from ${up.root}. Does ${serviceFile(host)} name it?`, { cause: again });
					if (typeof up !== "object") {
						const already = !begun && answer === undefined ? ", as before this" : "";
						throw new Error(`${why}\npt ${from.version} is in use again, but its runner doesn't come up either${already}: ${(again as Error).message}. The agent can't use this machine now. Try: pt runtime restart, or: pt doctor`, { cause: again });
					}
				}
				throw new Error(`${why}\npt ${from.version} is in use again, and running.`, { cause: error });
			}
		} else if (how === "hand") {
			const stopped = await stopRunner(stateDir);
			say(`${stopped ? "The runner started by hand is stopped" : `Stop the runner started by hand (process ${pid})`}. To start it again: pt runtime run`);
		} else if (service?.kind === "checkout") say(`This machine's runner goes on from the checkout ${service.checkout}. To run pt's own copy instead: pt runtime install`);
		else if (answer !== undefined) say(`This machine's runner is not pt's own copy${typeof answer === "object" ? ` (${answer.root})` : ""}, and goes on.`);
		settled(host, to);
	} finally {
		drain?.end();
	}
}

/** Has the runner take no new work, and waits until it has done what it does. */
async function quiet(host: Host, { stateDir, answer, pid }: Runner, waitMs: number): Promise<Drain | undefined> {
	const drain = await drainRunner(stateDir);
	if (drain === "refused" && (answer !== undefined || pid !== undefined)) throw new Error("this machine's runner doesn't answer, so pt can't tell what it still does. Nothing was changed. Run this again, or don't wait for it: pt update --now");
	if (typeof drain !== "object") {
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
