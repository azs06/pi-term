/*
 * Live ticker cards above the chat (src/ticker/): what each card says, from the server's card. Pure, so tests import it;
 * app.js builds the DOM from it with textContent only (the text comes from a web source).
 */

/** How long an ended card stays (src/ticker/tickers.ts KEEP_ENDED_MS); the server drops it too, this just doesn't wait. */
export const KEEP_ENDED_MS = 3 * 3_600_000;

/** "just now", "12s ago", "3m ago", "2h ago". */
export function ago(ms) {
	if (!(ms >= 5_000)) return "just now";
	if (ms < 60_000) return `${Math.floor(ms / 1000)}s ago`;
	if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
	return `${Math.floor(ms / 3_600_000)}h ago`;
}

/**
 * The card's state in a word or two, and whether it is live (the pulsing dot). An ended card says how it ended; one
 * whose last runs failed says it is retrying.
 * @returns {{ text: string, live: boolean, tone: "live" | "muted" | "danger" | "final" }}
 */
export function badge(card) {
	if (card.ended?.reason === "failed") return { text: "Stopped: can't update", live: false, tone: "danger" };
	if (card.ended?.reason === "done" || (card.ended && card.status === "done")) return { text: "Final", live: false, tone: "final" };
	if (card.ended) return { text: "Ended", live: false, tone: "muted" };
	if (card.failures > 0) return { text: "Retrying", live: false, tone: "danger" };
	if (card.status === "live") return { text: "Live", live: true, tone: "live" };
	if (card.status === "break") return { text: "Break", live: false, tone: "muted" };
	if (card.status === "done") return { text: "Final", live: false, tone: "final" };
	return { text: card.status === "pre" ? "Not started" : "Starting", live: false, tone: "muted" };
}

/** The cards to pin: ended ones only for their few hours. */
export function pinned(cards, now) {
	return (cards ?? []).filter((card) => !card.ended || now - card.ended.at < KEEP_ENDED_MS);
}

/** Events a card lists before "Show all". */
export const EVENTS_SHOWN = 3;
/** Events a card lists at most (the server sends this many). */
export const EVENTS_MAX = 8;

/**
 * Everything a card shows: the header (title, badge, "updated …"), the scoreboard (teams, else the headline) with its
 * extra lines and note, the latest events, and the error while it fails. A card can fold down to its headline.
 */
export function view(card, now) {
	return {
		title: card.title,
		badge: badge(card),
		headline: card.headline ?? "Waiting for the first update",
		updated: card.updatedAt === undefined ? "" : `updated ${ago(now - card.updatedAt)}`,
		teams: card.teams ?? [],
		lines: card.lines ?? [],
		events: (card.events ?? []).slice(0, EVENTS_MAX),
		note: card.note ?? "",
		error: card.failures > 0 && card.error ? card.error : "",
		/** Something below the headline to fold away. */
		more: Boolean(card.teams?.length || card.lines?.length || card.events?.length || card.note || (card.failures > 0 && card.error)),
	};
}
