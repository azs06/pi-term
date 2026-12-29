/**
 * `pt doctor`: what is right with pt and this machine's runner, what is wrong, and the step that helps
 * (docs/pt-cli/phase-2.md, section 5). It changes nothing, starts nothing and asks nothing. What it says comes from the
 * code that decides it for pt and the runner. A credential goes only where they would send it, and is never shown.
 */
import { execFile, spawn } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { canonical, expandHome, policyFrom, screenshotBrowserGrant, seatbeltProfile } from "../runner/access.ts";
import { ACCESS_TOKEN, accessHeaders, pairingWaits, readPaired, reasonOf, RUNNER_JSON, RUNNER_TOKEN } from "../runner/pair.ts";
import { CHECKOUT, CODE_ROOT } from "../runner/root.ts";
import { sandboxReport } from "../runner/sandbox-report.ts";
import { type Answer, askRunner } from "../runner/status.ts";
import { VERSION } from "../runner/version.ts";
import { askCli, authFor, CLI_TOKEN, readLogin, savedAddress, stateDirOf } from "./auth.ts";
import { browserAnswer } from "./browser.ts";
import { runnerIsOlder } from "./download.ts";
import type { MachineRow } from "./machines.ts";
import { inShell } from "./onboard.ts";
import { checkMachine, granted, lingers, noLinger, runnerLines, UNKNOWN_MACHINE, warnOfAccess, whoAnswers } from "./runtime.ts";
import { readReport } from "./sandbox-tools.ts";
import { currentRelease, DATA, dataProblem, type Host, managerFor, readService, type Release, runtimeHome, type Service, serviceFile, thisHost } from "./service.ts";
import { readHistory, versionBefore } from "./versions.ts";

/** `problem`: it keeps pt or the runner from working, and `pt doctor` exits 1. */
export type Level = "ok" | "note" | "warning" | "problem";
type Say = (level: Level, text: string) => void;

/** For launchctl, systemctl and the like. */
const PROGRAM_MS = 4_000;
const NETWORK_MS = 10_000;
/** The probe tries up to two copies each of bubblewrap and pasta, which takes a second at most where they work. */
const SANDBOX_MS = 25_000;
/** How long a runner that has just started is given to connect, or to say why it can't. */
const STARTING_MS = 6_000;
/** For each part. They run side by side. */
const PART_MS = 30_000;

export type DoctorIo = {
	/** What runner/sandbox-report.ts says for this state folder, with the service's PATH. For tests: another machine's. */
	readonly sandbox?: (stateDir: string, path: string | undefined) => Promise<readonly string[]>;
	/** For tests: whether this pt runs from a checkout. */
	readonly checkout?: string;
};

type Facts = {
	readonly host: Host & { readonly foreign?: string };
	readonly service: Service | undefined;
	/** The runner's. A login is in `stateDirOf`'s. */
	readonly stateDir: string;
	readonly answer: Answer | undefined;
	readonly release: Release | undefined;
	readonly broken: string;
	readonly checkout: string | undefined;
	/** There is a runner here, or was to be one. */
	readonly runs: boolean;
	readonly restricted: boolean;
	/** The state folders, the runner's and the login's, that this user can't read: nothing that is in them can be told. */
	readonly closed: ReadonlySet<string>;
};

/** Without the piece of the file that a JSON error quotes, and without PiTerm's tokens: a login's, a runner's, and those that wait for a code. */
export const clean = (text: string) => text.replace(/, (?:\.\.\.)?"[^]*"(?:\.\.\.)? is not valid JSON/, "").replace(/\bpt(?:c|r|p|lc)_[0-9a-f]{8}[\w.-]*/g, "…");

/** Undefined for what is no web address. */
const originOf = (address: string) => {
	const url = URL.parse(address);
	return url !== null && /^https?:$/.test(url.protocol) ? url.origin : undefined;
};

const allowed = (path: string, mode: number) => {
	try {
		accessSync(path, mode);
		return true;
	} catch {
		return false;
	}
};

