/**
 * `pt runtime`: this machine's runner as a service (docs/pt-cli/phase-2.md, section 5). It took over the service part of
 * runner/install.sh and all of runner/uninstall.sh. The service's file and launchd and systemd are in cli/service.ts.
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonical, expandHome, policyFrom } from "../runner/access.ts";
import { unmakeable } from "../runner/grant.ts";
import { finishPairing, identity, keepAccessAddress, readPaired, RUNNER_JSON, writePrivate } from "../runner/pair.ts";
import { onWindowsDrive, withoutWindowsPath } from "../runner/platform.ts";
import type { ToolsChoice } from "../runner/sandbox-tools.ts";
import { type Answer, askRunner } from "../runner/status.ts";
import { VERSION } from "../runner/version.ts";
import { SIGNALS } from "./ask.ts";
import { askCli, readLogin, stateDirOf } from "./auth.ts";
import { type Build, browserAnswer, installBrowser, removeBrowser } from "./browser.ts";
import { removeDownloads, runnerIsOlder } from "./download.ts";
import { type MachineRow, machineLines } from "./machines.ts";
import { type Machine, removeTools, setUpSandbox } from "./sandbox-tools.ts";
import { currentRelease, DATA, type Host, logFile, type Manager, managerFor, parseService, readService, type Release, releasePt, runtimeHome, type Service, serviceFile, type ServiceState, serviceText, thisHost, UNIT, type Variables } from "./service.ts";

export const RUNTIME_USAGE = `usage: pt runtime run | install | uninstall | start | stop | restart | status | logs [-f] [-n <lines>]
       pt runtime browser install | remove              (macOS)
       pt runtime sandbox [auto | system | bundled]     (Linux and WSL)`;

/** Trying the sandbox, which is slow on a slow machine, comes before a runner answers. */
const UP_MS = 60_000;
/**
 * One that launchd restarted may be started only 10 seconds after the last start (ThrottleInterval), and until then launchd
 * says how the one before ended.
 */
const THROTTLE_MS = 12_000;
/** A runner that answers may still fail as it goes on starting. */
const SETTLE_MS = 1_500;

const nameOf = ({ platform }: Host) => (platform.os === "darwin" ? "launchd" : "systemd");

/** The end of a log that only grows: launchd never starts a new one. */
function tail(file: string, bytes = 8_192): string {
	const fd = openSync(file, "r");
	try {
		const { size } = fstatSync(fd);
		const end = Buffer.alloc(Math.min(bytes, size));
		return end.toString("utf8", 0, readSync(fd, end, 0, end.length, size - end.length));
	} finally {
		closeSync(fd);
	}
}

/** The last line the service's runner logged, which says why it stopped. */
async function lastLine(host: Host): Promise<string | undefined> {
	try {
		const text = host.platform.os === "darwin" ? tail(logFile(host.home)) : (await host.run("journalctl", ["--user", `_SYSTEMD_USER_UNIT=${UNIT}`, "-n", "1", "-o", "cat", "--no-pager", "-q"])).out;
		return text.trimEnd().split("\n").at(-1) || undefined;
	} catch {
		return undefined;
	}
}

/**
 * Start the service, and wait until its runner is up and stays up. Being offline is no failure: it only has to start.
 * `former`: the process that ran before, with `manager.start` a restart: neither its last answers nor its end count.
 */
export async function startUp(host: Host, manager: Pick<Manager, "start" | "state">, stateDir: string, check: (answer: Answer) => void = () => {}, { upMs = UP_MS, former }: { readonly upMs?: number; readonly former?: number | "none" } = {}): Promise<void> {
	const before = await lastLine(host);
	await manager.start();
	for (let waited = 0; waited < upMs; waited += 250) {
		if (host.interrupted?.()) throw new Error("interrupted");
		const answer = await askRunner(stateDir);
		// It took askRunner's 2 seconds to know this.
		if (answer === "busy") waited += 2_000;
		else if (answer !== undefined && (typeof answer !== "object" || answer.pid !== former)) {
			check(answer);
			await host.sleep(SETTLE_MS);
			const later = await askRunner(stateDir);
			if (typeof later === "object" && typeof answer === "object" ? later.pid === answer.pid : later === "silent" && answer === "silent") return;
		}
		const { pid, ended } = await manager.state();
		const early = former !== undefined && host.platform.os === "darwin" && waited < THROTTLE_MS;
		if (!early && pid === undefined && ended !== undefined && (await askRunner(stateDir)) === undefined) {
			const line = await lastLine(host);
			// The last word of the runner before it says nothing of this one.
			throw new Error(`the runner stopped at once (${ended})${line === undefined || line === before ? "" : `: ${line}`}`);
		}
		await host.sleep(250);
	}
	throw new Error(`the runner did not come up in ${upMs / 1000} seconds`);
}

