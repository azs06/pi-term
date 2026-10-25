/*
 * Compact memory, for the + menu. app.js had one compactMemory for both buttons, the Memory page's and this one; it is
 * the pages region's (ui/pages/MemoryPage.tsx exports it). Until that export lands this is the same code, here, so the
 * composer builds on its own: swap the import in AddMenu.tsx for pages' and delete this file.
 */
import { toast } from "../../lib/toast.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { why } from "./compose.ts";

export async function compactMemory(button?: HTMLButtonElement | null): Promise<void> {
	if (button) button.disabled = true;
	try {
		const { before, after } = await api<{ before: number; after: number }>("/memory/compact", { method: "POST", body: JSON.stringify({}) });
		const kb = (n: number) => `${Math.max(1, Math.round(n / 1024))} KB`;
		// Only summarized lines merge: right after a burst of messages there may be nothing to fold yet. The context meter
		// counts the last answer, so it shows the saving from the next one.
		toast("info", after < before ? `Memory compacted: ${kb(before)} → ${kb(after)}.` : "Nothing to compact yet: the recent lines are still being summarized.");
		// The Memory page lists it afresh, if it is showing (app.js: loadMemory while its panel was in view).
		await queryClient.invalidateQueries({ queryKey: qk.memory });
	} catch (error) {
		toast("error", `Could not compact memory: ${why(error)}`);
	} finally {
		if (button) button.disabled = false;
	}
}
