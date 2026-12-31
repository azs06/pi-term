/*
 * A move goes through the server's use_machine path (src/agent-do.ts moveChat); a move the agent would need a card for
 * comes back as the card's question, which the sheet asks before it sends the move again with `approved`. One to a
 * sandbox that must start comes back at once, `starting`, and the sheet stays open to show the start.
 */
import { createStore } from "zustand/vanilla";
import { toast } from "../../lib/toast.ts";
import { MAIN_CONVERSATION } from "../../state.js";
import { app } from "../../store/app.ts";
import { api, type ApiError } from "../../store/queries.ts";
import type { ChatMachine } from "../../store/types.ts";

export type MoveAsk = { what: string; detail: string };

export type MoveAnswer = { moved?: string; ask?: MoveAsk; handoff?: true; starting?: true; machine?: ChatMachine | null; error?: string };

export type SheetState = {
	open: boolean;
	/** The chat the sheet was opened for: a move goes to it even if another is shown meanwhile. */
	conversationId?: number;
	/** The place picked, as `where` says it. */
	picked?: string;
	ask?: MoveAsk;
	/** The sandbox was started from here: `at`, the failure shown before; `seen`, once the server has said a word of the new start. */
	asked?: { at?: number; seen: boolean };
	busy: boolean;
	error?: string;
};

export const machineSheet = createStore<SheetState>(() => ({ open: false, busy: false }));

export function openMachineSheet(conversationId: number): void {
	machineSheet.setState({ open: true, conversationId, busy: false }, true);
}

export function closeMachineSheet(): void {
	machineSheet.setState({ open: false, busy: false, ask: undefined, asked: undefined, error: undefined });
}

/** The route of a chat's machine: the main chat by name, as `/submit` takes it. */
export const machinePath = (conversationId: number): string => `/conversations/${conversationId === MAIN_CONVERSATION ? "main" : conversationId}/machine`;

/** Ask the server to move a chat to a place, a `where` (`approved`: the user said yes to its question). Throws the server's refusal. */
export function requestMove(conversationId: number, machine: string, approved = false): Promise<MoveAnswer> {
	return api<MoveAnswer>(machinePath(conversationId), { method: "POST", body: JSON.stringify({ machine, ...(approved && { approved: true }) }) });
}

/** A refusal is the server's, in the user's words; anything else that went wrong isn't. */
function refusal(error: unknown): string {
	const status = (error as ApiError | undefined)?.status;
	return error instanceof Error && status !== undefined && status < 500 ? error.message : "The chat wasn't moved. Try again.";
}

/** `once`: what a move there still waits for, for the place's words after it (", once it is awake"), or nothing. */
export async function submitMove(name: (id: string) => string, once: (id: string) => string): Promise<void> {
	const { conversationId, picked, ask } = machineSheet.getState();
	if (conversationId === undefined || picked === undefined) return;
	const before = app.getState().conv.machine?.sandbox?.at;
	machineSheet.setState({ busy: true, error: undefined });
	// Closed, or opened for another chat, while the answer was out: it isn't this sheet's to show.
	const here = () => machineSheet.getState().open && machineSheet.getState().conversationId === conversationId;
	try {
		const answer = await requestMove(conversationId, picked, ask !== undefined);
		if (answer.ask) return here() ? machineSheet.setState({ busy: false, ask: answer.ask }) : undefined;
		if (answer.starting && here()) return machineSheet.setState({ busy: false, picked: undefined, ask: undefined, asked: { ...(before !== undefined && { at: before }), seen: false } });
		if (here()) closeMachineSheet();
		if (answer.starting) toast("info", "Starting the sandbox… 2 to 3 minutes");
		else if (answer.handoff) toast("info", `The agent will copy this chat's work to ${name(picked)}, once you approve its card.`);
		else toast("info", `This chat uses ${name(picked)} from its next run${once(picked)}.`);
	} catch (error) {
		if (here()) machineSheet.setState({ busy: false, error: refusal(error) });
		else toast("error", refusal(error));
	}
}

/** Make a runner the default one: what Auto borrows first, and where the workspace's identity comes from. For Settings → Machines. */
export async function makePrimary(runnerId: string, name: string): Promise<void> {
	await api("/runner-tokens", { method: "PATCH", body: JSON.stringify({ runnerId, primary: true }) });
	toast("info", `${name} is the default machine now.`);
}
