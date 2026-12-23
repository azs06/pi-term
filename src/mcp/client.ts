import { readCapped } from "../web/extension.ts";

/**
 * A small MCP client over Streamable HTTP (MCP 2025-06-18): initialize, list tools, call a tool. Answers come as JSON or
 * as a server-sent event stream; either way the JSON-RPC answer with the request's id is taken. Requests carry the
 * connector's credential, so a redirect is followed only to the same server (scheme, host and port), and an answer is
 * read up to MAX_BODY_BYTES, as the plugin host holds an integration's requests (src/plugins/host.ts).
 */

/** A plain web API added as a connector (src/mcp/api.ts): `header` holds the key as it is (else it is a bearer token); `docs` links its OpenAPI description. */
export type ApiSettings = { readonly header?: string; readonly docs?: string };

export type McpServerConfig = {
	readonly name: string;
	readonly url: string;
	/** The name of the Worker secret holding this server's bearer token, if it needs one (MCP_SERVERS only). */
	readonly token?: string;
	/** Added in the app's Settings (src/mcp/store.ts) rather than listed in MCP_SERVERS. */
	readonly fromSettings?: boolean;
	/** The stored connector's revision: a client made for an older one is not reused. */
	readonly revision?: number;
	/** Set for a plain web API, reached without MCP (src/mcp/api.ts). */
	readonly api?: ApiSettings;
};

/** Connector names: lower-case, short, usable in a URL path. */
export const SERVER_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

export function serverProblem(name: string, url: string): string | undefined {
	if (!SERVER_NAME.test(name)) return "the name must be 1-32 lower-case letters, digits, - or _, starting with a letter";
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return "the URL is not valid";
	}
	if (parsed.protocol !== "https:") return "the URL must start with https://";
	if (parsed.username || parsed.password) return "put credentials in the token, not the URL";
	return undefined;
}

export type McpTool = {
	readonly name: string;
	readonly description?: string;
	readonly inputSchema?: unknown;
	readonly annotations?: { readonly readOnlyHint?: boolean; readonly destructiveHint?: boolean; readonly title?: string };
	/** pi-term's own mark on an API's tools that change things (src/mcp/api.ts): asked every time, never set or granted otherwise. */
	readonly alwaysAsks?: boolean;
};

export type McpCallResult = { readonly content?: readonly { type: string; text?: string; [key: string]: unknown }[]; readonly isError?: boolean; readonly structuredContent?: unknown };

const PROTOCOL_VERSION = "2025-06-18";
const TIMEOUT_MS = 60_000;
/**
 * Largest answer read; more fails the request. Above the plugin host's 2 MB: a tool's image or file comes back inline
 * as base64 (shown to the model only as `[image]`), so a legitimate answer can be a few megabytes.
 */
export const MAX_BODY_BYTES = 10 * 1024 * 1024;
/** Characters of a server's own error text kept (a JSON-RPC error's message); an HTTP error's body keeps its first 200. */
const ERROR_CHARS = 500;
/** Same-server redirects followed for one request (a trailing slash added, say); more fails it. */
const MAX_REDIRECTS = 3;

export function rpcAnswer(body: string, contentType: string, id: number): { result?: unknown; error?: { message?: string; code?: number } } | undefined {
	const candidates: unknown[] = [];
	if (contentType.includes("text/event-stream")) {
		for (const event of body.split(/\r?\n\r?\n/)) {
			const data = event
				.split(/\r?\n/)
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trimStart())
				.join("\n");
			if (data) {
				try {
					candidates.push(JSON.parse(data));
				} catch {
					// Not JSON: a keep-alive or comment.
				}
			}
		}
	} else {
		try {
			candidates.push(JSON.parse(body));
		} catch {
			return undefined;
		}
	}
	const flat = candidates.flatMap((c) => (Array.isArray(c) ? c : [c])) as { id?: number; result?: unknown; error?: { message?: string } }[];
	return flat.find((m) => m?.id === id);
}

