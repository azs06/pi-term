/**
 * `pt login` and `pt logout` (docs/pt-cli/phase-2.md, section 3; the HTTP side is in docs/clients.md, "CLI logins"):
 * pt shows a code, the user approves it in the app, and pt keeps the token it is then given once (cli/auth.ts says where,
 * and what it is used for). Loaded by cli/pt.ts for these two commands alone; they need no other sign-in.
 */
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { askForCode, identity, readPaired, RUNNER_TOKEN } from "../runner/pair.ts";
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
	readonly sleep?: (ms: number) => Promise<void>;
};

const END_TIMEOUT_MS = 10_000;

/** End a login on its server. False when that couldn't be done, so it still stands. */
async function endLogin(login: Login): Promise<boolean> {
	try {
		await askCli(login, "/logout", { method: "POST", body: "{}", signal: AbortSignal.timeout(END_TIMEOUT_MS) });
		return true;
	} catch (error) {
		return error instanceof LoginEnded;
	}
}

const revokeAt = (url: string) => `Revoke it in ${url}/#settings → Devices`;

export async function login(command: LoginCommand, { env, say, ask, sleep }: LoginIo): Promise<void> {
	const stateDir = stateDirOf(env);
	const asked = command.address ?? loginAddress(env, stateDir);
	if (asked === undefined) throw new Error("which PiTerm? Give its address: pt login https://pi.example.com");
	const url = workerAddress(asked);

	const before = readLogin(stateDir);
	if (before !== undefined && !command.force) {
		const standing = await askCli<{ label: string }>(before, "/whoami", { signal: AbortSignal.timeout(END_TIMEOUT_MS) }).then(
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
	try {
		if (!warned && (await restrictedNow(fresh, stateDir, env))) await mayGoOn();
		old = readLogin(stateDir);
		saveLogin(stateDir, url, answer);
	} catch (error) {
		if (!(await endLogin(fresh))) say(`The new login still stands. ${revokeAt(url)}`);
		throw error;
	}
	say(`Logged in to ${url} as ${answer.label}.`);
	if (old !== undefined && !(await endLogin(old))) say(`Could not end the login this replaces${old.label ? ` (${old.label})` : ""}. ${revokeAt(old.url)}`);
	const elsewhere = env.PI_TERM_URL?.trim();
	if (elsewhere && URL.parse(elsewhere)?.origin !== url) say(`PI_TERM_URL is ${elsewhere}, so pt still goes there. Unset it to use this login.`);
}

/**
 * Whether PiTerm has this machine as Restricted: runner.json says so only of one paired since it keeps that, and
 * Settings can change it.
 */
async function restrictedNow(login: Login, stateDir: string, env: LoginIo["env"]): Promise<boolean> {
	if (!existsSync(join(stateDir, RUNNER_TOKEN))) return false;
	const self = identity(env, stateDir, { macDefault: process.platform === "darwin" });
	const rows = await askCli<{ runnerId: string; hostname?: string; restricted?: boolean }[]>(login, "/runners");
	return rows.some((row) => row.restricted === true && ("unpaired" in self ? row.hostname === hostname() : row.runnerId === self.runnerId));
}

export async function logout(args: readonly string[], { env, say }: LoginIo): Promise<void> {
	if (args.some((arg) => arg !== "--local")) throw new Error(LOGOUT_USAGE);
	const stateDir = stateDirOf(env);
	const login = readLogin(stateDir);
	// First of all: whatever happens to the request, this machine no longer has it.
	forgetLogin(stateDir);
	if (login === undefined) return say("Not logged in.");
	if (args.length > 0) return say(`Logged out here only. The login still stands. ${revokeAt(login.url)}`);
	if (!(await endLogin(login))) throw new Error(`logged out here, but pt could not end the login at ${login.url}, so it still stands. ${revokeAt(login.url)}`);
	say(`Logged out of ${login.url}.`);
}

/** Ctrl-C, or the end of the input, is no answer. */
function askHere(question: string): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	return new Promise<string>((resolve) => {
		rl.once("SIGINT", () => rl.close());
		rl.once("close", () => resolve(""));
		rl.question(question, resolve);
	}).finally(() => rl.close());
}

export async function run([command, ...args]: readonly string[]): Promise<void> {
	// Handled, a signal waits for the files being written: unhandled, it could leave a token in a temporary one.
	for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) process.once(signal, () => process.exit(code));
	const io: LoginIo = { env: process.env, say: (line) => console.log(line), ...(process.stdin.isTTY && { ask: askHere }) };
	try {
		await (command === "logout" ? logout(args, io) : login(parseLogin(args), io));
		process.exit(0);
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
}
