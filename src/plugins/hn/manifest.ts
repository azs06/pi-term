import { Type } from "typebox";
import { type Plugin, pluginTool, pluginWatch, type ToolOutput } from "../types.ts";
import { ALGOLIA, type AlgoliaHit, FIREBASE, getJson, HnError, hitOf, itemOf, LIST_TEXT_CHARS, readItem, readItems } from "./api.ts";

/**
 * Hacker News: the front page and the other lists, an item with its comments, and search. Public data, no sign-in and
 * nothing it can change, so every tool only reads. The first integration, and the one that proves the path a plugin
 * takes (registry, host, framing, where it is offered, a scheduled check's watch) at no cost.
 */

/** Most stories, comments or hits one call gives. */
export const HN_MAX = 30;

const LISTS = ["top", "new", "best", "ask", "show", "job"] as const;

/** What search finds by kind: Algolia's tags, or all of them. */
const Kind = (description: string) => Type.Optional(Type.Union([Type.Literal("story"), Type.Literal("comment"), Type.Literal("ask_hn"), Type.Literal("show_hn"), Type.Literal("all")], { description }));

/** Hits a watch's first look gives (what is there now), and how far back each later look reads again. */
export const WATCH_FIRST = 10;
/** Algolia can index a post a while after a newer one: a later look reads this far behind its cursor, skipping what it saw. */
export const WATCH_LATE_S = 600;
/** Pages of HN_MAX hits a later look reads at most: more new posts than that between two looks, and the oldest are missed. */
export const WATCH_PAGES = 4;
/** Ids a cursor keeps of what it saw within WATCH_LATE_S of its newest post (it is cut at 1,024 characters). */
const WATCH_SEEN = 100;

/** A refusal for what the APIs answered, else the tool's output. */
async function answered(work: () => Promise<ToolOutput>): Promise<ToolOutput> {
	try {
		return await work();
	} catch (error) {
		if (error instanceof HnError) return { refused: error.message };
		throw error;
	}
}

const top = pluginTool({
	name: "hn_top",
	description: `Stories on one of Hacker News's lists now, in its order: top (the front page), new, best, ask (Ask HN), show (Show HN) or job. Each with its link, points, comment count and discussion page; call hn_item with an id for its comments.`,
	parameters: Type.Object({
		list: Type.Optional(Type.Union(LISTS.map((list) => Type.Literal(list)), { description: "Which list (default top)" })),
		limit: Type.Optional(Type.Integer({ description: `How many stories (1-${HN_MAX}, default 10)`, minimum: 1, maximum: HN_MAX })),
	}),
	effect: "read",
	execute: (args, ctx) =>
		answered(async () => {
			const ids = await getJson<number[] | null>(ctx, `${FIREBASE}/${args.list ?? "top"}stories.json`);
			const stories = await readItems(ctx, (Array.isArray(ids) ? ids : []).slice(0, args.limit ?? 10));
			return { items: stories.map((story) => itemOf(story, LIST_TEXT_CHARS)) };
		}),
});

const item = pluginTool({
	name: "hn_item",
	description: `One Hacker News item by id (a story, comment, job or poll) with its text in full, then its first comments (replies, for a comment), each with how many replies it has: call hn_item again with a comment's id to read its replies.`,
	parameters: Type.Object({
		id: Type.Integer({ description: "The item's id (in its news.ycombinator.com/item?id= link)", minimum: 1 }),
		comments: Type.Optional(Type.Integer({ description: `How many of its comments (0-${HN_MAX}, default 10)`, minimum: 0, maximum: HN_MAX })),
	}),
	effect: "read",
	execute: (args, ctx) =>
		answered(async () => {
			const found = await readItem(ctx, args.id);
			if (found === undefined) return { refused: `Hacker News has no item ${args.id}` };
			// As a list leaves them out: a deleted one has nothing left, and a dead one was flagged off the site.
			if (found.deleted === true || found.dead === true) return { refused: `Hacker News item ${args.id} was ${found.deleted === true ? "deleted" : "flagged dead"}` };
			const kids = found.kids ?? [];
			const comments = await readItems(ctx, kids.slice(0, args.comments ?? 10));
			const more = kids.length - Math.min(kids.length, args.comments ?? 10);
			return {
				items: [itemOf(found), ...comments.map((comment) => itemOf(comment))],
				...(more > 0 ? { text: `${more} more ${found.type === "comment" ? "replies" : "comments"} not shown.` } : {}),
			};
		}),
});