/** The server answered with an HTTP error (401: it wants a credential, or a better one). */
export class McpHttpError extends Error {
	constructor(
		message: string,
		readonly status: number,
		/** The 401's `WWW-Authenticate` header: where to sign in (src/mcp/oauth.ts). */
		readonly challenge?: string,
		/** The message quotes the server's answer (its body), not only pi-term's words (a redirect refused, an answer too big). */
		readonly quoted = false,
	) {
		super(message);
	}
}

/** The server answered with a JSON-RPC error: its message is the server's words. */
export class McpServerError extends Error {}

/**
 * pi-term's own refusal, in its own words and quoting nothing the server sent: a redirect not followed, an answer
 * too big or none, a timeout, the server not reached. The plugin host's `PluginRefused`, for connectors.
 */
export class McpRefused extends Error {}

/**
 * Whether a failure's message may carry the server's words (which may quote what it read for the call, a document's
 * text). Fail-closed, as the plugin host marks for anything but its own refusals (`PluginRefused`): every failure
 * counts but pi-term's own (`McpRefused`) and an HTTP error whose body wasn't kept (only its status is said).
 */
export function quotesServer(error: unknown): boolean {
	return !(error instanceof McpRefused) && !(error instanceof McpHttpError && !error.quoted);
}

/** How a connector is reached: an MCP server's client, or an API's (src/mcp/api.ts). */
export interface ConnectorClient {
	readonly config: McpServerConfig;
	listTools(): Promise<McpTool[]>;
	callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult>;
}

export class McpClient implements ConnectorClient {
	private session: string | undefined;
	private initialized = false;
	private nextId = 1;

	constructor(
		readonly config: McpServerConfig,
		/**
		 * The bearer token, asked for on each request (a stored one may be renewed meanwhile); with the token the server
		 * just `refused`, for a renewed one if there is any.
		 */
		private readonly token: (refused?: string) => Promise<string | undefined>,
		private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
	) {}

	private headers(token: string | undefined): Record<string, string> {
		return {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": PROTOCOL_VERSION,
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...(this.session ? { "mcp-session-id": this.session } : {}),
		};
	}

	/**
	 * POST to the server's URL. A redirect is never left to fetch, which would take the credential wherever it points:
	 * a 307 or 308 to the same server (scheme, host and port) is sent again there, method and body kept, as MCP needs
	 * (some servers add a trailing slash); anything else, another host above all, fails in pi-term's own words.
	 */
	private async post(body: string, token: string | undefined, signal: AbortSignal): Promise<Response> {
		const origin = new URL(this.config.url).origin;
		let url = this.config.url;
		for (let hops = 0; ; hops++) {
			let response: Response;
			try {
				response = await this.fetcher(url, { method: "POST", headers: this.headers(token), body, redirect: "manual", signal });
			} catch (error) {
				throw this.unreached(error);
			}
			if (response.status < 300 || response.status > 399) return response;
			await response.body?.cancel().catch(() => {});
			const location = response.headers.get("location");
			const target = location === null ? null : URL.parse(location, url);
			const same = target !== null && target.origin === origin;
			if ((response.status === 307 || response.status === 308) && same && hops < MAX_REDIRECTS) {
				url = target.href;
				continue;
			}
			throw new McpRefused(`${this.config.name}: HTTP ${response.status}: ${this.redirectRefused(response.status, target, same)}`);
		}
	}

	/** Why a redirect wasn't followed, in pi-term's words (a target's host or URL, parsed, is all of the server's it keeps). */
	private redirectRefused(status: number, target: URL | null, same: boolean): string {
		if (target === null) return "the server redirected the request without a usable Location, and PiTerm doesn't follow it";
		if (!same) return `the server redirected the request to another host (${target.host}), and PiTerm follows a redirect only to the same server, so the connector's URL may need updating in Settings`;
		if (status === 307 || status === 308) return `the server redirected the request more than ${MAX_REDIRECTS} times, and PiTerm stopped following it`;
		if (status === 301 || status === 302 || status === 303) return `the server redirected the request to ${target.href}, and following an HTTP ${status} would turn the POST into a GET, so PiTerm doesn't: set the connector's URL to ${target.href} in Settings`;
		return `the server answered with a redirect PiTerm doesn't follow; the connector's URL may need updating in Settings`;
	}