/** Refuses a machine that can't run the runner, or its service, before anything is changed. */
export async function checkMachine(host: Host, service = true, onboarding = false): Promise<void> {
	const { os, wsl } = host.platform;
	if (os === "darwin") return;
	if (os === "other") throw new Error("the runner installs on macOS and Linux only");
	const distro = wsl?.distro ?? "<distro>";
	if (wsl?.version === 1) {
		throw new Error(`this is WSL 1, where the runner's sandbox can't run. Convert it to WSL 2, in Windows: wsl.exe --set-version ${distro} 2 (wsl.exe -l -v lists them)`);
	}
	if (!service || (await host.run("systemctl", ["--user", "show-environment"]).catch(() => ({ code: 1 }))).code === 0) return;
	if (wsl?.systemd.configured && !wsl.systemd.running) {
		throw new Error("systemd is turned on in /etc/wsl.conf but not running yet: restart WSL (in Windows: wsl.exe --shutdown) and run this again");
	}
	if (wsl !== undefined && !wsl.systemd.running) {
		throw new Error(
			"systemd is off in this WSL distro, and the service needs it. Turn it on in /etc/wsl.conf:\n  printf '[boot]\\nsystemd=true\\n' | sudo tee -a /etc/wsl.conf\n(or add systemd=true to its [boot] section if it has one), restart WSL (in Windows: wsl.exe --shutdown) and run this again. Until then: " +
				(onboarding ? "pt onboard <address> --no-service, then pt runtime run" : "pt runtime run"),
		);
	}
	throw new Error(`no systemd user session (systemctl --user fails): log in through a normal session or ssh, not su or sudo${onboarding ? ". Without the service: --no-service" : ""}`);
}

export type Identity = { readonly id: string; readonly url: string; readonly agent: string };

const PLAIN_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PLAIN_URL = /^https?:\/\/[A-Za-z0-9.:[\]-]+(\/[A-Za-z0-9._~/-]*)?$/;

/**
 * What the service there now says of who it is. Nothing once this machine was paired again: until the service is
 * replaced, it still names the machine it was.
 */
export function saidBy(host: Pick<Host, "platform" | "home">, stateDir: string, old: Service | undefined): Variables | undefined {
	const { pairedAt } = readPaired(stateDir).paired ?? {};
	return old !== undefined && pairedAt !== undefined && pairedAt > statSync(serviceFile(host)).mtimeMs ? undefined : old?.env;
}

/**
 * Who the service will be, for runner.json, which is where the runner reads it once the service no longer says it: what
 * the service there now is, else what runner.json has, with this shell's variables only for what neither says.
 */
export function whoItIs(host: Host, stateDir: string, old: Service | undefined): Identity {
	const { paired } = readPaired(stateDir);
	const said = saidBy(host, stateDir, old);
	const from = {
		...(said ?? { PI_TERM_RUNNER: paired?.id ?? host.env.PI_TERM_RUNNER, PI_TERM_AGENT: paired?.agent ?? host.env.PI_TERM_AGENT }),
		// One of install.sh's always says it, but may have been edited since.
		PI_TERM_URL: said?.PI_TERM_URL ?? paired?.url ?? host.env.PI_TERM_URL?.trim(),
	};
	const self = identity(from, stateDir, { macDefault: host.platform.os === "darwin" });
	if ("unpaired" in self) throw new Error(self.unpaired);
	const { runnerId: id, url, agent } = self;
	if (!PLAIN_ID.test(id)) throw new Error(`machine id "${id}": use lowercase letters, digits and '-'`);
	if (!PLAIN_URL.test(url)) throw new Error(`"${url}" is not a plain http(s) address`);
	for (const [now, saved] of [
		[id, paired?.id],
		[url, paired?.url?.replace(/\/$/, "")],
		[agent, paired?.agent],
	]) {
		if (saved !== undefined && saved !== now) {
			throw new Error(`the service there now uses "${now}", but ${join(stateDir, RUNNER_JSON)} says "${saved}". If that file is right: pt runtime uninstall, then install. Else correct it`);
		}
	}
	return { id, url, agent };
}

/** Adds what runner.json doesn't say yet, and changes nothing it does. Returns what undoes that. */
export function saveIdentity(stateDir: string, { id, url, agent }: Omit<Identity, "url"> & { readonly url?: string }): () => void {
	const path = join(stateDir, RUNNER_JSON);
	const text = existsSync(path) ? readFileSync(path, "utf8") : undefined;
	const before = text === undefined ? {} : (JSON.parse(text) as Record<string, unknown>);
	const after = { id, ...(url !== undefined && { url }), ...(agent !== "root" && { agent }), ...before };
	if (Object.keys(after).length === Object.keys(before).length) return () => {};
	writePrivate(path, `${JSON.stringify(after, null, 2)}\n`);
	return () => (text === undefined ? rmSync(path, { force: true }) : writePrivate(path, text));
}

