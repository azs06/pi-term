/*
 * The action runs while the dialog waits, and a failure stays in the dialog so the person can try again or cancel.
 * App renders <ConfirmDialog/> once.
 */
import { useLayoutEffect, useRef } from "react";
import { createStore } from "zustand/vanilla";

export type ConfirmAsk = {
	/** The question, in sentence case: "Delete budget.csv?". */
	title: string;
	/** What is lost, and what isn't. */
	body: string;
	action: string;
	/** The button that keeps things as they are: Cancel unless that word means the action (a reminder's Cancel). */
	keep?: string;
	/** Does it; a rejection keeps the dialog open with the reason. */
	run: () => unknown;
};

type ConfirmState = { ask?: ConfirmAsk; busy: boolean; failed?: string };

export const confirming = createStore<ConfirmState>(() => ({ busy: false }));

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

/** A pending choice belongs to the file or rule shown when it was asked. Navigation or replacement cancels it. */
export function useScopedConfirm(identity: string | number | undefined) {
	const pending = useRef<ConfirmAsk>(undefined);
	useLayoutEffect(() => {
		return () => {
			if (pending.current && confirming.getState().ask === pending.current) dismissConfirm();
			pending.current = undefined;
		};
	}, [identity]);
	return (ask: ConfirmAsk) => {
		pending.current = ask;
		askToConfirm(ask);
	};
}

export function useDiscardFile(identity: string | number | undefined) {
	const confirm = useScopedConfirm(identity);
	return (name: string, dirty: boolean, proceed: () => void) => {
		if (!dirty) return proceed();
		confirm({
			title: "Discard unsaved changes?",
			body: `Your edits to ${name} will be lost.`,
			keep: "Keep editing",
			action: "Discard",
			run: proceed,
		});
	};
}
