/**
 * Reddit's anonymous Atom feeds, parsed without a dependency. A feed carries no score, comment count, NSFW flag or
 * nesting: only what the entry says (title, author, subreddit, link, dates, body).
 */

export type RedditEntry = {
	/** Reddit's fullname: `t3_` a post, `t1_` a comment, `t5_` a subreddit. */
	readonly id: string;
	readonly kind: "post" | "comment" | "subreddit" | "other";
	readonly title: string;
	readonly author: string;
	readonly sub: string;
	readonly url: string;
	readonly publishedAt: string;
	/** Plain text of the entry's HTML body, without Reddit's "submitted by … [link] [comments]" footer. */
	readonly body: string;
};

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
		if (name[0] === "#") {
			const code = name[1] === "x" || name[1] === "X" ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		return NAMED[name.toLowerCase()] ?? whole;
	});
}

/** The entry's HTML (itself entity-escaped inside the XML) as plain text with links kept as `text (url)`. */
export function htmlToText(html: string): string {
	const markup = decodeEntities(html).replace(/<!--[\s\S]*?-->/g, "");
	const text = markup
		.replace(/<a\s[^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, label: string) => {
			const shown = label.replace(/<[^>]+>/g, "").trim();
			const url = decodeEntities(href);
			return shown === "" || shown === url ? url : `${shown} (${url})`;
		})
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|li|h[1-6]|blockquote|pre|tr)>/gi, "\n")
		.replace(/<li[^>]*>/gi, "- ")
		.replace(/<img[^>]*>/gi, "")
		.replace(/<[^>]+>/g, "");
	return decodeEntities(text)
		.replace(/[ \t]+\n/g, "\n")
		.replace(/\n[ \t]+/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.replace(/\s*submitted by\s+\/u\/\S+\s*(\(\S+\)\s*)?(\[link\]\s*(\(\S+\)\s*)?)?(\[comments\]\s*(\(\S+\))?)?\s*$/i, "")
		.trim();
}

function first(entry: string, pattern: RegExp): string {
	return pattern.exec(entry)?.[1] ?? "";
}

function kindOf(id: string): RedditEntry["kind"] {
	if (id.startsWith("t3_")) return "post";
	if (id.startsWith("t1_")) return "comment";
	if (id.startsWith("t5_")) return "subreddit";
	return "other";
}

/** Every `<entry>` of an Atom feed, in feed order. A feed with none (Reddit's "page not found" is one) gives []. */
export function parseAtom(xml: string): RedditEntry[] {
	const entries: RedditEntry[] = [];
	for (const match of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
		const entry = match[1] ?? "";
		const id = decodeEntities(first(entry, /<id>([\s\S]*?)<\/id>/));
		const author = decodeEntities(first(entry, /<author>[\s\S]*?<name>([\s\S]*?)<\/name>/)).replace(/^\/?u\//, "");
		entries.push({
			id,
			kind: kindOf(id),
			title: decodeEntities(first(entry, /<title[^>]*>([\s\S]*?)<\/title>/)).trim(),
			author,
			sub: decodeEntities(first(entry, /<category[^>]*\bterm="([^"]*)"/)),
			url: decodeEntities(first(entry, /<link[^>]*\bhref="([^"]*)"/)),
			publishedAt: first(entry, /<published>([\s\S]*?)<\/published>/) || first(entry, /<updated>([\s\S]*?)<\/updated>/),
			body: htmlToText(first(entry, /<content[^>]*>([\s\S]*?)<\/content>/)),
		});
	}
	return entries;
}