/** Now runner.json's. */
const IDENTITY = new Set(["PI_TERM_RUNNER", "PI_TERM_URL", "PI_TERM_AGENT"]);

/** The service's environment: what the old one had, but for who it is, with this shell's PATH added to its own. */
function variables(host: Host, stateDir: string, old: Service | undefined): Variables {
	const kept = Object.fromEntries(Object.entries(old?.env ?? {}).filter(([name]) => !IDENTITY.has(name) && name !== "PATH" && name !== "HOME" && name !== "PI_TERM_HOME"));
	const both = [...new Set([...(old?.env.PATH ?? "").split(":"), ...(host.env.PATH ?? "").split(":")])].filter((folder) => folder !== "").join(":");
	const env = {
		PATH: host.platform.wsl === undefined ? both : withoutWindowsPath(both, host.platform.wsl),
		HOME: host.home,
		...(stateDir !== join(host.home, ".config/pi-term") && { PI_TERM_HOME: stateDir }),
		...kept,
	};
	for (const [name, value] of Object.entries(env)) if (/[\0-\x1f\x7f]/.test(name + value)) throw new Error(`${name} has a line break or another control character, which a service can't be given`);
	return env;
}

/** The access file and what it grants, as far as this needs to know. */
export function granted(stateDir: string): { readonly file: string; readonly text?: string; readonly paths: readonly string[]; readonly error?: string } {
	const file = join(stateDir, "access.jsonc");
	if (!existsSync(file)) return { file, paths: [] };
	const text = readFileSync(file, "utf8");
	const { folders, error } = policyFrom(text, file, stateDir).summary;
	return { file, text, paths: folders.map(({ path }) => path), error };
}

/**
 * The synced folder was ~/notes on the first Macs; it is ~/workspace now. Returns what moves it, and undoes that; or
 * nothing where there is nothing to move: elsewhere ~/notes is the user's own, so only a Mac whose grants still name it,
 * and no ~/workspace, has it moved.
 */
function notesMove(host: Host, access: ReturnType<typeof granted>): { readonly move: () => void; readonly undo: () => void } | undefined {
	const [from, to] = [join(host.home, "notes"), join(host.home, "workspace")];
	const names = (folder: string) => access.paths.some((path) => path.replace(/\/$/, "") === `~/${folder}` || path.replace(/\/$/, "") === join(host.home, folder));
	if (host.platform.os !== "darwin" || access.text === undefined || !names("notes") || names("workspace")) return undefined;
	if (!lstatSync(from, { throwIfNoEntry: false })?.isDirectory()) return undefined;
	if (existsSync(to)) throw new Error("both ~/notes and ~/workspace exist: move what you want to keep into ~/workspace, remove ~/notes, and run this again");
	const { file, text } = access;
	const moved = text.replaceAll(/"~\/notes(?=[/"])/g, '"~/workspace').replaceAll(`"${from}"`, `"${to}"`).replaceAll(`"${from}/`, `"${to}/`);
	return {
		move: () => {
			renameSync(from, to);
			writePrivate(`${file}.bak`, text);
			writePrivate(file, moved);
			host.say(`Moved ~/notes to ~/workspace, and its grants with it (the old ones are in ${file}.bak).`);
		},
		undo: () => {
			writePrivate(file, text);
			if (!existsSync(from)) renameSync(to, from);
		},
	};
}

/** All that could stop `install`, but for who this machine is, looked at before anything is changed. `path`: the service's PATH. */
export async function checkInstall(host: Host) {
	await checkMachine(host);
	const release = currentRelease(host.home);
	const tried = await host.run(releasePt(host.home), ["--version"]).catch((error: Error) => ({ code: 1, out: error.message }));
	if (tried.code !== 0 || tried.out.trim() !== release.version) throw new Error(`${releasePt(host.home)} doesn't run: ${tried.out.trim() || `exit ${tried.code}`}`);

	const file = serviceFile(host);
	const old = readService(host);
	if (old?.kind === "other") throw new Error(`${file} is no service of pt's, or was changed by hand: move it away, and run this again`);
	const stateDir = runtimeHome(host, old);
	if (old !== undefined && runtimeHome({ ...host, env: {} }, old) !== stateDir) {
		throw new Error(`the service there now keeps its state in ${runtimeHome({ ...host, env: {} }, old)}, but PI_TERM_HOME is ${stateDir}. Unset it, or run pt runtime uninstall first`);
	}
	for (const folder of [dirname(file), ...(host.platform.os === "darwin" ? [dirname(logFile(host.home))] : [])]) {
		const why = unmakeable(folder);
		if (why !== undefined) throw new Error(`the service can't be installed: ${why}`);
	}
	const notes = notesMove(host, granted(stateDir));
	const env = variables(host, stateDir, old);

	const manager = managerFor(host);
	const before = await manager.state();
	const running = await askRunner(stateDir);
	if (running !== undefined && (typeof running === "object" ? running.pid !== before.pid : before.pid === undefined)) {
		throw new Error(`a runner is running already, not as the service${typeof running === "object" ? ` (process ${running.pid})` : ""}: stop it, and run this again`);
	}
	return { release, file, old, stateDir, notes, text: serviceText(host, env), path: env.PATH, manager, before, running };
}

