/**
 * Per-runner credentials, so a runner never holds a client credential and each machine can be revoked on its own.
 * Only SHA-256 hashes are stored (in the AgentDO's synchronous KV); the token itself is shown once, when minted.
 */

const PREFIX = "runner-token:";
const RUNNER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Ids pi-term mints for its own machines: a user's credential for one would take that machine's place. */
export const RESERVED_RUNNER_IDS: ReadonlySet<string> = new Set(["cloud"]);

/**
 * What a machine may do beyond running the agent's tools: sync the workspace, relay models with its logins, use the
 * GitHub App and push to Artifacts repos, change the standing instructions, and run Claude Code.
 */
export type RunnerCaps = {
	readonly workspace: boolean;
	readonly relay: boolean;
	readonly github: boolean;
	readonly instructions: boolean;
	readonly claudeCode: boolean;
};

export const PERSONAL_CAPS: RunnerCaps = { workspace: true, relay: true, github: true, instructions: true, claudeCode: true };
export const RESTRICTED_CAPS: RunnerCaps = { workspace: false, relay: false, github: false, instructions: false, claudeCode: false };

export type CapsPreset = "personal" | "restricted";
export const CAPS_PRESETS: Readonly<Record<CapsPreset, RunnerCaps>> = { personal: PERSONAL_CAPS, restricted: RESTRICTED_CAPS };

/** Whether a machine has every power, as every machine had before capabilities existed. */
export function isPersonal(caps: RunnerCaps): boolean {
	return Object.values(caps).every(Boolean);
}

/** A credential minted before capabilities has none stored: it keeps the powers it always had. */
/** `pairedAt`: when the machine was first paired; unlike `createdAt` it survives a re-mint, so the pairing order (and the default primary) does not move. */
type StoredToken = { readonly hash: string; readonly createdAt: number; readonly pairedAt?: number; readonly name?: string; readonly caps?: RunnerCaps };

export type RunnerTokenInfo = { readonly runnerId: string; readonly createdAt: number; readonly pairedAt: number; readonly name?: string; readonly caps: RunnerCaps };