/** `path`, or the first folder on the way to it, that is there and can't be read. */
function unreadable(path: string, folder = false): string | undefined {
	const above = dirname(path) === path ? undefined : unreadable(dirname(path), true);
	if (above !== undefined || !existsSync(path)) return above;
	return allowed(path, folder ? constants.X_OK : constants.R_OK) ? undefined : path;
}
/** The same for a folder whose files are to be listed too. */
const closedFolder = (path: string) => unreadable(path, true) ?? unreadable(path);

/** The command that lets the user read what `unreadable` found. */
const reopen = (path: string, { uid, user }: Host) => (statSync(path).uid === uid ? `chmod u+rwX ${inShell(path)}` : `sudo chown ${user} ${inShell(path)}`);

/** Says it all, and whether nothing keeps pt or the runner from working. */
export async function doctor(host: Facts["host"], io: DoctorIo = {}): Promise<boolean> {
	let healthy = true;
	const before = new Set<string>();
	const say: Say = (level, text) => {
		// PiTerm that can't be reached is so for the login and for the runner.
		if (before.has(text)) return;
		before.add(text);
		healthy &&= level !== "problem";
		host.say(`${level.padEnd(8)} ${clean(text).trimEnd().replaceAll("\n", `\n${" ".repeat(9)}`)}`);
	};
	const facts = await lookAround(host, io, say);
	const parts = {
		"the install": install,
		"the PATH": onPath,
		// Before the parts that miss what is in one that can't be read.
		"the files": files,
		...(!facts.closed.has(stateDirOf(host.env)) && { "the login": login }),
		...(!facts.closed.has(facts.stateDir) && { "the runner": runner, "the folders": access, "the sandbox": sandbox, "what the runner offers": offers }),
	};
	const said = Object.entries(parts).map(async ([name, part]) => {
		const lines: Parameters<Say>[] = [];
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<never>((_, fail) => (timer = setTimeout(() => fail(new Error(`nothing after ${PART_MS / 1000} seconds`)), PART_MS)));
		try {
			await Promise.race([part(facts, (...line) => void lines.push(line), io), late]);
		} catch (error) {
			lines.push(["problem", `Could not check ${name}: ${(error as Error).message}`]);
		}
		clearTimeout(timer);
		// What a late part still finds comes too late.
		return [...lines];
	});
	for (const lines of said) for (const line of await lines) say(...line);
	return healthy;
}

async function lookAround(host: Facts["host"], io: DoctorIo, say: Say): Promise<Facts> {
	let service: Service | undefined;
	try {
		service = readService(host);
	} catch (error) {
		say("problem", `${serviceFile(host)} can't be read: ${(error as Error).message}`);
	}
	// Not undefined, for which it would read the service again.
	const stateDir = runtimeHome(host, service ?? { kind: "other", text: "", env: {} });
	let answer = await askRunner(stateDir);
	for (let waited = 0; waited < STARTING_MS && (answer === "busy" || (typeof answer === "object" && !answer.connected && answer.trouble === undefined)); waited += 500) {
		// It took askRunner's 2 seconds to know this.
		if (answer === "busy") waited += 2_000;
		await host.sleep(500);
		answer = await askRunner(stateDir);
	}
	let release: Release | undefined;
	let broken = "";
	try {
		release = currentRelease(host.home);
	} catch (error) {
		broken = (error as Error).message;
	}
	return {
		host,
		service,
		stateDir,
		answer,
		release,
		broken,
		checkout: "checkout" in io ? io.checkout : CHECKOUT,
		runs: service !== undefined || answer !== undefined || pairingWaits(stateDir) || [RUNNER_TOKEN, RUNNER_JSON].some((file) => existsSync(join(stateDir, file))),
		restricted: readPaired(stateDir).paired?.restricted === true,
		closed: new Set([stateDir, stateDirOf(host.env)].filter((dir) => closedFolder(dir) !== undefined)),
	};
}

const AGAIN = "Run the install script again";
/** What sets up the service: only an installed release can, and a checkout has its own script. */
const serviceStep = ({ release, checkout }: Facts) => (release !== undefined ? "pt runtime install" : checkout !== undefined ? inShell(join(checkout, "runner/install.sh")) : "the install script of a pt release, then: pt runtime install");
const pairStep = ({ release, checkout }: Facts, url: string, ofRelease: string) => (release === undefined && checkout !== undefined ? `PI_TERM_URL=${url} ${inShell(join(checkout, "runner/install.sh"))} --pair` : ofRelease);

