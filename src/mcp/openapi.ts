import { checkHost } from "../ticker/isolate.ts";
import { readCapped } from "../web/extension.ts";
import { McpRefused, type McpServerConfig } from "./client.ts";

/**
 * An API's OpenAPI 3 description (JSON), for its connector's `docs` tool (src/mcp/api.ts): its operations by words, and
 * one's parameters and body with what they refer to filled in. Paths are given as the `get` and `send` tools take them,
 * under the address the user gave, whatever server the description names.
 */

type Json = Record<string, unknown>;
type Operation = { readonly method: string; readonly path: string; readonly about: string; readonly spec: Json; readonly shared: readonly unknown[] };
export type Docs = { readonly root: Json; readonly operations: readonly Operation[] };

const DOCS_BYTES = 3 * 1024 * 1024;
const DOCS_MS = 20_000;
const KEEP_MS = 10 * 60_000;
const MAX_REDIRECTS = 3;
const METHODS = ["get", "post", "put", "patch", "delete"] as const;
const LISTED = 40;
/** How deep, and how many values in all, a detail fills in: a schema may refer to itself. */
const DEPTH = 12;
const VALUES = 1_500;

const object = (value: unknown): Json | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined);
const line = (value: unknown, chars: number) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, chars) : "");

/** The last description read, only one: they are large, and a chat uses one API at a time. */
let kept: { readonly key: string; readonly at: number; readonly docs: Docs } | undefined;

/** Read a description, following redirects anywhere public: no key goes with it. */
async function fetchDocs(link: string, name: string, fetcher: typeof fetch): Promise<string> {
	const signal = AbortSignal.timeout(DOCS_MS);
	let url = new URL(link);
	for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
		if (url.protocol !== "https:") break;
		try {
			checkHost(url.hostname);
		} catch {
			break;
		}
		let response: Response;
		let read: { bytes: Uint8Array; cut: boolean };
		try {
			response = await fetcher(url.href, { headers: { accept: "application/json", "user-agent": "PiTerm" }, redirect: "manual", signal });
			read = await readCapped(response, DOCS_BYTES);
		} catch {
			throw new McpRefused(`${name}: couldn't read its OpenAPI link`);
		}
		const next = response.status >= 300 && response.status < 400 ? URL.parse(response.headers.get("location") ?? "", url) : null;
		if (next !== null) {
			url = next;
			continue;
		}
		if (!response.ok) throw new McpRefused(`${name}: its OpenAPI link answered HTTP ${response.status}`);
		if (read.cut) throw new McpRefused(`${name}: its OpenAPI description is over ${DOCS_BYTES / 1024 / 1024} MB, more than PiTerm reads`);
		return new TextDecoder().decode(read.bytes);
	}
	throw new McpRefused(`${name}: its OpenAPI link redirects somewhere PiTerm doesn't follow`);
}

/** An operation's path under the connector's address, or undefined for one outside it. */
function pathUnder(path: string, server: URL | null, base: URL): string | undefined {
	if (server === null || server.origin !== base.origin) return path;
	const under = base.pathname.replace(/\/+$/, "");
	const full = `${server.pathname.replace(/\/+$/, "")}${path}`;
	return full.startsWith(`${under}/`) ? full.slice(under.length) : undefined;
}

export function parseDocs(text: string, link: string, config: McpServerConfig): Docs {
	let root: Json | undefined;
	try {
		root = object(JSON.parse(text));
	} catch {}
	if (root === undefined || typeof root.openapi !== "string" || !root.openapi.startsWith("3.") || object(root.paths) === undefined) {
		throw new McpRefused(`${config.name}: its OpenAPI link isn't an OpenAPI 3 description in JSON`);
	}
	const listed = Array.isArray(root.servers) ? object(root.servers[0])?.url : undefined;
	const server = typeof listed === "string" && !listed.includes("{") ? URL.parse(listed, link) : null;
	const operations: Operation[] = [];
	for (const [raw, value] of Object.entries(root.paths as Json)) {
		const item = object(value);
		const path = pathUnder(raw, server, new URL(config.url));
		if (item === undefined || path === undefined) continue;
		for (const method of METHODS) {
			const spec = object(item[method]);
			if (spec === undefined) continue;
			operations.push({ method: method.toUpperCase(), path, about: line(spec.summary, 150) || line(spec.description, 150) || line(spec.operationId, 150), spec, shared: Array.isArray(item.parameters) ? item.parameters : [] });
		}
	}
	return { root, operations };
}

