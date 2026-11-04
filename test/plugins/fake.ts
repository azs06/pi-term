import { Type } from "typebox";
import { type AuthSpec, type Item, type Plugin, pluginTool, pluginWatch } from "../../src/plugins/types.ts";

/**
 * A plugin for tests only, never in the registry: one of each kind of endpoint (a priced read, a `{me}` read, a POST
 * read with its body checked, a write), a probe tool that sends whatever request it is given through `ctx.http` (so
 * tests can try what the host refuses), a read that caches, and two writes, one of which an agent may be always allowed.
 */

export const API = "https://api.fake.example";

export const API_KEY_AUTH: AuthSpec = { kind: "api-key", fields: { key: { env: "FAKE_KEY" } }, apply: (headers, secrets) => headers.set("x-api-key", secrets.key!) };

const probe = pluginTool({
	name: "fake_fetch",
	description: "Send one request (tests: anything, to see what the host refuses).",
	parameters: Type.Object({ url: Type.String(), method: Type.Optional(Type.String()), body: Type.Optional(Type.String()), headers: Type.Optional(Type.Record(Type.String(), Type.String())) }),
	effect: "read",
	async execute(args, ctx) {
		const response = await ctx.http(args.url, { method: args.method ?? "GET", ...(args.body === undefined ? {} : { body: args.body }), ...(args.headers === undefined ? {} : { headers: args.headers }) });
		return { text: JSON.stringify({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() }) };
	},
});

const items = pluginTool({
	name: "fake_items",
	description: "Read items by id.",
	parameters: Type.Object({ ids: Type.Array(Type.String()) }),
	effect: "read",
	async execute(args, ctx) {
		const found: Item[] = [];
		for (const id of args.ids) {
			const cached = ctx.cache.get<Item>(`item:${id}`);
			if (cached !== undefined) {
				found.push(cached);
				continue;
			}
			const response = await ctx.http(`${API}/v1/items/${encodeURIComponent(id)}`);
			if (!response.ok) return { refused: `item ${id}: HTTP ${response.status}` };
			const item = (await response.json()) as Item;
			ctx.cache.put(`item:${id}`, item);
			found.push(item);
		}
		return { items: found };
	},
});

const post = pluginTool({
	name: "fake_post",
	description: "Post text (twice, or two at once: try a second change in the same call).",
	parameters: Type.Object({ text: Type.String(), twice: Type.Optional(Type.Boolean()), together: Type.Optional(Type.Boolean()) }),
	effect: "write",
	approval: { what: () => "Post to Fake", note: (args) => (args.text.includes("http") ? "Has a link: $0.20" : undefined) },
	cost: (args) => (args.text.includes("http") ? 0.2 : 0.015),
	async execute(args, ctx) {
		const send = () => ctx.http(`${API}/v1/posts`, { method: "POST", body: JSON.stringify({ text: args.text }), headers: { "content-type": "application/json" } });
		if (args.together) {
			// Two at once: the budget holds however the requests are timed.
			const sent = await Promise.allSettled([send(), send()]);
			return { text: sent.map((each) => (each.status === "fulfilled" ? `posted: ${each.value.status}` : `refused: ${(each.reason as Error).message}`)).join("\n") };
		}
		const response = await send();
		if (args.twice) await send();
		return { text: `posted: ${response.status}` };
	},
});

const like = pluginTool({
	name: "fake_like",
	description: "Like an item.",
	parameters: Type.Object({ id: Type.String() }),
	effect: "write",
	approval: { what: (args) => `Like ${args.id} on Fake`, grantable: true },
	async execute(args, ctx) {
		await ctx.http(`${API}/v1/posts`, { method: "POST", body: JSON.stringify({ like: args.id }) });
		return { text: "liked" };
	},
});

/** New items in a feed (`GET /v1/items/feed`, a list of items), by id: those above the cursor, the highest id seen. */
export const feedWatch = pluginWatch({
	name: "feed",
	description: "new items in the feed",
	params: Type.Object({ topic: Type.Optional(Type.String()) }, { additionalProperties: false }),
	minEveryMinutes: 30,
	async read(_params, cursor, ctx) {
		const response = await ctx.http(`${API}/v1/items/feed`);
		if (!response.ok) throw new Error(`feed: HTTP ${response.status}`);
		const all = (await response.json()) as unknown;
		const items = Array.isArray(all) ? (all as Item[]) : [];
		const after = Number(cursor ?? 0);
		return { items: items.filter((item) => Number(item.id) > after), cursor: String(Math.max(after, ...items.map((item) => Number(item.id)))) };
	},
});

export function fakePlugin(auth: AuthSpec = API_KEY_AUTH, more: Partial<Plugin> = {}): Plugin {
	return {
		id: "fake",
		displayName: "Fake",
		summary: "a test integration",
		links: ["fake.example"],
		endpoints: [
			{ host: "api.fake.example", method: "GET", path: "/v1/items/*", effect: "read", cost: ({ items }) => items * 0.001 },
			{ host: "api.fake.example", method: "GET", path: "/v1/users/{me}/inbox", effect: "read" },
			{ host: "api.fake.example", method: "GET", path: "/v1/redirect", effect: "read" },
			{ host: "api.fake.example", method: "GET", path: "/v1/big", effect: "read" },
			// A read by POST: only with the host checking each body.
			{ host: "api.fake.example", method: "POST", path: "/v1/search", effect: "read", readOnly: (_url, body) => (JSON.parse(body ?? "{}") as { op?: string }).op === "search" },
			{ host: "api.fake.example", method: "POST", path: "/v1/posts", effect: "write" },
		],
		auth,
		tools: [probe, items, post, like],
		watches: [feedWatch],
		...more,
	};
}

/** Add integrations as the user does in Settings (`POST /plugins/<id>/add`): none is on until then. */
export async function addPlugins(stub: DurableObjectStub, ...ids: string[]): Promise<void> {
	for (const id of ids) {
		const response = await stub.fetch(`https://pi.example/plugins/${id}/add`, { method: "POST" });
		if (!response.ok) throw new Error(`adding ${id}: HTTP ${response.status} ${await response.text()}`);
	}
}

/**
 * Give integrations to the shared Scout (Settings' Used by, `PUT /plugins/<id>/use`), or with `use` to Main or each to
 * its own agent. Main uses an added one itself until then.
 */
export async function useBy(stub: DurableObjectStub, use: "main" | "shared" | "own", ...ids: string[]): Promise<void> {
	for (const id of ids) {
		const response = await stub.fetch(`https://pi.example/plugins/${id}/use`, { method: "PUT", body: JSON.stringify({ use }) });
		if (!response.ok) throw new Error(`${id} to ${use}: HTTP ${response.status} ${await response.text()}`);
	}
}

/**
 * Add every integration Settings lists (GET /plugins), as the user would, one by one; with `use`, given to it too
 * (`useBy`), all but those only Main may use (Gmail: `mainOnly`).
 */
export async function addAllPlugins(stub: DurableObjectStub, use?: "shared" | "own"): Promise<void> {
	const listed = (await (await stub.fetch("https://pi.example/plugins")).json()) as { plugins: { id: string; mainOnly?: boolean }[] };
	await addPlugins(stub, ...listed.plugins.map((plugin) => plugin.id));
	if (use !== undefined) await useBy(stub, use, ...listed.plugins.filter((plugin) => plugin.mainOnly !== true).map((plugin) => plugin.id));
}