/**
 * Installs the service, or replaces the one there, and starts it. The old one goes on until the new is ready to take its
 * place, and comes back if the new one doesn't start. `restart`: also where nothing about it, or what it uses, changed.
 */
export async function install(host: Host, restart = false): Promise<void> {
	const { release, file, old, stateDir, notes, text, manager, before, running } = await checkInstall(host);
	const self = whoItIs(host, stateDir, old);
	const access = granted(stateDir);
	const ours = (answer: Answer | undefined) => typeof answer === "object" && answer.root === release.root && answer.version === release.version;
	const same = typeof running === "object" && ours(running) && running.runnerId === self.id && running.url === self.url;
	warnOfAccess(host, notes === undefined ? access : { ...access, paths: ["~/workspace"] });
	if (old?.text === text && same && !restart && !runnerIsOlder(stateDir)) {
		saveIdentity(stateDir, self);
		if (!before.enabled) await manager.enable(true);
		host.say("Already installed and running.");
	} else {
		await replace(host, manager, { file, text, old, former: isFormer(host, stateDir, old, self), before, stateDir, self, release, ours, notes });
		host.say(`Installed. This machine runs pt ${release.version} as "${self.id}" for ${self.url}, from login on.`);
		if (old?.kind === "checkout") host.say(`It ran from ${old.checkout} before. That service's file is kept as ${file}.bak.`);
	}
	if (host.platform.os !== "darwin") await keepRunning(host);
}

/** Whether install.sh's service is still the machine this was before it was paired again: PiTerm refuses that with the credential there is now. */
function isFormer(host: Host, stateDir: string, old: Service | undefined, { id, url }: Identity): boolean {
	return old?.kind === "checkout" && saidBy(host, stateDir, old) === undefined && (old.env.PI_TERM_RUNNER !== id || old.env.PI_TERM_URL?.replace(/\/$/, "") !== url);
}

type Swap = {
	readonly file: string;
	readonly text: string;
	readonly old: Service | undefined;
	readonly former: boolean;
	readonly before: ServiceState;
	readonly stateDir: string;
	readonly self: Identity;
	readonly release: Release;
	readonly ours: (answer: Answer) => boolean;
	readonly notes: ReturnType<typeof notesMove>;
};

async function replace(host: Host, manager: Manager, { file, text, old, former, before, stateDir, self, release, ours, notes }: Swap): Promise<void> {
	mkdirSync(dirname(file), { recursive: true });
	if (host.platform.os === "darwin") mkdirSync(dirname(logFile(host.home)), { recursive: true });
	const staged = `${file}.new`;
	const backup = `${file}.bak`;
	const undo: (() => void)[] = [() => rmSync(staged, { force: true })];
	try {
		writePrivate(staged, text);
		if (parseService(host, readFileSync(staged, "utf8")).kind !== "release") throw new Error("the service file made for this machine can't be read back");
		if (host.platform.os === "darwin") {
			const { code, out } = await host.run("/usr/bin/plutil", ["-lint", staged]);
			if (code !== 0) throw new Error(`launchd couldn't read the service file made for this machine: ${out.trim()}`);
		}
		// The way back to a checkout is worth more than one between two of pt's own.
		if (old !== undefined && (old.kind === "checkout" || !existsSync(backup))) {
			if (!existsSync(backup)) undo.push(() => rmSync(backup, { force: true }));
			writePrivate(backup, old.text);
		}
	} catch (error) {
		for (const step of undo) step();
		throw error;
	}
	try {
		if (before.active) await manager.stop();
		if ((await askRunner(stateDir)) !== undefined) throw new Error("another runner is running, not as the service");
		undo.push(saveIdentity(stateDir, self));
		if (notes !== undefined) {
			undo.push(notes.undo);
			notes.move();
		}
		const { atime, mtime } = old === undefined ? {} : statSync(file);
		undo.push(() => {
			if (old === undefined) return rmSync(file, { force: true });
			writePrivate(file, old.text);
			// Its age says whether it knows of the pairing there is now (saidBy).
			utimesSync(file, atime!, mtime!);
		});
		renameSync(staged, file);
		await startUp(host, manager, stateDir, (answer) => {
			if (!ours(answer)) throw new Error(`the service runs ${typeof answer === "object" ? answer.root : "another runner"}, not ${release.root}`);
		});
	} catch (error) {
		const why = (error as Error).message;
		try {
			// Nothing of the new one may stay running, or start at the next login.
			if (old === undefined) await manager.remove();
			else await manager.stop().catch(() => {});
			for (const step of undo.toReversed()) step();
			if (old !== undefined) {
				if (before.active && !former) await startUp({ ...host, interrupted: undefined }, manager, stateDir);
				// Starting turned that on, and systemd still has the new file if nothing started the old one.
				if (!before.active || former || !before.enabled) await manager.enable(before.enabled);
			}
		} catch (again) {
			throw new Error(`not installed: ${why}. The old service could not be started again either (${(again as Error).message}); its file is ${file}. Try: pt runtime restart`, { cause: again });
		}
		const lost = before.active ? " The service that was running had lost its file, so it is stopped." : "";
		throw new Error(`not installed: ${why}.${old === undefined ? lost : former ? " The old service is back, but stopped: it is still the machine this was." : before.active ? " The old service is back, and running." : " The old service is back as it was."}`, { cause: error });
	}
}

