/**
 * CLI logins (docs/pt-cli/phase-2.md, section 3; the HTTP contract is in docs/clients.md): `pt login` asks for a code
 * on the public `/cli/login`, the signed-in user approves it in Settings → Devices, and pt, polling with the claim's
 * long secret, collects a token once. The token reaches `/cli/*` alone, the short list of routes below: enough to chat
 * and to answer one-off approvals, never to pair a machine, approve another login or change a setting.
 *
 * A login is not a machine's pairing (src/runner/pairing.ts): the claims work alike, but are kept and counted apart.
 */
import type { ClientToServer } from "./clients.ts";
import { deviceId } from "./push/devices.ts";
import { addressPrefix, claimFacts, type ClaimFacts, Claims, machineRefusal, PAIR_LIMITS, sameText, sha256, type StoredClaim } from "./runner/pairing.ts";
import { cleanRunnerName } from "./runner/tokens.ts";

const DAY_MS = 86_400_000;

/** A login ends 90 days after its last use, and a year after it was approved, used or not. */
export const CLI_IDLE_MS = 90 * DAY_MS;
export const CLI_MAX_AGE_MS = 365 * DAY_MS;
/** How often a login's last use is written while it is in use. */
const USED_EVERY_MS = 5 * 60_000;
export const MAX_CLI_LOGINS = 20;
/** Codes waiting at once. Anyone may ask for one, so past this an older one makes way: the newest is never refused. */
export const CLI_LIVE_CLAIMS = 100;
/** Wrong tokens from one network in each window, before the answer is 429. */
export const CLI_BAD_TRIES = 30;

/** The close code for a socket whose login was revoked, logged out or has expired. */
export const CLI_LOGIN_ENDED = 4012;

const CHAT = "(?:main|[1-9]\\d{0,14})";

/**
 * All there is under /cli. The Worker answers any other path 404 without waking the AgentDO, and the AgentDO refuses
 * a CLI login whatever isn't here (403). A route is added with the feature that needs it, and a test of what it allows.
 */
export const CLI_ROUTES: readonly (readonly [method: string, path: RegExp, access: "public" | "login"])[] = [
	["POST", /^\/cli\/login$/, "public"],
	["POST", /^\/cli\/login\/poll$/, "public"],
	["GET", /^\/cli\/client$/, "login"],
	["GET", /^\/cli\/whoami$/, "login"],
	["POST", /^\/cli\/logout$/, "login"],
	["GET", /^\/cli\/agents$/, "login"],
	["GET", /^\/cli\/runners$/, "login"],
	["GET", new RegExp(`^/cli/conversations/${CHAT}/machine$`), "login"],
	["POST", new RegExp(`^/cli/conversations/${CHAT}/machine$`), "login"],
	["GET", /^\/cli\/approvals$/, "login"],
	["POST", /^\/cli\/approvals\/[^/]{1,400}$/, "login"],
];

export function cliRoute(method: string, path: string): "public" | "login" | undefined {
	return CLI_ROUTES.find(([allowed, pattern]) => allowed === method && pattern.test(path))?.[2];
}

/** What a CLI login's socket may send: what pt sends today, and `retry` and `seen`. Anything else is refused. */
export const CLI_MESSAGES: ReadonlySet<unknown> = new Set<ClientToServer["type"]>(["submit", "abort", "retry", "status", "presence", "configure", "open", "end", "keep", "seen"]);

const CLIENT_QUERY = new Set(["agent", "c", "device", "kind", "label", "version", "parts"]);
const TOKEN = /^Bearer (ptc_([0-9a-f]{16})\.[0-9a-f]{64})$/;

function presented(request: Request): { token: string; tokenId: string } | undefined {
	const [, token, tokenId] = TOKEN.exec(request.headers.get("authorization") ?? "") ?? [];
	return token === undefined || tokenId === undefined ? undefined : { token, tokenId };
}

/**
 * The Worker's check of a request under /cli, before the AgentDO is woken: why it is refused, or the id of the login it
 * presents (none for the two public routes), which the AgentDO then verifies. pt is a Node program: it sends no Origin,
 * no cookie, no subprotocol, and its token in the Authorization header alone. A browser can't help but send one of the
 * first, so no page reaches these routes, whoever is signed in.
 */