export async function loadDocs(link: string, config: McpServerConfig, fetcher: typeof fetch, now = Date.now()): Promise<Docs> {
	const key = `${link}\n${config.url}`;
	if (kept?.key === key && now - kept.at < KEEP_MS) return kept.docs;
	const docs = parseDocs(await fetchDocs(link, config.name, fetcher), link, config);
	kept = { key, at: now, docs };
	return docs;
}

/** The operations every word of `search` is in (method, path, what it does, its tags), one a line. */
export function searchDocs(docs: Docs, search: string): string {
	const words = search.toLowerCase().split(/\s+/).filter(Boolean);
	const found = docs.operations.filter((each) => {
		const text = `${each.method} ${each.path} ${each.about} ${line(each.spec.description, 500)} ${JSON.stringify(each.spec.tags ?? "")}`.toLowerCase();
		return words.every((word) => text.includes(word));
	});
	if (found.length === 0) return `No operation matches, of ${docs.operations.length}: try fewer words.`;
	const more = found.length > LISTED ? `\n… ${found.length - LISTED} more: add words to narrow it.` : "";
	return `${found
		.slice(0, LISTED)
		.map((each) => `${each.method} ${each.path}${each.about ? `: ${each.about}` : ""}`)
		.join("\n")}${more}`;
}

/** What a `#/…` reference in the description points at. */
function pointed(root: Json, ref: string): unknown {
	if (!ref.startsWith("#/")) return undefined;
	let at: unknown = root;
	for (const part of ref.slice(2).split("/")) {
		const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
		const holder = object(at);
		if (holder === undefined || !Object.hasOwn(holder, key)) return undefined;
		at = holder[key];
	}
	return at;
}

/** A value with its references filled in, each at most once on the way down, within `left` values in all. */
function filled(root: Json, value: unknown, left: { count: number }, seen: readonly string[] = [], depth = 0): unknown {
	if (typeof value !== "object" || value === null) return value;
	if (depth > DEPTH || left.count-- <= 0) return "…";
	if (Array.isArray(value)) return value.map((each) => filled(root, each, left, seen, depth + 1));
	const ref = (value as Json).$ref;
	if (typeof ref === "string") return seen.includes(ref) ? `(${ref}, as above)` : filled(root, pointed(root, ref), left, [...seen, ref], depth + 1);
	return Object.fromEntries(Object.entries(value).flatMap(([key, each]) => (key === "examples" || key.startsWith("x-") ? [] : [[key, filled(root, each, left, seen, depth + 1)]])));
}

export function operationDetail(docs: Docs, asked: string): string {
	const [method = "", path = ""] = asked.trim().split(/\s+/);
	const found = docs.operations.find((each) => each.method === method.toUpperCase() && each.path === path);
	if (found === undefined) return `There is no operation ${asked.slice(0, 200)}: give it as docs search lists it, "GET /items/{id}".`;
	const { spec } = found;
	const responses = Object.fromEntries(Object.entries(object(spec.responses) ?? {}).filter(([status]) => status.startsWith("2")));
	const left = { count: VALUES };
	const shown = { description: line(spec.description, 1_500) || undefined, parameters: [...found.shared, ...(Array.isArray(spec.parameters) ? spec.parameters : [])], body: spec.requestBody, answers: responses };
	return `${found.method} ${found.path}${found.about ? `: ${found.about}` : ""}\n${JSON.stringify(filled(docs.root, shown, left))}`;
}