const launcherOf = ({ home }: Pick<Host, "home">) => join(home, ".local/bin/pt");

/** What is wrong with ~/.local/bin/pt, and the step that helps. */
function launcherProblem(host: Host): string | undefined {
	const launcher = launcherOf(host);
	const stat = lstatSync(launcher, { throwIfNoEntry: false });
	if (stat === undefined) return `${launcher} is missing. ${AGAIN}`;
	if (stat.isFile() && unreadable(launcher) !== undefined) return `You can't read ${launcher}. Run: ${reopen(launcher, host)}`;
	const wrong = !stat.isFile() ? "is no regular file, so the sandbox can't protect it" : stat.size > 4096 || !readFileSync(launcher, "utf8").includes(join(DATA, "current/pt")) ? "is another program" : undefined;
	if (wrong !== undefined) return `${launcher} ${wrong}. Move it away. ${AGAIN}`;
	return runnable(launcher) ? undefined : `${launcher} can't be run: chmod 755 ${inShell(launcher)}`;
}

function install({ host, service, release, broken, checkout }: Facts, say: Say): void {
	const none = lstatSync(join(host.home, DATA, "current"), { throwIfNoEntry: false }) === undefined;
	if (checkout !== undefined) say("ok", `This pt runs from the checkout ${checkout}`);
	const symlink = dataProblem(host.home, ".local/bin");
	if (symlink !== undefined) say("problem", symlink);
	if (release === undefined) {
		// The service runs that copy and no other.
		if (service?.kind === "release" || !none) say("problem", `${broken}. ${AGAIN}`);
		else if (checkout === undefined) say("warning", `This pt ${VERSION} runs from ${CODE_ROOT} and isn't installed, so it can't install a runner. Use the install script`);
		return;
	}
	say("ok", `pt ${release.version} is installed`);
	if (checkout === undefined && release.version !== VERSION) say("warning", `This is another pt: ${VERSION}, from ${CODE_ROOT}`);
	const problem = launcherProblem(host);
	if (problem !== undefined) say("warning", problem);
}

const runnable = (path: string) => allowed(path, constants.X_OK) && statSync(path).isFile();

/** The file for the PATH's line. On macOS bash is a login shell, which reads only the first of these: a new one would switch off the next. */
function startupFile({ platform, home }: Host, shell: string): string {
	if (shell === "zsh") return "~/.zshrc";
	if (shell === "fish") return "~/.config/fish/config.fish";
	if (shell !== "bash") return "your shell's startup file";
	if (platform.os !== "darwin") return "~/.bashrc";
	return `~/${[".bash_profile", ".bash_login", ".profile"].find((file) => existsSync(join(home, file))) ?? ".bash_profile"}`;
}

/** As scripts/install.sh `check_path` says it. */
function onPath({ host, release }: Facts, say: Say): void {
	if (release === undefined || launcherProblem(host) !== undefined) return;
	const first = (host.env.PATH ?? "").split(delimiter).map((folder) => join(folder || ".", "pt")).find(runnable);
	if (first !== undefined && realpathSync(first) === realpathSync(launcherOf(host))) return say("ok", "It is the pt on your PATH");
	const shell = basename(host.env.SHELL ?? "");
	const line = shell === "fish" ? "fish_add_path --move ~/.local/bin" : 'export PATH="$HOME/.local/bin:$PATH"';
	say("warning", `${first === undefined ? `${dirname(launcherOf(host))} is not on your PATH` : `Another pt comes first on your PATH: ${first}`}. Make this the last line of ${startupFile(host, shell)}, then open a new terminal:\n${line}`);
}

