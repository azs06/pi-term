import { checkHost } from "../ticker/isolate.ts";
import { readCapped } from "../web/extension.ts";
import { type ApiSettings, type ConnectorClient, type McpCallResult, McpClient, McpHttpError, McpRefused, type McpServerConfig, type McpTool, serverProblem } from "./client.ts";
import { type Docs, loadDocs, operationDetail, searchDocs } from "./openapi.ts";

/**
 * A web API the user added in Settings, as a connector: no MCP server, only its address, a key and maybe an OpenAPI
 * description. The `mcp` tool reaches it like any server, through tools of pi-term's own: `get`, `send`, `delete` and,
 * with a description, `docs`. So its cards, its Ask first switch, the agents given it and the untrusted mark on what it
 * returns are a connector's (src/mcp/extension.ts). What differs is held here and in src/approvals/: a request never
 * leaves the address the user gave, the agent chooses no header, and `send` and `delete` ask every time, since one
 * "always allow" would cover every change the key can make.
 */

/** Tests shorten it. */
export const apiTiming = { fetchMs: 30_000 };
/** Most of an answer read: the model is shown its first 30,000 characters (src/mcp/extension.ts). */
const ANSWER_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;
/** A shorter key isn't blanked in an answer: it would turn up in ordinary words. */
const BLANKED_CHARS = 6;
const PATH_CHARS = 2_000;
/** Headers a key can't be sent in: pi-term or fetch sets them, or they change where or how the request goes. */
const TAKEN_HEADERS = new Set(["host", "content-length", "content-type", "transfer-encoding", "connection", "accept", "user-agent", "cookie", "upgrade", "te", "trailer", "expect"]);

const PATH = { type: "string", description: "The path under the API's address, starting with /" };
const QUERY = { type: "object", description: "Query parameters: text, numbers, booleans, or lists of them", additionalProperties: true };

const TOOLS: readonly McpTool[] = [
	{ name: "get", description: "Read from the API (GET).", inputSchema: { type: "object", properties: { path: PATH, query: QUERY }, required: ["path"], additionalProperties: false }, annotations: { readOnlyHint: true } },
	{
		name: "send",
		description: "Create or change something (POST, PUT or PATCH), with a JSON body.",
		inputSchema: { type: "object", properties: { method: { enum: ["POST", "PUT", "PATCH"] }, path: PATH, query: QUERY, body: { description: "The JSON body" } }, required: ["method", "path"], additionalProperties: false },
		alwaysAsks: true,
	},
	{ name: "delete", description: "Delete something (DELETE).", inputSchema: { type: "object", properties: { path: PATH, query: QUERY }, required: ["path"], additionalProperties: false }, annotations: { destructiveHint: true }, alwaysAsks: true },
];
const DOCS_TOOL: McpTool = {
	name: "docs",
	description: "Look up what the API can do: search its operations by words, or give one (GET /items/{id}) for its parameters and body.",
	inputSchema: { type: "object", properties: { search: { type: "string" }, operation: { type: "string" } }, additionalProperties: false },
	annotations: { readOnlyHint: true },
};

export const apiTools = (api: ApiSettings): McpTool[] => (api.docs === undefined ? [...TOOLS] : [...TOOLS, DOCS_TOOL]);

function publicHost(url: string, what: string, own: readonly string[]): string | undefined {
	try {
		checkHost(new URL(url).hostname, own);
		return undefined;
	} catch {
		return `${what} is a local or private address, or PiTerm itself`;
	}
}

/** Why an API can't be added as given, or undefined. `own`: pi-term's own hosts. */
export function apiProblem(name: string, url: string, api: ApiSettings, key: string, own: readonly string[]): string | undefined {
	const problem = serverProblem(name, url) ?? publicHost(url, "the API's address", own);
	if (problem !== undefined) return problem;
	const base = new URL(url);
	if (base.search !== "" || base.hash !== "") return "the API's address can't have a ? or # part";
	if (api.header !== undefined && (!/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(api.header) || TAKEN_HEADERS.has(api.header.toLowerCase()))) return `a key can't be sent in a header named ${JSON.stringify(api.header)}`;
	if (api.header !== undefined && key === "") return "a header needs a key to send in it";
	if (key !== "" && !/^[\x20-\x7e]+$/.test(key)) return "the key has a line break or a character a header can't carry";
	if (api.docs !== undefined) return serverProblem(name, api.docs) === undefined ? publicHost(api.docs, "the OpenAPI link", own) : "the OpenAPI link must be an https:// URL without a password in it";
	return undefined;
}

