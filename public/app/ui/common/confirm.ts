/*
 * The app's one way to confirm something that can't be taken back (delete an artifact, a file or a project, remove a
 * connector, forget a memory, sign out): a small dialog, as a chat's or an agent's delete asks. Its title asks
 * ("Delete budget.csv?"), a line says what is lost, then Cancel and a red action. The action runs while the dialog
 * waits; a failure stays in the dialog, so the person can try again or cancel. Any code asks with `askToConfirm`;
 * App renders <ConfirmDialog/> once.
 */
import { createStore } from "zustand/vanilla";

export type ConfirmAsk = {
	/** The question, in sentence case: "Delete budget.csv?". */
	title: string;
	/** What is lost, and what isn't. */
	body: string;
	/** The red button's word: Delete, Remove, Forget, Sign out. */
	action: string;
	/** The button that keeps things as they are: Cancel unless that word means the action (a reminder's Cancel). */
	keep?: string;
	/** Does it; a rejection keeps the dialog open with the reason. */
	run: () => unknown;
};

type ConfirmState = { ask?: ConfirmAsk; busy: boolean; failed?: string };

export const confirming = createStore<ConfirmState>(() => ({ busy: false }));

/** Ask before `ask.run`: the dialog opens over whatever is open (a Settings page, a menu's page). */
export function askToConfirm(ask: ConfirmAsk): void {
	confirming.setState({ ask, busy: false, failed: undefined });
}

/** The red button: runs the action once (a second tap while it runs does nothing), then closes, or says why not. */
export async function confirmNow(): Promise<boolean> {
	const { ask, busy } = confirming.getState();
	if (!ask || busy) return false;
	confirming.setState({ busy: true, failed: undefined });
	try {
		await ask.run();
	} catch (error) {
		// Still the same question (not cancelled, nothing else asked meanwhile): the reason, under it.
		if (confirming.getState().ask === ask) confirming.setState({ busy: false, failed: error instanceof Error ? error.message : String(error) });
		return false;
	}
	if (confirming.getState().ask === ask) confirming.setState({ ask: undefined, busy: false });
	return true;
}

/** Cancel, Escape, or the dialog closed: nothing is done (an action already running finishes on its own). */
export function dismissConfirm(): void {
	if (confirming.getState().ask) confirming.setState({ ask: undefined, busy: false, failed: undefined });
}