async function login({ host: { env }, restricted }: Facts, say: Say): Promise<void> {
	const dir = stateDirOf(env);
	if (env.PI_TERM_URL?.trim() && originOf(env.PI_TERM_URL) === undefined) return say("problem", "PI_TERM_URL is no address like https://pi.example.com, and pt goes by it. Correct it, or unset it");
	// Said with the files.
	if (unreadable(join(dir, CLI_TOKEN)) !== undefined) return;
	const mine = readLogin(dir);
	const auth = authFor(env, dir);
	const damaged = mine === undefined && existsSync(join(dir, CLI_TOKEN));
	if (damaged) say("problem", `${join(dir, CLI_TOKEN)} holds no login pt can read. Run: pt login ${savedAddress(dir) ?? "<address>"}`);
	if (auth === undefined || (auth.login === undefined && !env.PI_TERM_URL?.trim())) {
		// A login on a Restricted machine could approve what the agent asks on the others.
		if (!restricted && !damaged) say("note", `Not logged in. To chat from here: pt login ${auth?.url ?? "<address>"}`);
		return;
	}
	if (mine !== undefined && existsSync(join(dir, ACCESS_TOKEN))) say("note", `${join(dir, ACCESS_TOKEN)} can do more than your login. If neither the runner nor a script of yours needs it, delete it`);
	if (auth?.login !== undefined) {
		try {
			const { expiresAt } = await askCli<{ expiresAt?: number }>(auth.login, "/whoami", { signal: AbortSignal.timeout(NETWORK_MS) });
			// It moves on with every use, up to a year after the login.
			const days = expiresAt === undefined ? undefined : Math.floor((expiresAt - Date.now()) / 86_400_000);
			if (days !== undefined && days < 14) say("warning", `Your login to ${auth.url} ends in ${days < 1 ? "less than a day" : days === 1 ? "a day" : `${days} days`}. To renew it: pt login --force`);
			else say("ok", `Logged in to ${auth.url}`);
		} catch (error) {
			say("problem", (error as Error).message.replace(/^./, (first) => first.toUpperCase()));
		}
		return;
	}
	const url = originOf(auth.url)!;
	const variables = Boolean(env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET);
	if (mine !== undefined) say("note", variables ? "CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET are set, so pt signs in with them and not with your login" : `PI_TERM_URL is ${url}, so pt goes there and not to ${mine.url}, where it is logged in`);
	// The variables are all `headers` looks at when they are set. Else it could run cloudflared.
	const headers = variables ? auth.headers() : accessHeaders(env, dir, auth.url);
	if (Object.keys(headers).length === 0) return say("note", `No login for ${url}: pt tries cloudflared, then ${join(dir, "token")}, which this doesn't. To log in: pt login ${url}`);
	const response = await ask(`${url}/whoami`, headers);
	if (typeof response === "string") say("problem", `Could not reach ${url} (${response})`);
	else if (response.status === 200 && !isPage(response)) say("ok", `Signed in to ${url} with a service token`);
	else say("problem", `${url} refused the service token ${variables ? "in CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET" : `in ${join(dir, ACCESS_TOKEN)}`}. Correct it, or use pt login ${url}`);
}

const isPage = ({ headers }: Response) => (headers.get("content-type") ?? "").includes("html");

/** The answer, or why there is none. */
async function ask(address: string, headers: Record<string, string>): Promise<Response | string> {
	try {
		const response = await fetch(address, { headers, redirect: "manual", signal: AbortSignal.timeout(NETWORK_MS) });
		await response.body?.cancel();
		return response;
	} catch (error) {
		return reasonOf(error);
	}
}

