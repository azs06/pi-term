/*
 * Main as the app shows it in every place it appears: its name (the one the user gave it, else "Main": state.js
 * mainName), its tile (the face it wears, else its name's letter: state.js mainTile) and its run (live.ts mainRun), read
 * here so the sidebar row, the chat's header and empty screen and approval cards never disagree about what it is called
 * or doing. Words built outside a component read the name with state.js mainLabel.
 */
import { MAIN_CONVERSATION, mainName, mainTile } from "../../state.js";
import { useApp, useConv, useShallow } from "../../store/hooks.ts";
import type { Tile } from "../../store/types.ts";
import { chatSummary, summaryInputs } from "../../store/unread.ts";
import { mainRun, type RunState } from "../transcript/live.ts";

/** Main's name: the one the user gave it, kept on the server for every device, else "Main". */
export function useMainName(): string {
	return useConv((c) => mainName(c.summaries));
}

/** Main's tile: its face, kept on the server for every device, else its letters or emoji, else its name's letter. */
export function useMainTile(): Tile {
	const face = useConv((c) => mainTile(c.summaries).face);
	const avatar = useConv((c) => mainTile(c.summaries).avatar);
	const name = useMainName();
	return { name, ...(avatar ? { avatar } : {}), ...(face ? { face } : {}) };
}

/** Main's run (live.ts mainRun), its chat's own busy while that is the chat shown, as its sidebar row reads it. */
export function useMainRun(): RunState | undefined {
	return useApp((s) => mainRun(s.conv.summaries, s.conv.approvals, s.conv.focusId === MAIN_CONVERSATION && s.session.loadedFocus === MAIN_CONVERSATION ? s.conv.busy : undefined));
}

/** Main's row as the sidebar shows it (unread.ts chatSummary: the chat's own live words while it is the chat shown), and its run. */
export function useMainRow() {
	// The chat shown's live words and busy count only while that is the main chat: another's streaming draws nothing here.
	const inputs = useApp(
		useShallow((s) => {
			const all = summaryInputs(s);
			return all.focusId === MAIN_CONVERSATION && all.loadedFocus === MAIN_CONVERSATION ? all : { ...all, last: undefined, busy: false };
		}),
	);
	return { main: chatSummary(MAIN_CONVERSATION, inputs), run: useMainRun(), focusId: inputs.focusId };
}
