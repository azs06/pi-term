// A snapshot carries only the newest MAX_SNAPSHOT_BYTES of entries (src/clients.ts); older pages are read from here
import { historyCursor, readEarlier } from "../state.js";
import { toast } from "../lib/toast.ts";
import { commit, current } from "./conversation.ts";
import { api } from "./queries.ts";
import type { Entry } from "./types.ts";

/** The chat a page is being read for: one at a time. */
let reading: number | undefined;

/** True when earlier entries came in. */
export async function loadEarlier(): Promise<boolean> {
	const { focusId, entries, earlier } = current();
	const before = historyCursor(entries);
	if (!earlier || before === undefined || reading === focusId) return false;
	reading = focusId;
	try {
		const page = await api<{ entries: Entry[]; more: boolean }>(`/conversations/${focusId}/entries?before=${before}`);
		// Applied only while it still joins on (readEarlier): a snapshot that came meanwhile drops it.
		const joins = current().focusId === focusId && historyCursor(current().entries) === before;
		commit((s) => void readEarlier(s, focusId, page, before));
		return joins && page.entries.length > 0;
	} catch (error) {
		toast("error", `Couldn't load earlier messages: ${error instanceof Error ? error.message : String(error)}`);
		return false;
	} finally {
		if (reading === focusId) reading = undefined;
	}
}