export function warnOfAccess(host: Host, { file, paths, error }: Pick<ReturnType<typeof granted>, "file" | "paths" | "error">): void {
	const { wsl } = host.platform;
	if (error !== undefined) host.say(`Warning: the agent can use nothing here until this is fixed: ${error}`);
	else if (!paths.some((path) => path === "~/workspace" || path === join(host.home, "workspace"))) host.say(`Warning: ${file} doesn't grant ~/workspace, so the workspace won't sync here. To grant it: pt grant ~/workspace`);
	for (const path of paths) {
		if (wsl !== undefined && onWindowsDrive(canonical(expandHome(path)), wsl)) host.say(`Warning: ${path} is on a Windows drive: slow, and its file permissions are not real. Use a folder such as ~/code instead.`);
	}
}

/** Whether systemd keeps the user's services after a logout. */
export const lingers = async (host: Host) => (await host.run("loginctl", ["show-user", host.user, "--property=Linger", "--value"]).catch(() => ({ out: "" }))).out.trim() === "yes";
export const noLinger = ({ user }: Host) => `it stops when you log out. To keep it running: sudo loginctl enable-linger ${user}`;

/** Linux: without lingering, systemd stops the runner at logout; WSL stops an idle distro, and only Windows can change that. */
async function keepRunning(host: Host): Promise<void> {
	const { code } = await host.run("loginctl", ["enable-linger", host.user]).catch(() => ({ code: 1 }));
	// Turning it on may need root, also when it is on already.
	if (code !== 0 && !(await lingers(host))) host.say(`Warning: ${noLinger(host)}`);
	const { wsl } = host.platform;
	if (wsl === undefined) return;
	host.say(`
WSL stops this distro soon after its last terminal closes, and the runner with it. To keep it running, on Windows
(pt changes nothing there):
  - in %UserProfile%\\.wslconfig, then run wsl.exe --shutdown once:
      [general]
      instanceIdleTimeout=-1
      [wsl2]
      vmIdleTimeout=-1
  - to start it at login, a Task Scheduler task "At log on" that runs:
      wsl.exe -d ${wsl.distro ?? "<distro>"} --exec sleep infinity`);
}

/**
 * Before a service of install.sh's goes: its file may be all that says which machine this is, and runner.json is where
 * the next install looks. A runner.json that names another machine stays as it is.
 */
function keepIdentity(host: Host, stateDir: string, { kind, env }: Service): void {
	const id = env.PI_TERM_RUNNER ?? (host.platform.os === "darwin" ? "mac" : undefined);
	if (kind !== "checkout" || id === undefined) return;
	const { paired, error } = readPaired(stateDir);
	const url = (env.PI_TERM_URL ?? paired?.url)?.replace(/\/$/, "");
	if (error !== undefined || !PLAIN_ID.test(id)) host.say(`It was "${id}"${url === undefined ? "" : ` for ${url}`}, which is not saved${error === undefined ? "" : `: ${error}`}.`);
	else if (paired === undefined || paired.id === id) saveIdentity(stateDir, { id, url, agent: env.PI_TERM_AGENT ?? "root" });
}

