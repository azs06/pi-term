import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { framed } from "../web/extension.ts";
import { RedditClient, RedditError } from "./client.ts";
import type { Clock, Kv } from "./limiter.ts";
import type { RedditEntry } from "./rss.ts";

/**
 * Read-only Reddit for the agent, through Reddit's anonymous Atom feeds (the JSON API has been closed to anonymous
 * callers since 2026-05-28 and new API apps need approval). It runs in the Worker like web_search, needs no key or
 * approval, and cannot post, vote or reply. What it returns is other people's text: it is framed as data.
 */

const ACTIONS = ["new", "hot", "top", "search", "post", "user"] as const;
type Action = (typeof ACTIONS)[number];

const SUB = /^[A-Za-z0-9_]{2,21}$/;
const USER = /^[A-Za-z0-9_-]{3,20}$/;
const POST_ID = /^[a-z0-9]{5,8}$/;
const SORTS = ["relevance", "hot", "top", "new", "comments"] as const;
const TIMES = ["hour", "day", "week", "month", "year", "all"] as const;
const POST_SNIPPET = 500;
const COMMENT_SNIPPET = 1_500;

const Parameters = Type.Object({
	action: Type.Union(
		ACTIONS.map((action) => Type.Literal(action)),
		{
			description:
				"new/hot/top: a subreddit's posts (top takes time); search: posts matching query, in one subreddit if sub is given; post: the comments of one post (needs sub and id); user: a user's posts",
		},
	),
	sub: Type.Optional(Type.String({ description: "Subreddit name without r/ (new, hot, top, post; optional for search)" })),
	id: Type.Optional(Type.String({ description: "post: the post's id (from a result's `id`, e.g. 1x918xk; a t3_ prefix is fine)" })),
	query: Type.Optional(Type.String({ description: "search: what to look for", maxLength: 400 })),
	user: Type.Optional(Type.String({ description: "user: the username without u/" })),
	sort: Type.Optional(Type.Union(SORTS.map((sort) => Type.Literal(sort)), { description: "search: relevance (default), hot, top, new or comments" })),
	time: Type.Optional(Type.Union(TIMES.map((time) => Type.Literal(time)), { description: "top and search: hour, day, week, month, year or all (default week for top, all for search)" })),
	limit: Type.Optional(Type.Integer({ description: "Entries to show (1-25, default 10)", minimum: 1, maximum: 25 })),
});

type Args = { action: Action; sub?: string; id?: string; query?: string; user?: string; sort?: string; time?: string; limit?: number };

function bad(text: string) {
	return { content: [{ type: "text" as const, text }], isError: true };
}

/** The feed path and a label for it, or what is wrong with the arguments. Everything interpolated is validated. */
export function feedPath(args: Args): { path: string; label: string } | { error: string } {
	const sub = args.sub?.replace(/^\/?r\//i, "");
	if (sub !== undefined && !SUB.test(sub)) return { error: `"${args.sub}" is not a subreddit name (letters, digits, underscore).` };
	switch (args.action) {
		case "new":
		case "hot":
		case "top": {
			if (sub === undefined) return { error: `${args.action} needs sub.` };
			const listing = args.action === "hot" ? "" : `/${args.action}`;
			const time = args.action === "top" ? `?t=${args.time ?? "week"}` : "";
			return { path: `/r/${sub}${listing}/.rss${time}`, label: `r/${sub} ${args.action}` };
		}
		case "search": {
			const query = args.query?.trim();
			if (!query) return { error: "search needs query." };
			const params = `q=${encodeURIComponent(query)}&sort=${args.sort ?? "relevance"}&t=${args.time ?? "all"}&limit=25${sub === undefined ? "" : "&restrict_sr=on"}`;
			return { path: `${sub === undefined ? "" : `/r/${sub}`}/search.rss?${params}`, label: `search "${query}"${sub === undefined ? "" : ` in r/${sub}`}` };
		}
		case "post": {
			const id = args.id?.replace(/^t3_/, "");
			if (sub === undefined || id === undefined) return { error: "post needs sub and id: Reddit answers a wrong subreddit with an empty 'page not found' feed." };
			if (!POST_ID.test(id)) return { error: `"${args.id}" is not a post id.` };
			return { path: `/r/${sub}/comments/${id}/.rss`, label: `comments of r/${sub}/${id}` };
		}
		case "user": {
			const user = args.user?.replace(/^\/?u(ser)?\//i, "");
			if (user === undefined || !USER.test(user)) return { error: "user needs a username (3-20 letters, digits, - or _)." };
			return { path: `/user/${user}/submitted.rss`, label: `posts by u/${user}` };
		}
	}
}

function show(entry: RedditEntry, n: number, snippet: number): string {
	const body = entry.body.length > snippet ? `${entry.body.slice(0, snippet)}…` : entry.body;
	const head = entry.kind === "comment" ? `${n}. ${entry.title || `comment by u/${entry.author}`}` : `${n}. ${entry.title}`;
	const meta = [entry.sub && `r/${entry.sub}`, entry.author && `u/${entry.author}`, entry.publishedAt.slice(0, 16).replace("T", " ")].filter(Boolean).join(" · ");
	const id = entry.id.replace(/^t\d_/, "");
	return [head, `   ${meta} · id ${id}`, `   ${entry.url}`, ...(body ? [`   ${body.replace(/\n/g, "\n   ")}`] : [])].join("\n");
}

function ago(ms: number): string {
	const minutes = Math.round(ms / 60_000);
	return minutes < 1 ? "just now" : `${minutes} min ago`;
}

export type RedditDeps = { readonly kv: Kv; readonly fetcher?: typeof fetch; readonly clock?: Clock; readonly intervalMs?: number };

export function redditExtension(deps: RedditDeps) {
	const client = new RedditClient(deps.kv, deps.fetcher, deps.clock, deps.intervalMs);
	const reddit = defineTool({
		name: "reddit",
		description:
			"Read Reddit (read-only; it cannot post or vote). Lists a subreddit's new/hot/top posts, searches posts, reads one post's comments, or lists a user's posts. Reddit allows one request a minute, so a call can wait up to a minute and results are cached for ten minutes: ask for what you need once. Entries have no score or comment count. To judge a thread, search with sort=relevance, then read the best post's comments.",
		parameters: Parameters,
		replay: "safe",
		async execute(args: Args, _api, context) {
			const target = feedPath(args);
			if ("error" in target) return bad(target.error);
			try {
				const feed = await client.feed(target.path, context.abortSignal);
				// A search also returns subreddits (t5_); they are not posts.
				const entries = feed.entries.filter((entry) => entry.kind !== "subreddit").slice(0, args.limit ?? 10);
				if (entries.length === 0) {
					return { content: [{ type: "text" as const, text: `No entries for ${target.label}. (A wrong subreddit/post pair, a private or banned subreddit, or a deleted user gives an empty feed.)` }] };
				}
				const snippet = args.action === "post" ? COMMENT_SNIPPET : POST_SNIPPET;
				const age = feed.cached ? `cached, fetched ${ago(Date.now() - feed.fetchedAt)}` : "fresh";
				const lines = entries.map((entry, index) => show(entry, index + 1, snippet));
				return { content: [{ type: "text" as const, text: framed(`reddit: ${target.label} (${age})`, lines.join("\n\n")) }], details: { entries: entries.length, cached: feed.cached } };
			} catch (error) {
				if (error instanceof RedditError) return bad(error.message);
				throw error;
			}
		},
	});
	return defineExtension({ name: "reddit", tools: [reddit] });
}
