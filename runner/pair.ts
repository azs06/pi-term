/**
 * Which machine this runner is, and pairing it through the web (docs/multi-device.md, PR5).
 *
 * A machine paired through the web keeps `runner.json` (its id and name, and the Worker it was paired with) beside its
 * `runner-token` in the state dir. A Mac paired before, with a `runner-token` and no
 * `runner.json`, is "mac" as it always was. A machine with neither is unpaired and says how to pair: there is no
 * "mac" default for it, since a second machine connecting as "mac" would evict the Mac's runner.
 *
 * `node runner/main.ts --pair` asks the Worker for a code (`POST /runner/pair`, under the `/runner` Access bypass),
 * prints it with where to approve it, and asks after it until the user approves it (Settings → Add machine, or
 * `pt pair`), then saves the credential it is given once. Kept apart from main.ts, which connects as it loads, so tests
 * can import it.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHECKOUT } from "./root.ts";

export const RUNNER_JSON = "runner.json";
export const RUNNER_TOKEN = "runner-token";

/** What runner.json holds. `restricted`: as it was paired; Settings may have changed it since. */
export type Paired = { readonly id: string; readonly name?: string; readonly url?: string; readonly agent?: string; readonly restricted?: boolean; readonly pairedAt?: number };

/** Who this runner connects as, and where; or why it can't start. */
export type Identity =
	| { readonly runnerId: string; readonly name?: string; readonly url: string; readonly agent: string; readonly token: string; readonly warning?: string }
	| { readonly unpaired: string };

type Env = Readonly<Record<string, string | undefined>>;

/** How pt is called from here. */
const PT = CHECKOUT === undefined ? "pt" : "npm run pt --";
const MINT_HINT = "or mint a credential with `pt runner-token <id>`";
const PAIR_HINT = `pair it with \`${CHECKOUT === undefined ? "pt onboard <address>" : "PI_TERM_URL=<address> ./runner/install.sh --pair"}\`, ${MINT_HINT}`;
/** Where something of a pairing is there, which only a new one that is asked to replaces. */
const PAIR_AGAIN = `${CHECKOUT === undefined ? "pair it again with `pt onboard <address> --re-pair`" : `remove ${RUNNER_TOKEN} and ${RUNNER_JSON}, then ${PAIR_HINT.split(",")[0]}`}, ${MINT_HINT}`;
/** For a machine paired when there was a default address, which runner.json then left out. */
const NO_ADDRESS = `this machine is paired, but its PiTerm's address isn't saved here. Save it once: ${PT} onboard --no-service https://pi.example.com (with your address), then start the runner again`;

/** runner.json, if this machine was paired through the web; an error when it is there but not readable as one. */
export function readPaired(stateDir: string): { paired?: Paired; error?: string } {
	const path = join(stateDir, RUNNER_JSON);
	if (!existsSync(path)) return {};
	try {
		const value = JSON.parse(readFileSync(path, "utf8")) as Partial<Paired>;
		if (typeof value.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(value.id)) return { error: `${path} names no runner id` };
		return {
			paired: {
				id: value.id,
				...(typeof value.name === "string" && { name: value.name }),
				...(typeof value.url === "string" && { url: value.url }),
				...(typeof value.agent === "string" && { agent: value.agent }),
				...(value.restricted === true && { restricted: true }),
				...(typeof value.pairedAt === "number" && { pairedAt: value.pairedAt }),
			},
		};
	} catch (error) {
		return { error: `${path} could not be read (${error instanceof Error ? error.message : String(error)})` };
	}
}

/**
 * Who this runner is. The environment wins, as it always has (PI_TERM_RUNNER, PI_TERM_URL, PI_TERM_AGENT,
 * PI_TERM_RUNNER_TOKEN); then runner.json; then, for a credential with no runner.json, "mac", on macOS only
 * (`macDefault`): off macOS a credential with no name would connect as the user's Mac and evict it. A broken
 * runner.json stops the runner rather than fall back to "mac".
 */
