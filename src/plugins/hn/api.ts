import type { Item, ToolCtx } from "../types.ts";

/**
 * Hacker News's two public APIs, read with no sign-in: the official one on Firebase (the lists of stories, and each item
 * by id) and Algolia's search over it. Both answer JSON; text fields are HTML, turned into plain text here.
 */

export const FIREBASE = "https://hacker-news.firebaseio.com/v0";
export const ALGOLIA = "https://hn.algolia.com/api/v1";

/** An item's page on Hacker News: its discussion. */
export const discussion = (id: number | string) => `https://news.ycombinator.com/item?id=${id}`;

/** How long an item read from Firebase is kept: scores and comment counts move, the rest doesn't. */
export const ITEM_TTL_MS = 5 * 60_000;
/** Characters of a story's own text kept in a list; `hn_item` gives it whole. */
export const LIST_TEXT_CHARS = 500;

/**
 * One item as Firebase has it (https://github.com/HackerNews/API): a story, comment, job, poll or poll option. Its
 * `text` is HTML; its `title` is plain text.
 */
export type FirebaseItem = {
	readonly id: number;
	readonly type?: string;
	readonly by?: string;
	/** Seconds since the epoch. */
	readonly time?: number;
	readonly text?: string;
	readonly url?: string;
	readonly title?: string;
	readonly score?: number;
	readonly descendants?: number;
	readonly kids?: readonly number[];
	readonly parent?: number;
	readonly deleted?: boolean;
	readonly dead?: boolean;
};

/** One search hit as Algolia has it. */
export type AlgoliaHit = {
	readonly objectID: string;
	readonly title?: string | null;
	readonly url?: string | null;
	readonly author?: string;
	readonly points?: number | null;
	readonly num_comments?: number | null;
	/** Seconds since the epoch. */
	readonly created_at_i?: number;
	readonly story_text?: string | null;
	readonly comment_text?: string | null;
	readonly story_id?: number | null;
	readonly story_title?: string | null;
	readonly _tags?: readonly string[];
};

const NAMED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Character references decoded: the named few HN uses, and any numeric one. */
function unescape(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, ref: string) => {
		if (ref[0] !== "#") return NAMED[ref.toLowerCase()] ?? whole;
		const code = ref[1] === "x" || ref[1] === "X" ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
		return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
	});
}

/** HN's HTML (paragraphs, links, italics, code) as plain text: paragraphs as blank lines, a link as its address. */
export function plainText(html: string | null | undefined): string {
	if (!html) return "";
	const text = html
		.replace(/<p>/gi, "\n\n")
		.replace(/<br\s*\/?>/gi, "\n")
		// HN shortens a long address it shows; the href has it whole.
		.replace(/<a\s[^>]*?href="([^"]*)"[^>]*>[\s\S]*?<\/a>/gi, (_whole, href: string) => href)
		.replace(/<[^>]*>/g, "");
	return unescape(text).trim();
}

/** Cut `text` to `chars`, saying so. */
function clip(text: string, chars: number): string {
	return text.length > chars ? `${text.slice(0, chars)}… (more in hn_item)` : text;
}

/** A Firebase item as the host renders it; `textChars` cuts a story's own text in a list. */
export function itemOf(item: FirebaseItem, textChars?: number): Item {
	const text = plainText(item.text);
	const meta: Record<string, string | number> = {};
	if (item.type !== undefined && item.type !== "story" && item.type !== "comment") meta.type = item.type;
	if (item.score !== undefined) meta.points = item.score;
	if (item.descendants !== undefined) meta.comments = item.descendants;
	if (item.type === "comment") meta.replies = item.kids?.length ?? 0;
	if (item.parent !== undefined) meta.parent = item.parent;
	// A story's link is where it points; its discussion is on HN.
	if (item.url) meta.discussion = discussion(item.id);
	return {
		id: String(item.id),
		url: item.url || discussion(item.id),
		...(item.by === undefined ? {} : { author: item.by }),
		...(item.time === undefined ? {} : { at: item.time * 1000 }),
		// Titles are plain text, not HTML: a "<canvas>" in one is the word.
		...(item.title ? { title: item.title } : {}),
		text: textChars === undefined ? text : clip(text, textChars),
		meta,
	};
}

/** A search hit as the host renders it: a story, or a comment and the story it is on. */
export function hitOf(hit: AlgoliaHit): Item {
	const comment = hit.comment_text !== undefined && hit.comment_text !== null;
	const meta: Record<string, string | number> = {};
	if (typeof hit.points === "number") meta.points = hit.points;
	if (typeof hit.num_comments === "number") meta.comments = hit.num_comments;
	if (comment && hit.story_id) meta.story = hit.story_id;
	if (comment && hit.story_title) meta.on = hit.story_title;
	if (!comment && hit.url) meta.discussion = discussion(hit.objectID);
	const title = comment ? undefined : (hit.title ?? undefined);
	return {
		id: hit.objectID,
		url: (!comment && hit.url) || discussion(hit.objectID),
		...(hit.author === undefined ? {} : { author: hit.author }),
		...(hit.created_at_i === undefined ? {} : { at: hit.created_at_i * 1000 }),
		...(title ? { title } : {}),
		text: clip(plainText(comment ? hit.comment_text : hit.story_text), LIST_TEXT_CHARS),
		meta,
	};
}

/** Why an answer can't be used, for the tool's refusal. */
export class HnError extends Error {}

/** GET `url` and parse its JSON; a refusal on any answer but 200. */
export async function getJson<T>(ctx: ToolCtx, url: string): Promise<T> {
	const response = await ctx.http(url);
	if (!response.ok) throw new HnError(`Hacker News answered HTTP ${response.status} for ${new URL(url).pathname}`);
	return (await response.json()) as T;
}

/** One item by id, cached for a few minutes; undefined when Firebase has none by that id. */
export async function readItem(ctx: ToolCtx, id: number): Promise<FirebaseItem | undefined> {
	const key = `item:${id}`;
	const cached = ctx.cache.get<FirebaseItem>(key);
	if (cached !== undefined) return cached;
	const item = await getJson<FirebaseItem | null>(ctx, `${FIREBASE}/item/${id}.json`);
	if (item === null || typeof item !== "object") return undefined;
	ctx.cache.put(key, item, ITEM_TTL_MS);
	return item;
}

/** Items by id, read at once, in their order; those gone (none by the id, deleted, or flagged dead) left out. */
export async function readItems(ctx: ToolCtx, ids: readonly number[]): Promise<FirebaseItem[]> {
	const items = await Promise.all(ids.map((id) => readItem(ctx, id)));
	return items.filter((item): item is FirebaseItem => item !== undefined && item.deleted !== true && item.dead !== true);
}
