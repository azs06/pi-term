/**
 * The agent's GitHub access, as a GitHub App the user created and installed (docs/github-app.md) on their account, and
 * on their organizations when GITHUB_APP_ACCOUNTS names them. The Worker holds the App's private key and makes
 * hour-long installation tokens from it, one per account; tokens never leave the Worker: git traffic and API calls go
 * through it.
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
	/**
	 * The accounts whose installations are used (the user's own first, then their organizations), lowercase. An App
	 * that organizations can install is one anybody can install: an installation on any other account is never looked
	 * up, so no token is ever made for it. Unset: the App must be installed on exactly one account.
	 */
	readonly accounts?: readonly string[];
};

export type Installation = {
	readonly id: number;
	readonly account: string;
	readonly appSlug: string;
	/** "all" or "selected". */
	readonly repositorySelection: string;
};

/** A GitHub login: a user's or an organization's (a managed user's has a `_`). */
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
/** The installations found are looked up again after this long, so one added on an organization is found. */
const INSTALLATIONS_TTL_MS = 5 * 60_000;

/** The accounts named in `GITHUB_APP_ACCOUNTS` (commas or spaces between them), lowercase; undefined when none are. */
export function appAccounts(value: string | undefined): string[] | undefined {
	const accounts = [...new Set((value ?? "").split(/[\s,]+/).filter((login) => LOGIN.test(login)).map((login) => login.toLowerCase()))];
	return accounts.length === 0 ? undefined : accounts;
}

/**
 * The account a GitHub API path is about (`/repos/<owner>/…`, `/orgs/<org>/…`, `/users/<login>/…`), lowercase;
 * undefined for any other path. A redirect's path (a renamed repo's is `/repositories/<id>`) names none: whoever
 * follows one passes the account of the path it started from.
 */
