/**
 * Where `pt` connects and how it signs in, in one place (docs/pt-cli/phase-2.md, section 3). First match wins:
 *
 *   1. CF_ACCESS_CLIENT_ID + CF_ACCESS_CLIENT_SECRET, an Access service token
 *   2. the CLI login `pt login` saved (cli-token), which reaches only /cli
 *   3. the service token scripts/setup-access.ts saved (access-service-token.json)
 *   4. a `cloudflared access login` session for the address
 *   5. the bearer token in ~/.config/pi-term/token (before Access is set up)
 *
 * The address is PI_TERM_URL's, else the login's. A login's token goes only to the address that issued it, which stands
 * beside it in cli-token: another PI_TERM_URL, or an edited cli.json, never takes it elsewhere. 1, 3 and 5 don't say what
 * address they are for, so they go only where PI_TERM_URL points.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readPaired, reasonOf, writePrivate } from "../runner/pair.ts";

type Env = Readonly<Record<string, string | undefined>>;
type Headers = Record<string, string>;

/** The address, the login and its label: what isn't secret. After a logout, the address alone. */
export const CLI_JSON = "cli.json";
/** The login's token, and on the next line the address that issued it. One file, so that a crash can't pair one with another's. */
export const CLI_TOKEN = "cli-token";

/** The close codes for a login that ended, or whose device was removed in Settings (docs/clients.md; a test checks the first against src/cli-auth.ts, which pt can't import). */
export const LOGIN_CLOSED: ReadonlySet<number> = new Set([4012, 4010]);

export type Login = { readonly url: string; readonly token: string; readonly label?: string };
/** What POST /cli/login/poll gives out once. */
export type NewLogin = { readonly tokenId: string; readonly token: string; readonly label: string; readonly createdAt: number; readonly expiresAt: number };

export const TOKEN = /^ptc_[0-9a-f]{16}\.[0-9a-f]{64}$/;

export const stateDirOf = (env: Env): string => env.PI_TERM_HOME ?? join(homedir(), ".config/pi-term");

/** The origin of an address a login may use: https, or this machine's own. */
export function workerAddress(text: string): string {
	const url = URL.parse(text.trim());
	const local = url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (url === null || !(url.protocol === "https:" || local) || url.username !== "" || url.password !== "") throw new Error("the address must be like https://pi.example.com");
	return url.origin;
}

function addressIn(value: unknown): string | undefined {
	try {
		return typeof value === "string" ? workerAddress(value) : undefined;
	} catch {
		return undefined;
	}
}

function readInfo(stateDir: string): { url?: string; tokenId?: unknown; label?: unknown } {
	try {
		const saved = JSON.parse(readFileSync(join(stateDir, CLI_JSON), "utf8")) as Record<string, unknown> | null;
		return { url: addressIn(saved?.url), tokenId: saved?.tokenId, label: saved?.label };
	} catch {
		return {};
	}
}

export function readLogin(stateDir: string): Login | undefined {
	let lines: string[];
	try {
		lines = readFileSync(join(stateDir, CLI_TOKEN), "utf8").split("\n");
	} catch {
		return undefined;
	}
	const [token = "", address] = lines;
	const url = addressIn(address);
	if (url === undefined || !TOKEN.test(token)) return undefined;
	const { tokenId, label } = readInfo(stateDir);
	return { url, token, ...(tokenId === token.slice(4, 20) && typeof label === "string" && { label }) };
}

/** Both files, this user's only. The token last: until it is in place, the login there before still works. */
export function saveLogin(stateDir: string, url: string, { tokenId, token, label, createdAt, expiresAt }: NewLogin): void {
	writePrivate(join(stateDir, CLI_JSON), `${JSON.stringify({ url, tokenId, label, createdAt, expiresAt }, null, 2)}\n`);
	writePrivate(join(stateDir, CLI_TOKEN), `${token}\n${url}\n`);
}

/** Removes the token, and keeps the address for the next `pt login`. */
export function forgetLogin(stateDir: string): void {
	const url = savedAddress(stateDir);
	rmSync(join(stateDir, CLI_TOKEN), { force: true });
	try {
		if (url !== undefined) writePrivate(join(stateDir, CLI_JSON), `${JSON.stringify({ url }, null, 2)}\n`);
	} catch {
		// A full disk. What stays there isn't secret.
	}
}

/** The address of the login here, or of the last one. */
export function savedAddress(stateDir: string): string | undefined {
	return readLogin(stateDir)?.url ?? readInfo(stateDir).url;
}

