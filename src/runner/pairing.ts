/**
 * Web pairing (docs/multi-device.md, PR5): a device flow for a new machine. The machine asks for a claim on the public
 * `/runner/pair` (under the `/runner` Access bypass, since it holds no credential yet) and prints its short code; the
 * user, signed in, approves the code in Settings → Add machine or with `pt pair`, choosing its name and preset; the
 * machine, polling with the claim's long secret, then collects its runner credential once.
 *
 * The code is never a credential. It names a claim for the signed-in user only; the public side needs the 256-bit
 * secret, which never leaves the machine. Only the secret's hash is kept, the credential is minted at collection (so
 * it is never stored, nor shown in a browser), and a claim is gone once collected, refused or ten minutes old.
 */
import { type CapsPreset, cleanRunnerName } from "./tokens.ts";
import { RUNNER_OSES, type RunnerOs } from "./protocol.ts";

/** How long a code lives, from the machine's claim to its collection: approved or not, it is gone after this. */
export const PAIR_TTL_MS = 10 * 60_000;
export const PAIR_POLL_MS = 5_000;
/**
 * Claims waiting at once, and from one network (addressPrefix): what a flood of claims can store, and what a typo could
 * land on. Four networks can still hold every slot. Codes checked or approved that name no claim: ten in each window,
 * then none until the window ends.
 */
export const PAIR_LIMITS = { live: 20, perNetwork: 5, misses: 10, windowMs: 10 * 60_000 } as const;
/** A pairing request's body is a JSON object of a few short fields: more than this is refused unread. */
export const PAIR_BODY_LIMIT = 4096;

/**
 * Crockford's base32: no I, L, O or U, so a code reads aloud and types without confusion. Eight of them are 40 bits:
 * with at most 20 claims waiting and 10 wrong tries per 10 minutes, a guesser (who must be signed in to try at all)
 * finds a live code with odds of about 1 in 40 million a day, or 1 in 100,000 over a year of trying without pause.
 */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 8;
/**
 * What the user chose for a code: the machine's id and name, its preset, and whether it may replace a paired machine.
 * `stamp` is the stamp of the credential it replaces: the machine collects only while that one is still the current
 * one (none, when it replaces nothing), so a revoke or a mint since the approval is never undone by the collection.
 */
export type PairApproval = { readonly runnerId: string; readonly name: string; readonly preset: CapsPreset; readonly replace: boolean; readonly stamp?: number };

/** What a claimant said of itself, for the user to recognise it: never trusted for anything else. */
export type ClaimFacts = {
	readonly host?: string;
	readonly os?: RunnerOs;
	/** A CLI login's (src/cli-auth.ts): its name for itself, and the device it asks as. */
	readonly label?: string;
	readonly deviceId?: string;
	/** Where the claim came from (Cloudflare's CF-Connecting-IP and CF-IPCountry), for the user to compare with their own. */
	readonly address?: string;
	readonly country?: string;
};

export type StoredClaim<Approval> = ClaimFacts & {
	readonly secretHash: string;
	readonly createdAt: number;
	readonly expiresAt: number;
	readonly approval?: Approval;
	/** The signed-in user has looked this code up (CliLogins keeps such a claim when it makes room). */
	readonly seen?: true;
};

export type ClaimView = ClaimFacts & {
	readonly code: string;
	readonly createdAt: number;
	readonly expiresAt: number;
	readonly approved: boolean;
};

/** The machine's answer while it waits. Every claim that isn't live (unknown, expired, refused, collected, a wrong secret) is "gone", alike. */
export type PollAnswer<Approval> = { readonly status: "pending" } | { readonly status: "slow-down" } | { readonly status: "gone" } | { readonly status: "approved"; readonly approval: Approval };

export async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** In constant time. */
export function sameText(a: string, b: string): boolean {
	const given = new TextEncoder().encode(a);
	const expected = new TextEncoder().encode(b);
	return given.byteLength === expected.byteLength && crypto.subtle.timingSafeEqual(given, expected);
}

/** A new code: each byte's low five bits pick a symbol, which is uniform since 32 divides 256. */
function newCode(): string {
	return [...crypto.getRandomValues(new Uint8Array(CODE_LENGTH))].map((byte) => ALPHABET[byte & 31]).join("");
}

/** A code as typed, in its stored form (`ABCD2345`), or undefined if it can't be one: case, spaces and dashes don't matter, and O, I and L read as 0, 1 and 1. */
export function normalCode(typed: unknown): string | undefined {
	if (typeof typed !== "string") return undefined;
	const code = typed.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
	return code.length === CODE_LENGTH && [...code].every((char) => ALPHABET.includes(char)) ? code : undefined;
}

