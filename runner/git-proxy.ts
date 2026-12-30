import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { GIT_RUN_HEADER, GIT_RUN_PATTERN } from "../src/runner/protocol.ts";

/**
 * The agent's way to GitHub and to its Artifacts repos: a forwarder on 127.0.0.1 that git in the agent's shell is
 * pointed at (by `gitConfigEnv`), which passes each request to the Worker with this runner's credential. The Worker
 * adds the GitHub App's token (or a token for the Artifacts repo) and decides what may be pushed, so neither the agent
 * nor this machine ever holds either credential.
 *
 * Other local processes could reach the port, so every request must carry a random path prefix that only the agent's
 * environment knows. What the prefix grants is only what the Worker allows the agent anyway.
 */
export class GitProxy {
	private readonly secret = randomBytes(24).toString("hex");
	private server: Server | undefined;
	private port = 0;

	/** The Worker's URL. */
	private readonly baseUrl: string;
	/** Query parameters naming this runner and its agent. */
	private readonly identify: { readonly agent: string; readonly runner: string };
	/** Headers that authenticate this runner to the Worker. */
	private readonly credentials: () => Record<string, string>;
	private readonly log: (message: string) => void;
	private readonly fetcher: typeof fetch;

	constructor(
		baseUrl: string,
		identify: { readonly agent: string; readonly runner: string },
		credentials: () => Record<string, string>,
		log: (message: string) => void = () => {},
		fetcher: typeof fetch = fetch,
	) {
		this.baseUrl = baseUrl;
		this.identify = identify;
		this.credentials = credentials;
		this.log = log;
		this.fetcher = fetcher;
	}

	async start(): Promise<void> {
		// Anything any local process sends arrives here: a failure must end that request, never the runner.
		const server = createServer((request, response) => {
			this.handle(request, response).catch((error) => {
				this.log(`git proxy: ${error instanceof Error ? error.message : String(error)}`);
				if (!response.headersSent) response.writeHead(500);
				response.end();
			});
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", () => resolve());
		});
		server.unref();
		this.server = server;
		this.port = (server.address() as { port: number }).port;
	}

	close(): void {
		this.server?.close();
	}

	/** The port it listens on, on 127.0.0.1. */
	get localPort(): number {
		return this.port;
	}

	/** The URL that stands for https://github.com/ in the agent's git. */
	get base(): string {
		return `http://127.0.0.1:${this.port}/${this.secret}/`;
	}

	private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		let url: URL;
		try {
			url = new URL(request.url ?? "/", "http://127.0.0.1");
		} catch {
			response.writeHead(400).end();
			return;
		}
		const [, given, ...rest] = url.pathname.split("/");
		if (!sameSecret(given ?? "", this.secret)) {
			response.writeHead(404).end();
			return;
		}
		// `_artifacts/` can't be a GitHub owner (they never start with an underscore): the agent's Artifacts repos.
		const target = rest[0] === ARTIFACTS_SEGMENT ? new URL(`${this.baseUrl}/runner/artifacts/${rest.slice(1).join("/")}`) : new URL(`${this.baseUrl}/runner/github/${rest.join("/")}`);
		for (const [key, value] of url.searchParams) target.searchParams.append(key, value);
		target.searchParams.set("agent", this.identify.agent);
		target.searchParams.set("runner", this.identify.runner);
		const headers: Record<string, string> = { ...this.credentials() };
		// The run's git key (`gitConfigEnv`) says whose request it is; the Worker checks it, so it is passed on as given.
		for (const name of ["accept", "content-type", "content-encoding", "git-protocol", "user-agent", GIT_RUN_HEADER]) {
			const value = request.headers[name];
			if (typeof value === "string") headers[name] = value;
		}
		const abort = new AbortController();
		response.on("close", () => abort.abort());
		try {
			const hasBody = request.method === "POST";
			const upstream = await this.fetcher(target, {
				method: request.method,
				headers,
				body: hasBody ? (Readable.toWeb(request) as ReadableStream<Uint8Array>) : undefined,
				signal: abort.signal,
				...(hasBody && { duplex: "half" }),
			} as RequestInit);
			const out: Record<string, string> = {};
			for (const name of ["content-type", "cache-control", "expires", "pragma"]) {
				const value = upstream.headers.get(name);
				if (value !== null) out[name] = value;
			}
			// Never 401: git would ask for a password (and try the keychain) instead of showing the reason.
			response.writeHead(upstream.status === 401 ? 403 : upstream.status, out);
			if (upstream.body === null) {
				response.end();
				return;
			}
			Readable.fromWeb(upstream.body as never).on("error", () => response.destroy()).pipe(response);
		} catch (error) {
			if (abort.signal.aborted) return;
			this.log(`git proxy: ${error instanceof Error ? error.message : String(error)}`);
			if (!response.headersSent) response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
			response.end("PiTerm: could not reach the PiTerm Worker for git\n");
		}
	}
}

