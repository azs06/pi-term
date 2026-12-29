/**
 * `pt login` and `pt logout` (docs/pt-cli/phase-2.md, section 3; the HTTP side is in docs/clients.md, "CLI logins"):
 * pt shows a code, the user approves it in the app, and pt keeps the token it is then given once (cli/auth.ts says where,
 * and what it is used for). Loaded by cli/pt.ts for these two commands alone; they need no other sign-in.
 */
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { askForCode, identity, readPaired, reasonOf, RUNNER_TOKEN } from "../runner/pair.ts";
import { runnerOs } from "../runner/platform.ts";
import { askCli, deviceId, forgetLogin, type Login, loginAddress, LoginEnded, type NewLogin, notCli, readLogin, saveLogin, stateDirOf, TOKEN, workerAddress } from "./auth.ts";

export const LOGIN_USAGE = "usage: pt login [address] [--label <name>] [--force] [--yes]";
export const LOGOUT_USAGE = "usage: pt logout [--local]";

export type LoginCommand = { readonly address?: string; readonly label?: string; readonly force: boolean; readonly yes: boolean };

export function parseLogin(args: readonly string[]): LoginCommand {
	let address: string | undefined;
	let label: string | undefined;
	let force = false;
	let yes = false;
	for (let at = 0; at < args.length; at++) {
		const arg = args[at];
		if (arg === "--force") force = true;
		else if (arg === "--yes" || arg === "-y") yes = true;
		else if (arg === "--label" || arg.startsWith("--label=")) {
			label = arg === "--label" ? args[++at] : arg.slice("--label=".length);
			if (!label?.trim() || label.startsWith("--")) throw new Error(`--label needs a name\n${LOGIN_USAGE}`);
		} else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}\n${LOGIN_USAGE}`);
		else if (address === undefined) address = arg;
		else throw new Error(`one address only\n${LOGIN_USAGE}`);
	}
	return { ...(address !== undefined && { address }), ...(label !== undefined && { label }), force, yes };
}

export type LoginIo = {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly say: (line: string) => void;
	/** Missing without a terminal to ask in. */
	readonly ask?: (question: string) => Promise<string>;
	/**
	 * Called where stopping at once would leave a login standing unmentioned: the next Ctrl-C aborts this signal instead
	 * of ending pt, which then says what is left.
	 */
	readonly interrupted?: () => AbortSignal;
	/** What to say if pt is stopped now, while an answer that may hold a login is on its way; undefined once it is here. */
	readonly ifStopped?: (line: string | undefined) => void;
	readonly sleep?: (ms: number) => Promise<void>;
};

const ASK_TIMEOUT_MS = 10_000;

/** For a request the user waits on without a word: it ends in a while, or at Ctrl-C. */
const patience = (interrupted?: AbortSignal) => AbortSignal.any([AbortSignal.timeout(ASK_TIMEOUT_MS), ...(interrupted ? [interrupted] : [])]);

/** End a login on its server. False when that couldn't be done, so it still stands. */
async function endLogin(login: Login, interrupted?: AbortSignal): Promise<boolean> {
	try {
		await askCli(login, "/logout", { method: "POST", body: "{}", signal: patience(interrupted) });
		return true;
	} catch (error) {
		return error instanceof LoginEnded;
	}
}

const revokeAt = (url: string) => `Revoke it in ${url}/#settings → Devices`;

export async function login(command: LoginCommand, { env, say, ask, sleep, interrupted, ifStopped }: LoginIo): Promise<void> {
	const stateDir = stateDirOf(env);
	const asked = command.address ?? loginAddress(env, stateDir);
	if (asked === undefined) throw new Error("which PiTerm? Give its address: pt login https://pi.example.com");
	const url = workerAddress(asked);

	const before = readLogin(stateDir);
	if (before !== undefined && !command.force) {
		const standing = await askCli<{ label: string }>(before, "/whoami", { signal: patience() }).then(
			({ label }) => ` as ${label}`,
			(error: Error) => (error instanceof LoginEnded ? undefined : `, though pt ${error.message}`),
		);
		if (standing !== undefined) throw new Error(`already logged in to ${before.url}${standing}. To replace that login: pt login ${url} --force`);
	}

	let warned = false;
	const mayGoOn = async () => {
		warned = true;
		say("This machine is paired as Restricted. A CLI login on it can chat as you and approve what the agent asks to do, on your other machines too.");
		if (command.yes) return;
		if (ask === undefined) throw new Error("not logged in: pass --yes to log in on this machine anyway");
		if (!/^y(es)?$/i.test((await ask("Log in here anyway? [y/N] ")).trim())) throw new Error("not logged in");
	};
	if (readPaired(stateDir).paired?.restricted) await mayGoOn();

	// Before the user is asked to approve anything: a folder that can't be written fails here.
	mkdirSync(stateDir, { recursive: true, mode: 0o700 });
	chmodSync(stateDir, 0o700);
	const { answer, lost } = await askForCode<{ status: "gone" } | ({ status: "approved" } & NewLogin)>({
		url,
		path: "/cli/login",
		facts: { deviceId: deviceId(stateDir), host: hostname(), os: runnerOs(), ...(command.label !== undefined && { label: command.label }) },
		show: ({ code, approveAt, until }) => ["", `  Code:  ${code}`, "", `  Enter it in PiTerm: ${approveAt} → Devices → Sign in CLI`, `  It lasts until ${until}.`, ""],
		stranger: (response) => notCli(url, response),
		fetch: async (...request) => {
			ifStopped?.(`If you had just approved it, that login still stands. ${revokeAt(url)}`);
			try {
				return await fetch(...request);
			} finally {
				ifStopped?.(undefined);
			}
		},
		sleep,
		say,
	});
	if (answer.status !== "approved") {
		const missed = lost ? ` If you approved it, that login was lost on the way here. ${revokeAt(url)}` : "";
		throw new Error(`the code expired or was refused; run pt login again for a new one.${missed}`);
	}
	if (!TOKEN.test(answer.token)) throw new Error(`${url} gave no login pt can use`);

	const fresh: Login = { url, token: answer.token, label: answer.label };
	let old: Login | undefined;
	const stop = interrupted?.();
	try {
		if (!warned && (await restrictedNow(fresh, stateDir, env, stop))) await mayGoOn();
		old = readLogin(stateDir);
		saveLogin(stateDir, url, answer);
	} catch (error) {
		if (!(await endLogin(fresh, interrupted?.()))) say(`The new login still stands. ${revokeAt(url)}`);
		throw stop?.aborted ? new Error("not logged in") : error;
	}
	say(`Logged in to ${url} as ${answer.label}.`);
	if (old !== undefined && !(await endLogin(old, interrupted?.()))) say(`Could not end the login this replaces${old.label ? ` (${old.label})` : ""}. ${revokeAt(old.url)}`);
	const elsewhere = env.PI_TERM_URL?.trim();
	if (elsewhere && URL.parse(elsewhere)?.origin !== url) say(`PI_TERM_URL is ${elsewhere}, so pt still goes there. Unset it to use this login.`);
}

/**
 * Whether PiTerm has this machine as Restricted: runner.json says so only of one paired since it keeps that, and
 * Settings can change it.
 */
async function restrictedNow(login: Login, stateDir: string, env: LoginIo["env"], stop?: AbortSignal): Promise<boolean> {
	if (!existsSync(join(stateDir, RUNNER_TOKEN))) return false;
	const self = identity(env, stateDir, { macDefault: process.platform === "darwin" });
	const rows = await askCli<{ runnerId: string; hostname?: string; restricted?: boolean }[]>(login, "/runners", { signal: patience(stop) });
	return rows.some((row) => row.restricted === true && ("unpaired" in self ? row.hostname === hostname() : row.runnerId === self.runnerId));
}

export async function logout(args: readonly string[], { env, say, interrupted }: LoginIo): Promise<void> {
	if (args.some((arg) => arg !== "--local")) throw new Error(LOGOUT_USAGE);
	const stateDir = stateDirOf(env);
	const login = readLogin(stateDir);
	// First of all: whatever happens to the request, this machine no longer has it.
	let kept: string | undefined;
	try {
		forgetLogin(stateDir);
	} catch (error) {
		kept = `could not delete its token here (${reasonOf(error)})`;
	}
	if (kept !== undefined && (login === undefined || args.length > 0)) throw new Error(`pt ${kept}`);
	if (login === undefined) return say("Not logged in.");
	if (args.length > 0) return say(`Logged out here only. The login still stands. ${revokeAt(login.url)}`);
	const ended = await endLogin(login, interrupted?.());
	if (ended && kept !== undefined) throw new Error(`the login to ${login.url} has ended, but pt ${kept}`);
	if (!ended) throw new Error(`${kept === undefined ? "logged out here, but pt" : `pt ${kept}, and`} could not end the login at ${login.url}, so it still stands. ${revokeAt(login.url)}`);
	say(`Logged out of ${login.url}.`);
}

/** What stops pt, with its exit code then. */
const SIGNALS = new Map([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const);

/** Ctrl-C, the end of the input or a closed terminal is no answer. */
function askHere(question: string): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	return new Promise<string>((resolve) => {
		rl.once("SIGINT", () => rl.close());
		rl.once("close", () => resolve(""));
		// Linux: a terminal that closed can't be set back.
		rl.on("error", () => resolve(""));
		for (const signal of SIGNALS.keys()) process.once(signal, () => rl.close());
		rl.question(question, resolve);
	}).finally(() => rl.close());
}

export async function run([command, ...args]: readonly string[]): Promise<void> {
	let stop: AbortController | undefined;
	let stopped: number | undefined;
	let leaving: string | undefined;
	// Handled, a signal waits for the files being written: unhandled, it could leave a token in a temporary one.
	for (const [signal, code] of SIGNALS) {
		process.on(signal, () => {
			stopped = code;
			if (stop === undefined) {
				if (leaving !== undefined) console.error(leaving);
				process.exit(code);
			}
			// With the terminal closed there is no one to tell what is left, so what is under way gets its time.
			if (signal !== "SIGHUP") stop.abort();
		});
	}
	const interrupted = () => (stop = new AbortController()).signal;
	// Nor may writing to a terminal that closed stop pt before the login is ended.
	for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
	const io: LoginIo = { env: process.env, say: (line) => console.log(line), interrupted, ifStopped: (line) => void (leaving = line), ...(process.stdin.isTTY && { ask: askHere }) };
	try {
		await (command === "logout" ? logout(args, io) : login(parseLogin(args), io));
		process.exit(stopped ?? 0);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(stopped ?? 1);
	}
}