/** The screenshot browser, or the Linux sandbox's tools, as the answers kept have them. */
export async function setUpDownloads(host: Host, stateDir: string, path?: string, machine?: Machine): Promise<void> {
	if (host.platform.os !== "darwin") {
		const { problem } = await setUpSandbox(host, stateDir, undefined, path, machine);
		if (problem !== undefined) host.say(`Warning: the agent can't run anything on this machine: ${problem}`);
	} else if (browserAnswer(stateDir) === true) await tryBrowser(host, stateDir);
}

/** Installs the screenshot browser. The runner does without it, so a failure only warns. */
export async function tryBrowser(host: Host, stateDir: string, build?: Build): Promise<void> {
	try {
		await installBrowser(host, stateDir, build);
	} catch (error) {
		if (host.interrupted?.()) throw new Error("interrupted", { cause: error });
		host.say(`Warning: no screenshot browser: ${(error as Error).message}. To try again: pt runtime browser install`);
	}
}

/** Removes the service, and what `install` downloads again. Pairing, grants and answers stay, as pt itself does. */
export async function uninstall(host: Host): Promise<void> {
	const file = serviceFile(host);
	const old = readService(host);
	if (old?.kind === "other") throw new Error(`${file} is no service of pt's, or was changed by hand: remove it yourself`);
	const stateDir = runtimeHome(host, old);
	const manager = managerFor(host);
	const { active } = old === undefined ? await manager.state().catch(() => ({ active: false })) : { active: true };
	if (old !== undefined) keepIdentity(host, stateDir, old);
	keepAccessAddress(stateDir, old?.env.PI_TERM_URL);
	if (active) {
		await manager.remove();
		host.say("Removed the service.");
	} else host.say("No service is installed.");
	rmSync(`${file}.bak`, { force: true });

	const left = await askRunner(stateDir);
	if (left !== undefined) host.say(`A runner is still running, not as the service${typeof left === "object" ? ` (process ${left.pid})` : ""}.`);
	host.say(`Kept ${stateDir}: this machine's pairing and grants.`);
	if (stateDir !== join(host.home, ".config/pi-term") && host.env.PI_TERM_HOME === undefined) host.say(`To install it again with them: PI_TERM_HOME="${stateDir}" pt runtime install`);
	try {
		if (host.platform.os === "darwin") {
			if (removeDownloads(host.home, "browser")) host.say("Removed the screenshot browser.");
			return;
		}
		removeTools(host, stateDir);
	} catch (error) {
		host.say(`Warning: left ${join(host.home, DATA)} alone: ${(error as Error).message}`);
		if (host.platform.os === "darwin") return;
	}
	const { code, out } = await host.run("dpkg-query", ["-W", "-f", "${Status}", "pi-term-sandbox"]).catch(() => ({ code: 1, out: "" }));
	if (code === 0 && out === "install ok installed") host.say("The pi-term-sandbox package is still installed (bubblewrap, passt, and AppArmor profiles for them). To remove it: sudo apt remove pi-term-sandbox");
}

/** The service there, for a command that needs one. */
function installed(host: Host): Service {
	const service = readService(host);
	if (service === undefined) throw new Error("no service is installed. To install it: pt runtime install");
	return service;
}

export async function start(host: Host, again: boolean): Promise<void> {
	const stateDir = runtimeHome(host, installed(host));
	await checkMachine(host);
	const manager = managerFor(host);
	const [running, { pid }] = [await askRunner(stateDir), await manager.state()];
	if (running !== undefined && (typeof running === "object" ? running.pid !== pid : pid === undefined)) {
		throw new Error(`a runner is running already, not as the service${typeof running === "object" ? ` (process ${running.pid})` : ""}`);
	}
	if (running !== undefined && !again) return host.say("Already running.");
	await startUp(host, manager, stateDir);
	host.say(again ? "Restarted." : "Started.");
}

export async function stop(host: Host): Promise<void> {
	const stateDir = runtimeHome(host, installed(host));
	await checkMachine(host);
	await managerFor(host).stop();
	const left = await askRunner(stateDir);
	if (left !== undefined) throw new Error(`the service is stopped, but another runner is running${typeof left === "object" ? ` (process ${left.pid})` : ""}`);
	host.say("Stopped, until you next log in or run: pt runtime start");
}