export function formatCode(code: string): string {
	return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** The runner id a machine's name gives it: "Studio Mac mini" is `studio-mac-mini`. Empty when the name has no letters or digits. */
export function runnerIdFor(name: string): string {
	return name
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 63)
		.replace(/-+$/, "");
}

/** What a machine may say of itself in a claim: a short hostname and one of the known platforms. Anything else is dropped. */
export function claimFacts(body: unknown): { host?: string; os?: RunnerOs } {
	const { host, os } = (body !== null && typeof body === "object" ? body : {}) as { host?: unknown; os?: unknown };
	const clean = typeof host === "string" ? cleanRunnerName(host) : "";
	return { ...(clean && { host: clean }), ...(typeof os === "string" && (RUNNER_OSES as readonly string[]).includes(os) && { os: os as RunnerOs }) };
}

/**
 * Why a request to approve, check or refuse a code is refused as cross-site, or undefined when it isn't. The Access
 * cookie is SameSite=Lax, which a same-site page (the apps host is on the same site) still sends with a form's POST:
 * only JSON is taken (a form can't send it, and a cross-origin fetch of it must pass a CORS preflight the Worker never
 * answers), and a browser's Origin must name this origin and its Sec-Fetch-Site be same-origin, or none (which a
 * browser sends only for a navigation the user starts, such as a typed URL or a bookmark, and that can't send JSON). `pt`
 * sends neither header.
 */
export function crossSiteRefusal(request: Request): string | undefined {
	if (!/^application\/json(\s*;|$)/i.test(request.headers.get("content-type") ?? "")) return "send JSON";
	const site = request.headers.get("sec-fetch-site");
	if (site !== null && site !== "same-origin" && site !== "none") return `a ${site} request can't do this`;
	const origin = request.headers.get("origin");
	if (origin !== null && origin !== new URL(request.url).origin) return "a request from another origin can't do this";
	return undefined;
}

/**
 * Why a request to the machine's side of pairing (`/runner/pair`, `/runner/pair/poll`) is refused, or undefined when it
 * isn't. These are public, so a page the user visits could fire them from the user's browser (a "no-cors" POST needs no
 * preflight) and use up the claims allowed from the user's address. The runner is a Node process that sends JSON and
 * neither a browser's Origin nor its Sec-Fetch-Site; a browser can't send JSON cross-origin without a CORS preflight,
 * which the Worker never answers. Checked by the Worker before the request reaches the AgentDO, and by the AgentDO.
 */
export function machineRefusal(request: Request): { status: number; error: string } | undefined {
	if (request.method !== "POST") return { status: 405, error: "method not allowed" };
	if (!/^application\/json(\s*;|$)/i.test(request.headers.get("content-type") ?? "")) return { status: 415, error: "send JSON" };
	const site = request.headers.get("sec-fetch-site");
	if (request.headers.has("origin") || (site !== null && site !== "none")) return { status: 403, error: "a web page can't pair a machine; run the pairing on the machine" };
	const declared = request.headers.get("content-length");
	if (declared !== null && !(/^\d+$/.test(declared) && Number(declared) <= PAIR_BODY_LIMIT)) return { status: 413, error: "send a small JSON body" };
	return undefined;
}

/**
 * A request's body as text, read only up to `limit` bytes: undefined once it is longer (or says it is), and the rest is
 * never read. A body with no Content-Length (chunked, or HTTP/2) can be as long as Cloudflare lets it be, which
 * `request.text()` would hold in memory whole.
 */
