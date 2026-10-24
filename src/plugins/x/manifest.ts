import { Type } from "typebox";
import { type Item, type Plugin, pluginTool, pluginWatch, type ToolCtx, type ToolOutput } from "../types.ts";
import { API, byId, clamp, getJson, handlesIn, hasLink, ID, itemsOf, LINK_POST_USD, OWNED_READ_USD, POST_FIELDS, POST_READ_USD, POST_USD, postUrl, REPLY_USD, rateHeaders, type XPage, type XPost, XError, type XUser } from "./api.ts";

/**
 * X, as the user's own account: their mentions, a post with the replies under it, and search; and, once the user allows
 * posting, a post or a reply each time they approve it. Every request is billed by the post (an estimate of each feeds
 * the meter and the daily spend stop, $1 by default), so reads are narrow and capped. The sign-in asks for the reading
 * scopes, and for tweet.write only once posting is allowed.
 */

/** Posts X gives per request at most, and at least for mentions (5) and for search (10). */
const X_MAX = 100;
const MENTIONS_MIN = 5;
const SEARCH_MIN = 10;
/** Most posts a search reads unless Settings say otherwise. */
export const SEARCH_DEFAULT = 10;
/** Mentions a watch's first look gives (what is there now); pages of X_MAX a later look reads at most. */
export const WATCH_FIRST = MENTIONS_MIN;
export const WATCH_PAGES = 3;
/** X's search covers the last seven days, and a query is at most this long. */
const QUERY_CHARS = 512;

/** A refusal for what X answered, else the tool's output. */
async function answered(work: () => Promise<ToolOutput>): Promise<ToolOutput> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof XError) return { refused: error.message };
		throw error;
	}
}

/** The signed-in account's id: mentions are read under it (the host lets them be read under no other), and replies checked against it. */
function me(ctx: ToolCtx): string {
	if (ctx.me === undefined || !ID.test(ctx.me)) throw new XError("X doesn't know which account is signed in yet: the user presses Check under Settings → Connectors → X");
	return ctx.me;
}

const query = (params: Record<string, string>) => new URLSearchParams({ ...params, ...POST_FIELDS });

/**
 * A mention's estimated price: an Owned Read ($0.001) only when the signed-in account owns the developer app the
 * client id is from, which pi-term can't see, so only once Settings say so; else what any other post costs.
 */
const mentionUsd = (settings: Readonly<Record<string, unknown>>) => (settings.ownsApp === true ? OWNED_READ_USD : POST_READ_USD);

const mentions = pluginTool({
	name: "x_mentions",
	description: `Posts on X that mention the user's account, newest first, each with its author, when, its counts, and what it replies to. About $${OWNED_READ_USD} a post when that account owns the X app, else $${POST_READ_USD}.`,
	parameters: Type.Object({
		limit: Type.Optional(Type.Integer({ description: `How many (${MENTIONS_MIN}-${X_MAX}, default 10)`, minimum: MENTIONS_MIN, maximum: X_MAX })),
		since_id: Type.Optional(Type.String({ description: "Only those newer than this post's id", pattern: ID.source })),
	}),
	effect: "read",
	execute: (args, ctx) =>
		answered(async () => {
			const params = { max_results: String(clamp(args.limit, MENTIONS_MIN, X_MAX, 10)), ...(args.since_id === undefined ? {} : { since_id: args.since_id }) };
			const page = await getJson<XPage>(ctx, `${API}/users/${me(ctx)}/mentions?${query(params)}`);
			const items = itemsOf(page);
			return { items, ...(items.length === 0 ? { text: "No mentions." } : {}) };
		}),
});

