/*
 * A long chat's older history: a snapshot carries at most MAX_SNAPSHOT_BYTES of entries (src/clients.ts), its newest,
 * and says how many it left out. "Show earlier messages", once the rows drawn run out, reads the page before the oldest
 * entry here (GET /conversations/<id>/entries?before=) into the State (state.js readEarlier).
 */
import { readEarlier } from "../state.js";
import { toast } from "../lib/toast.ts";
import { commit, current } from "./conversation.ts";
import { api } from "./queries.ts";
import type { Entry } from "./types.ts";

/** The chat a page is being read for: one at a time. */
let reading: number | undefined;

/** Read the page before the chat's oldest entry. True when one came in (the rows grow above). */
export async function loadEarlier(): Promise<boolean> {
	const { focusId, entries, earlier } = current();
	const before = entries[0]?.id;
	if (!earlier || before === undefined || reading === focusId) return false;
	reading = focusId;
	try {
		const page = await api<{ entries: Entry[]; more: boolean }>(`/conversations/${focusId}/entries?before=${before}`);
		commit((s) => void readEarlier(s, focusId, page));
		return page.entries.length > 0;
	} catch (error) {
		toast("error", `Couldn't load earlier messages: ${error instanceof Error ? error.message : String(error)}`);
		return false;
	} finally {
		if (reading === focusId) reading = undefined;
	}
}