	/** The server not reached, or its answer not read whole: pi-term's words, with the runtime's reason's name only. */
	private unreached(error: unknown): McpRefused {
		const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
		return new McpRefused(`${this.config.name}: ${timeout ? `no answer within ${TIMEOUT_MS / 1000} s` : `couldn't reach the server (${error instanceof Error ? error.name : "error"})`}`);
	}

	private async rpc(method: string, params: unknown): Promise<unknown> {
		const id = this.nextId++;
		const signal = AbortSignal.timeout(TIMEOUT_MS);
		const send = (token: string | undefined) => this.post(JSON.stringify({ jsonrpc: "2.0", id, method, params }), token, signal);
		const token = await this.token();
		let response = await send(token);
		// An expired sign-in: once more, if renewing gives another token.
		if (response.status === 401 && token !== undefined) {
			const renewed = await this.token(token);
			if (renewed !== undefined && renewed !== token) {
				await response.body?.cancel();
				response = await send(renewed);
			}
		}
		const session = response.headers.get("mcp-session-id");
		if (session) this.session = session;
		let read: { bytes: Uint8Array; cut: boolean };
		try {
			read = await readCapped(response, MAX_BODY_BYTES);
		} catch (error) {
			throw this.unreached(error);
		}
		const { bytes, cut } = read;
		if (cut) throw new McpRefused(`${this.config.name}: the answer to ${method} was over ${MAX_BODY_BYTES / 1024 / 1024} MB, more than PiTerm reads`);
		const body = new TextDecoder().decode(bytes);
		// A web page's HTML says nothing useful in an error message.
		if (!response.ok) {
			const quoted = !/^\s*</.test(body) && body.trim() !== "";
			throw new McpHttpError(`${this.config.name}: HTTP ${response.status}${quoted ? ` ${body.slice(0, 200)}` : ""}`, response.status, response.headers.get("www-authenticate") ?? undefined, quoted);
		}
		const answer = rpcAnswer(body, response.headers.get("content-type") ?? "", id);
		if (answer === undefined) throw new McpRefused(`${this.config.name}: no answer to ${method}`);
		if (answer.error) throw new McpServerError(`${this.config.name}: ${String(answer.error.message ?? "error").slice(0, ERROR_CHARS)}`);
		return answer.result;
	}

	private async ready(): Promise<void> {
		if (this.initialized) return;
		await this.rpc("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "PiTerm", version: "1" } });
		const sent = await this.post(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), await this.token(), AbortSignal.timeout(TIMEOUT_MS)).catch(() => undefined);
		await sent?.body?.cancel().catch(() => {});
		this.initialized = true;
	}

	async listTools(): Promise<McpTool[]> {
		await this.ready();
		const tools: McpTool[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 10; page++) {
			const result = (await this.rpc("tools/list", cursor ? { cursor } : {})) as { tools?: McpTool[]; nextCursor?: string };
			tools.push(...(result.tools ?? []));
			cursor = result.nextCursor;
			if (!cursor) break;
		}
		return tools;
	}

	async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
		await this.ready();
		return (await this.rpc("tools/call", { name, arguments: args })) as McpCallResult;
	}
}

/** The configured servers (wrangler var MCP_SERVERS, a JSON list); entries that don't parse are skipped. */
export function parseServers(raw: string | undefined): McpServerConfig[] {
	if (!raw) return [];
	try {
		const list = JSON.parse(raw) as unknown[];
		return list.flatMap((s) => {
			const { name, url, token } = (s ?? {}) as Partial<McpServerConfig>;
			if (typeof name !== "string" || typeof url !== "string" || serverProblem(name, url) !== undefined) return [];
			return [{ name, url, ...(typeof token === "string" && /^[A-Z][A-Z0-9_]*$/.test(token) ? { token } : {}) }];
		});
	} catch {
		console.error("MCP_SERVERS is not a JSON list");
		return [];
	}
}
