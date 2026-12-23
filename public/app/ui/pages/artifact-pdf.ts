/*
 * An app downloaded as a PDF (GET /apps/<name>/pdf). The names being made are kept here, outside the cards and their
 * menu, which may be gone before the render is (a filter, another page).
 */
import { createStore } from "zustand/vanilla";
import { saveBlob } from "../../lib/save.ts";
import { toast } from "../../lib/toast.ts";
import { authHeaders } from "../../store/queries.ts";

export const pdfStore = createStore<{ making: readonly string[] }>(() => ({ making: [] }));

/** Longer than the server's own deadline (src/apps/pdf.ts), so its reason is the one shown. */
const WAIT_MS = 90_000;

export async function downloadAppPdf(name: string): Promise<void> {
	if (pdfStore.getState().making.includes(name)) return;
	pdfStore.setState((s) => ({ making: [...s.making, name] }));
	// The toast says it started (and a screen reader hears it); the card says it until it ends.
	toast("info", `Making a PDF of ${name}. It downloads when ready.`);
	try {
		const response = await fetch(`/apps/${encodeURIComponent(name)}/pdf`, { headers: authHeaders(), signal: AbortSignal.timeout(WAIT_MS) });
		if (!response.ok) {
			const body = (await response.json().catch(() => ({}))) as { error?: string };
			toast("error", `No PDF of ${name}. ${body.error ?? `The server answered ${response.status}.`}`);
			return;
		}
		// Signed out under Access answers 200 with its sign-in page: not a file to save.
		if (!response.headers.get("content-type")?.startsWith("application/pdf")) {
			toast("error", `No PDF of ${name}. Reload the page to sign in again.`);
			return;
		}
		saveBlob(await response.blob(), `${name}.pdf`);
	} catch (error) {
		const late = error instanceof Error && error.name === "TimeoutError";
		toast("error", `No PDF of ${name}. ${late ? "Making it took too long." : "The server didn't answer."}`);
	} finally {
		pdfStore.setState((s) => ({ making: s.making.filter((other) => other !== name) }));
	}
}
