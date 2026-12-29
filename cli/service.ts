/**
 * The runner as a service that starts at login and again after a crash: a launchd agent on macOS, a systemd user unit
 * on Linux and WSL. Here: the service's file, written and read back, and starting and stopping it. What `pt runtime`
 * does with them is in cli/runtime.ts.
 *
 * launchctl and systemctl act on the logged-in user, whatever HOME says. So they are reached only through a `Host`,
 * which refuses a HOME that isn't the user's (`thisHost`), and which tests make themselves.
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type HostPlatform, hostPlatform } from "../runner/platform.ts";

export const LABEL = "com.pi-term.runner";
export const UNIT = "pi-term-runner.service";
/** pt's releases and the runner's downloads. Always read-only to the agent (runner/access.ts). */
export const DATA = ".local/share/pi-term";

export type Host = {
	readonly platform: HostPlatform;
	readonly home: string;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly uid: number;
	readonly user: string;
	readonly say: (line: string) => void;
	/** Runs a program to its end; `code` is null when a signal ended it. Rejects when it can't be started. */
	readonly run: (command: string, args: readonly string[]) => Promise<{ readonly code: number | null; readonly out: string }>;
	readonly sleep: (ms: number) => Promise<void>;
	/** Whether the user has asked pt to stop. */
	readonly interrupted?: () => boolean;
	/** Aborted when they do, for what waits on the network. */
	readonly signal?: AbortSignal;
};

/** This machine, for this user. `foreign`: HOME is another folder than the user's own, so the service must be left alone. `limitMs`: how long a program may take. */
export function thisHost(say: (line: string) => void, interrupted?: () => boolean, signal?: AbortSignal, limitMs?: number): Host & { readonly foreign?: string } {
	const { uid, username, homedir: own } = userInfo();
	const home = homedir();
	const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);
	const foreign = real(own) === real(home) ? undefined : `HOME is ${home}, but yours is ${own}, and the service is the user's, not the folder's`;
	return {
		platform: hostPlatform(),
		home,
		env: process.env,
		uid,
		user: username,
		say,
		run: async (command, args) => {
			if (foreign !== undefined) throw new Error(foreign);
			return runProgram(command, args, limitMs);
		},
		sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
		interrupted,
		signal,
		foreign,
	};
}

function runProgram(command: string, args: readonly string[], limitMs?: number): Promise<{ code: number | null; out: string }> {
	return new Promise((done, fail) => {
		// A session of its own: Ctrl-C is for pt, which must not find launchctl stopped halfway.
		const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], detached: true });
		let out = "";
		for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (out += chunk));
		const timer = limitMs === undefined ? undefined : setTimeout(() => {
			child.kill("SIGKILL");
			fail(new Error(`${command} did not answer in ${limitMs / 1000} seconds`));
		}, limitMs);
		child.once("error", (error) => {
			clearTimeout(timer);
			fail(new Error(`could not run ${command}: ${error.message}`));
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			done({ code, out });
		});
	});
}

export type Variables = Readonly<Record<string, string>>;

/** What a service file says that matters here. */
export type Service = {
	/** `release`: pt's own copy, as `pt runtime install` writes it; `checkout`: a repo, as runner/install.sh does; `other`: neither's. */
	readonly kind: "release" | "checkout" | "other";
	readonly text: string;
	readonly env: Variables;
	/** The repo a `checkout` service runs from. */
	readonly checkout?: string;
};

export const serviceFile = ({ platform, home }: Pick<Host, "platform" | "home">): string =>
	platform.os === "darwin" ? join(home, "Library/LaunchAgents", `${LABEL}.plist`) : join(home, ".config/systemd/user", UNIT);

/** The log on macOS; systemd keeps its own. */
export const logFile = (home: string): string => join(home, "Library/Logs/pi-term-runner.log");

/** What the service runs: always through `current`, so that an update changes no service. */
export const releasePt = (home: string): string => join(home, DATA, "current/pt");

export function serviceText(host: Pick<Host, "platform" | "home">, env: Variables): string {
	return host.platform.os === "darwin" ? plist(host.home, env) : unit(host.home, env);
}