export async function readCapped(request: Request, limit = PAIR_BODY_LIMIT): Promise<string | undefined> {
	const declared = request.headers.get("content-length");
	if (declared !== null && !(/^\d+$/.test(declared) && Number(declared) <= limit)) return undefined;
	if (request.body === null) return "";
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > limit) {
			void reader.cancel().catch(() => {});
			return undefined;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

/**
 * The network an address counts against for the claims allowed from one network: an IPv4 address's /24, and an IPv6
 * address's /48. One host can use any address of its /64, and a home or a small server is often given a /56 or a /48;
 * an IPv4 /24 is the smallest block one operator is commonly given. So filling every slot takes four such networks,
 * not four addresses. An IPv4-mapped IPv6 address counts as its IPv4 address; anything unreadable counts as itself.
 * `groups`: how much of an IPv6 address counts, in 16-bit groups, where a caller needs a wider or a narrower network.
 */
export function addressPrefix(address: string, groups = 3): string {
	const ipv4 = /^(?:::ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/i.exec(address)?.[1];
	if (ipv4 !== undefined) return `${ipv4}.0/24`;
	if (!address.includes(":") || address.includes(".")) return address;
	const halves = address.toLowerCase().split("::");
	if (halves.length > 2) return address;
	const split = (part: string | undefined) => (part === undefined || part === "" ? [] : part.split(":"));
	const head = split(halves[0]);
	const tail = split(halves[1]);
	const missing = 8 - head.length - tail.length;
	if (halves.length === 1 ? missing !== 0 : missing < 1) return address;
	const full = [...head, ...Array<string>(halves.length === 1 ? 0 : missing).fill("0"), ...tail];
	if (!full.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return address;
	return `${full
		.slice(0, groups)
		.map((group) => group.replace(/^0+(?=.)/, ""))
		.join(":")}::/${groups * 16}`;
}

/** The facts a claim keeps, each written out: what a caller passes can never land as an approval or a secret's hash. */
function onlyFacts({ host, os, label, deviceId, address, country }: ClaimFacts): ClaimFacts {
	return {
		...(host !== undefined && { host }),
		...(os !== undefined && { os }),
		...(label !== undefined && { label }),
		...(deviceId !== undefined && { deviceId }),
		...(address !== undefined && { address }),
		...(country !== undefined && { country }),
	};
}

/**
 * The claims waiting to be approved and collected, in the AgentDO's synchronous KV, and the count of codes typed wrong.
 * Machines' (Pairings) and CLI logins' (src/cli-auth.ts) are apart, under their own `keys`, so a flood of one can't
 * use up the other's.
 */
export abstract class Claims<Approval> {
	/** When each claim's machine last asked, so a machine asking too often is told to slow down. Lost on a restart, which costs nothing. */
	private readonly polled = new Map<string, number>();

	constructor(
		protected readonly kv: SyncKvStorage,
		private readonly keys: { readonly claim: string; readonly misses: string; readonly secret: string },
		private readonly now: () => number = Date.now,
	) {}

	/** Called with the live claims before a new one is stored: why it is refused, or nothing once there is room for it. */
	protected abstract makeRoom(live: readonly [string, StoredClaim<Approval>][], address: string | undefined): string | undefined;

	/**
	 * A new claim, for a machine that asked: its code, its secret (returned once, kept only as a hash) and when it
	 * expires, unless there is no room for it (makeRoom).
	 */
	async claim(facts: ClaimFacts): Promise<{ code: string; secret: string; expiresAt: number } | { refused: string }> {
		const secret = `${this.keys.secret}${[...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
		const secretHash = await sha256(secret);
		// From here on nothing waits, so the counts can't change before the claim is stored.
		this.sweep();
		const refused = this.makeRoom(this.claims(), facts.address);
		if (refused !== undefined) return { refused };
		let code = newCode();
		while (this.kv.get(this.keys.claim + code) !== undefined) code = newCode();
		const createdAt = this.now();
		const expiresAt = createdAt + PAIR_TTL_MS;
		this.kv.put(this.keys.claim + code, { secretHash, createdAt, expiresAt, ...onlyFacts(facts) } satisfies StoredClaim<Approval>);
		return { code, secret, expiresAt };
	}

	/**
	 * The machine asking after its claim. Approved, the claim is removed in the same step, so its credential is given
	 * out once: a second ask, or a replayed one, finds it gone.
	 */
	async poll(typed: unknown, secret: unknown): Promise<PollAnswer<Approval>> {
		const given = typeof secret === "string" ? await sha256(secret) : "";
		// Nothing below waits: the claim is read, checked and taken in one step.
		const code = normalCode(typed);
		const claim = code === undefined ? undefined : this.live(code);
		if (code === undefined || claim === undefined || !sameText(given, claim.secretHash)) return { status: "gone" };
		if (claim.approval !== undefined) {
			this.kv.delete(this.keys.claim + code);
			this.polled.delete(code);
			return { status: "approved", approval: claim.approval };
		}
		const now = this.now();
		const last = this.polled.get(code);
		// A second early, to allow for the network.
		if (last !== undefined && now - last < PAIR_POLL_MS - 1_000) return { status: "slow-down" };
		this.polled.set(code, now);
		return { status: "pending" };
	}

	/** Whether codes typed wrong have used up this window: none is looked up until it ends. */
	limited(): boolean {
		const misses = this.misses();
		return misses !== undefined && misses.count >= PAIR_LIMITS.misses;
	}

	/** The claim a typed code names, for the signed-in user; undefined (counted as a miss) when none is live. */
	check(typed: unknown): ClaimView | undefined {
		if (this.limited()) return undefined;
		const code = normalCode(typed);
		const claim = code === undefined ? undefined : this.live(code);
		if (code === undefined || claim === undefined) {
			this.miss();
			return undefined;
		}
		if (claim.seen === undefined) this.kv.put(this.keys.claim + code, { ...claim, seen: true } satisfies StoredClaim<Approval>);
		return {
			code: formatCode(code),
			...onlyFacts(claim),
			createdAt: claim.createdAt,
			expiresAt: claim.expiresAt,
			approved: claim.approval !== undefined,
		};
	}

	/** Approve a code, once: "gone" when no claim is live for it (a miss), "approved" when it already was. */
	approve(typed: unknown, approval: Approval): "ok" | "gone" | "approved" {
		if (this.limited()) return "gone";
		const code = normalCode(typed);
		const claim = code === undefined ? undefined : this.live(code);
		if (code === undefined || claim === undefined) {
			this.miss();
			return "gone";
		}
		if (claim.approval !== undefined) return "approved";
		this.kv.put(this.keys.claim + code, { ...claim, approval } satisfies StoredClaim<Approval>);
		return "ok";
	}

	/** Refuse a code ("not my machine"): its claim goes, and the machine is told only that it is gone. False (a miss) when none is live. */
	refuse(typed: unknown): boolean {
		if (this.limited()) return false;
		const code = normalCode(typed);
		if (code === undefined || this.live(code) === undefined) {
			this.miss();
			return false;
		}
		this.polled.delete(code);
		return this.kv.delete(this.keys.claim + code);
	}

	/** Remove the codes whose approval `which` picks and that are not yet collected; true when there were any. */
	protected forgetWhere(which: (approval: Approval) => boolean): boolean {
		let forgot = false;
		for (const [key, claim] of this.claims(true)) {
			if (claim.approval === undefined || !which(claim.approval)) continue;
			this.drop(key);
			forgot = true;
		}
		return forgot;
	}

	protected drop(key: string): void {
		this.kv.delete(key);
		this.polled.delete(key.slice(this.keys.claim.length));
	}

	/** Remove every expired claim, and the count of misses once its window ends: nothing of a claim outlives it. */
	sweep(): void {
		const now = this.now();
		for (const [key, claim] of this.claims(true)) {
			if (claim.expiresAt <= now) this.drop(key);
		}
		const misses = this.kv.get<{ count: number; until: number }>(this.keys.misses);
		if (misses !== undefined && !(misses.until > now)) this.kv.delete(this.keys.misses);
	}

	/** When the next claim expires or the misses' window ends, for the alarm that sweeps them. */
	nextExpiry(): number | undefined {
		const times = this.claims(true).map(([, claim]) => claim.expiresAt);
		const misses = this.kv.get<{ until: number }>(this.keys.misses)?.until;
		if (misses !== undefined) times.push(misses);
		return times.length === 0 ? undefined : Math.min(...times);
	}

	protected claims(all = false): [string, StoredClaim<Approval>][] {
		const now = this.now();
		return [...this.kv.list<StoredClaim<Approval>>({ prefix: this.keys.claim })].filter(([, claim]) => all || claim.expiresAt > now);
	}

	/** The claim for `code` while it is live; an expired one is removed as it is found. */
	private live(code: string): StoredClaim<Approval> | undefined {
		const claim = this.kv.get<StoredClaim<Approval>>(this.keys.claim + code);
		if (claim === undefined) return undefined;
		if (claim.expiresAt > this.now()) return claim;
		this.kv.delete(this.keys.claim + code);
		this.polled.delete(code);
		return undefined;
	}

	private misses(): { count: number; until: number } | undefined {
		const misses = this.kv.get<{ count: number; until: number }>(this.keys.misses);
		return misses !== undefined && misses.until > this.now() ? misses : undefined;
	}

	private miss(): void {
		const misses = this.misses();
		this.kv.put(this.keys.misses, misses === undefined ? { count: 1, until: this.now() + PAIR_LIMITS.windowMs } : { ...misses, count: misses.count + 1 });
	}
}

export class Pairings extends Claims<PairApproval> {
	constructor(kv: SyncKvStorage, now?: () => number) {
		super(kv, { claim: "pair-claim:", misses: "pair-misses", secret: "ptp_" }, now);
	}

	protected makeRoom(live: readonly [string, StoredClaim<PairApproval>][], address: string | undefined): string | undefined {
		if (live.length >= PAIR_LIMITS.live) return "too many machines are waiting to be paired; try again in a few minutes";
		// Counted by network: a host on IPv6 has a /64 of addresses to ask from, and its operator often more.
		const network = address === undefined ? undefined : addressPrefix(address);
		if (network !== undefined && live.filter(([, claim]) => claim.address !== undefined && addressPrefix(claim.address) === network).length >= PAIR_LIMITS.perNetwork) {
			return "too many machines from this network are waiting to be paired; try again in a few minutes";
		}
		return undefined;
	}

	/**
	 * Remove the codes approved as `runnerId` and not yet collected; true when there were any. Called on every later
	 * change the user makes to that id (removing it, minting it, changing it, approving another code as it): the
	 * collection would otherwise undo it, or be refused only when the machine asks. Its machine is told the code is gone.
	 */
	forget(runnerId: string): boolean {
		return this.forgetWhere((approval) => approval.runnerId === runnerId);
	}
}