/** Says how the runner is; true when it is up. `foreign`: why launchd or systemd can't be asked (cli/service.ts thisHost). */
export async function status(host: Host & { readonly foreign?: string }): Promise<boolean> {
	const { say } = host;
	const service = readService(host);
	const stateDir = runtimeHome(host, service);
	const answer = await askRunner(stateDir);
	const state = host.foreign === undefined ? await managerFor(host).state().catch((error: Error) => error) : new Error(host.foreign);
	const known = state instanceof Error ? undefined : state;

	let release: Release | undefined;
	let broken: string | undefined;
	try {
		release = currentRelease(host.home);
	} catch (error) {
		broken = (error as Error).message;
	}
	if (service === undefined) say(known?.active ? `Service: its file is gone, but ${nameOf(host)} still has it${release === undefined ? "" : ". To install it again: pt runtime install"}` : "Service: not installed");
	else if (service.kind === "checkout") say(`Service: installed, from the checkout ${service.checkout}${release === undefined ? "" : ". To run pt's own copy instead: pt runtime install"}`);
	else if (service.kind === "other") say(`Service: ${serviceFile(host)} is no service of pt's, or was changed by hand`);
	else say(release === undefined ? `Service: broken: ${broken}` : `Service: installed, pt ${release.version}`);
	if (state instanceof Error) say(`  ${nameOf(host)} can't be asked: ${state.message}`);

	for (const line of await runnerLines(host, { service, release, answer, known })) say(line);

	const self = whoAnswers(host, stateDir, service, answer);
	if ("unpaired" in self) say(`Machine: ${self.unpaired}`);
	else {
		say(`Machine: ${self.name ?? self.runnerId}${self.name === undefined ? "" : ` (${self.runnerId})`} at ${self.url}`);
		await seenBy(host, self);
	}
	const access = granted(stateDir);
	say(`Access: ${access.error ?? (access.paths.join(", ") || "no folders")}`);
	return answer !== undefined;
}

/** Who the runner is: the one that is up, else as the service or runner.json has it. */
export const whoAnswers = (host: Host, stateDir: string, service: Service | undefined, answer: Answer | undefined) =>
	identity({ ...saidBy(host, stateDir, service), ...(typeof answer === "object" && { PI_TERM_RUNNER: answer.runnerId, PI_TERM_URL: answer.url }) }, stateDir, { macDefault: host.platform.os === "darwin" });

type Seen = { readonly service: Service | undefined; readonly release: Release | undefined; readonly answer: Answer | undefined; readonly known: ServiceState | undefined };

/** How the runner is, for `status` and `pt doctor`. `known`: what launchd or systemd say, where they can be asked. */
export async function runnerLines(host: Host, { service, release, answer, known }: Seen): Promise<readonly string[]> {
	const lines: string[] = [];
	const say = (line: string) => void lines.push(line);
	if (answer !== undefined) {
		const asService = known === undefined || (typeof answer === "object" ? answer.pid === known.pid : known.pid !== undefined);
		if (typeof answer === "string") say(`Runner: running${asService ? "" : ", not as the service"}. It ${answer === "silent" ? "is from before runners said more" : "doesn't answer: it may still be starting"}`);
		else {
			say(`Runner: running, ${answer.connected ? "connected" : `not connected${answer.trouble === undefined ? "" : `: ${answer.trouble}`}`} (pt ${answer.version}, process ${answer.pid}${asService ? "" : ", not as the service"})`);
			if (service?.kind === "release" && release !== undefined && answer.root !== release.root) say(`  The service is for pt ${release.version}, and this one runs from ${answer.root}. To switch: pt runtime restart`);
			else if (answer.version !== VERSION) say(`  This pt is ${VERSION}`);
		}
	} else if (known === undefined) say("Runner: not running");
	else if (known.ended === "exit 78") say("Runner: not running: this machine wasn't paired when it last started");
	else if (known.ended !== undefined && known.ended !== "exit 0") say(known.active ? `Runner: failing (${known.ended}). ${nameOf(host)} starts it again every 10 seconds` : `Runner: failed (${known.ended}), and isn't started again`);
	else if (known.pid !== undefined) say("Runner: starting");
	else say(`Runner: stopped${known.ended === undefined ? "" : " by itself"}`);
	if (answer === undefined && known?.ended !== undefined) {
		const line = await lastLine(host);
		if (line !== undefined) say(`  Its log ends: ${line}`);
	}
	return lines;
}

export const UNKNOWN_MACHINE = "doesn't know this machine. Its credential may have been revoked";

/** What PiTerm says of this machine, when pt is logged in to the one it is for. */
async function seenBy({ env, say }: Host, self: { readonly runnerId: string; readonly url: string; readonly agent: string }): Promise<void> {
	const login = readLogin(stateDirOf(env));
	// A login is at the agent "root", which knows only its own machines.
	if (login === undefined || self.agent !== "root" || login.url !== URL.parse(self.url)?.origin) return;
	try {
		const rows = await askCli<MachineRow[]>(login, "/runners", { signal: AbortSignal.timeout(10_000) });
		const row = rows.find(({ runnerId }) => runnerId === self.runnerId);
		say(`PiTerm: ${row === undefined ? UNKNOWN_MACHINE : machineLines([row])[0]?.trim()}`);
	} catch (error) {
		say(`PiTerm: ${(error as Error).message}`);
	}
}