const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function plist(home: string, env: Variables): string {
	const variables = Object.entries(env).map(([name, value]) => `		<key>${xml(name)}</key><string>${xml(value)}</string>`);
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>${LABEL}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${xml(releasePt(home))}</string>
		<string>runtime</string>
		<string>run</string>
	</array>
	<key>WorkingDirectory</key><string>/</string>
	<key>EnvironmentVariables</key>
	<dict>
		<!-- launchd starts with a bare PATH; the agent's commands need yours (git, brew, node, ...). -->
${variables.join("\n")}
	</dict>
	<key>RunAtLoad</key><true/>
	<!-- Restart after crashes, but not after a clean exit (another runner already holds the lock). -->
	<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
	<key>ThrottleInterval</key><integer>10</integer>
	<key>StandardOutPath</key><string>${xml(logFile(home))}</string>
	<key>StandardErrorPath</key><string>${xml(logFile(home))}</string>
</dict>
</plist>
`;
}

/** A value as systemd reads it back: quoted, and with % doubled, which would start a specifier. */
const quoted = (text: string) => `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;

function unit(home: string, env: Variables): string {
	const pt = releasePt(home);
	// systemd takes no program with a quote or a backslash in its path, though it passes one on as an argument. There $$
	// stands for $; in the program's own path nothing is expanded.
	const program = /["'\\]/.test(pt) ? `/usr/bin/env ${quoted(pt).replaceAll("$", "$$$$")}` : quoted(pt);
	return `[Unit]
Description=pi-term runner

[Service]
ExecStart=${program} runtime run
WorkingDirectory=/
# A user unit starts with systemd's PATH; the agent's commands need yours (git, node, ...).
${Object.entries(env)
	.map(([name, value]) => `Environment=${quoted(`${name}=${value}`)}`)
	.join("\n")}
# Restart after crashes, but not after a clean exit (another runner already holds the lock).
Restart=on-failure
RestartSec=10
# 78 (EX_CONFIG): the runner has no name or no credential; restarting cannot fix that.
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
`;
}

/** The service installed here, or undefined when there is none. */
export function readService(host: Pick<Host, "platform" | "home">): Service | undefined {
	let text: string;
	try {
		text = readFileSync(serviceFile(host), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	return parseService(host, text);
}

export function parseService(host: Pick<Host, "platform" | "home">, text: string): Service {
	let read: { command: readonly string[]; env: Variables } | undefined;
	try {
		read = host.platform.os === "darwin" ? readPlist(text) : readUnit(text, host.home);
	} catch {
		// Not a file pt can read, so not one of its own.
	}
	if (read === undefined) return { kind: "other", text, env: {} };
	const [program, ...args] = read.command;
	if (program === releasePt(host.home) && args.join(" ") === "runtime run") return { kind: "release", text, env: read.env };
	if (args.length === 1 && args[0].startsWith("/") && args[0].endsWith("/runner/main.ts")) return { kind: "checkout", text, env: read.env, checkout: dirname(dirname(args[0])) };
	return { kind: "other", text, env: read.env };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Enough of an XML property list for a launchd agent: dictionaries, lists and plain values. Throws at anything else. */
function readPlist(text: string): { command: readonly string[]; env: Variables } | undefined {
	const tags = [...text.replace(/<!--[^]*?-->/g, "").matchAll(/<(\/?)([a-z]+)\s*(\/?)>([^<]*)/g)];
	let at = 0;
	const value = (): unknown => {
		const [, closing, name, empty, inner] = tags[at++] ?? [];
		if (name === undefined || closing) throw new Error("not a property list");
		if (name === "dict" || name === "array") {
			const items: unknown[] = [];
			while (!empty && !tags[at]?.[1]) items.push(value());
			if (!empty) at++;
			return name === "array" ? items : Object.fromEntries(items.flatMap((key, index) => (index % 2 === 0 ? [[key, items[index + 1]]] : [])));
		}
		if (!empty) at++;
		if (name === "true" || name === "false") return name === "true";
		return inner.replace(/&(?:#(\d+)|#x([\da-f]+)|(\w+));/gi, (all, decimal, hex, entity) => (decimal || hex ? String.fromCodePoint(Number.parseInt(decimal ?? hex, decimal ? 10 : 16)) : (ENTITIES[entity] ?? all)));
	};
	const { Label, ProgramArguments, EnvironmentVariables = {} } = value() as Record<string, unknown>;
	if (Label !== LABEL || !Array.isArray(ProgramArguments)) return undefined;
	return { command: ProgramArguments as string[], env: EnvironmentVariables as Variables };
}

function readUnit(text: string, home: string): { command: readonly string[]; env: Variables } | undefined {
	const lines = text.split("\n").map((line) => line.trim());
	const values = (key: string) => lines.filter((line) => line.startsWith(`${key}=`)).map((line) => line.slice(key.length + 1));
	const [command, ...more] = values("ExecStart");
	// Settings from another file can't be carried over.
	if (command === undefined || more.length > 0 || values("EnvironmentFile").length > 0) return undefined;
	const env = Object.fromEntries(
		values("Environment")
			.flatMap((line) => words(line, home))
			.filter((word) => word.includes("="))
			.map((word) => [word.slice(0, word.indexOf("=")), word.slice(word.indexOf("=") + 1)]),
	);
	const run = words(command, home).map((word, index) => (index === 0 ? word : word.replaceAll("$$", "$")));
	return { command: run[0] === "/usr/bin/env" ? run.slice(1) : run, env };
}

/** A line of a unit as systemd splits it: quotes, backslashes, and the specifiers %% and %h. */
function words(line: string, home: string): string[] {
	const found: string[] = [];
	for (const [word] of line.matchAll(/(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\\.|[^\s"'\\])+/g)) {
		found.push(
			word
				.replace(/"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|\\(.)/g, (_all, double, single, escaped) => (escaped ?? (double ?? single).replace(/\\(.)/g, "$1")) as string)
				.replace(/%([%h])/g, (_all, letter) => (letter === "h" ? home : "%")),
		);
	}
	return found;
}

/** The runner's state folder: PI_TERM_HOME, else the installed service's, else the usual one. */
export function runtimeHome(host: Pick<Host, "platform" | "home" | "env">, service = readService(host)): string {
	const named = host.env.PI_TERM_HOME ?? service?.env.PI_TERM_HOME;
	return named === undefined ? join(host.home, ".config/pi-term") : resolve(named);
}

/**
 * Why pt's data folder can't be trusted, or undefined when it can. The agent can't write in it, but a symlink on the way
 * there could be the agent's to replace.
 */
export function dataProblem(home: string, folder = DATA): string | undefined {
	for (let path = folder; path !== "."; path = dirname(path)) {
		const stat = lstatSync(join(home, path), { throwIfNoEntry: false });
		if (stat !== undefined && !stat.isDirectory()) return `${join(home, path)} is a symlink or a file; pt needs a folder there`;
	}
	return undefined;
}

export type Release = { readonly root: string; readonly version: string };

/** The release `current` leads to: what the service runs. Throws when there is none it could run for good. */
export function currentRelease(home: string): Release {
	const problem = dataProblem(home, join(DATA, "versions"));
	if (problem !== undefined) throw new Error(problem);
	const current = join(home, DATA, "current");
	if (!lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
		throw new Error(`pt isn't installed here (no ${current}). The service runs that copy, so that moving or deleting this folder can't break it. In a checkout: ./runner/install.sh`);
	}
	try {
		const root = realpathSync(current);
		const { version } = JSON.parse(readFileSync(join(root, "release.json"), "utf8")) as { version?: unknown };
		if (dirname(root) === join(realpathSync(home), DATA, "versions") && typeof version === "string" && lstatSync(join(root, "pt")).isFile()) return { root, version };
	} catch {
		// Said below.
	}
	throw new Error(`${current} leads to no release in ${join(home, DATA, "versions")}: install pt again`);
}

/** What launchd or systemd say of the service. */
export type ServiceState = {
	/** Started, and started again when it fails. */
	readonly active: boolean;
	/** Whether it starts at login. launchd starts whatever has its file there. */
	readonly enabled: boolean;
	readonly pid?: number;
	/** How it last ended by itself: `exit 1`, `signal 9`. */
	readonly ended?: string;
};

export type Manager = {
	readonly state: () => Promise<ServiceState>;
	/** Starts it from its file as that is now, stopping it first if need be. */
	readonly start: () => Promise<void>;
	/**
	 * Starts it again as it is known, for an update. launchd or systemd do all of it: should pt be killed halfway, the
	 * machine isn't left without its runner, as it could be between a stop and a start of pt's own.
	 */
	readonly restart: () => Promise<void>;
	/** Has it start at login, or not, from its file as that is now; one that runs goes on. */
	readonly enable: (on: boolean) => Promise<void>;
	/** Resolves once it has stopped. It starts again at the next login. */
	readonly stop: () => Promise<void>;
	/** Stops it for good and deletes its file. */
	readonly remove: () => Promise<void>;
};

const STOP_MS = 30_000;

export function managerFor(host: Host): Manager {
	const must = async (command: string, ...args: string[]) => {
		const { code, out } = await host.run(command, args);
		if (code !== 0) throw new Error(`${command} ${args.filter((arg) => arg !== "--user")[0]} failed: ${out.trim() || `exit ${code}`}`);
	};
	const file = serviceFile(host);
	if (host.platform.os !== "darwin") {
		const state = async (): Promise<ServiceState> => {
			const { code, out } = await host.run("systemctl", ["--user", "show", UNIT, "--property=ActiveState,SubState,MainPID,ExecMainCode,ExecMainStatus,UnitFileState"]);
			// It answers for a unit that isn't there too, but not without a session to ask in (su, cron).
			if (code !== 0) throw new Error(out.trim() || `systemctl show: exit ${code}`);
			const read = Object.fromEntries(out.split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()]));
			const failed = read.ActiveState === "failed" || read.SubState?.startsWith("auto-restart");
			// 1 is CLD_EXITED. A unit that was stopped keeps how its runner last ended, which says nothing of it now; only
			// one that ended well by itself is inactive without being stopped.
			const exited = read.ExecMainCode === "1";
			return {
				active: ["active", "activating", "reloading"].includes(read.ActiveState),
				enabled: read.UnitFileState === "enabled",
				...(Number(read.MainPID) > 0 && { pid: Number(read.MainPID) }),
				...((failed || (exited && read.ExecMainStatus === "0")) && { ended: `${exited ? "exit" : "signal"} ${read.ExecMainStatus}` }),
			};
		};
		const enable = async (on: boolean) => {
			await must("systemctl", "--user", "daemon-reload");
			await must("systemctl", "--user", on ? "enable" : "disable", UNIT);
		};
		return {
			state,
			enable,
			start: async () => {
				await enable(true);
				await must("systemctl", "--user", "restart", UNIT);
			},
			restart: () => must("systemctl", "--user", "restart", UNIT),
			stop: () => must("systemctl", "--user", "stop", UNIT),
			remove: async () => {
				// Not there, or no session to ask in: the file goes all the same, as runner/uninstall.sh has it.
				await host.run("systemctl", ["--user", "disable", "--now", UNIT]).catch(() => {});
				rmSync(file, { force: true });
				await host.run("systemctl", ["--user", "daemon-reload"]).catch(() => {});
			},
		};
	}
	const domain = `gui/${host.uid}`;
	const state = async (): Promise<ServiceState> => {
		const { code, out } = await host.run("launchctl", ["print", `${domain}/${LABEL}`]);
		if (code !== 0) return { active: false, enabled: true };
		const read = (key: string) => new RegExp(`^\\t${key} = (.+)$`, "m").exec(out)?.[1];
		const pid = Number(read("pid"));
		const signal = read("last terminating signal");
		const exit = /^\d+/.exec(read("last exit code") ?? "")?.[0];
		return { active: true, enabled: true, ...(pid > 0 && { pid }), ...(signal !== undefined ? { ended: `signal ${signal}` } : exit !== undefined && { ended: `exit ${exit}` }) };
	};
	const stop = async () => {
		await host.run("launchctl", ["bootout", `${domain}/${LABEL}`]);
		// Starting it while the old one is still going fails.
		for (let waited = 0; (await state()).active; waited += 250) {
			if (waited >= STOP_MS) throw new Error("the runner did not stop");
			await host.sleep(250);
		}
	};
	const start = async () => {
		if ((await state()).active) await stop();
		await must("launchctl", "bootstrap", domain, file);
	};
	return {
		state,
		stop,
		enable: async () => {},
		start,
		restart: async () => {
			if ((await host.run("launchctl", ["kickstart", "-k", `${domain}/${LABEL}`])).code !== 0) await start();
		},
		remove: async () => {
			await stop();
			rmSync(file, { force: true });
		},
	};
}
