/*
 * Main's name, tile and run, read here so the sidebar row, the chat's header and empty screen and approval cards never
 * disagree. Words built outside a component read the name with state.js mainLabel.
 */
import { MAIN_CONVERSATION, mainName, mainTile } from "../../state.js";
import { useApp, useLiveApp, useConv, useShallow } from "../../store/hooks.ts";
import type { Tile } from "../../store/types.ts";
import { chatSummary, summaryInputs } from "../../store/unread.ts";
import { mainRun, type RunState } from "../transcript/live.ts";

export function useMainName(): string {
	return useConv((c) => mainName(c.summaries));
}

export function useMainTile(): Tile {
	const face = useConv((c) => mainTile(c.summaries).face);
	const avatar = useConv((c) => mainTile(c.summaries).avatar);
	const name = useMainName();
	return { name, ...(avatar ? { avatar } : {}), ...(face ? { face } : {}) };
}

export function useMainRun(): RunState | undefined {
	return useApp((s) => mainRun(s.conv.summaries, s.conv.approvals, s.conv.focusId === MAIN_CONVERSATION && s.session.loadedFocus === MAIN_CONVERSATION ? s.conv.busy : undefined));
}

export function useMainRow() {
	// The chat shown's live words and busy count only while that is the main chat: another's streaming draws nothing here.
	const inputs = useLiveApp(
		useShallow((s) => {
			const all = summaryInputs(s);
			return all.focusId === MAIN_CONVERSATION && all.loadedFocus === MAIN_CONVERSATION ? all : { ...all, last: undefined, busy: false };
		}),
	);
	return { main: chatSummary(MAIN_CONVERSATION, inputs), run: useMainRun(), focusId: inputs.focusId };
}
