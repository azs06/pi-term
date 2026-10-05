/**
 * Per-runner credentials, so a runner never holds a client credential and each machine can be revoked on its own.
 * Only SHA-256 hashes are stored (in the AgentDO's synchronous KV); the token itself is shown once, when minted.
 */

const PREFIX = "runner-token:";
const RUNNER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

type StoredToken = { readonly hash: string; readonly createdAt: number };

export type RunnerTokenInfo = { readonly runnerId: string; readonly createdAt: number };

async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return `ptr_${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export function validRunnerId(runnerId: string): boolean {
	return RUNNER_ID.test(runnerId);
}

export class RunnerTokens {
	constructor(private readonly kv: SyncKvStorage) {}

	/** Mint a token for `runnerId`, replacing (and so revoking) any earlier one. */
	async mint(runnerId: string): Promise<string> {
		if (!validRunnerId(runnerId)) throw new Error("runner ids are lowercase letters, digits, and dashes");
		const token = randomToken();
		// Strictly increasing per runner, so a replaced credential's stamp never matches the new one.
		const createdAt = Math.max(Date.now(), (this.stamp(runnerId) ?? 0) + 1);
		this.kv.put(PREFIX + runnerId, { hash: await sha256(token), createdAt } satisfies StoredToken);
		return token;
	}

	revoke(runnerId: string): boolean {
		return this.kv.delete(PREFIX + runnerId);
	}

	list(): RunnerTokenInfo[] {
		return [...this.kv.list<StoredToken>({ prefix: PREFIX })].map(([key, value]) => ({
			runnerId: key.slice(PREFIX.length),
			createdAt: value.createdAt,
		}));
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
