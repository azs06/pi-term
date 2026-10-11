/**
 * A small MCP client over Streamable HTTP (MCP 2025-06-18): initialize, list tools, call a tool. Answers come as JSON or
 * as a server-sent event stream; either way the JSON-RPC answer with the request's id is taken.
 */

export type McpServerConfig = {
	readonly name: string;
	readonly url: string;
	/** The name of the Worker secret holding this server's bearer token, if it needs one (MCP_SERVERS only). */
	readonly token?: string;
	/** Added in the app's Settings (src/mcp/store.ts) rather than listed in MCP_SERVERS. */
	readonly fromSettings?: boolean;
	/** The stored connector's revision: a client made for an older one is not reused. */
	readonly revision?: number;
};

/** Connector names: lower-case, short, usable in a URL path. */
export const SERVER_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** Why a server's name or URL can't be used, or undefined when both are fine. */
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
};

export type McpCallResult = { readonly content?: readonly { type: string; text?: string; [key: string]: unknown }[]; readonly isError?: boolean; readonly structuredContent?: unknown };

const PROTOCOL_VERSION = "2025-06-18";
const TIMEOUT_MS = 60_000;

/** Parse the JSON-RPC message answering `id` from a response body (JSON, or SSE `data:` lines). */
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
	) {
		super(message);
	}
}

export class McpClient {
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

	private async rpc(method: string, params: unknown): Promise<unknown> {
		const id = this.nextId++;
		const send = (token: string | undefined) =>
			this.fetcher(this.config.url, {
				method: "POST",
				headers: this.headers(token),
				body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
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
		const body = await response.text();
		// A web page's HTML says nothing useful in an error message.
		if (!response.ok) {
			throw new McpHttpError(`${this.config.name}: HTTP ${response.status}${/^\s*</.test(body) ? "" : ` ${body.slice(0, 200)}`}`, response.status, response.headers.get("www-authenticate") ?? undefined);
		}
		const answer = rpcAnswer(body, response.headers.get("content-type") ?? "", id);
		if (answer === undefined) throw new Error(`${this.config.name}: no answer to ${method}`);
		if (answer.error) throw new Error(`${this.config.name}: ${answer.error.message ?? "error"}`);
		return answer.result;
	}

	private async ready(): Promise<void> {
		if (this.initialized) return;
		await this.rpc("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "pi-term", version: "1" } });
		await this.fetcher(this.config.url, { method: "POST", headers: this.headers(await this.token()), body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }).catch(() => undefined);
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