const lookup = pluginTool({
	name: "x_post_lookup",
	description: `One post on X by id, with its text in full, then the newest replies in its conversation (X's search reaches back seven days only). About $${POST_READ_USD} a post, the replies included.`,
	parameters: Type.Object({
		id: Type.String({ description: "The post's id (the number at the end of its x.com/<user>/status/ link)", pattern: ID.source }),
		replies: Type.Optional(Type.Integer({ description: `How many replies (0 for none, else ${SEARCH_MIN}-${X_MAX}: X gives no fewer; default 0)`, minimum: 0, maximum: X_MAX })),
	}),
	effect: "read",
	// Both requests are priced per post: the endpoints' estimates would count each post twice.
	cost: (_args, { items }) => items * POST_READ_USD,
	execute: (args, ctx) =>
		answered(async () => {
			const found = await getJson<XPage>(ctx, `${API}/tweets?${query({ ids: args.id })}`);
			const post = found.data?.[0];
			if (post === undefined) return { refused: `X has no post ${args.id} that this account can see${found.errors?.[0]?.detail ? ` (${found.errors[0].detail.slice(0, 200)})` : ""}` };
			const items = itemsOf(found);
			if ((args.replies ?? 0) === 0) return { items };
			const conversation = post.conversation_id !== undefined && ID.test(post.conversation_id) ? post.conversation_id : post.id;
			let replies: XPage;
			try {
				replies = await getJson<XPage>(ctx, `${API}/tweets/search/recent?${query({ query: `conversation_id:${conversation}`, max_results: String(clamp(args.replies, SEARCH_MIN, X_MAX, SEARCH_MIN)), sort_order: "recency" })}`);
			} catch (error) {
				// The post was read (and billed): it comes back, so it is counted toward the day's spend, with why the replies
				// weren't (X's answer, a limit or the spend stop reached).
				return { items, text: `Its replies couldn't be read: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}` };
			}
			const more = itemsOf(replies).filter((reply) => reply.id !== post.id);
			return { items: [...items, ...more], ...(more.length === 0 ? { text: "No replies in the last seven days." } : {}) };
		}),
});

const search = pluginTool({
	name: "x_search",
	description: `Search the last seven days of posts on X with X's query syntax (words, "a phrase", from:user, -is:retweet, lang:en). The query is sent to X. About $${POST_READ_USD} a post: it reads at most what Settings allow (${SEARCH_DEFAULT} unless changed).`,
	parameters: Type.Object({
		query: Type.String({ description: "What to search for", minLength: 1, maxLength: QUERY_CHARS }),
		sort: Type.Optional(Type.Union([Type.Literal("recency"), Type.Literal("relevancy")], { description: "recency (default), the newest first, or relevancy" })),
		limit: Type.Optional(Type.Integer({ description: `How many posts (${SEARCH_MIN}-${X_MAX}; never more than Settings allow)`, minimum: SEARCH_MIN, maximum: X_MAX })),
	}),
	effect: "read",
	execute: (args, ctx) =>
		answered(async () => {
			const most = clamp(ctx.settings.searchMax, SEARCH_MIN, X_MAX, SEARCH_DEFAULT);
			const params = { query: args.query, max_results: String(clamp(args.limit, SEARCH_MIN, most, most)), sort_order: args.sort ?? "recency" };
			const page = await getJson<XPage>(ctx, `${API}/tweets/search/recent?${query(params)}`);
			const items = itemsOf(page);
			return { items, ...(items.length === 0 ? { text: "Nothing found in the last seven days." } : {}) };
		}),
});

/** What a post costs to send: one with a link (or what X may take for one) far more than any other, then a reply. */
const postUsd = (args: { readonly text: string; readonly reply_to?: string }) => (hasLink(args.text) ? LINK_POST_USD : args.reply_to !== undefined ? REPLY_USD : POST_USD);

/** X's own page to write the same post by hand, filled in (a reply under its post): nothing is sent until the user sends it. */
const intentUrl = (args: { readonly text: string; readonly reply_to?: string }) => `https://x.com/intent/post?${new URLSearchParams({ text: args.text, ...(args.reply_to === undefined ? {} : { in_reply_to: args.reply_to }) })}`;

/**
 * Why X wouldn't take this reply from an app, or undefined: X lets one reply only where it was summoned (the post is the
 * user's own, or mentions, quotes or replies to them), and @mention only people already in that conversation. Read
 * from the post replied to (its author, mentions and what it quotes or answers, expanded in the same request).
 */
