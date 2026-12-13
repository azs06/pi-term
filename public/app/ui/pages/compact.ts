import { toast } from "../../lib/toast.ts";
import { app } from "../../store/app.ts";
import { api, qk, queryClient } from "../../store/queries.ts";

/** Both compact buttons, the Memory panel's and the composer's + menu's, run this. */
export async function compactMemory(button?: HTMLButtonElement | null): Promise<void> {
	if (button) button.disabled = true;
	try {
		const { before, after } = await api<{ before: number; after: number }>("/memory/compact", { method: "POST", body: "{}" });
		const kb = (n: number) => `${Math.max(1, Math.round(n / 1024))} KB`;
		toast("info", after < before ? `Memory compacted: ${kb(before)} → ${kb(after)}.` : "Nothing to compact yet: the recent lines are still being summarized.");
		if (app.getState().ui.tab === "memory") await queryClient.refetchQueries({ queryKey: qk.memory });
	} catch (error) {
		toast("error", `Could not compact memory: ${(error as Error).message ?? error}`);
	} finally {
		if (button) button.disabled = false;
	}
}