async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return `ptr_${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Whether `runnerId` is well formed; reserved ids are, since their runners authenticate like any other. */
export function validRunnerId(runnerId: string): boolean {
	return RUNNER_ID.test(runnerId);
}

/** Whether the user may mint a credential for `runnerId`. */
export function mintableRunnerId(runnerId: string): boolean {
	return validRunnerId(runnerId) && !RESERVED_RUNNER_IDS.has(runnerId);
}

/** A display name may reach the prompt: letters, digits and a little punctuation, on one line. */
export function cleanRunnerName(name: string): string {
	return name.replace(/[^\p{L}\p{N} .'_-]/gu, "").trim().slice(0, 64);
}

/** Only the five known flags, each a boolean; anything else reads as off. */
function cleanCaps(caps: RunnerCaps): RunnerCaps {
	return { workspace: caps.workspace === true, relay: caps.relay === true, github: caps.github === true, instructions: caps.instructions === true, claudeCode: caps.claudeCode === true };
}

export class RunnerTokens {
	constructor(private readonly kv: SyncKvStorage) {}

	/**
	 * Mint a token for one of the user's machines, replacing (and so revoking) any earlier one. A replaced credential
	 * keeps its name and capabilities unless new ones are given.
	 */
	async mint(runnerId: string, options: { name?: string; caps?: RunnerCaps } = {}): Promise<string> {
		if (!validRunnerId(runnerId)) throw new Error("runner ids are lowercase letters, digits, and dashes");
		if (RESERVED_RUNNER_IDS.has(runnerId)) throw new Error(`"${runnerId}" is reserved for pi-term's own machine`);
		return (await this.store(runnerId, options))!;
	}

	/**
	 * Mint a token as `mint` does, but only while the runner's current credential is the one `stamp` names (or, with
	 * `stamp` undefined, while it has none); undefined, minting nothing, once it was replaced or revoked. A pairing's
	 * collection mints this way, so it never undoes what the user did since approving it.
	 */
	async mintIf(runnerId: string, stamp: number | undefined, options: { name?: string; caps?: RunnerCaps } = {}): Promise<string | undefined> {
		if (!validRunnerId(runnerId)) throw new Error("runner ids are lowercase letters, digits, and dashes");
		if (RESERVED_RUNNER_IDS.has(runnerId)) throw new Error(`"${runnerId}" is reserved for pi-term's own machine`);
		return this.store(runnerId, options, { stamp });
	}

	/** Mint a token for one of pi-term's own machines (the cloud machine, at each start). */
	async mintReserved(runnerId: string): Promise<string> {
		if (!RESERVED_RUNNER_IDS.has(runnerId)) throw new Error(`"${runnerId}" is not one of pi-term's own machines`);
		return (await this.store(runnerId, {}))!;
	}

	private async store(runnerId: string, options: { name?: string; caps?: RunnerCaps }, expected?: { stamp: number | undefined }): Promise<string | undefined> {
		const token = randomToken();
		const hash = await sha256(token);
		// From here on nothing waits: the credential read is the one replaced, so a revoke or another mint that ran while
		// the hash was computed is neither undone nor raced (the DO takes other requests at any await).
		const previous = this.kv.get<StoredToken>(PREFIX + runnerId);
		if (expected !== undefined && previous?.createdAt !== expected.stamp) return undefined;
		// Strictly increasing per runner, so a replaced credential's stamp never matches the new one.
		const createdAt = Math.max(Date.now(), (previous?.createdAt ?? 0) + 1);
		// A re-minted credential keeps the machine's place in the pairing order.
		const pairedAt = previous?.pairedAt ?? previous?.createdAt ?? createdAt;
		const name = options.name !== undefined ? cleanRunnerName(options.name) : previous?.name;
		const caps = options.caps !== undefined ? cleanCaps(options.caps) : previous?.caps;
		this.kv.put(PREFIX + runnerId, { hash, createdAt, pairedAt, ...(name ? { name } : {}), ...(caps ? { caps } : {}) } satisfies StoredToken);
		return token;
	}

	revoke(runnerId: string): boolean {
		return this.kv.delete(PREFIX + runnerId);
	}

	list(): RunnerTokenInfo[] {
		return [...this.kv.list<StoredToken>({ prefix: PREFIX })].map(([key, value]) => ({
			runnerId: key.slice(PREFIX.length),
			createdAt: value.createdAt,
			// Stored before pairedAt existed: never re-minted since, so its credential stamp is when it was paired.
			pairedAt: value.pairedAt ?? value.createdAt,
			...(value.name ? { name: value.name } : {}),
			caps: value.caps ?? PERSONAL_CAPS,
		}));
	}

	/** Name a machine (an empty name clears it). The credential and its stamp stay as they are. False when not paired. */
	rename(runnerId: string, name: string): boolean {
		const stored = this.kv.get<StoredToken>(PREFIX + runnerId);
		if (stored === undefined) return false;
		const { name: _old, ...rest } = stored;
		const clean = cleanRunnerName(name);
		this.kv.put(PREFIX + runnerId, { ...rest, ...(clean ? { name: clean } : {}) } satisfies StoredToken);
		return true;
	}

	/** Change what a machine may do. The credential and its stamp stay as they are. False when not paired. */
	setCaps(runnerId: string, caps: RunnerCaps): boolean {
		const stored = this.kv.get<StoredToken>(PREFIX + runnerId);
		if (stored === undefined) return false;
		this.kv.put(PREFIX + runnerId, { ...stored, caps: cleanCaps(caps) } satisfies StoredToken);
		return true;
	}

	/** What the runner may do; nothing once its credential is revoked. */
	caps(runnerId: string): RunnerCaps {
		const stored = this.kv.get<StoredToken>(PREFIX + runnerId);
		return stored === undefined ? RESTRICTED_CAPS : (stored.caps ?? PERSONAL_CAPS);
	}

	/**
	 * Check a presented token. Returns the credential's stamp (when it was minted), which a connection records so it
	 * can be cut off once that credential is replaced or revoked; undefined when the token is wrong.
	 */
	async verify(runnerId: string, token: string | undefined): Promise<number | undefined> {
		if (token === undefined || !validRunnerId(runnerId)) return undefined;
		const stored = this.kv.get<StoredToken>(PREFIX + runnerId);
		if (stored === undefined) return undefined;
		const given = new TextEncoder().encode(await sha256(token));
		const expected = new TextEncoder().encode(stored.hash);
		const ok = given.byteLength === expected.byteLength && crypto.subtle.timingSafeEqual(given, expected);
		return ok ? stored.createdAt : undefined;
	}

	/** The stamp of the runner's current credential, or undefined once revoked. */
	stamp(runnerId: string): number | undefined {
		return this.kv.get<StoredToken>(PREFIX + runnerId)?.createdAt;
	}
}