function unsummoned(parent: XPost, page: XPage, me: string, text: string): string | undefined {
	const users = page.includes?.users ?? [];
	const named = new Map(users.flatMap((user) => (user.username === undefined ? [] : [[user.username.toLowerCase(), user.id] as const])));
	const mentions = parent.entities?.mentions ?? [];
	const quoted = (parent.referenced_tweets ?? []).filter((ref) => ref.type === "quoted").map((ref) => page.includes?.tweets?.find((post) => post.id === ref.id));
	const summoned =
		parent.author_id === me ||
		parent.in_reply_to_user_id === me ||
		mentions.some((mention) => mention.id === me || (mention.username !== undefined && named.get(mention.username.toLowerCase()) === me)) ||
		quoted.some((post) => post?.author_id === me);
	if (!summoned) return `X lets an app reply only to the user's own posts and to posts that mention, quote or reply to them; post ${parent.id} does none of those, so it wasn't sent`;
	// Who is in the conversation already: the post's author, whom it mentions, answers or quotes, and the user.
	const ids = new Set([parent.author_id, parent.in_reply_to_user_id, me, ...mentions.map((mention) => mention.id), ...quoted.map((post) => post?.author_id)]);
	const inThread = new Set([...users.filter((user) => ids.has(user.id)).flatMap((user) => (user.username === undefined ? [] : [user.username.toLowerCase()])), ...mentions.flatMap((mention) => (mention.username === undefined ? [] : [mention.username.toLowerCase()]))]);
	const added = handlesIn(text).filter((handle) => !inThread.has(handle));
	if (added.length > 0) return `X lets an app's reply @mention only people already in the conversation, and ${added.map((handle) => `@${handle}`).join(", ")} ${added.length === 1 ? "isn't" : "aren't"}, so it wasn't sent`;
	return undefined;
}

const post = pluginTool({
	name: "x_post",
	description: `Post on X as the user, or reply to a post (reply_to): each one waits for the user's approval of its text first. X lets an app reply only to the user's own posts and to posts that mention, quote or reply to them, and @mention only people already in that conversation; otherwise nothing is sent, and the user gets a link to post it by hand. About $${POST_USD} a post and $${REPLY_USD} a reply, but $${LINK_POST_USD} with a link in it.`,
	parameters: Type.Object({
		// No maxLength: X counts a post's length its own way (a link is 23, some characters 2), and refuses one too long.
		text: Type.String({ description: "The post's text, exactly as it is to appear", minLength: 1 }),
		reply_to: Type.Optional(Type.String({ description: "The id of the post this replies to (the number at the end of its x.com/<user>/status/ link)", pattern: ID.source })),
	}),
	effect: "write",
	writes: 1,
	approval: {
		what: (args) => (args.reply_to === undefined ? "Post on X" : "Reply on X"),
		note: (args) =>
			[
				args.reply_to === undefined ? undefined : `Replying to ${postUrl(args.reply_to)}`,
				hasLink(args.text) ? `Has a link (or what X may take for one): this post costs $${LINK_POST_USD.toFixed(2)}` : `Costs $${postUsd(args).toFixed(3)}`,
			]
				.filter(Boolean)
				.join("\n"),
		// Every post asks: none may be always allowed.
		grantable: false,
	},
	// The post replied to is read first ($0.005); the post itself only once it went out.
	cost: (args, { writes }) => (args.reply_to === undefined ? 0 : POST_READ_USD) + (writes > 0 ? postUsd(args) : 0),
	handoff: intentUrl,
	execute: (args, ctx) =>
		answered(async () => {
			const owner = me(ctx);
			if (args.reply_to !== undefined) {
				const fields = { ids: args.reply_to, "tweet.fields": "author_id,conversation_id,in_reply_to_user_id,referenced_tweets,entities", expansions: "author_id,in_reply_to_user_id,entities.mentions.username,referenced_tweets.id.author_id", "user.fields": "username" };
				const found = await getJson<XPage>(ctx, `${API}/tweets?${new URLSearchParams(fields)}`);
				const parent = found.data?.find((each) => each.id === args.reply_to);
				if (parent === undefined) return { refused: `X has no post ${args.reply_to} that this account can see, so nothing was sent` };
				const why = unsummoned(parent, found, owner, args.text);
				if (why !== undefined) return { refused: why };
			}
			const response = await ctx.http(`${API}/tweets`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ text: args.text, ...(args.reply_to === undefined ? {} : { reply: { in_reply_to_tweet_id: args.reply_to } }) }),
			});
			const body = (await response.json().catch(() => undefined)) as { data?: { id?: string }; title?: string; detail?: string } | undefined;
			const said = body?.detail ?? body?.title ? `: ${String(body?.detail ?? body?.title).slice(0, 300)}` : "";
			// A timeout or X's own failure may come after the post was made: never said to be refused, nor offered again.
			if (response.status === 408 || response.status >= 500) return { refused: `X answered HTTP ${response.status}${said}, so it may have been posted anyway: the user looks on x.com before posting it again` };
			if (!response.ok) return { refused: `X refused it (HTTP ${response.status})${said}` };
			const id = body?.data?.id;
			return { text: id !== undefined && ID.test(id) ? `Posted: ${postUrl(id)}` : `X took it (HTTP ${response.status}) but gave no post id: look on x.com` };
		}),
});