/** Where `pt login` goes when it is given no address; undefined when nothing says. */
export function loginAddress(env: Env, stateDir: string): string | undefined {
	return savedAddress(stateDir) ?? readPaired(stateDir).paired?.url ?? (env.PI_TERM_URL?.trim() || undefined);
}

/** This install's device id (Settings → Devices in the app lists it), made once and kept beside the other credentials. */
export function deviceId(stateDir: string): string {
	const path = join(stateDir, "device-id");
	try {
		const saved = readFileSync(path, "utf8").trim();
		if (/^[A-Za-z0-9_-]{8,64}$/.test(saved)) return saved;
	} catch {
		// None yet.
	}
	const id = crypto.randomUUID().replaceAll("-", "");
	try {
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		writeFileSync(path, `${id}\n`, { mode: 0o600 });
		chmodSync(path, 0o600);
	} catch {
		// A read-only config (a container with only the token mounted): this run goes by a one-off id.
	}
	return id;
}

export type Auth = {
	readonly url: string;
	/** Set when requests go to /cli with this login. */
	readonly login?: Login;
	/** The headers of the best sign-in for the root paths, a login aside; empty when there is none. */
	readonly headers: () => Headers;
};

/** Undefined when nothing says where to connect. */
export function authFor(env: Env, stateDir: string): Auth | undefined {
	const named = env.PI_TERM_URL?.trim().replace(/\/$/, "") || undefined;
	const url = named ?? savedAddress(stateDir);
	if (url === undefined) return undefined;
	const { CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = env;
	const given = named !== undefined && id && secret ? { "cf-access-client-id": id, "cf-access-client-secret": secret } : undefined;
	const login = readLogin(stateDir);
	return {
		url,
		...(given === undefined && login !== undefined && login.url === URL.parse(url)?.origin && { login }),
		headers: () => given ?? rootHeaders(url, stateDir, named !== undefined),
	};
}

function rootHeaders(url: string, stateDir: string, named: boolean): Headers {
	if (named) {
		try {
			// Written by scripts/setup-access.ts.
			const saved = JSON.parse(readFileSync(join(stateDir, "access-service-token.json"), "utf8"));
			if (saved.clientId && saved.clientSecret) return { "cf-access-client-id": saved.clientId, "cf-access-client-secret": saved.clientSecret };
		} catch {
			// No saved service token.
		}
	}
	try {
		const token = execFileSync("cloudflared", ["access", "token", `-app=${url}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		if (token.startsWith("ey")) return { "cf-access-token": token };
	} catch {
		// No cloudflared session for this URL; fall back to the bearer token.
	}
	try {
		return named ? { authorization: `Bearer ${readFileSync(join(stateDir, "token"), "utf8").trim()}` } : {};
	} catch {
		return {};
	}
}

/** What answered under /cli wasn't PiTerm's own JSON: what that means, and what to do. */
export function notCli(url: string, response: Response): string {
	const { status } = response;
	const page = (response.headers.get("content-type") ?? "").includes("html");
	if ((status >= 300 && status < 400) || (page && status < 500 && status !== 404 && status !== 405)) {
		return `Cloudflare Access answered at ${url}/cli, not PiTerm. Run scripts/setup-access.ts again: it opens /cli for pt`;
	}
	if (status === 401 || status === 404 || status === 405) return `the PiTerm at ${url} is too old for pt login: update it first`;
	return `${url}/cli answered ${status}, not PiTerm`;
}

/** The server no longer takes this login: revoked, logged out or expired. */
export class LoginEnded extends Error {}

export const endedText = (url: string) => `your login to ${url} has ended. Run: pt login`;

/** Ask one of the /cli routes, `path` without that prefix. An error is in words for the user, and never holds the token. */
export async function askCli<T>(login: Login, path: string, init: { readonly method?: string; readonly body?: string; readonly signal?: AbortSignal } = {}): Promise<T> {
	let response: Response;
	let text: string;
	try {
		response = await fetch(`${login.url}/cli${path}`, { ...init, headers: { authorization: `Bearer ${login.token}`, ...(init.body !== undefined && { "content-type": "application/json" }) }, redirect: "manual" });
		text = await response.text();
	} catch (error) {
		throw new Error(`could not reach ${login.url} (${reasonOf(error)})`, { cause: error });
	}
	let answer: T & { error?: string };
	try {
		answer = JSON.parse(text);
	} catch {
		throw new Error(notCli(login.url, response));
	}
	if (response.status === 401) throw new LoginEnded(endedText(login.url));
	if (response.status === 429) throw new LoginEnded(`${login.url} doesn't know this login, and too many wrong ones were tried from this network. Run: pt login`);
	if (!response.ok) throw new Error(answer.error ?? `${path}: ${response.status}`);
	return answer;
}
