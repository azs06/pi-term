/*
 * Which rows of a long chat are drawn (ChatView's useTail).
 */

/** A chat longer than this many rows opens with only the newest TAIL_ROWS drawn. */
export const TAIL_LIMIT = 120;
export const TAIL_ROWS = 60;
/** Rows "Show earlier messages" brings in at a time. */
export const EARLIER_ROWS = 150;

/**
 * Which rows of the chat to draw. Opening a long chat drew every row at once (a snapshot holds up to 768 KB of
 * entries: hundreds of rows, thousands of elements), and the browser's style, layout and paint of them held the page for
 * most of a second on a phone before the first row showed. Past TAIL_LIMIT rows, the chat opens on its newest TAIL_ROWS;
 * the start of what is drawn is a row (the anchor), not a count, so rows that come in at the end grow the window instead
 * of pushing the oldest off the top of a reader's screen. "Show earlier messages" moves the anchor back, and the
 * scroll position with it. A chat that opens short is drawn whole, however long it grows.
 */
export function tailOf(ids: readonly string[], anchor: string | null | undefined): { from: number; anchor: string | null } {
	// Decided once per chat, with its first rows: short, whole (null); long, from its newest TAIL_ROWS.
	if (anchor === undefined) {
		if (ids.length <= TAIL_LIMIT) return { from: 0, anchor: null };
		const from = ids.length - TAIL_ROWS;
		return { from, anchor: ids[from] ?? null };
	}
	if (anchor === null) return { from: 0, anchor: null };
	const at = ids.indexOf(anchor);
	// The anchor row went (a live reply's row is replaced by its entry's, a tool group regrouped): from the newest again.
	if (at < 0) return tailOf(ids, undefined);
	return { from: at, anchor };
}

/**
 * Where the drawn rows start once a page of older history read from the server (store/history.ts) has come in above
 * them: its newest EARLIER_ROWS rows drawn, the rest left behind "Show earlier messages". `asked` is the chat's first
 * row and its count of rows when the page was asked for; grouping may give that row another id (a tool call cut off
 * from its answer joins it), and then the count says how many came. A row id (the anchor), or null to draw them all.
 */
export function landedAnchor(ids: readonly string[], asked: { first: string | null; length: number }): string | null {
	const at = asked.first === null ? -1 : ids.indexOf(asked.first);
	const added = at >= 0 ? at : Math.max(0, ids.length - asked.length);
	const to = Math.max(0, added - EARLIER_ROWS);
	return to === 0 ? null : (ids[to] ?? null);
}
