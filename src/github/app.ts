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

/** An account the App works through: its login (lowercase) and the id GitHub gave it, which no rename changes. */
export type Account = { readonly login: string; readonly id: number };

export type GitHubAppConfig = {
	/** The App's Client ID (`Iv…`), the JWT issuer. */
	readonly clientId: string;
	/** The App's private key, PKCS#8 PEM. */
	readonly privateKey: string;
	/**
	 * The accounts whose installations are used (the user's own first, then their organizations). An App that
	 * organizations can install is one anybody can install: an installation on any other account is never looked up,
	 * so no token is ever made for it. Unset: the App must be installed on exactly one account.
	 */
	readonly accounts?: readonly Account[];
	/** GITHUB_APP_ACCOUNTS is set and can't be read: nothing is done as the App until it is put right. */
	readonly accountsError?: string;
};

export type Installation = {
	readonly id: number;
	readonly account: string;
	readonly appSlug: string;
	/** "all" or "selected". */
	readonly repositorySelection: string;
};

/** `login:id`. A login is a user's or an organization's (a managed user's has a `_`). */
const ACCOUNT = /^([A-Za-z0-9][A-Za-z0-9_-]{0,38}):([1-9]\d{0,14})$/;
/** The installations found are looked up again after this long, so one added on an organization is found. */
const INSTALLATIONS_TTL_MS = 5 * 60_000;
/** After a look GitHub didn't answer, the next one waits this long; the installations known go on working meanwhile. */
const INSTALLATIONS_RETRY_MS = 30_000;

/**
 * The accounts named in `GITHUB_APP_ACCOUNTS`: `login:id` each, commas or spaces between them. The id pins the
 * account: a login can be renamed away and taken by someone else, its id can't. Nothing when the secret is unset or
 * blank (the App's one installation is used). A value that names accounts but can't be read is an `error`, never
 * "unset": while the App is public, falling back to "its one installation" could pick a stranger's.
 */
export function appAccounts(value: string | undefined): { accounts?: Account[]; error?: string } {
	const entries = (value ?? "").split(/[\s,]+/).filter(Boolean);
	if (entries.length === 0) return {};
	const accounts: Account[] = [];
	for (const entry of entries) {
		const match = entry.match(ACCOUNT);
		if (match === null) {
			const login = entry.split(":")[0];
			return { error: `GITHUB_APP_ACCOUNTS can't be read: ${JSON.stringify(entry.slice(0, 60))} is not login:id (the id is the account's number: gh api users/${/^[A-Za-z0-9_-]+$/.test(login) ? login : "<login>"} --jq .id). GitHub access is off until it is put right (docs/github-app.md, "Repos in an organization")` };
		}
		const account = { login: match[1].toLowerCase(), id: Number(match[2]) };
		if (!accounts.some((known) => known.login === account.login)) accounts.push(account);
	}
	return { accounts };
}