const search = pluginTool({
	name: "hn_search",
	description: `Search Hacker News (Algolia's index of every story and comment) by words: the best matches, or the newest first. Each hit with its link, author, points and when; a comment says which story it is on. The query is sent to Algolia.`,
	parameters: Type.Object({
		query: Type.String({ description: "Words to search for", minLength: 1, maxLength: 200 }),
		sort: Type.Optional(Type.Union([Type.Literal("relevance"), Type.Literal("date")], { description: "relevance (default) or date, the newest first" })),
		kind: Kind("What to find: story (default), comment, ask_hn, show_hn or all"),
		limit: Type.Optional(Type.Integer({ description: `How many hits (1-${HN_MAX}, default 10)`, minimum: 1, maximum: HN_MAX })),
	}),
	effect: "read",
	sendsText: true,
	execute: (args, ctx) =>
		answered(async () => {
			const kind = args.kind ?? "story";
			const query = new URLSearchParams({ query: args.query, hitsPerPage: String(args.limit ?? 10), ...(kind === "all" ? {} : { tags: kind }) });
			const found = await getJson<{ hits?: AlgoliaHit[] }>(ctx, `${ALGOLIA}/${args.sort === "date" ? "search_by_date" : "search"}?${query}`);
			return { items: (found.hits ?? []).map(hitOf) };
		}),
});

/**
 * New posts matching words, newest first, for a scheduled check: its first look gives what there is now; each later one
 * what Algolia added since, page after page (WATCH_PAGES at most), so a burst bigger than one page isn't skipped when
 * the cursor moves past it. The cursor is the newest post's time and the ids seen within WATCH_LATE_S of it
 * (`<seconds>|<id>,<id>`), so a post indexed late is still found, once.
 */
const searchNew = pluginWatch({
	name: "search_new",
	description: "new Hacker News posts matching words: params {query, kind?: story (default), comment, ask_hn, show_hn or all}",
	params: Type.Object({ query: Type.String({ minLength: 1, maxLength: 200 }), kind: Kind("What to watch for (default story)") }, { additionalProperties: false }),
	minEveryMinutes: 15,
	async read(params, cursor, ctx) {
		const [at, seenText] = (cursor ?? "").split("|");
		const since = /^\d{1,12}$/.test(at ?? "") ? Number(at) : undefined;
		const seen = new Set((seenText ?? "").split(",").filter(Boolean));
		const kind = params.kind ?? "story";
		const perPage = since === undefined ? WATCH_FIRST : HN_MAX;
		const hits: AlgoliaHit[] = [];
		// The first look takes one page (what is there now); a later one reads on while pages come back full.
		for (let page = 0; page < (since === undefined ? 1 : WATCH_PAGES); page++) {
			const query = new URLSearchParams({
				query: params.query,
				hitsPerPage: String(perPage),
				...(page === 0 ? {} : { page: String(page) }),
				...(kind === "all" ? {} : { tags: kind }),
				...(since === undefined ? {} : { numericFilters: `created_at_i>${since - WATCH_LATE_S}` }),
			});
			const found = await getJson<{ hits?: AlgoliaHit[]; nbPages?: number }>(ctx, `${ALGOLIA}/search_by_date?${query}`);
			const got = found.hits ?? [];
			hits.push(...got.filter((hit) => typeof hit.objectID === "string" && !hits.some((each) => each.objectID === hit.objectID)));
			if (got.length < perPage || (typeof found.nbPages === "number" && page + 1 >= found.nbPages)) break;
		}
		const newest = Math.max(since ?? 0, ...hits.map((hit) => hit.created_at_i ?? 0));
		if (newest === 0) return { items: [], ...(cursor === undefined ? {} : { cursor }) };
		const recent = hits.filter((hit) => (hit.created_at_i ?? 0) > newest - WATCH_LATE_S).map((hit) => hit.objectID);
		return { items: hits.filter((hit) => !seen.has(hit.objectID)).map(hitOf), cursor: `${newest}|${recent.slice(0, WATCH_SEEN).join(",")}` };
	},
});

export const hn: Plugin = {
	id: "hn",
	displayName: "Hacker News",
	summary: "top stories, items with their comments, and search",
	tagline: "Front page, stories and comments, and search.",
	links: ["news.ycombinator.com"],
	endpoints: [
		{ host: "hacker-news.firebaseio.com", method: "GET", path: "/v0/**", effect: "read" },
		{ host: "hn.algolia.com", method: "GET", path: "/api/v1/search*", effect: "read" },
	],
	auth: { kind: "none" },
	// Neither API states a limit (Algolia's is 10,000 an hour): this one stops a runaway loop, not a careful reader.
	limits: { perMinute: 240 },
	tools: [top, item, search],
	watches: [searchNew],
};
