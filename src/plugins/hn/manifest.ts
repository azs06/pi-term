import { Type } from "typebox";
import { type Plugin, pluginTool, type ToolOutput } from "../types.ts";
import { ALGOLIA, type AlgoliaHit, FIREBASE, getJson, HnError, hitOf, itemOf, LIST_TEXT_CHARS, readItem, readItems } from "./api.ts";

/**
 * Hacker News: the front page and the other lists, an item with its comments, and search. Public data, no sign-in and
 * nothing it can change, so every tool only reads. The first integration, and the one that proves the path a plugin
 * takes (registry, host, framing, where it is offered) at no cost.
 */

/** Most stories, comments or hits one call gives. */
export const HN_MAX = 30;

const LISTS = ["top", "new", "best", "ask", "show", "job"] as const;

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
		kind: Type.Optional(Type.Union([Type.Literal("story"), Type.Literal("comment"), Type.Literal("ask_hn"), Type.Literal("show_hn"), Type.Literal("all")], { description: "What to find: story (default), comment, ask_hn, show_hn or all" })),
		limit: Type.Optional(Type.Integer({ description: `How many hits (1-${HN_MAX}, default 10)`, minimum: 1, maximum: HN_MAX })),
	}),
	effect: "read",
	execute: (args, ctx) =>
		answered(async () => {
			const kind = args.kind ?? "story";
			const query = new URLSearchParams({ query: args.query, hitsPerPage: String(args.limit ?? 10), ...(kind === "all" ? {} : { tags: kind }) });
			const found = await getJson<{ hits?: AlgoliaHit[] }>(ctx, `${ALGOLIA}/${args.sort === "date" ? "search_by_date" : "search"}?${query}`);
			return { items: (found.hits ?? []).map(hitOf) };
		}),
});

export const hn: Plugin = {
	id: "hn",
	displayName: "Hacker News",
	summary: "top stories, items with their comments, and search",
	links: ["news.ycombinator.com"],
	endpoints: [
		{ host: "hacker-news.firebaseio.com", method: "GET", path: "/v0/**", effect: "read" },
		{ host: "hn.algolia.com", method: "GET", path: "/api/v1/search*", effect: "read" },
	],
	auth: { kind: "none" },
	// Neither API states a limit (Algolia's is 10,000 an hour): this one stops a runaway loop, not a careful reader.
	limits: { perMinute: 240 },
	tools: [top, item, search],
};
