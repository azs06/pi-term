/**
 * Which machine this runner is, and pairing it through the web (docs/multi-device.md, PR5).
 *
 * A machine paired through the web keeps `runner.json` (its id and name, and the Worker it was paired with when that
 * isn't the default) beside its `runner-token` in the state dir. A Mac paired before, with a `runner-token` and no
 * `runner.json`, is "mac" as it always was. A machine with neither is unpaired and says how to pair: there is no
 * "mac" default for it, since a second machine connecting as "mac" would evict the Mac's runner.
 *
 * `node runner/main.ts --pair` asks the Worker for a code (`POST /runner/pair`, under the `/runner` Access bypass),
 * prints it with where to approve it, and asks after it until the user approves it (Settings → Add machine, or
 * `pt pair`), then saves the credential it is given once. Kept apart from main.ts, which connects as it loads, so tests
 * can import it.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_URL = "https://pi.soikat.dev";
export const RUNNER_JSON = "runner.json";
export const RUNNER_TOKEN = "runner-token";

/** What runner.json holds. */
export type Paired = { readonly id: string; readonly name?: string; readonly url?: string; readonly agent?: string; readonly pairedAt?: number };

/** Who this runner connects as, and where; or why it can't start. */
export type Identity =
	| { readonly runnerId: string; readonly name?: string; readonly url: string; readonly agent: string; readonly token: string; readonly warning?: string }
	| { readonly unpaired: string };

type Env = Readonly<Record<string, string | undefined>>;

const PAIR_HINT = "pair it with `./runner/install.sh --pair` (or `node runner/main.ts --pair`), or mint a credential with `pt runner-token <id>`";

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
	if (error !== undefined) return { unpaired: `${error}; fix or remove it, then ${PAIR_HINT}` };
	const tokenPath = join(stateDir, RUNNER_TOKEN);
	const token = (env.PI_TERM_RUNNER_TOKEN ?? (existsSync(tokenPath) ? readFileSync(tokenPath, "utf8") : "")).trim();
	if (token === "") {
		return { unpaired: paired ? `this machine was paired as "${paired.id}" but ${tokenPath} is missing; ${PAIR_HINT}` : `this machine isn't paired (no ${tokenPath}); ${PAIR_HINT}` };
	}
	const runnerId = env.PI_TERM_RUNNER ?? paired?.id ?? (macDefault ? "mac" : undefined);
	if (runnerId === undefined) {
		return { unpaired: `${tokenPath} has no runner.json beside it and PI_TERM_RUNNER is not set, and off macOS there is no "mac" default; set PI_TERM_RUNNER to the id its credential was minted for, or ${PAIR_HINT}` };
	}
	const url = (env.PI_TERM_URL ?? paired?.url ?? DEFAULT_URL).replace(/\/$/, "");
	const agent = env.PI_TERM_AGENT ?? paired?.agent ?? "root";
	const warning =
		paired !== undefined && env.PI_TERM_RUNNER !== undefined && env.PI_TERM_RUNNER !== paired.id && env.PI_TERM_RUNNER_TOKEN === undefined
			? `PI_TERM_RUNNER is "${env.PI_TERM_RUNNER}" but ${join(stateDir, RUNNER_JSON)} says this machine is "${paired.id}"; its credential is for "${paired.id}"`
			: undefined;
	return { runnerId, ...(paired?.name !== undefined && { name: paired.name }), url, agent, token, ...(warning && { warning }) };
}

/** Write a file in one step (a rename), readable by this user only, so a crash never leaves half of one. */
function writePrivate(path: string, text: string): void {
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, text, { mode: 0o600 });
	renameSync(temporary, path);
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
};

/** `expiresIn` is in seconds; a Worker from before it sent only `expiresAt`, on its own clock. */
type ClaimAnswer = { code: string; secret: string; expiresAt: number; expiresIn?: number; interval: number; approveAt: string };
type PollAnswer = { status: "pending" | "slow-down" | "gone" | "refused" | "approved"; runnerId?: string; name?: string; preset?: string; token?: string; error?: string };

/**
 * Pair this machine: claim a code, print it, ask after it until it is approved or expires, then save runner.json and
 * the credential (in that order, so a crash between the two leaves a machine that says it needs pairing again, never a
 * credential that would read as the Mac's). Refuses a state dir that already holds either: a dotfile-synced
 * `~/.config/pi-term` would hand this machine's credential to every other, and replace theirs.
 */