export function cliRefusal(request: Request, url: URL): { status: number; error: string } | { tokenId?: string } {
	const access = cliRoute(request.method, url.pathname);
	if (access === undefined) return { status: 404, error: "not found" };
	if (request.url.length > 2048) return { status: 414, error: "that address is too long" };
	const site = request.headers.get("sec-fetch-site");
	if (request.headers.has("origin") || (site !== null && site !== "none")) return { status: 403, error: "a web page can't use this; it is for pt" };
	if (request.headers.has("cookie") || request.headers.has("sec-websocket-protocol")) return { status: 400, error: "send the token in the Authorization header only" };
	const socket = url.pathname === "/cli/client";
	for (const name of url.searchParams.keys()) if (name !== "agent" && !(socket && CLIENT_QUERY.has(name))) return { status: 400, error: "unknown query parameter" };
	if (request.method === "POST") {
		const refused = machineRefusal(request);
		if (refused !== undefined) return refused;
	}
	if (socket && request.headers.get("upgrade")?.toLowerCase() !== "websocket") return { status: 426, error: "expected a WebSocket upgrade" };
	if (access === "public") return {};
	const login = presented(request);
	return login === undefined ? { status: 401, error: "unauthorized" } : { tokenId: login.tokenId };
}

/** What pt may say of itself when it asks to log in, cleaned; undefined without a device id, which every pt has. */
export function loginFacts(body: Record<string, unknown>): ClaimFacts | undefined {
	const device = deviceId(body.deviceId);
	if (device === undefined) return undefined;
	const label = typeof body.label === "string" ? cleanRunnerName(body.label) : "";
	return { ...claimFacts(body), deviceId: device, ...(label && { label }) };
}

/** What a login is made from: what the user saw and approved. */
export type CliApproval = Omit<ClaimFacts, "label" | "deviceId"> & { readonly label: string; readonly deviceId: string };

/** The logins waiting to be approved and collected. */
export class CliClaims extends Claims<CliApproval> {
	constructor(kv: SyncKvStorage, now?: () => number) {
		super(kv, { claim: "cli-claim:", misses: "cli-misses", secret: "ptlc_" }, now);
	}

	/**
	 * Full, the oldest claim of whoever holds the most goes: by network, from the widest in, then by address. Refusing the
	 * new one instead (as Pairings does) would let a stranger who keeps asking keep the user out, and one on the user's
	 * own network do it alone. IPv6 is counted by /32, /48 and /64 (IPv4 by /24): one host asks from any address of its
	 * /64, and one operator holds many /48s. A code the user has looked up stays, so it can't be pushed out between Next
	 * and Approve. A flood from the user's own address or /64 can't be told from the user, so it does push out a code not
	 * yet looked up (docs/auth.md).
	 */
	protected makeRoom(live: readonly [string, StoredClaim<CliApproval>][]): undefined {
		if (live.length < CLI_LIVE_CLAIMS) return;
		const count = (key: (claim: ClaimFacts) => string) => {
			const counts = new Map<string, number>();
			for (const [, claim] of live) counts.set(key(claim), (counts.get(key(claim)) ?? 0) + 1);
			return (claim: ClaimFacts) => counts.get(key(claim)) ?? 0;
		};
		const crowds = [...[2, 3, 4].map((groups) => count((claim) => addressPrefix(claim.address ?? "", groups))), count((claim) => claim.address ?? "")];
		const crowded = (a: ClaimFacts, b: ClaimFacts) => crowds.reduce((order, crowd) => order || crowd(b) - crowd(a), 0);
		const [first] = live.filter(([, claim]) => claim.seen === undefined).sort(([, a], [, b]) => crowded(a, b) || a.createdAt - b.createdAt);
		if (first !== undefined) this.drop(first[0]);
	}

	/** Approved and not yet collected: each will be a login, so it counts against MAX_CLI_LOGINS. */
	approved(): number {
		return this.claims().filter(([, claim]) => claim.approval !== undefined).length;
	}

	/** The user removed this device: a login approved for it and not yet collected goes too. */
	forgetDevice(id: string): void {
		this.forgetWhere((approval) => approval.deviceId === id);
	}
}

type StoredLogin = CliApproval & { readonly hash: string; readonly createdAt: number; readonly lastUsedAt: number };
export type CliLogin = CliApproval & { readonly tokenId: string; readonly createdAt: number; readonly lastUsedAt: number; readonly expiresAt: number };
export type NewCliToken = { readonly tokenId: string; readonly token: string; readonly hash: string };

const TOKEN_PREFIX = "cli-token:";
const hex = (length: number) => [...crypto.getRandomValues(new Uint8Array(length))].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** A token not yet anyone's. Made (and hashed) before the claim is taken, so that taking it and `CliTokens.add` are one step. */
export async function newCliToken(): Promise<NewCliToken> {
	const tokenId = hex(8);
	const token = `ptc_${tokenId}.${hex(32)}`;
	return { tokenId, token, hash: await sha256(token) };
}