async function runner(facts: Facts, say: Say): Promise<void> {
	const { host, service, stateDir, answer, release, runs } = facts;
	if (!runs) return say("note", `No runner here. To let the agent use this machine: ${pairStep(facts, "<address>", "pt onboard <address>")}`);
	await checkMachine(host, service !== undefined && host.foreign === undefined).catch((error: Error) => say(answer === undefined ? "problem" : "warning", error.message));

	const linux = host.platform.os !== "darwin";
	const state = host.foreign === undefined ? await managerFor(host).state().catch((error: Error) => error) : new Error(host.foreign);
	const known = state instanceof Error ? undefined : state;
	if (service?.kind === "checkout") {
		if (existsSync(join(service.checkout!, "runner/main.ts"))) say("note", `Its service runs from the checkout ${service.checkout}${release === undefined ? "" : ". To run pt's own copy instead: pt runtime install"}`);
		else say("problem", `Its service runs from ${service.checkout}, which is gone. Run: ${serviceStep(facts)}`);
	} else if (service?.kind === "other") say(answer === undefined ? "problem" : "warning", `${serviceFile(host)} is no service of pt's, or was changed by hand. Move it away, then run: ${serviceStep(facts)}`);
	if (service !== undefined && state instanceof Error) say("warning", `Its service can't be asked: ${state.message}`);
	if (service !== undefined && known?.enabled === false) say("warning", `It doesn't start at login. Run: ${serviceStep(facts)}`);
	if (service !== undefined && linux && known !== undefined && !(await lingers(host))) say("warning", `Runner: ${noLinger(host)}`);
	if (service !== undefined && host.platform.wsl !== undefined) say("note", `WSL stops this distro, and the runner with it, soon after its last terminal closes. How to keep it running: ${release === undefined ? "docs/runner-linux-wsl.md" : "pt runtime install"} says`);

	const self = whoAnswers(host, stateDir, service, answer);
	const paired = "unpaired" in self ? undefined : self;
	const url = paired && originOf(paired.url);
	const up = typeof answer === "object";
	const mine = readLogin(stateDirOf(host.env));
	const [row, there] = await Promise.all([
		// A login is at the agent "root", which knows only its own machines.
		url !== undefined && mine?.url === url && paired?.agent === "root"
			? askCli<MachineRow[]>(mine, "/runners", { signal: AbortSignal.timeout(NETWORK_MS) }).then((rows) => rows.find(({ runnerId }) => runnerId === paired.runnerId) ?? "unknown", () => undefined)
			: undefined,
		// A runner that is connected has shown it.
		url === undefined || (up && answer.connected) ? undefined : ask(`${url}/runner`, accessHeaders(service?.env ?? host.env, stateDir, url)),
	]);
	if ("unpaired" in self) say("problem", self.unpaired.replace(/^this/, "This"));
	else if (self.warning !== undefined) say("warning", self.warning);
	const [first, ...more] = await runnerLines(host, { service, release, answer, known });
	const offline = typeof row === "object" && row.online === false && !row.needsUpdate;
	const lasts = `. If that lasts${service === undefined ? ", stop it and start it again" : ": pt runtime restart"}`;
	const help = () => {
		if (up) return answer.connected || answer.trouble !== undefined ? "" : `. It may still be connecting${lasts}`;
		if (answer !== undefined) return offline ? `, and PiTerm doesn't hear it${lasts}` : answer === "busy" ? lasts : "";
		if (service === undefined) return `. To start it: pt runtime run${known === undefined ? "" : `, or from login on: ${serviceStep(facts)}`}`;
		// The runner found no pairing, and nothing starts it again once there is one. What is missing now is said above.
		if (known?.ended === "exit 78") return paired === undefined ? "" : ". Run: pt runtime start";
		if (!known?.active && (known?.ended === undefined || known.ended === "exit 0")) return ". Run: pt runtime start";
		const earlier = service.kind === "release" && release !== undefined ? versionBefore(host.home, release) : undefined;
		return `. Why: pt runtime logs${earlier === undefined ? "" : `. To go back to pt ${earlier.version}: pt update --rollback`}`;
	};
	say(answer === undefined || (up ? !answer.connected : offline) ? "problem" : !up || more.length > 0 ? "warning" : "ok", [`${first}${help()}`, ...more.map((line) => line.trim())].join("\n"));
	if (pairingWaits(stateDir)) say("warning", "A new pairing waits for the runner to start again: pt runtime restart");
	else if (answer !== undefined && runnerIsOlder(stateDir)) say("warning", "The runner started before its tools or its credential last changed: pt runtime restart");

	if (paired !== undefined && url === undefined) say("problem", `The address this machine is for is none like https://pi.example.com. Correct it: ${service?.env.PI_TERM_URL === undefined ? `"url" in ${join(stateDir, RUNNER_JSON)}` : `PI_TERM_URL in ${serviceFile(host)}`}`);
	if (typeof there === "string") say("problem", `Could not reach ${url} (${there})`);
	else if (there !== undefined && ((there.status >= 300 && there.status < 400) || isPage(there) || there.status === 403)) {
		const idle = existsSync(join(stateDir, ACCESS_TOKEN)) && Object.keys(accessHeaders(service?.env ?? host.env, stateDir, url!)).length === 0;
		say("problem", `Cloudflare Access answered at ${url}/runner, not PiTerm. Run scripts/setup-access.ts again: it opens /runner for machines${idle ? `. ${join(stateDir, ACCESS_TOKEN)} isn't sent, as it doesn't name that address as its "url"` : ""}`);
	} else if (there !== undefined && there.status !== 426) say("problem", `${url}/runner answered ${there.status}, not PiTerm. Is the address right?`);
	// Only pt's own copy is updated by it.
	const update = service?.kind !== "checkout" && release !== undefined;
	if (row === "unknown") say("problem", `PiTerm ${UNKNOWN_MACHINE}. Run: ${pairStep(facts, url!, "pt onboard --re-pair")}`);
	else if (row?.needsUpdate) say("problem", `PiTerm no longer works with pt ${row.version ?? "this old"}: ${update ? "run pt update" : "install a newer one"}`);
	else if (row?.newVersion !== undefined) say("note", `pt ${row.newVersion} is out${!update ? "" : readHistory(host.home).rolledBack.includes(row.newVersion) ? ", and was rolled back here" : ". Run: pt update"}`);
}