export function identity(env: Env, stateDir: string, { macDefault = true }: { readonly macDefault?: boolean } = {}): Identity {
	const { paired, error } = readPaired(stateDir);
	if (error !== undefined) return { unpaired: `${error}; fix it, or ${PAIR_AGAIN}` };
	const tokenPath = join(stateDir, RUNNER_TOKEN);
	const token = (env.PI_TERM_RUNNER_TOKEN ?? (existsSync(tokenPath) ? readFileSync(tokenPath, "utf8") : "")).trim();
	if (token === "") {
		return { unpaired: paired ? `this machine was paired as "${paired.id}" but ${tokenPath} is missing; ${PAIR_HINT}` : `this machine isn't paired (no ${tokenPath}); ${PAIR_HINT}` };
	}
	const runnerId = env.PI_TERM_RUNNER ?? paired?.id ?? (macDefault ? "mac" : undefined);
	if (runnerId === undefined) {
		return { unpaired: `${tokenPath} has no runner.json beside it and PI_TERM_RUNNER is not set, and off macOS there is no "mac" default; set PI_TERM_RUNNER to the id its credential was minted for, or ${PAIR_AGAIN}` };
	}
	const url = (env.PI_TERM_URL?.trim() || paired?.url)?.replace(/\/$/, "");
	if (!url) return { unpaired: NO_ADDRESS };
	const agent = env.PI_TERM_AGENT ?? paired?.agent ?? "root";
	const warning =
		paired !== undefined && env.PI_TERM_RUNNER !== undefined && env.PI_TERM_RUNNER !== paired.id && env.PI_TERM_RUNNER_TOKEN === undefined
			? `PI_TERM_RUNNER is "${env.PI_TERM_RUNNER}" but ${join(stateDir, RUNNER_JSON)} says this machine is "${paired.id}"; its credential is for "${paired.id}"`
			: undefined;
	return { runnerId, ...(paired?.name !== undefined && { name: paired.name }), url, agent, token, ...(warning && { warning }) };
}