/**
 * Where the mentions watch is: the newest mention it has shown (`since`), and, while a burst bigger than one look is
 * being read, the oldest it has shown of it (`until`) and the newest of all (`newest`). Kept as the bare id, or as JSON
 * while a burst is read.
 */
type MentionsCursor = { readonly since: string; readonly until?: string; readonly newest?: string };

function mentionsCursor(cursor: string | undefined): MentionsCursor | undefined {
	if (cursor === undefined) return undefined;
	if (ID.test(cursor)) return { since: cursor };
	try {
		const { since, until, newest } = JSON.parse(cursor) as Record<string, unknown>;
		if (typeof since === "string" && ID.test(since) && typeof until === "string" && ID.test(until) && typeof newest === "string" && ID.test(newest)) return { since, until, newest };
	} catch {}
	return undefined;
}

/**
 * New mentions of the user's account, for a scheduled check: its first look gives the newest few (what is there now);
 * each later one what came since the newest it saw (`since_id`), page after page (WATCH_PAGES at most). X gives the
 * newest first, so when more came than one look reads (or a later page fails), the look keeps where it got to and the
 * next reads on below it (`until_id`), down to where the burst began, before it moves on past the burst: nothing in
 * it is skipped, only shown later.
 */
const newMentions = pluginWatch({
	name: "mentions",
	description: "new posts on X that mention the user's account: no params",
	params: Type.Object({}, { additionalProperties: false }),
	minEveryMinutes: 15,
	async read(_params, cursor, ctx) {
		const at = mentionsCursor(cursor);
		if (at === undefined) {
			const found = await getJson<XPage>(ctx, `${API}/users/${me(ctx)}/mentions?${query({ max_results: String(WATCH_FIRST) })}`);
			const items = itemsOf(found);
			const newest = [found.meta?.newest_id, ...items.map((item) => item.id)].filter((id): id is string => id !== undefined && ID.test(id)).sort(byId).at(-1);
			return { items, ...(newest === undefined ? {} : { cursor: newest }) };
		}
		const items: Item[] = [];
		let next: string | undefined;
		let more = false;
		for (let page = 0; page < WATCH_PAGES; page++) {
			const params = { max_results: String(X_MAX), since_id: at.since, ...(at.until === undefined ? {} : { until_id: at.until }), ...(next === undefined ? {} : { pagination_token: next }) };
			let found: XPage;
			try {
				found = await getJson<XPage>(ctx, `${API}/users/${me(ctx)}/mentions?${query(params)}`);
			} catch (error) {
				// The first page failing is the look failing (or a limit reached); a later one keeps what came before it.
				if (page === 0) throw error;
				more = true;
				break;
			}
			items.push(...itemsOf(found).filter((item) => byId(item.id, at.since) > 0 && (at.until === undefined || byId(item.id, at.until) < 0)));
			next = found.meta?.next_token;
			if (next === undefined || (found.data ?? []).length === 0) break;
			if (page === WATCH_PAGES - 1) more = true;
		}
		const ids = items.map((item) => item.id).sort(byId);
		const newest = [at.newest ?? at.since, ...ids].sort(byId).at(-1)!;
		// Read to where the burst began: past it all at once. Else on below the oldest shown, next look.
		if (!more || ids.length === 0) return { items, cursor: newest };
		return { items, cursor: JSON.stringify({ since: at.since, until: ids[0], newest } satisfies MentionsCursor) };
	},
});