function access({ host, stateDir, runs }: Facts, say: Say): void {
	// One that can't be read is said with the files.
	if (!runs || unreadable(join(stateDir, "access.jsonc")) !== undefined) return;
	const { file, text, paths, error } = granted(stateDir);
	if (text === undefined) return say("problem", `The agent can use nothing here: there is no ${file}. Run: pt grant ~/workspace`);
	if (error === undefined) say("ok", `The agent may use ${paths.join(", ") || "no folder"}`);
	warnOfAccess({ ...host, say: (line) => say(error === undefined ? "warning" : "problem", line.replace(/^Warning: t?/, (start) => (start.endsWith("t") ? "T" : ""))) }, { file, paths, error });
	if (error !== undefined) return;
	for (const path of paths) {
		if (existsSync(expandHome(path))) continue;
		// `pt grant remove` refuses the workspace.
		const step = canonical(expandHome(path)) === canonical(join(host.home, "workspace")) ? "To make it again: mkdir" : "To take it off the list: pt grant remove";
		say("warning", `The agent may use ${path}, which isn't there. ${step} ${inShell(path)}`);
	}
	for (const line of policyFrom(text, file, stateDir).skipped ?? []) say("warning", `In ${file}, ${line}`);
}

async function sandbox({ stateDir, service, runs, host }: Facts, say: Say, io: DoctorIo): Promise<void> {
	// WSL 1 is said with the runner, and has none.
	if (!runs || host.platform.os === "other" || host.platform.wsl?.version === 1) return;
	const file = join(stateDir, "access.jsonc");
	if (unreadable(file) !== undefined) return;
	const policy = policyFrom(existsSync(file) ? readFileSync(file, "utf8") : undefined, file, stateDir);
	if (policy.shell === "container") return say("ok", "Commands run in this container, without a sandbox of their own");
	if (host.platform.os === "darwin" && io.sandbox === undefined) {
		const failed = await new Promise<string | undefined>((done) =>
			execFile("/usr/bin/sandbox-exec", ["-p", seatbeltProfile(policy), "/usr/bin/true"], { timeout: NETWORK_MS }, (error, _, stderr) => done(error === null ? undefined : stderr.trim() || error.message.split("\n")[0])),
		);
		return failed === undefined ? say("ok", "The sandbox works") : say("problem", `The sandbox doesn't, so the agent can run nothing: ${failed}`);
	}
	const { bwrap, bwrap_error: why, pasta, pasta_error: offline } = readReport(await (io.sandbox ?? tryApart)(stateDir, service?.env.PATH));
	if (bwrap === undefined) say("problem", `No bubblewrap here works, so the agent can run nothing: ${why ?? "no reason given"}\nWhat helps: pt runtime sandbox`);
	else if (pasta === undefined) say("warning", `The sandbox works, but commands have no network: ${offline ?? "no reason given"}\nWhat helps: pt runtime sandbox`);
	else say("ok", "The sandbox works, with a network for commands");
}

const TRY = "--try-sandbox";