export type ApiRequest = { readonly method: string; readonly url: URL; readonly body?: string };

const refuse = (config: McpServerConfig, why: string): never => {
	throw new McpRefused(`${config.name}: ${why}`);
};

const basePath = (config: McpServerConfig) => new URL(config.url).pathname.replace(/\/+$/, "");

/** Whether a URL is under the API's address: its origin, and its path as a whole segment (/v1 isn't /v10). */
function under(config: McpServerConfig, url: URL): boolean {
	const base = basePath(config);
	return url.origin === new URL(config.url).origin && (url.pathname === base || url.pathname.startsWith(`${base}/`));
}

/** A segment that a server decoding it (once more than the URL parser does) could take as a step up. */
function stepsUp(path: string): boolean {
	let text = path;
	for (let i = 0; i < 3; i++) {
		if (text.split(/[/\\]/).some((segment) => segment === ".." || segment.startsWith("..;"))) return true;
		try {
			const next = decodeURIComponent(text);
			if (next === text) return false;
			text = next;
		} catch {
			return false;
		}
	}
	// Still encoded after three rounds: nothing honest is.
	return true;
}

/**
 * The request a tool's arguments make, as its card shows it and as it is sent: the same function, so they can't differ.
 * Throws `McpRefused` for arguments that don't fit, or a path that would leave the API's address.
 */
