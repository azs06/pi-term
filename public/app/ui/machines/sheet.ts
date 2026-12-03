/*
 * A chat's machine sheet (MachineSheet.tsx): move the chat to another machine, and choose the primary. A move goes
 * through the server's use_machine path (POST /conversations/<id>/machine, src/agent-do.ts moveChat), with its trust
 * rules and refusals; a move the agent would need a card for comes back as the card's question, which the sheet asks
 * before it sends the move again with `approved`. The primary is the token's (PATCH /runner-tokens, from PR1).
 */
import { createStore } from "zustand/vanilla";
import { toast } from "../../lib/toast.ts";
import { MAIN_CONVERSATION } from "../../state.js";
import { api } from "../../store/queries.ts";
import type { ChatMachine } from "../../store/types.ts";

/** What a move asks before it is made: use_machine's card, in the user's words. */
export type MoveAsk = { what: string; detail: string };

/** POST /conversations/<id>/machine's answer: moved, a question first, or handed to the agent (off the cloud machine). */
export type MoveAnswer = { moved?: string; ask?: MoveAsk; handoff?: true; machine?: ChatMachine | null; error?: string };

export type SheetState = {
	open: boolean;
	/** The chat the sheet was opened for: a move goes to it even if another is shown meanwhile. */
	conversationId?: number;
	/** The machine picked (a runner id, or "cloud"). */
	picked?: string;
	/** The question a picked move asks first (the approval step). */
	ask?: MoveAsk;
	busy: boolean;
	error?: string;
};

export const machineSheet = createStore<SheetState>(() => ({ open: false, busy: false }));

export function openMachineSheet(conversationId: number): void {
	machineSheet.setState({ open: true, conversationId, picked: undefined, ask: undefined, busy: false, error: undefined }, true);
}

export function closeMachineSheet(): void {
	machineSheet.setState({ open: false, busy: false, ask: undefined, error: undefined });
}

/** The route of a chat's machine: the main chat by name, as `/submit` takes it. */
export const machinePath = (conversationId: number): string => `/conversations/${conversationId === MAIN_CONVERSATION ? "main" : conversationId}/machine`;

/** Ask the server to move a chat (`approved`: the user said yes to its question). Throws the server's refusal. */
export function requestMove(conversationId: number, machine: string, approved = false): Promise<MoveAnswer> {
	return api<MoveAnswer>(machinePath(conversationId), { method: "POST", body: JSON.stringify({ machine, ...(approved && { approved: true }) }) });
}

/**
 * The sheet's Move (and its question's Move): the question when the server asks one, else done and closed, with a
 * toast saying when it takes effect. A refusal stays in the sheet, in the server's words.
 */
export async function submitMove(name: (id: string) => string, asleep: (id: string) => boolean = () => false): Promise<void> {
	const { conversationId, picked, ask } = machineSheet.getState();
	if (conversationId === undefined || picked === undefined) return;
	machineSheet.setState({ busy: true, error: undefined });
	try {
		const answer = await requestMove(conversationId, picked, ask !== undefined);
		if (answer.ask) return machineSheet.setState({ busy: false, ask: answer.ask });
		closeMachineSheet();
		if (answer.handoff) toast("info", `Asked the agent to move this chat to ${name(picked)}: its work on the cloud machine is copied first, once you approve its card.`);
		else toast("info", `This chat uses ${name(picked)} from its next run${asleep(picked) ? ", once it is awake" : ""}.`);
	} catch (error) {
		machineSheet.setState({ busy: false, error: error instanceof Error ? error.message : String(error) });
	}
}

/** Make a machine the primary: the one a new chat uses, and where the workspace's identity comes from. */
export async function makePrimary(runnerId: string, name: string): Promise<void> {
	machineSheet.setState({ busy: true, error: undefined });
	try {
		await api("/runner-tokens", { method: "PATCH", body: JSON.stringify({ runnerId, primary: true }) });
		machineSheet.setState({ busy: false });
		toast("info", `${name} is the primary machine now: new chats use it.`);
	} catch (error) {
		machineSheet.setState({ busy: false, error: error instanceof Error ? error.message : String(error) });
	}
}
