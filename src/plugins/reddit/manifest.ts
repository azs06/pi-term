import { Type } from "typebox";
import { type Item, type Plugin, pluginTool } from "../types.ts";

/**
 * Reddit, draft only: Reddit gives no new app API access (self-service ended 2025-11-11, requests for it stop on
 * 2026-10-31, and its public API closes in March 2027), and its pages and feeds can't be read without a sign-in, so this
 * plugin makes no request at all. It declares no endpoints, so the host would refuse any. What it does: given a post or
 * comment the user pasted (other people's words, framed as such) and its link, it hands back the draft reply with the
 * link to the thread on reddit.com, for the user to post there by hand.
 */

/** Where a thread's link may point: the plugin's `links`, so the host shows the link it hands off. */
const HOSTS = ["reddit.com", "www.reddit.com", "old.reddit.com"] as const;

/**
 * A post's or a comment's path: `/r/<subreddit>/comments/<post id>/<slug>/<comment id>/` (the slug and the comment
 * optional), or the same under `/user/<name>/` (`/u/<name>/`) for a profile's post, or with neither. The slug is held to
 * 200 characters (Reddit's own are a title cut short), so the link handed back carries nothing much beyond what names it.
 */
const THREAD = /^\/(?:(r|u|user)\/([A-Za-z0-9_-]{1,32})\/)?comments\/([a-z0-9]{1,13})(?:\/([^/]{0,200})(?:\/([a-z0-9]{1,13}))?)?\/?$/;

/** Reddit's own caps: a comment's text, and a text post's. */
export const REPLY_CHARS = 10_000;
export const PASTED_CHARS = 40_000;

/** When and how Reddit ends this access, as Settings shows it. */
export const SUNSET = "March 2027 (no new requests for API access after 2026-10-31; apps without approval cut off from 2027-01-12)";

/**
 * A post's or comment's link on Reddit, as it is to be opened: HTTPS to one of HOSTS, its path as Reddit gives it, without
 * the query (share links carry tracking) or the fragment; with what it names. Undefined for any other link (a share
 * link's `/s/` short form, a redd.it one, another site).
 */
export function threadOf(permalink: string): { readonly url: string; readonly subreddit?: string; readonly user?: string; readonly post: string; readonly comment?: string } | undefined {
	const url = URL.parse(permalink.trim());
	if (url === null || url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") return undefined;
	if (!(HOSTS as readonly string[]).includes(url.hostname)) return undefined;
	const match = THREAD.exec(url.pathname);
	if (match === null) return undefined;
	const [, kind, name, post, , comment] = match;
	return {
		url: `https://${url.hostname}${url.pathname}`,
		...(kind === "r" ? { subreddit: name! } : name === undefined ? {} : { user: name }),
		post: post!,
		...(comment === undefined ? {} : { comment }),
	};
}

const NOT_A_THREAD = `that isn't a link to a post or comment on Reddit (https://www.reddit.com/r/<subreddit>/comments/…, or old.reddit.com): ask the user for it (a share link's /s/ form opens to the right one; they copy the address it lands on)`;

const draft = pluginTool({
	name: "reddit_draft",
	description: `Draft a reply to a Reddit post or comment for the user to post there by hand: pi-term can't read or post on Reddit (no API access), so the user pastes the post or comment and its link. Give the link, what they pasted, and your reply; it comes back with the link to open the thread on Reddit. Nothing is sent. A reply is at most ${REPLY_CHARS.toLocaleString("en")} characters.`,
	parameters: Type.Object({
		permalink: Type.String({ description: "The post's or comment's link on reddit.com, as the user gave it", minLength: 1, maxLength: 2_000 }),
		pasted: Type.String({ description: "The post or comment as the user pasted it: other people's words", minLength: 1, maxLength: PASTED_CHARS }),
		reply: Type.String({ description: "Your draft reply, exactly as it is to be posted (Reddit's Markdown)", minLength: 1, maxLength: REPLY_CHARS }),
	}),
	effect: "read",
	handoff: (args) => threadOf(args.permalink)?.url,
	async execute(args) {
		const thread = threadOf(args.permalink);
		if (thread === undefined) return { refused: NOT_A_THREAD };
		const item: Item = {
			id: thread.comment === undefined ? `t3_${thread.post}` : `t1_${thread.comment}`,
			url: thread.url,
			title: `${thread.comment === undefined ? "Post" : "Comment"}${thread.subreddit === undefined ? (thread.user === undefined ? "" : ` on u/${thread.user}`) : ` in r/${thread.subreddit}`}, as the user pasted it`,
			text: args.pasted,
		};
		return { items: [item], text: `Draft reply, not sent (the user posts it on Reddit by hand):\n\n${args.reply}` };
	},
});

export const reddit: Plugin = {
	id: "reddit",
	displayName: "Reddit",
	summary: "draft replies to posts you paste, to post on Reddit by hand",
	tagline: "Drafts replies to Reddit posts you paste. You post them yourself.",
	links: [...HOSTS],
	// None: there is no API access to make one with.
	endpoints: [],
	auth: { kind: "none" },
	tools: [draft],
	// Asks nothing of Reddit: there is nothing it could ask.
	status: async () => ({
		ok: false,
		reason: "Draft only: pi-term has no Reddit API access, so it reads and posts nothing there; reddit_draft drafts a reply to a post you paste, for you to post on Reddit by hand.",
		sunset: SUNSET,
	}),
};