export async function pair(options: PairOptions): Promise<Paired> {
	const doFetch = options.fetch ?? fetch;
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const say = options.say ?? ((line: string) => console.log(line));
	const now = options.now ?? Date.now;
	for (const file of [RUNNER_TOKEN, RUNNER_JSON]) {
		const path = join(options.stateDir, file);
		if (existsSync(path)) {
			throw new Error(`${path} is there already: this machine (or a copy of this folder) is paired. To pair it again, remove ${RUNNER_TOKEN} and ${RUNNER_JSON} from ${options.stateDir}, or set PI_TERM_HOME to a folder of its own`);
		}
	}
	const query = options.agent === "root" ? "" : `?agent=${encodeURIComponent(options.agent)}`;
	const ask = async <T>(path: string, body: unknown): Promise<{ status: number; body: T }> => {
		const response = await doFetch(`${options.url}${path}${query}`, { method: "POST", headers: { ...options.headers, "content-type": "application/json" }, body: JSON.stringify(body), redirect: "manual" });
		const text = await response.text();
		try {
			return { status: response.status, body: JSON.parse(text) as T };
		} catch {
			// Access's sign-in page, or a redirect to it: the bypass for /runner is missing.
			throw new Error(`${options.url}${path} answered ${response.status}, not pi-term: if Cloudflare Access asks to sign in there, add the Access bypass for /runner (scripts/setup-access.ts, step 5)`);
		}
	};
	const claimed = await ask<ClaimAnswer & { error?: string }>("/runner/pair", { host: options.host, os: options.os });
	if (claimed.status !== 200) throw new Error(`could not get a pairing code: ${claimed.body.error ?? claimed.status}`);
	const { code, secret, approveAt } = claimed.body;
	// Timed by this machine's clock from how long the code lives: a clock minutes off the Worker's (a new VM, a Pi before
	// NTP) must neither give up at once nor wait for ever.
	const expiresAt = typeof claimed.body.expiresIn === "number" && claimed.body.expiresIn > 0 ? now() + claimed.body.expiresIn * 1000 : claimed.body.expiresAt;
	say("");
	say(`  Pairing code:  ${code}`);
	say("");
	say(`  Approve it in PiTerm: ${approveAt} → Machines → Add machine`);
	say(`  or from a terminal signed in to PiTerm: pt pair ${code}`);
	say(`  The code lasts until ${new Date(expiresAt).toLocaleTimeString()}. Only approve a code this machine shows you.`);
	say("");
	let interval = Math.max(1, claimed.body.interval) * 1000;
	let unreachable = false;
	while (now() < expiresAt + interval) {
		await sleep(interval);
		let answer: { status: number; body: PollAnswer };
		try {
			answer = await ask<PollAnswer>("/runner/pair/poll", { code, secret });
		} catch (error) {
			if (!unreachable) say(`could not reach ${options.url} (${error instanceof Error ? error.message : String(error)}); still trying`);
			unreachable = true;
			continue;
		}
		unreachable = false;
		const { body } = answer;
		if (body.status === "pending") continue;
		if (body.status === "slow-down") {
			interval += 5_000;
			continue;
		}
		if (body.status !== "approved" || !body.runnerId || !body.token) {
			throw new Error(body.status === "refused" ? (body.error ?? "the pairing was refused") : "the code expired or was refused; run the pairing again for a new one");
		}
		const paired: Paired = {
			id: body.runnerId,
			...(body.name && { name: body.name }),
			...(options.url !== DEFAULT_URL && { url: options.url }),
			...(options.agent !== "root" && { agent: options.agent }),
			pairedAt: now(),
		};
		mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
		writePrivate(join(options.stateDir, RUNNER_JSON), `${JSON.stringify(paired, null, 2)}\n`);
		writePrivate(join(options.stateDir, RUNNER_TOKEN), `${body.token}\n`);
		say(`paired as ${body.name ?? body.runnerId} ("${body.runnerId}", ${body.preset === "restricted" ? "Restricted" : "Personal"}); saved ${join(options.stateDir, RUNNER_TOKEN)}`);
		return paired;
	}
	throw new Error("the code expired before it was approved; run the pairing again for a new one");
}