export function accountOf(path: string): string | undefined {
	return path.match(/^\/(?:repos|orgs|users)\/([^/?#]+)/)?.[1]?.toLowerCase();
}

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

type InstallationItem = { id?: unknown; account?: { login?: unknown } | null; app_slug?: unknown; repository_selection?: unknown; suspended_at?: unknown };

function installationOf(item: InstallationItem): Installation | undefined {
	if (typeof item.id !== "number") return undefined;
	return {
		id: item.id,
		account: typeof item.account?.login === "string" ? item.account.login : "",
		appSlug: typeof item.app_slug === "string" ? item.app_slug : "",
		repositorySelection: typeof item.repository_selection === "string" ? item.repository_selection : "",
	};
}

export class GitHubApp {
	private key: Promise<CryptoKey> | undefined;
	private found: { list: Installation[]; at: number } | undefined;
	private finding: Promise<Installation[]> | undefined;
	/** By installation id: one account's token is never another's. */
	private readonly tokens = new Map<number, { value: string; expiresAt: number }>();
	private readonly minting = new Map<number, Promise<string>>();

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

	/**
	 * The installations the App works through, the user's own account first: those on the accounts named in the config,
	 * or the App's one installation when none are named. Kept for INSTALLATIONS_TTL_MS.
	 */
	async installations(): Promise<Installation[]> {
		if (this.found !== undefined && this.now() - this.found.at < INSTALLATIONS_TTL_MS) return this.found.list;
		this.finding ??= (this.config.accounts === undefined ? this.onlyInstallation() : this.namedInstallations(this.config.accounts))
			.then(
				(list) => {
					this.found = { list, at: this.now() };
					return list;
				},
				(error) => {
					// GitHub didn't answer the look again: the installations known go on working (a token for one that
					// has gone fails to be made, which forgets them).
					if (this.found === undefined) throw error;
					return this.found.list;
				},
			)
			.finally(() => {
				this.finding = undefined;
			});
		return this.finding;
	}

	/** With no accounts named: the App's one installation (it can be installed only on the user's account). */
	private async onlyInstallation(): Promise<Installation[]> {
		const response = await this.fetcher(`${API}/app/installations`, { headers: apiHeaders(`Bearer ${await this.jwt()}`) });
		if (!response.ok) throw await failure(response, "listing the App's installations");
		const list = (await response.json()) as InstallationItem[];
		if (list.length === 0) throw new Error("GitHub: the App is not installed on any account; install it (docs/github-app.md, step 2)");
		if (list.length > 1) {
			throw new Error(`GitHub: the App is installed on ${list.length} accounts (${list.map((i) => i.account?.login).join(", ")}); keep only yours, or name the ones to use in GITHUB_APP_ACCOUNTS (docs/github-app.md, "Repos in an organization")`);
		}
		const only = installationOf(list[0]);
		if (only === undefined) throw new Error("GitHub: the App's installation could not be read");
		return [only];
	}

	/**
	 * Each named account's installation, asked for by name: the list of every installation is never read, so however
	 * many strangers install the App, theirs are never seen. An account without one (not installed yet, or suspended)
	 * is left out.
	 */
	private async namedInstallations(accounts: readonly string[]): Promise<Installation[]> {
		const headers = apiHeaders(`Bearer ${await this.jwt()}`);
		const list: Installation[] = [];
		for (const account of accounts) {
			// A user's and an organization's are separate routes; a login is one or the other.
			for (const kind of ["users", "orgs"]) {
				const response = await this.fetcher(`${API}/${kind}/${encodeURIComponent(account)}/installation`, { headers });
				if (response.status === 404) continue;
				if (!response.ok) throw await failure(response, `finding the App's installation on ${account}`);
				const item = (await response.json()) as InstallationItem;
				const installation = installationOf(item);
				// The answer must be about the account asked for: nothing else is ever given a token.
				if (installation !== undefined && installation.account.toLowerCase() === account && (item.suspended_at ?? null) === null) list.push(installation);
				break;
			}
		}
		if (list.length === 0) throw new Error(`GitHub: the App is not installed on ${accounts.join(" or ")}; install it (docs/github-app.md, step 2)`);
		return list;
	}

	/**
	 * The installation that reaches `account`'s repos, or the user's own (the first) when the App isn't installed
	 * there: someone else's public repo is read with the user's token, as it was before organizations.
	 */
	async installation(account?: string): Promise<Installation> {
		const list = await this.installations();
		const wanted = account?.toLowerCase();
		return list.find((installation) => installation.account.toLowerCase() === wanted) ?? list[0];
	}

	/** An installation token for `account`'s repos (see `installation`) with at least RENEW_BEFORE_MS left. */
	async installationToken(account?: string): Promise<string> {
		const { id } = await this.installation(account);
		const token = this.tokens.get(id);
		if (token !== undefined && token.expiresAt - this.now() > RENEW_BEFORE_MS) return token.value;
		let minting = this.minting.get(id);
		if (minting === undefined) {
			minting = this.mint(id).finally(() => this.minting.delete(id));
			this.minting.set(id, minting);
		}
		return minting;
	}

	private async mint(id: number): Promise<string> {
		const response = await this.fetcher(`${API}/app/installations/${id}/access_tokens`, {
			method: "POST",
			headers: apiHeaders(`Bearer ${await this.jwt()}`),
		});
		if (!response.ok) {
			// Uninstalled or reinstalled since: find the installations again next time.
			if (response.status === 404) {
				this.found = undefined;
				this.tokens.delete(id);
			}
			throw await failure(response, "making an installation token");
		}
		const body = (await response.json()) as { token: string; expires_at: string };
		this.tokens.set(id, { value: body.token, expiresAt: Date.parse(body.expires_at) });
		return body.token;
	}

	/**
	 * A GitHub API request as an installation: `account`'s, or else that of the account `path` is about (`accountOf`).
	 * `path` starts with "/". `accept`: another media type (a diff, a raw file).
	 */
	async api(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal; accept?: string; account?: string } = {}): Promise<Response> {
		const headers = apiHeaders(`Bearer ${await this.installationToken(init.account ?? accountOf(path))}`);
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

	/**
	 * What the App reaches, for checking the setup: the user's own account and how many repos in all, then each
	 * account it works through. `named`: the accounts the config names (absent when it names none, and the App's one
	 * installation is used), and `missing`: those of them the App isn't installed on.
	 */
	async status(): Promise<Installation & { repositories: number; accounts: { account: string; repositorySelection: string; repositories: number }[]; named?: string[]; missing?: string[] }> {
		const list = await this.installations();
		const accounts: { account: string; repositorySelection: string; repositories: number }[] = [];
		for (const installation of list) {
			const response = await this.api("/installation/repositories?per_page=1", { account: installation.account });
			if (!response.ok) throw await failure(response, `listing ${installation.account}'s repos`);
			const { total_count } = (await response.json()) as { total_count: number };
			accounts.push({ account: installation.account, repositorySelection: installation.repositorySelection, repositories: total_count });
		}
		const named = this.config.accounts;
		const missing = named?.filter((account) => !list.some((installation) => installation.account.toLowerCase() === account));
		return { ...list[0], repositories: accounts.reduce((sum, account) => sum + account.repositories, 0), accounts, ...(named && { named: [...named], missing }) };
	}
}

/** The App from the Worker's secrets, or undefined when GitHub access is not set up. */
export function gitHubAppFrom(env: { GITHUB_APP_CLIENT_ID?: string; GITHUB_APP_PRIVATE_KEY?: string; GITHUB_APP_ACCOUNTS?: string }): GitHubApp | undefined {
	if (!env.GITHUB_APP_CLIENT_ID || !env.GITHUB_APP_PRIVATE_KEY) return undefined;
	const accounts = appAccounts(env.GITHUB_APP_ACCOUNTS);
	return new GitHubApp({ clientId: env.GITHUB_APP_CLIENT_ID.trim(), privateKey: env.GITHUB_APP_PRIVATE_KEY, ...(accounts && { accounts }) });
}
