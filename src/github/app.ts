/**
 * The agent's GitHub access, as a GitHub App the user created and installed (docs/github-app.md). The Worker holds the
 * App's private key and makes hour-long installation tokens from it; tokens never leave the Worker: git traffic and
 * API calls go through it.
 */

const API = "https://api.github.com";
/** A JWT may live at most 10 minutes; GitHub allows for clock drift by backdating `iat`. */
const JWT_TTL_S = 9 * 60;
const JWT_BACKDATE_S = 60;
/** An installation token is renewed this long before it expires. */
const RENEW_BEFORE_MS = 5 * 60_000;

export type GitHubAppConfig = {
	/** The App's Client ID (`Iv…`), the JWT issuer. */
	readonly clientId: string;
	/** The App's private key, PKCS#8 PEM. */
	readonly privateKey: string;
};

export type Installation = {
	readonly id: number;
	readonly account: string;
	readonly appSlug: string;
	/** "all" or "selected". */
	readonly repositorySelection: string;
};

function base64url(bytes: Uint8Array | string): string {
	const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
	let binary = "";
	for (const byte of data) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemBytes(pem: string): Uint8Array {
	if (pem.includes("BEGIN RSA PRIVATE KEY")) throw new Error("the GitHub App key is PKCS#1; convert it with `openssl pkcs8 -topk8 -nocrypt` (docs/github-app.md)");
	const binary = atob(pem.replace(/-----[^-]+-----|\s/g, ""));
	return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** GitHub API headers; GitHub rejects requests without a User-Agent. */
export function apiHeaders(authorization: string): Record<string, string> {
	return {
		accept: "application/vnd.github+json",
		authorization,
		"user-agent": "pi-term",
		"x-github-api-version": "2022-11-28",
	};
}

async function failure(response: Response, what: string): Promise<Error> {
	const text = await response.text().catch(() => "");
	let message = text.slice(0, 300);
	try {
		message = (JSON.parse(text) as { message?: string }).message ?? message;
	} catch {
		// Not JSON.
	}
	return new Error(`GitHub: ${what} failed: HTTP ${response.status} ${message}`.trim());
}

export class GitHubApp {
	private key: Promise<CryptoKey> | undefined;
	private installationInfo: Installation | undefined;
	private token: { value: string; expiresAt: number } | undefined;
	private minting: Promise<string> | undefined;

	constructor(
		private readonly config: GitHubAppConfig,
		// Called through a wrapper: the Workers runtime refuses fetch called as a method of another object.
		private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
		private readonly now: () => number = Date.now,
	) {}

	/** A JWT that authenticates as the App itself (not an installation). */
	async jwt(): Promise<string> {
		this.key ??= crypto.subtle.importKey("pkcs8", pemBytes(this.config.privateKey), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
		const key = await this.key.catch((error) => {
			this.key = undefined;
			throw new Error(`the GitHub App key could not be read: ${error instanceof Error ? error.message : error}`);
		});
		const now = Math.floor(this.now() / 1000);
		const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({ iat: now - JWT_BACKDATE_S, exp: now + JWT_TTL_S, iss: this.config.clientId }))}`;
		const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
		return `${unsigned}.${base64url(new Uint8Array(signature))}`;
	}

	/** The App's one installation (it can be installed only on the user's account). */
	async installation(): Promise<Installation> {
		if (this.installationInfo !== undefined) return this.installationInfo;
		const response = await this.fetcher(`${API}/app/installations`, { headers: apiHeaders(`Bearer ${await this.jwt()}`) });
		if (!response.ok) throw await failure(response, "listing the App's installations");
		const list = (await response.json()) as { id: number; account?: { login?: string }; app_slug: string; repository_selection: string }[];
		if (list.length === 0) throw new Error("GitHub: the App is not installed on any account; install it (docs/github-app.md, step 2)");
		if (list.length > 1) throw new Error(`GitHub: the App is installed on ${list.length} accounts (${list.map((i) => i.account?.login).join(", ")}); keep only yours`);
		const [first] = list;
		this.installationInfo = { id: first.id, account: first.account?.login ?? "", appSlug: first.app_slug, repositorySelection: first.repository_selection };
		return this.installationInfo;
	}

	/** An installation token with at least RENEW_BEFORE_MS left. */
	async installationToken(): Promise<string> {
		if (this.token !== undefined && this.token.expiresAt - this.now() > RENEW_BEFORE_MS) return this.token.value;
		this.minting ??= this.mint().finally(() => {
			this.minting = undefined;
		});
		return this.minting;
	}

	private async mint(): Promise<string> {
		const installation = await this.installation();
		const response = await this.fetcher(`${API}/app/installations/${installation.id}/access_tokens`, {
			method: "POST",
			headers: apiHeaders(`Bearer ${await this.jwt()}`),
		});
		if (!response.ok) {
			// Uninstalled or reinstalled since: find the installation again next time.
			if (response.status === 404) this.installationInfo = undefined;
			throw await failure(response, "making an installation token");
		}
		const body = (await response.json()) as { token: string; expires_at: string };
		this.token = { value: body.token, expiresAt: Date.parse(body.expires_at) };
		return body.token;
	}

	/** A GitHub API request as the installation. `path` starts with "/". `accept`: another media type (a diff, a raw file). */
	async api(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal; accept?: string } = {}): Promise<Response> {
		const headers = apiHeaders(`Bearer ${await this.installationToken()}`);
		if (init.accept !== undefined) headers.accept = init.accept;
		if (init.body !== undefined) headers["content-type"] = "application/json";
		return this.fetcher(`${API}${path}`, {
			method: init.method ?? "GET",
			headers,
			body: init.body === undefined ? undefined : JSON.stringify(init.body),
			signal: init.signal,
			// A redirect leads to storage that must not receive the token; callers follow it without one.
			redirect: "manual",
		});
	}

	/** What the App reaches, for checking the setup: the account, and how many repos. */
	async status(): Promise<Installation & { repositories: number }> {
		const installation = await this.installation();
		const response = await this.api("/installation/repositories?per_page=1");
		if (!response.ok) throw await failure(response, "listing the installation's repos");
		const { total_count } = (await response.json()) as { total_count: number };
		return { ...installation, repositories: total_count };
	}
}

/** The App from the Worker's secrets, or undefined when GitHub access is not set up. */
export function gitHubAppFrom(env: { GITHUB_APP_CLIENT_ID?: string; GITHUB_APP_PRIVATE_KEY?: string }): GitHubApp | undefined {
	if (!env.GITHUB_APP_CLIENT_ID || !env.GITHUB_APP_PRIVATE_KEY) return undefined;
	return new GitHubApp({ clientId: env.GITHUB_APP_CLIENT_ID.trim(), privateKey: env.GITHUB_APP_PRIVATE_KEY });
}