function sameSecret(given: string, secret: string): boolean {
	const a = Buffer.from(given);
	const b = Buffer.from(secret);
	return a.length === b.length && timingSafeEqual(a, b);
}

/** The path segment under the forwarder's prefix that stands for the agent's Artifacts repos. */
const ARTIFACTS_SEGMENT = "_artifacts";
/** The host the agent clones its Artifacts repos from (src/artifacts/repos.ts `ARTIFACTS_GIT_BASE`); it exists only here. */
export const ARTIFACTS_GIT_BASE = "https://artifacts.pi-term/";

/**
 * Environment for the agent's commands that sends git's GitHub traffic (https, and ssh-style URLs too: the agent has no
 * SSH key) and its Artifacts repos' traffic through `base`. git applies one rewrite per URL, the longest matching
 * prefix (the first read on a tie, and config files are read before these), so a rewrite of the user's own for the same
 * or a longer prefix wins and sends that push elsewhere: the approval check asks git where a push really goes
 * (src/approvals/shell.ts `pushProbe`). The probe reads `base` from the first of these settings, so it stays first.
 *
 * `run`: the run's git key (src/runner/git-run.ts), sent as a header on every request to `base` only, so a rewrite of
 * the user's own that sends a push elsewhere never carries it. Without one, a request has nobody's approvals.
 */
export function gitConfigEnv(base: string, run?: string): Record<string, string> {
	const entries = [
		`url.${base}.insteadOf`,
		"https://github.com/",
		`url.${base}.insteadOf`,
		"git@github.com:",
		`url.${base}.insteadOf`,
		"ssh://git@github.com/",
		`url.${base}${ARTIFACTS_SEGMENT}/.insteadOf`,
		ARTIFACTS_GIT_BASE,
		...(run !== undefined && GIT_RUN_PATTERN.test(run) ? [`http.${base}.extraHeader`, `${GIT_RUN_HEADER}: ${run}`] : []),
	];
	const env: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length / 2) };
	for (let i = 0; i < entries.length / 2; i++) {
		env[`GIT_CONFIG_KEY_${i}`] = entries[2 * i];
		env[`GIT_CONFIG_VALUE_${i}`] = entries[2 * i + 1];
	}
	return env;
}

/**
 * `git` (what `gitConfigEnv` gives) with what commands need in the folders the user opened, where git can't save
 * settings (runner/git-guard.ts): a new branch doesn't try to note its upstream, and a push goes to the branch of the
 * same name without one. Installing hooks is one too: husky and simple-git-hooks are told not to.
 */
export function openedFolderEnv(git: Readonly<Record<string, string>>): Record<string, string> {
	const from = Number(git.GIT_CONFIG_COUNT ?? 0);
	const settings = [
		["branch.autoSetupMerge", "false"],
		["push.default", "current"],
	] as const;
	const env: Record<string, string> = { ...git, HUSKY: "0", SKIP_INSTALL_SIMPLE_GIT_HOOKS: "1", GIT_CONFIG_COUNT: String(from + settings.length) };
	for (const [i, [key, value]] of settings.entries()) {
		env[`GIT_CONFIG_KEY_${from + i}`] = key;
		env[`GIT_CONFIG_VALUE_${from + i}`] = value;
	}
	return env;
}