const expiry = (login: StoredLogin) => Math.min(login.createdAt + CLI_MAX_AGE_MS, login.lastUsedAt + CLI_IDLE_MS);

/** The CLI logins, by token id, in the AgentDO's synchronous KV: only their tokens' hashes. */
export class CliTokens {
	constructor(
		private readonly kv: SyncKvStorage,
		private readonly now: () => number = Date.now,
	) {}

	add({ tokenId, hash }: NewCliToken, { label, deviceId, host, os, address, country }: CliApproval): CliLogin {
		const now = this.now();
		const stored: StoredLogin = { hash, label, deviceId, ...(host !== undefined && { host }), ...(os !== undefined && { os }), ...(address !== undefined && { address }), ...(country !== undefined && { country }), createdAt: now, lastUsedAt: now };
		this.kv.put(TOKEN_PREFIX + tokenId, stored);
		return this.shown(tokenId, stored);
	}

	/** The login a request presents, marked used; undefined for a wrong, revoked or expired token. */
	async verify(request: Request): Promise<CliLogin | undefined> {
		const given = presented(request);
		if (given === undefined) return undefined;
		const hash = await sha256(given.token);
		// Nothing below waits: a login revoked while the token was hashed is already gone.
		const stored = this.kv.get<StoredLogin>(TOKEN_PREFIX + given.tokenId);
		return stored !== undefined && sameText(hash, stored.hash) ? this.use(given.tokenId) : undefined;
	}

	/** The login while it lasts, its last use noted (written at most every five minutes); undefined once revoked or expired. */
	use(tokenId: string): CliLogin | undefined {
		const stored = this.live(tokenId);
		if (stored === undefined) return undefined;
		const now = this.now();
		if (now - stored.lastUsedAt < USED_EVERY_MS) return this.shown(tokenId, stored);
		const used = { ...stored, lastUsedAt: now };
		this.kv.put(TOKEN_PREFIX + tokenId, used);
		return this.shown(tokenId, used);
	}

	has(tokenId: string): boolean {
		return this.live(tokenId) !== undefined;
	}

	revoke(tokenId: string): boolean {
		return this.kv.delete(TOKEN_PREFIX + tokenId);
	}

	/** The logins, the last used first. */
	list(): CliLogin[] {
		return this.all()
			.filter(([, login]) => expiry(login) > this.now())
			.map(([tokenId, login]) => this.shown(tokenId, login))
			.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
	}

	/** Remove the expired ones; their ids, for their sockets to be closed. */
	sweep(): string[] {
		const ended = this.all().flatMap(([tokenId, login]) => (expiry(login) > this.now() ? [] : [tokenId]));
		for (const tokenId of ended) this.revoke(tokenId);
		return ended;
	}

	nextExpiry(): number | undefined {
		const times = this.all().map(([, login]) => expiry(login));
		return times.length === 0 ? undefined : Math.min(...times);
	}

	private live(tokenId: string): StoredLogin | undefined {
		const stored = this.kv.get<StoredLogin>(TOKEN_PREFIX + tokenId);
		return stored !== undefined && expiry(stored) > this.now() ? stored : undefined;
	}

	private all(): [string, StoredLogin][] {
		return [...this.kv.list<StoredLogin>({ prefix: TOKEN_PREFIX })].map(([key, login]) => [key.slice(TOKEN_PREFIX.length), login]);
	}

	private shown(tokenId: string, stored: StoredLogin): CliLogin {
		const { hash: _hash, ...login } = stored;
		return { tokenId, ...login, expiresAt: expiry(stored) };
	}
}

/**
 * Wrong tokens by network. Only a wrong one is counted or refused for it: a login that is good is never turned away for
 * what a stranger behind the same address tried. In memory: a token is 256 bits, so a restart gives a guesser nothing,
 * and a stranger's tries cost no storage writes.
 */
export class BadTries {
	private readonly tries = new Map<string, { count: number; until: number }>();

	constructor(private readonly now: () => number = Date.now) {}

	/** Count one; true once there were too many. */
	add(address: string | undefined): boolean {
		const network = addressPrefix(address ?? "");
		const now = this.now();
		let tried = this.tries.get(network);
		if (tried === undefined || tried.until <= now) {
			// Kept small whoever asks: the network that started counting first is forgotten.
			this.tries.delete(network);
			if (this.tries.size >= 1000) this.tries.delete(this.tries.keys().next().value!);
			tried = { count: 0, until: now + PAIR_LIMITS.windowMs };
			this.tries.set(network, tried);
		}
		tried.count++;
		return tried.count > CLI_BAD_TRIES;
	}
}