/** Write a file in one step (a rename), readable by this user only, so a crash never leaves half of one. */
export function writePrivate(path: string, text: string): void {
	const temporary = `${path}.${process.pid}.tmp`;
	// One left by a crash would keep its own mode.
	rmSync(temporary, { force: true });
	try {
		writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
		renameSync(temporary, path);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

/** The origin of an address a credential may go to: https, or this machine's own. */
export function workerAddress(text: string): string {
	const url = URL.parse(text.trim());
	const local = url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url === null || !(url.protocol === "https:" || local) || url.username !== "" || url.password !== "") throw new Error("the address must be like https://pi.example.com");
	return url.origin;
}

/** The Access service token scripts/setup-access.ts saved, which from then on says what address it is for too. */
export const ACCESS_TOKEN = "access-service-token.json";
type AccessToken = { readonly clientId?: string; readonly clientSecret?: string; readonly url?: string };

function readAccessToken(stateDir: string): AccessToken | undefined {
	try {
		return JSON.parse(readFileSync(join(stateDir, ACCESS_TOKEN), "utf8")) as AccessToken;
	} catch {
		return undefined;
	}
}

function originOf(address: string | undefined): string | undefined {
	const url = URL.parse(address?.trim() ?? "");
	return url !== null && /^https?:$/.test(url.protocol) ? url.origin : undefined;
}

/** Its headers for `url`: only where the token says it is for that address, or, for an older one that says nothing, PI_TERM_URL. */
export function accessHeaders(env: Env, stateDir: string, url: string): Record<string, string> {
	const { clientId, clientSecret, url: its } = readAccessToken(stateDir) ?? {};
	const origin = originOf(its ?? env.PI_TERM_URL);
	if (!clientId || !clientSecret || origin === undefined || origin !== originOf(url)) return {};
	return { "cf-access-client-id": clientId, "cf-access-client-secret": clientSecret };
}

/**
 * Saves with an older token the address it is for, as pt's service has no PI_TERM_URL: the one the service there had
 * (`before`), else this shell's, where that is the PiTerm this machine is for (`url`).
 */
export function keepAccessAddress(stateDir: string, before: string | undefined, shell?: string, url?: string): void {
	const saved = readAccessToken(stateDir);
	const its = originOf(before) ?? (originOf(shell) === originOf(url) ? originOf(url) : undefined);
	if (its !== undefined && saved?.clientId && saved.url === undefined) writePrivate(join(stateDir, ACCESS_TOKEN), `${JSON.stringify({ ...saved, url: its }, null, 2)}\n`);
}

/** `expiresIn` is in seconds; a Worker from before it sent only `expiresAt`, on its own clock. */
type ClaimAnswer = { code: string; secret: string; expiresAt: number; expiresIn?: number; interval: number; approveAt: string; error?: string };

export type CodeOptions = {
	readonly url: string;
	/** Where a code is asked for; `<path>/poll` is asked after it. */
	readonly path: string;
	readonly query?: string;
	/** What this machine says of itself. */
	readonly facts: unknown;
	readonly headers?: Record<string, string>;
	/** The lines that show the code; `until` is when it runs out. */
	readonly show: (claim: { readonly code: string; readonly approveAt: string; readonly until: string }) => readonly string[];
	/** What to say of an answer that isn't pi-term's JSON. */
	readonly stranger: (response: Response) => string;
	readonly fetch?: typeof fetch;
	readonly sleep?: (ms: number) => Promise<void>;
	readonly say?: (line: string) => void;
	readonly now?: () => number;
};

/** Node's fetch says only "fetch failed"; why is in its cause. */
export function reasonOf(error: unknown): string {
	const { cause, message } = error as { cause?: { code?: string; message?: string }; message?: string };
	return cause?.code ?? cause?.message ?? message ?? String(error);
}

/** On a network that dropped, a request would wait minutes; the next ask may get through. */
const ASK_TIMEOUT_MS = 30_000;

/**
 * Ask for a code, show it, and ask after it until the user answers in the app or it runs out ("expired"): what pairing
 * a machine and `pt login` (cli/login.ts) share. `lost`: the ask before the last got no answer, so an approval given out
 * once may have gone with it.
 */
export async function askForCode<T extends { status: string }>(options: CodeOptions): Promise<{ answer: T | { status: "expired" }; lost: boolean }> {
	const doFetch = options.fetch ?? fetch;
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const say = options.say ?? ((line: string) => console.log(line));
	const now = options.now ?? Date.now;
	const ask = async <A>(path: string, body: unknown): Promise<{ status: number; body: A }> => {
		let response: Response;
		let text: string;
		try {
			response = await doFetch(`${options.url}${path}${options.query ?? ""}`, {
				method: "POST",
				headers: { ...options.headers, "content-type": "application/json" },
				body: JSON.stringify(body),
				redirect: "manual",
				signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
			});
			text = await response.text();
		} catch (error) {
			throw new Error(`could not reach ${options.url} (${reasonOf(error)})`, { cause: error });
		}
		try {
			return { status: response.status, body: JSON.parse(text) as A };
		} catch {
			throw new Error(options.stranger(response));
		}
	};
	const claimed = await ask<ClaimAnswer>(options.path, options.facts);
	if (claimed.status !== 200) throw new Error(`could not get a code: ${claimed.body.error ?? claimed.status}`);
	const { code, secret, approveAt } = claimed.body;
	// Timed by this machine's clock from how long the code lives: a clock minutes off the Worker's (a new VM, a Pi before
	// NTP) must neither give up at once nor wait for ever.
	const expiresAt = typeof claimed.body.expiresIn === "number" && claimed.body.expiresIn > 0 ? now() + claimed.body.expiresIn * 1000 : claimed.body.expiresAt;
	for (const line of options.show({ code, approveAt, until: new Date(expiresAt).toLocaleTimeString() })) say(line);
	let interval = Math.max(1, claimed.body.interval) * 1000;
	let unreachable = false;
	while (now() < expiresAt + interval) {
		await sleep(interval);
		let answer: { status: number; body: T };
		try {
			answer = await ask<T>(`${options.path}/poll`, { code, secret });
			if (answer.status >= 500) throw new Error(`${options.url} answered ${answer.status}`);
		} catch (error) {
			if (!unreachable) say(`${error instanceof Error ? error.message : String(error)}; still trying`);
			unreachable = true;
			continue;
		}
		const lost = unreachable;
		unreachable = false;
		if (answer.body.status === "pending") continue;
		if (answer.body.status === "slow-down") {
			interval += 5_000;
			continue;
		}
		return { answer: answer.body, lost };
	}
	return { answer: { status: "expired" }, lost: unreachable };
}

export type PairOptions = {
	readonly url: string;
	readonly agent: string;
	readonly stateDir: string;
	/** What the machine says of itself, shown to the user beside the code: its hostname and platform. */
	readonly host: string;
	readonly os: string;
	/** The Access service token's headers, when setup-access saved one (a Worker with no /runner bypass needs it). */
	readonly headers?: Record<string, string>;
	readonly fetch?: typeof fetch;
	readonly sleep?: (ms: number) => Promise<void>;
	readonly say?: (line: string) => void;
	readonly now?: () => number;
	/** Pair over what is there, which stays as it is until the new credential is here. */
	readonly replace?: boolean;
};

/** A new pairing on its way into its two files. */
const PAIRING = "pairing.json";

/** Whether one is still to be put in place. */
export const pairingWaits = (stateDir: string) => existsSync(join(stateDir, PAIRING));

/** Puts a new pairing in place, also one that stopped halfway: old and new together would be neither machine. */
export function finishPairing(stateDir: string): void {
	const staged = join(stateDir, PAIRING);
	if (!existsSync(staged)) return;
	const { paired, token } = JSON.parse(readFileSync(staged, "utf8")) as { paired: Paired; token: string };
	try {
		// The credential last: alone, it would read as the Mac's.
		writePrivate(join(stateDir, RUNNER_JSON), `${JSON.stringify(paired, null, 2)}\n`);
		writePrivate(join(stateDir, RUNNER_TOKEN), `${token}\n`);
		rmSync(staged, { force: true });
	} catch (error) {
		throw new Error(`could not put the new pairing in place (${reasonOf(error)}). It is kept in ${staged}, and replaces the old one when the runner or pt onboard next starts`, { cause: error });
	}
}

/** For an approval whose answer may not have come through: PiTerm gives a credential out once. */
export const LOST_PAIRING = "If you had approved it, PiTerm lists this machine, but its credential was lost on the way. Give that machine to the next code to replace it, or remove it in Settings → Machines";

type PollAnswer = { status: "gone" | "refused" | "approved"; runnerId?: string; name?: string; preset?: string; token?: string; error?: string };

/**
 * Pair this machine: claim a code, print it, ask after it until it is approved or expires, then save runner.json and
 * the credential. Refuses a state dir that already holds either, unless told to `replace` them: a dotfile-synced
 * `~/.config/pi-term` would hand this machine's credential to every other, and replace theirs.
 */
export async function pair(options: PairOptions): Promise<Paired> {
	const say = options.say ?? ((line: string) => console.log(line));
	const now = options.now ?? Date.now;
	finishPairing(options.stateDir);
	const files = [RUNNER_TOKEN, RUNNER_JSON].map((file) => join(options.stateDir, file));
	const here = () => files.map((path) => (existsSync(path) ? readFileSync(path, "utf8") : undefined));
	const before = here();
	const path = files.find((_, at) => before[at] !== undefined);
	if (path !== undefined && !options.replace) {
		throw new Error(`${path} is there already: this machine (or a copy of this folder) is paired. To pair it again, remove ${RUNNER_TOKEN} and ${RUNNER_JSON} from ${options.stateDir}, or set PI_TERM_HOME to a folder of its own`);
	}
	const { url, headers, fetch, sleep } = options;
	const { answer: body, lost } = await askForCode<PollAnswer>({
		url,
		path: "/runner/pair",
		query: options.agent === "root" ? "" : `?agent=${encodeURIComponent(options.agent)}`,
		facts: { host: options.host, os: options.os },
		show: ({ code, approveAt, until }) => [
			"",
			`  Pairing code:  ${code}`,
			"",
			`  Approve it in PiTerm: ${approveAt} → Machines → Add machine`,
			`  or from a terminal signed in to PiTerm: pt pair ${code}`,
			`  The code lasts until ${until}. Only approve a code this machine shows you.`,
			"",
		],
		// Access's sign-in page, or a redirect to it: the bypass for /runner is missing.
		stranger: ({ status }) => `${url}/runner/pair answered ${status}, not pi-term: if Cloudflare Access asks to sign in there, add the Access bypass for /runner (scripts/setup-access.ts, step 5)`,
		headers,
		fetch,
		sleep,
		say,
		now,
	});
	if (body.status === "expired") throw new Error(`the code expired before it was approved; run the pairing again for a new one${lost ? `. ${LOST_PAIRING}` : ""}`);
	if (body.status !== "approved" || !body.runnerId || !body.token) {
		throw new Error(body.status === "refused" ? (body.error ?? "the pairing was refused") : `the code expired or was refused; run the pairing again for a new one${lost ? `. ${LOST_PAIRING}` : ""}`);
	}
	const paired: Paired = {
		id: body.runnerId,
		...(body.name && { name: body.name }),
		url,
		...(options.agent !== "root" && { agent: options.agent }),
		...(body.preset === "restricted" && { restricted: true }),
		pairedAt: now(),
	};
	if (here().some((text, at) => text !== before[at])) throw new Error(`this machine was paired by another program meanwhile, which stays. Remove "${paired.name ?? paired.id}" in ${url}/#settings → Machines`);
	try {
		mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
		writePrivate(join(options.stateDir, PAIRING), JSON.stringify({ paired, token: body.token }));
	} catch (error) {
		throw new Error(`could not save the pairing (${reasonOf(error)}). ${LOST_PAIRING}`, { cause: error });
	}
	finishPairing(options.stateDir);
	say(`paired as ${body.name ?? body.runnerId} ("${body.runnerId}", ${body.preset === "restricted" ? "Restricted" : "Personal"}); saved ${join(options.stateDir, RUNNER_TOKEN)}`);
	return paired;
}
