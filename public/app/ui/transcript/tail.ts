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