/** The probe in a process of its own, as it waits without letting anything else run: in / and with the service's PATH, as the runner's. */
function tryApart(stateDir: string, path: string | undefined): Promise<readonly string[]> {
	return new Promise((done, fail) => {
		const child = spawn(process.execPath, [process.argv[1]!, "doctor", TRY, stateDir], { cwd: "/", env: { ...process.env, ...(path !== undefined && { PATH: path }) }, stdio: ["ignore", "pipe", "pipe"] });
		let [out, wrong] = ["", ""];
		child.stdout.on("data", (chunk) => (out += chunk));
		child.stderr.on("data", (chunk) => (wrong += chunk));
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			fail(new Error(`it took more than ${SANDBOX_MS / 1000} seconds`));
		}, SANDBOX_MS);
		child.once("error", fail);
		child.once("close", (code) => {
			clearTimeout(timer);
			if (code === 0) done(out.trim().split("\n"));
			else fail(new Error(wrong.trim().split("\n").at(-1) || `exit ${code}`));
		});
	});
}

/** What a machine can do without. The runner says which sign-ins it has: checking one here could renew it. */
function offers({ host, stateDir, answer, runs, restricted }: Facts, say: Say): void {
	if (!runs) return;
	if (host.platform.os === "darwin") {
		if (browserAnswer(stateDir) !== true) say("note", "No screenshots of web pages. To let the agent take them: pt runtime browser install");
		else if (screenshotBrowserGrant(host.home, stateDir) === undefined || !runnable(join(host.home, DATA, "browser/current/chrome-headless-shell"))) say("warning", "The screenshot browser is missing. Run: pt runtime browser install");
		else say("ok", "The screenshot browser is installed");
	}
	if (restricted || typeof answer !== "object") return;
	const signIns = Object.entries(answer.signIns ?? {});
	const good = signIns.filter(([, { state }]) => state === "ok").map(([provider]) => provider);
	if (good.length > 0) say("ok", `PiTerm can use your models here of ${good.join(", ")}`);
	for (const [provider, signIn] of signIns) if (signIn.state === "failing") say("warning", `The sign-in to ${provider} fails${signIn.reason === undefined ? "" : ` (${signIn.reason})`}. Sign in again: /login in pi`);
	if (answer.claudeCode === "ok") say("ok", "claude_code works here");
	else if (answer.claudeCode === "signed-out") say("note", "Claude Code is signed out. For claude_code: claude auth login");
	else if (answer.claudeCode === "other") say("note", "claude_code isn't used here: Claude Code is not signed in with a claude.ai account");
}

function files({ host, stateDir, closed }: Facts, say: Say): void {
	const cant = (path: string) => say("problem", `You can't read ${path}. Run: ${reopen(path, host)}`);
	for (const dir of new Set([stateDir, stateDirOf(host.env)])) {
		if (closed.has(dir)) {
			cant(closedFolder(dir)!);
			continue;
		}
		for (const file of [RUNNER_TOKEN, RUNNER_JSON, "access.jsonc", CLI_TOKEN, ACCESS_TOKEN, "token"]) {
			const path = join(dir, file);
			const stat = statSync(path, { throwIfNoEntry: false });
			if (stat === undefined) continue;
			if (!allowed(path, constants.R_OK)) cant(path);
			else if ((stat.mode & 0o077) !== 0 && [RUNNER_TOKEN, CLI_TOKEN, ACCESS_TOKEN, "token"].includes(file)) say("warning", `Others on this machine may read ${path}: chmod 600 ${inShell(path)}`);
		}
	}
}

export async function run(args: readonly string[]): Promise<void> {
	if (args.length === 2 && args[0] === TRY) return console.log(sandboxReport(args[1]!, { readOnly: true }).join("\n"));
	if (args.length > 0) {
		console.error("usage: pt doctor");
		process.exitCode = 1;
		return;
	}
	process.stdout.on("error", () => {});
	let healthy = false;
	try {
		healthy = await doctor(thisHost((line) => console.log(line), undefined, undefined, PROGRAM_MS));
	} catch (error) {
		console.log(`problem  ${clean((error as Error).message)}`);
	}
	// Whatever still hangs isn't waited for. process.exit would wait for a name lookup, which can take a minute where no name
	// server answers; another program in this one's place doesn't.
	process.stdout.write("", () => {
		const code = healthy ? 0 : 1;
		process.execve?.("/bin/sh", ["sh", "-c", `exit ${code}`]);
		process.exit(code);
	});
}