/** `/repositories/<id>…`: a repo by its id, which names no account. */
const BY_ID = /^\/repositories\/\d+(?:[/?#]|$)/;

/**
 * The account a GitHub API path is about (`/repos/<owner>/…`, `/orgs/<org>/…`, `/users/<login>/…`, or a search's
 * `repo:`, `org:` or `user:`, the first named), lowercase; undefined for any other path. A redirect's path (a renamed repo's is `/repositories/<id>`) names none: whoever
 * follows one passes the account of the path it started from.
 */
export function accountOf(path: string): string | undefined {
	const query = /^\/search\/[a-z]+\?([^#]*)/.exec(path)?.[1];
	if (query !== undefined) return /(?:^|\s)(?:repo|org|user):([A-Za-z0-9_-]+)/.exec(new URLSearchParams(query).get("q") ?? "")?.[1]?.toLowerCase();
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

type InstallationItem = { id?: unknown; account?: { login?: unknown; id?: unknown } | null; app_slug?: unknown; repository_selection?: unknown; suspended_at?: unknown };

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
	 * The installations the App works through: those on the accounts the config names (in its order; one not installed
	 * on is left out), or the App's one installation when it names none. The named ones are looked up again every
	 * INSTALLATIONS_TTL_MS; the one installation is kept until a token for it can't be made.
	 */
	async installations(): Promise<Installation[]> {
		if (this.config.accountsError !== undefined) throw new Error(this.config.accountsError);
		const accounts = this.config.accounts;
		if (this.found !== undefined && (accounts === undefined || this.now() - this.found.at < INSTALLATIONS_TTL_MS)) return this.found.list;
		this.finding ??= (accounts === undefined ? this.onlyInstallation() : this.namedInstallations(accounts))
			.then(
				(list) => {
					this.found = { list, at: this.now() };
					// A token of an installation that is gone (uninstalled, suspended) goes with it.
					for (const id of [...this.tokens.keys()]) if (!list.some((installation) => installation.id === id)) this.tokens.delete(id);
					return list;
				},
				(error) => {
					// GitHub didn't answer the look again (a "not installed" is an answer, and lands above): the
					// installations known go on working, and the next look waits a little.
					if (this.found === undefined) throw error;
					this.found = { list: this.found.list, at: this.now() - INSTALLATIONS_TTL_MS + INSTALLATIONS_RETRY_MS };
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
	 * is left out, and so is one whose login now belongs to another account (its id is not the one named).
	 */
	private async namedInstallations(accounts: readonly Account[]): Promise<Installation[]> {
		const headers = apiHeaders(`Bearer ${await this.jwt()}`);
		const list: Installation[] = [];
		for (const account of accounts) {
			// A user's and an organization's are separate routes; a login is one or the other.
			for (const kind of ["users", "orgs"]) {
				const response = await this.fetcher(`${API}/${kind}/${encodeURIComponent(account.login)}/installation`, { headers });
				if (response.status === 404) continue;
				if (!response.ok) throw await failure(response, `finding the App's installation on ${account.login}`);
				const item = (await response.json()) as InstallationItem;
				const installation = installationOf(item);
				// The answer must be about the account named, by login and by id: nothing else is ever given a token.
				const same = installation !== undefined && installation.account.toLowerCase() === account.login && item.account?.id === account.id;
				if (same && (item.suspended_at ?? null) === null) list.push(installation);
				break;
			}
		}
		return list;
	}

	/**
	 * The installation a request about `account`'s repos goes through. A named account's own, and nothing else in its
	 * place: when the App isn't installed there, that is the answer. Any other account (someone else's public repo),
	 * or none: the user's own, the first named.
	 */
	async installation(account?: string): Promise<Installation> {
		const list = await this.installations();
		const named = this.config.accounts;
		// The App's one installation: `onlyInstallation` found it or threw.
		if (named === undefined) return list[0];
		const wanted = account?.toLowerCase();
		const login = named.some((known) => known.login === wanted) ? wanted : named[0].login;
		const found = list.find((installation) => installation.account.toLowerCase() === login);
		if (found === undefined) throw new Error(`GitHub: the App is not installed on ${login} (or ${login} is no longer the account GITHUB_APP_ACCOUNTS names by its id); install it there (docs/github-app.md, "Repos in an organization")`);
		return found;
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
	 * `path` starts with "/". `accept`: another media type (a diff, a raw file). A repo read by its id
	 * (`/repositories/<id>`, where a renamed or moved repo's redirect leads) names no account: it is asked of each
	 * installation in turn, `account`'s first, until one can see it.
	 */
	async api(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal; accept?: string; account?: string } = {}): Promise<Response> {
		const account = init.account ?? accountOf(path);
		if (this.config.accounts === undefined || !BY_ID.test(path) || (init.method ?? "GET") !== "GET") return this.request(path, init, account);
		const list = await this.installations();
		const first = list.find((installation) => installation.account.toLowerCase() === account?.toLowerCase()) ?? list[0];
		// None installed: `request` says so.
		if (first === undefined) return this.request(path, init, account);
		const order = [first, ...list.filter((installation) => installation !== first)];
		let response = await this.request(path, init, order[0].account);
		for (const installation of order.slice(1)) {
			if (response.status !== 404) break;
			await response.body?.cancel().catch(() => {});
			response = await this.request(path, init, installation.account);
		}
		return response;
	}

	private async request(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal; accept?: string }, account: string | undefined): Promise<Response> {
		const headers = apiHeaders(`Bearer ${await this.installationToken(account)}`);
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
	 * installation is used), and `missing`: those of them the App isn't installed on, or whose id is another's.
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
		const named = this.config.accounts?.map((account) => account.login);
		const missing = named?.filter((login) => !list.some((installation) => installation.account.toLowerCase() === login));
		// The user's own account, as `installation` picks it (it says so when the App isn't installed there).
		return { ...(await this.installation()), repositories: accounts.reduce((sum, account) => sum + account.repositories, 0), accounts, ...(named && { named, missing }) };
	}
}

/**
 * The evals' GitHub (evals/lib/web.ts): a scenario's own repo, read from a server on this computer, for the agents whose
 * scenario has one (`g…`). It reads only: every token and installation is refused. Undefined unless `base` is a loopback
 * address, as `evalWeb` (src/web/extension.ts).
 */
export function evalGitHub(base: string | undefined, agent: string): GitHubApp | undefined {
	if (base === undefined || !/^g\d+$/.test(agent) || !URL.canParse(base)) return undefined;
	const url = new URL(base);
	if (url.protocol !== "http:" || (url.hostname !== "127.0.0.1" && url.hostname !== "localhost")) return undefined;
	const refuse = () => Promise.reject(new Error("the evals' GitHub only reads"));
	const app = {
		api: async (path: string, init: { method?: string; signal?: AbortSignal } = {}) => {
			if ((init.method ?? "GET") !== "GET") return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
			return await fetch(`${url.origin}/github/${agent}${path}`, { signal: init.signal, redirect: "manual" });
		},
		jwt: refuse,
		installations: refuse,
		installation: refuse,
		installationToken: refuse,
		status: refuse,
	};
	return app as unknown as GitHubApp;
}

export function gitHubAppFrom(env: { GITHUB_APP_CLIENT_ID?: string; GITHUB_APP_PRIVATE_KEY?: string; GITHUB_APP_ACCOUNTS?: string }): GitHubApp | undefined {
	if (!env.GITHUB_APP_CLIENT_ID || !env.GITHUB_APP_PRIVATE_KEY) return undefined;
	const { accounts, error } = appAccounts(env.GITHUB_APP_ACCOUNTS);
	return new GitHubApp({ clientId: env.GITHUB_APP_CLIENT_ID.trim(), privateKey: env.GITHUB_APP_PRIVATE_KEY, ...(accounts && { accounts }), ...(error && { accountsError: error }) });
}
