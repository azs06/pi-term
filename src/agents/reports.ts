/**
 * An agent's message to Main as the app shows it: a card with the agent's tile, its words, and up to five chips for what
 * its integrations read that the words cite. The message itself is an input like any other (src/agents/messages.ts),
 * which carries no metadata, so the host writes what the card needs beside it, as a `pt.agent-report` entry in Main's
 * chat keyed by the message's ref. That entry is never the model's: Main's memory doesn't log it (src/memory/log.ts),
 * and it starts no run, so a report-started turn's approvals and the memory log are as they were.
 *
 * The chips are the host's, built from the integrations' structured results (src/plugins/host.ts keeps each read
 * item's link, title and one figure in its tool result's `details`, never its text), and only for an item the words
 * cite: by its link, its own URL, its id, or its title. Each chip links only to one of that integration's own hosts.
 */

export const AGENT_REPORT_KIND = "pt.agent-report";

/** Chips a card shows, at most. */
export const REPORT_SOURCES = 5;

/**
 * One item an integration's read gave back, as its tool result's `details.sources` keeps it: `link`, its page on one of
 * the integration's own hosts; `url`, where it points when that is elsewhere (an HN story's article); `figure`, one
 * count ("412 points"). No text.
 */
export type ReadSource = {
	readonly id: string;
	readonly source: string;
	readonly link: string;
	readonly url?: string;
	readonly title?: string;
	readonly author?: string;
	readonly figure?: string;
};

/** A chip: the integration, what it is ("Durable Objects in production", "@alice"), a figure, and its link. */
export type ReportSource = { readonly source: string; readonly title: string; readonly figure?: string; readonly url: string };

/**
 * What a card in Main's chat needs beyond the message: whose it is, whether it answers Main's own request to that
 * agent ("Scout answered"), the hosts its links may go to (its integrations'), and its chips.
 */
export type AgentReportData = {
	readonly ref: string;
	readonly agentId: string;
	readonly answers: boolean;
	readonly hosts: string[];
	readonly sources: ReportSource[];
	readonly at: number;
};

/** Where `text` first cites `item`, or -1: its link or URL, its id when it is a long number, or a title long enough to be its. */
function citedAt(text: string, item: ReadSource): number {
	const at: number[] = [];
	for (const url of [item.link, item.url]) if (url !== undefined && url !== "") at.push(text.indexOf(url));
	if (/^\d{6,}$/.test(item.id)) {
		const match = new RegExp(`(?<!\\d)${item.id}(?!\\d)`).exec(text);
		if (match !== null) at.push(match.index);
	}
	if (item.title !== undefined && item.title.length >= 12) at.push(text.toLowerCase().indexOf(item.title.toLowerCase()));
	const found = at.filter((index) => index >= 0);
	return found.length === 0 ? -1 : Math.min(...found);
}

/**
 * The chips for a report: of the items its agent's integrations read (`read`), those `text` cites, in the order it
 * cites them, each link once, `REPORT_SOURCES` at most.
 */
export function reportSources(text: string, read: readonly ReadSource[]): ReportSource[] {
	const cited = read.map((item) => ({ item, at: citedAt(text, item) })).filter((each) => each.at >= 0);
	cited.sort((a, b) => a.at - b.at);
	const seen = new Set<string>();
	const chips: ReportSource[] = [];
	for (const { item } of cited) {
		if (seen.has(item.link)) continue;
		seen.add(item.link);
		const title = item.title ?? item.author ?? item.id;
		chips.push({ source: item.source, title, ...(item.figure === undefined ? {} : { figure: item.figure }), url: item.link });
		if (chips.length === REPORT_SOURCES) break;
	}
	return chips;
}

/** A tool result's read items (`details.sources`), as far as they have the shape the host gives them. */
export function readSourcesOf(details: unknown): ReadSource[] {
	const sources = (details as { sources?: unknown } | undefined)?.sources;
	if (!Array.isArray(sources)) return [];
	return sources.filter((each): each is ReadSource => typeof each?.id === "string" && typeof each.source === "string" && typeof each.link === "string" && each.link.startsWith("https://"));
}
