import type { Item, ToolCtx } from "../types.ts";

/**
 * X's API v2 (https://docs.x.com/x-api), read as the signed-in account (OAuth 2.0 with PKCE). It is pay-per-use: each
 * post a request brings is billed (once per UTC day), so every read asks for what it shows and no more, and each post
 * comes with its author's handle in the same request (`expansions=author_id`) rather than a lookup of its own.
 */

export const API = "https://api.x.com/2";

/** A post's fields asked for: its text in full (`note_tweet` holds a long one's), when, who, and what it answers. */
export const POST_FIELDS = {
	"tweet.fields": "created_at,author_id,conversation_id,in_reply_to_user_id,referenced_tweets,public_metrics,note_tweet",
	expansions: "author_id",
	"user.fields": "username",
} as const;

/** Estimated USD per post (docs.x.com pricing, 2026-10): one of your own (mentions are "Owned Reads"), and any other. */
export const OWNED_READ_USD = 0.001;
export const POST_READ_USD = 0.005;
/** Estimated USD per post written (the same pricing): a post, a reply, and either with a link in it. */
export const POST_USD = 0.015;
export const REPLY_USD = 0.01;
export const LINK_POST_USD = 0.2;

export type XUser = { readonly id: string; readonly username?: string; readonly name?: string };

export type XPost = {
	readonly id: string;
	readonly text?: string;
	readonly author_id?: string;
	readonly created_at?: string;
	readonly conversation_id?: string;
	readonly in_reply_to_user_id?: string;
	readonly referenced_tweets?: readonly { readonly type?: string; readonly id?: string }[];
	readonly public_metrics?: { readonly reply_count?: number; readonly retweet_count?: number; readonly like_count?: number; readonly quote_count?: number };
	readonly note_tweet?: { readonly text?: string; readonly entities?: { readonly urls?: readonly XUrl[] } };
	/** Who it @mentions and what it links to (`tweet.fields=entities`; a long post's links are in `note_tweet`'s). */
	readonly entities?: { readonly mentions?: readonly { readonly username?: string; readonly id?: string }[]; readonly urls?: readonly XUrl[] };
};

/** A link in a post: the t.co address its text holds, and where the author's link goes. */
export type XUrl = { readonly url?: string; readonly expanded_url?: string };

/** A page of posts as X answers it: `includes.tweets`, the posts its posts quote or reply to, when expanded. */
export type XPage = {
	readonly data?: readonly XPost[];
	readonly includes?: { readonly users?: readonly XUser[]; readonly tweets?: readonly XPost[] };
	readonly meta?: { readonly result_count?: number; readonly newest_id?: string; readonly oldest_id?: string; readonly next_token?: string };
	readonly errors?: readonly { readonly title?: string; readonly detail?: string; readonly message?: string }[];
};

/** A post's id, or a user's: X's ids are decimal numbers as text. */
export const ID = /^\d{1,19}$/;

/** Ids in order, oldest first: as numbers, which are too big for a double (by length, then as text). */
export const byId = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

export class XError extends Error {}

export const postUrl = (id: string, username?: string) => (username ? `https://x.com/${username}/status/${id}` : `https://x.com/i/status/${id}`);

/**
 * Whether a post's text has a link in it, or what X may take for one (a bare domain: X links those too), so its price
 * is a linked post's: an estimate on the safe side.
 */
export const hasLink = (text: string) => /\bhttps?:\/\/|\bwww\.|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/i.test(text);

/** The @handles in a post's text, lowercased: an @ that doesn't follow a letter, digit or _ (an email address's doesn't count). */
export const handlesIn = (text: string) => [...new Set([...text.matchAll(/(?<![A-Za-z0-9_@])[@＠]([A-Za-z0-9_]{1,15})(?![A-Za-z0-9_@])/g)].map((match) => match[1]!.toLowerCase()))];

/** X escapes these three in a post's text. */
export const unescape = (text: string) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** A post's text with its t.co links written out as where they go, when its links were asked for. */
const linked = (text: string, urls: readonly XUrl[] = []) => urls.reduce((out, { url, expanded_url }) => (url && expanded_url ? out.split(url).join(expanded_url) : out), text);

export function clamp(value: unknown, min: number, max: number, fallback: number): number {
	const number = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : fallback;
	return Math.min(max, Math.max(min, number));
}

export function itemOf(post: XPost, users: ReadonlyMap<string, XUser>): Item {
	const author = post.author_id === undefined ? undefined : users.get(post.author_id);
	const meta: Record<string, string | number> = {};
	const counts = post.public_metrics;
	if (typeof counts?.reply_count === "number") meta.replies = counts.reply_count;
	if (typeof counts?.retweet_count === "number") meta.reposts = counts.retweet_count;
	if (typeof counts?.like_count === "number") meta.likes = counts.like_count;
	if (typeof counts?.quote_count === "number") meta.quotes = counts.quote_count;
	for (const ref of post.referenced_tweets ?? []) {
		if (ref.id === undefined) continue;
		if (ref.type === "replied_to") meta["replying to"] = ref.id;
		else if (ref.type === "quoted") meta.quoting = ref.id;
		else if (ref.type === "retweeted") meta.reposting = ref.id;
	}
	if (post.in_reply_to_user_id !== undefined) {
		const to = users.get(post.in_reply_to_user_id)?.username;
		meta["in reply to"] = to === undefined ? post.in_reply_to_user_id : `@${to}`;
	}
	if (post.conversation_id !== undefined && post.conversation_id !== post.id) meta.conversation = post.conversation_id;
	const at = post.created_at === undefined ? Number.NaN : Date.parse(post.created_at);
	return {
		id: post.id,
		url: postUrl(post.id, author?.username),
		...(author?.username !== undefined ? { author: `@${author.username}` } : post.author_id === undefined ? {} : { author: `user ${post.author_id}` }),
		...(Number.isFinite(at) ? { at } : {}),
		text: post.note_tweet?.text === undefined ? linked(unescape(post.text ?? ""), post.entities?.urls) : linked(unescape(post.note_tweet.text), post.note_tweet.entities?.urls ?? post.entities?.urls),
		meta,
	};
}

export function itemsOf(page: XPage): Item[] {
	const users = new Map((page.includes?.users ?? []).map((user) => [user.id, user]));
	return (page.data ?? []).filter((post) => typeof post?.id === "string" && ID.test(post.id)).map((post) => itemOf(post, users));
}

export async function getJson<T>(ctx: ToolCtx, url: string): Promise<T> {
	const response = await ctx.http(url);
	if (response.status === 429) throw new XError("X's rate limit for this is used up: try again in a few minutes");
	if (!response.ok) {
		const body = (await response.json().catch(() => undefined)) as { title?: string; detail?: string; errors?: { message?: string }[] } | undefined;
		const said = body?.detail ?? body?.title ?? body?.errors?.[0]?.message;
		throw new XError(`X answered HTTP ${response.status} for ${new URL(url).pathname}${said ? `: ${String(said).slice(0, 200)}` : ""}`);
	}
	return (await response.json()) as T;
}

/** X's own count from its response headers: what is left of this window, and when it resets (epoch seconds). */
export function rateHeaders(headers: Headers): { remaining: number; resetAt: number } | undefined {
	const remaining = Number(headers.get("x-rate-limit-remaining") ?? Number.NaN);
	const reset = Number(headers.get("x-rate-limit-reset") ?? Number.NaN);
	return Number.isFinite(remaining) && Number.isFinite(reset) && headers.has("x-rate-limit-remaining") ? { remaining, resetAt: reset * 1000 } : undefined;
}