export function apiRequest(config: McpServerConfig, tool: string, args: Readonly<Record<string, unknown>>): ApiRequest {
	const known = TOOLS.find((each) => each.name === tool) ?? refuse(config, `there is no tool ${tool.slice(0, 100)}: list its tools`);
	const allowed = Object.keys((known.inputSchema as { properties: object }).properties);
	const extra = Object.keys(args).find((key) => !allowed.includes(key));
	if (extra !== undefined) refuse(config, `${tool} takes ${allowed.join(", ")}, not ${extra.slice(0, 100)}`);
	const { path, query } = args;
	if (typeof path !== "string" || !path.startsWith("/") || path.length > PATH_CHARS) return refuse(config, `path must start with / and be at most ${PATH_CHARS} characters`);
	if (/[\u0000-\u0020\u007f\\#?]/.test(path)) return refuse(config, "path can't have a space, \\, # or ?: encode them, and give query parameters in query");
	if (stepsUp(path)) return refuse(config, "path can't go up with ..");
	const url = new URL(`${new URL(config.url).origin}${basePath(config)}${path}`);
	if (!under(config, url)) return refuse(config, "path leaves the API's address");
	if (query !== undefined) {
		if (typeof query !== "object" || query === null || Array.isArray(query)) return refuse(config, "query must be an object");
		for (const [key, value] of Object.entries(query)) {
			for (const each of Array.isArray(value) ? value : [value]) {
				if (typeof each !== "string" && typeof each !== "number" && typeof each !== "boolean") return refuse(config, `query ${key.slice(0, 100)} must be text, a number, a boolean, or a list of them`);
				url.searchParams.append(key, String(each));
			}
		}
	}
	if (tool !== "send") return { method: tool === "get" ? "GET" : "DELETE", url };
	const method = args.method;
	if (method !== "POST" && method !== "PUT" && method !== "PATCH") return refuse(config, "method must be POST, PUT or PATCH");
	return { method, url, ...(args.body === undefined ? {} : { body: JSON.stringify(args.body) }) };
}

const textual = (type: string) => type === "" || /^text\/|json|xml|javascript|x-www-form-urlencoded|csv|yaml/i.test(type);

export class ApiClient implements ConnectorClient {
	private readonly api: ApiSettings;

	constructor(
		readonly config: McpServerConfig,
		private readonly key: () => Promise<string | undefined>,
		private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
	) {
		this.api = config.api ?? {};
	}

	async listTools(): Promise<McpTool[]> {
		return apiTools(this.api);
	}

	/** The API's description, read without the key: it may be on another host. */
	docs(): Promise<Docs> {
		if (this.api.docs === undefined) return refuse(this.config, "it has no OpenAPI link");
		return loadDocs(this.api.docs, this.config, this.fetcher);
	}

	async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult & { effectUnconfirmed?: true }> {
		if (name === "docs" && this.api.docs !== undefined) {
			const docs = await this.docs();
			const text = typeof args.operation === "string" ? operationDetail(docs, args.operation) : searchDocs(docs, typeof args.search === "string" ? args.search : "");
			return { content: [{ type: "text", text }] };
		}
		const request = apiRequest(this.config, name, args);
		const key = await this.key();
		const { response, bytes, cut } = await this.send(request, key);
		// Its words aren't kept: the extension says to ask the user for another key.
		if (response.status === 401) throw new McpHttpError(`${this.config.name}: HTTP 401`, 401);
		const type = (response.headers.get("content-type") ?? "").slice(0, 100);
		let text = textual(type) ? new TextDecoder().decode(bytes) : `[${bytes.byteLength} bytes that aren't text]`;
		// An API that echoes its request would hand the key to the model.
		const blank = (words: string) => (key !== undefined && key.length >= BLANKED_CHARS ? words.replaceAll(key, "[the key]") : words);
		text = blank(text);
		const next = response.headers.get("link");
		const head = [`HTTP ${response.status}${type ? ` ${type}` : ""}`, ...(next ? [`Link: ${blank(next).slice(0, 1_000)}`] : [])].join("\n");
		return { content: [{ type: "text", text: `${head}\n\n${text}${cut ? "\n[… the answer was over 2 MB: only its start was read]" : ""}` }], ...(!response.ok && { isError: true }),
			...(request.method !== "GET" && (response.status === 408 || response.status >= 500) && { effectUnconfirmed: true }) };
	}

	/** Sent once, never again on its own: a change whose answer is lost may have been made. */
	private async send(request: ApiRequest, key: string | undefined): Promise<{ response: Response; bytes: Uint8Array; cut: boolean }> {
		const headers: Record<string, string> = { accept: "application/json, text/*;q=0.9, */*;q=0.5", "user-agent": "PiTerm", ...(request.body === undefined ? {} : { "content-type": "application/json" }) };
		if (key) headers[this.api.header ?? "authorization"] = this.api.header === undefined ? `Bearer ${key}` : key;
		const signal = AbortSignal.timeout(apiTiming.fetchMs);
		let url = request.url;
		for (let hops = 0; ; hops++) {
			let response: Response;
			let read: { bytes: Uint8Array; cut: boolean };
			try {
				response = await this.fetcher(url.href, { method: request.method, headers, ...(request.body === undefined ? {} : { body: request.body }), redirect: "manual", signal });
				if (response.status < 300 || response.status > 399 || response.status === 304) {
					read = await readCapped(response, ANSWER_BYTES);
					return { response, ...read };
				}
			} catch (error) {
				const late = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
				const maybe = request.method === "GET" ? "" : ". The change may have been made anyway: check before sending it again";
				return refuse(this.config, `${late ? `no answer within ${apiTiming.fetchMs / 1000} s` : `couldn't reach the API (${error instanceof Error ? error.name : "error"})`}${maybe}`);
			}
			await response.body?.cancel().catch(() => {});
			const location = response.headers.get("location");
			const target = location === null ? null : URL.parse(location, url);
			// The key goes along, so only a read, and only within the address the user gave.
			if (request.method !== "GET" || target === null || !under(this.config, target) || hops >= MAX_REDIRECTS) {
				return refuse(this.config, `HTTP ${response.status}: the API redirected the request${target === null || under(this.config, target) ? "" : ` outside its address (${target.host})`}, and PiTerm didn't follow it`);
			}
			url = target;
		}
	}
}

/** The client a connector is reached with: an API's own, or an MCP server's. */
export function connectorClient(config: McpServerConfig, token: (refused?: string) => Promise<string | undefined>, fetcher?: typeof fetch): ConnectorClient {
	return config.api === undefined ? new McpClient(config, token, fetcher) : new ApiClient(config, () => token(), fetcher);
}