export const x: Plugin = {
	id: "x",
	displayName: "X",
	summary: "your mentions, posts and the replies under them, search, and posts you approve",
	tagline: "Read your mentions and search posts. Posts only when you approve each one.",
	links: ["x.com", "twitter.com"],
	endpoints: [
		{ host: "api.x.com", method: "GET", path: "/2/users/me", effect: "read" },
		// The account's own id only, so `{me}` and nobody else's: an Owned Read when that account owns the app too.
		{ host: "api.x.com", method: "GET", path: "/2/users/{me}/mentions", effect: "read", cost: ({ items, settings }) => items * mentionUsd(settings) },
		{ host: "api.x.com", method: "GET", path: "/2/tweets", effect: "read", cost: ({ items }) => items * POST_READ_USD },
		{ host: "api.x.com", method: "GET", path: "/2/tweets/search/recent", effect: "read", cost: ({ items }) => items * POST_READ_USD },
		// Priced by x_post itself: a link, a reply or neither.
		{ host: "api.x.com", method: "POST", path: "/2/tweets", effect: "write" },
	],
	auth: {
		kind: "oauth2",
		pkce: true,
		authorizeUrl: "https://x.com/i/oauth2/authorize",
		tokenUrl: "https://api.x.com/2/oauth2/token",
		revokeUrl: "https://api.x.com/2/oauth2/revoke",
		// A confidential client (a Web App in X's console): its id and secret, pasted in Settings, or Worker secrets, which win.
		clientId: { env: "X_CLIENT_ID", setting: "clientId" },
		clientSecret: { env: "X_CLIENT_SECRET", setting: "clientSecret" },
		clientAuth: "basic",
		// tweet.write only once posting is allowed (the writes setting), with the sign-in after that.
		scopes: { read: ["tweet.read", "users.read", "offline.access"], write: ["tweet.write"] },
		// X's refresh tokens are single-use: each renewal spends the old one.
		rotatingRefresh: true,
	},
	settings: {
		// The X app's keys (its OAuth 2.0 Client ID and Client Secret), sealed; unchanged while signed in.
		clientId: { type: "secret", label: "Client ID" },
		clientSecret: { type: "secret", label: "Client Secret" },
		// Off until the user allows it: x_post is refused before any card, and the sign-in asks to read only.
		writes: { type: "boolean", label: "Allow posting. Each post still asks you.", help: "Signing in again then asks X for permission to post", default: false },
		searchMax: { type: "number", label: "Most posts a search reads", help: `${SEARCH_MIN}-${X_MAX}; about $${POST_READ_USD} each`, default: SEARCH_DEFAULT },
		// X prices your own mentions at $0.001 only when the account signed in owns the developer app.
		// Asked once the user signs in, of that account.
		ownsApp: {
			type: "boolean",
			label: "The account I sign in with made this X app",
			help: `X then charges $${OWNED_READ_USD} a mention instead of $${POST_READ_USD}`,
			ask: "Did you create this X app with {handle}?",
			default: false,
		},
	},
	// The spend stop is pi-term's estimate: set a spending limit in X's developer console too.
	limits: { dailyUsd: 1, fromHeaders: rateHeaders },
	setup: {
		console: "https://console.x.com",
		create: "X lets only apps you own read your account. Create a project and an app in X's developer console, and add some credits.",
		signIn: "Under User authentication settings choose Read and write and Web App, then paste:",
		spendLimit: "https://console.x.com",
	},
	tools: [mentions, lookup, search, post],
	watches: [newMentions],
	async status(ctx) {
		const response = await ctx.http(`${API}/users/me`);
		if (!response.ok) return { ok: false, reason: `X answered HTTP ${response.status}` };
		const user = ((await response.json()) as { data?: XUser }).data;
		if (user === undefined || !ID.test(user.id)) return { ok: false, reason: "X didn't say which account this is" };
		return { ok: true, me: user.id, ...(user.username ? { handle: `@${user.username}` } : {}) };
	},
};