export function parseLogs(args: readonly string[]): { readonly follow: boolean; readonly lines: string } {
	let follow = false;
	let lines = "100";
	for (let at = 0; at < args.length; at++) {
		if (args[at] === "-f") follow = true;
		else if (args[at] === "-n" && /^\d+$/.test(args[at + 1] ?? "")) lines = args[++at];
		else throw new Error("usage: pt runtime logs [-f] [-n <lines>]");
	}
	return { follow, lines };
}

export function logsCommand(host: Pick<Host, "platform" | "home">, args: readonly string[]): readonly [string, ...string[]] {
	const { follow, lines } = parseLogs(args);
	if (host.platform.os !== "darwin") return ["journalctl", "--user", "-u", UNIT, "-n", lines, ...(follow ? ["-f"] : ["--no-pager"])];
	if (!existsSync(logFile(host.home))) throw new Error(`no log yet (${logFile(host.home)})`);
	return ["tail", "-n", lines, ...(follow ? ["-F"] : []), logFile(host.home)];
}

/** `pt runtime browser` and `pt runtime sandbox`; undefined for anything else. */
export function parseDownloads(command: string, args: readonly string[]): ((host: Host, stateDir: string) => Promise<boolean>) | undefined {
	if (command !== "browser" && command !== "sandbox") return undefined;
	const [word, ...more] = args;
	const mac = command === "browser";
	if (more.length > 0 || !(mac ? ["install", "remove"] : [undefined, "auto", "system", "bundled"]).includes(word)) throw new Error(RUNTIME_USAGE);
	return async (host, stateDir) => {
		if ((host.platform.os === "darwin") !== mac) throw new Error(mac ? "pt runtime browser is for macOS. Elsewhere the screenshot tool uses a Chromium on the PATH" : "pt runtime sandbox is for Linux and WSL. macOS has a sandbox of its own");
		await checkMachine(host, false);
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		if (word === "install") return installBrowser(host, stateDir);
		if (word === "remove") return removeBrowser(host, stateDir), false;
		// As the service looks for them, where there is one.
		const { changed, problem } = await setUpSandbox(host, stateDir, word as ToolsChoice | undefined, readService(host)?.env.PATH);
		if (problem !== undefined) throw new Error(problem);
		return changed;
	};
}

export async function run([command = "", ...args]: readonly string[]): Promise<void> {
	let stopped: number | undefined;
	const stopping = new AbortController();
	const host = thisHost((line) => console.log(line), () => stopped !== undefined, stopping.signal);
	const changes: Record<string, () => Promise<void>> = {
		install: async () => {
			const { stateDir, old, path } = await checkInstall(host);
			finishPairing(stateDir);
			const { url } = whoItIs(host, stateDir, old);
			keepAccessAddress(stateDir, old?.env.PI_TERM_URL, host.env.PI_TERM_URL, url);
			await setUpDownloads(host, stateDir, path);
			await install(host);
		},
		uninstall: () => uninstall(host),
		start: () => start(host, false),
		stop: () => stop(host),
		restart: () => start(host, true),
	};
	try {
		if (command === "logs") {
			const [program, ...rest] = logsCommand(host, args);
			// The journal is the user's, whatever HOME; launchd's log is in it.
			if (host.foreign !== undefined && program === "journalctl") throw new Error(host.foreign);
			const child = spawn(program, rest, { stdio: "inherit" });
			// Ctrl-C reaches it too, and it ends by itself.
			process.on("SIGINT", () => {});
			process.exitCode = await new Promise<number>((done, fail) => child.once("error", fail).once("close", (code) => done(code ?? 0)));
			return;
		}
		const downloads = parseDownloads(command, args);
		if (downloads === undefined && (args.length > 0 || (command !== "status" && !Object.hasOwn(changes, command)))) throw new Error(RUNTIME_USAGE);
		if (command === "status") {
			if (!(await status(host))) process.exitCode = 1;
			return;
		}
		if (downloads === undefined && host.foreign !== undefined) throw new Error(host.foreign);
		// Nor may writing to a terminal that closed end pt halfway.
		for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
		// Stopped halfway, the machine could be left with no runner: what is under way ends, or is undone, first.
		for (const [signal, code] of SIGNALS) {
			process.on(signal, () => {
				stopped = code;
				stopping.abort();
			});
		}
		if (downloads === undefined) await changes[command]!();
		else {
			const stateDir = runtimeHome(host);
			if ((await downloads(host, stateDir)) && (await askRunner(stateDir)) !== undefined) host.say("The runner uses it once it starts again: pt runtime restart");
		}
		if (stopped !== undefined) process.exitCode = stopped;
	} catch (error) {
		console.error((error as Error).message);
		process.exitCode = stopped ?? 1;
	}
}
