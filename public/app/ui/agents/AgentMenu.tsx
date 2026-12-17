import { closeMenu, MenuRow, MenuSeparator, openMenu, type Rect } from "../common/Menu.tsx";
import { lastReply, markAgentUnread, type MenuTarget, patchAgentChat, PAUSE_ICON, PENCIL_ICON, PIN_ICON, RESUME_ICON, TRASH_ICON, UNREAD_ICON } from "./agents.ts";
import { confirmAgentDelete, MAIN_ID, openAgentPage, pauseAgent } from "./sheet.ts";

export function openAgentMenu(row: MenuTarget & { agent: NonNullable<MenuTarget["agent"]> }, at: Rect, trigger?: HTMLElement): void {
	// Only a reply can be unread again, and only one not unread already (as the rows are when the menu opens).
	const unread = lastReply(row.id) !== undefined && !((row.unread ?? 0) > 0);
	openMenu(<AgentMenu row={row} unread={unread} />, at, { trigger, closeOnMove: true });
}

function AgentMenu({ row, unread }: { row: MenuTarget & { agent: NonNullable<MenuTarget["agent"]> }; unread: boolean }) {
	const { id, name, paused } = row.agent;
	const act = (run: () => void) => () => {
		closeMenu();
		run();
	};
	return (
		<>
			<MenuRow icon={PIN_ICON} label={row.pinned ? "Unpin" : "Pin"} onClick={act(() => void patchAgentChat(row.id, { pinned: !row.pinned }, row.pinned ? "Not unpinned" : "Not pinned"))} />
			{unread && <MenuRow icon={UNREAD_ICON} label="Mark as unread" onClick={act(() => void markAgentUnread(row))} />}
			<MenuSeparator />
			<MenuRow icon={PENCIL_ICON} label="Edit" onClick={act(() => openAgentPage(id))} />
			<MenuRow icon={paused ? RESUME_ICON : PAUSE_ICON} label={paused ? "Resume" : "Pause"} onClick={act(() => void pauseAgent(id, !paused))} />
			<MenuSeparator />
			<MenuRow icon={TRASH_ICON} label="Delete" className="danger" onClick={act(() => confirmAgentDelete(id, name))} />
		</>
	);
}

/** Only Edit: Main is always pinned first, never paused and never deleted. */
export function openMainMenu(at: Rect, trigger?: HTMLElement): void {
	openMenu(<MenuRow icon={PENCIL_ICON} label="Edit" onClick={() => (closeMenu(), openAgentPage(MAIN_ID))} />, at, { trigger, closeOnMove: true });
}
