/*
 * A message's menu (app.js openMessageMenu): emoji for a reply, then Copy, and Edit on the user's own. Opened by a
 * reply's React button, a long press on a phone, or Android's touch "contextmenu"; drawn in the page's one popover
 * (ui/common/Menu.tsx). On a phone it is where a message's actions live: only the last reply shows them under it.
 */
import { type PointerEvent as ReactPointerEvent, type MouseEvent as ReactMouseEvent, useLayoutEffect, useRef, useState } from "react";
import { addReaction, REACTIONS } from "../../state.js";
import { composerInput, focusComposer } from "../../lib/focus.ts";
import { toast } from "../../lib/toast.ts";
import { app } from "../../store/app.ts";
import { setDraftText } from "../../store/chat.ts";
import { send } from "../../store/connection.ts";
import { commit } from "../../store/conversation.ts";
import type { AssistantItem, Outgoing, UserItem } from "../../store/types.ts";
import { closeMenu, openMenu, placeMenu, pointRect, type Rect } from "../common/Menu.tsx";
import { IconButton } from "../common/Icon.tsx";
import { actionsFor, copyText, editedDraft } from "./actions.ts";
import { copyToClipboard } from "./codeBlocks.ts";
import { COPY, EDIT, SMILE_PLUS } from "./text.ts";

/**
 * Edit: the message's words into the composer, to change and send as a new message (the chat's history stays as it is:
 * nothing on the server rewinds a conversation). Words already typed are kept, the message's after them.
 */
export function editAsNew(item: UserItem): void {
	const text = editedDraft(app.getState().composer.draft.text, item.text);
	setDraftText(text);
	focusComposer();
	// The caret at the end, once React has put the words in the field.
	requestAnimationFrame(() => composerInput.current?.setSelectionRange(text.length, text.length));
}

/** A message with a menu: the user's, or a settled reply (a live one has no entry to react to). */
export type MenuItem = UserItem | AssistantItem;

/** Show the user's reaction at once and send it (state.js addReaction keeps a copy until the server records it). */
export function react(entry: number, emoji: string, on: boolean): void {
	let message: Outgoing | undefined;
	commit((state) => {
		message = addReaction(state, entry, emoji, on) as Outgoing;
	});
	if (message) send(message);
}

/** The menu of a message, at `at` (a rect: the button's, or the point pressed). `focus`: "first" when opened from the keyboard. */
export function openMessageMenu(item: MenuItem, at: Rect, focus: "first" | "none" = "none"): void {
	openMenu(<MessageMenu item={item} at={at} />, at, { focus });
}

/**
 * A message's menu from a long press (ChatGPT's and Claude's apps): the page dims around the message, which stays clear,
 * and the menu opens under it (else over it), lined up with its side: the bubble's right edge, the reply's left. A
 * message taller than the window takes it at the point pressed.
 */
function openPressedMenu(item: MenuItem, row: HTMLElement, x: number, y: number): void {
	const body = row.querySelector<HTMLElement>(":scope > .body");
	if (!body) return openMessageMenu(item, pointRect(x, y));
	const box = body.getBoundingClientRect();
	const user = item.kind === "user";
	// A reply has no box of its own: its clear area reaches a little past its words.
	const pad = user ? 0 : 8;
	const rect = { left: box.left - pad, right: box.right + pad, top: box.top - pad, bottom: box.bottom + pad };
	const radius = user ? Number.parseFloat(getComputedStyle(body).borderTopLeftRadius) || 0 : 12;
	openMenu(<MessageMenu item={item} at={rect} />, rect, { focus: "none", align: user ? "end" : "start", fallback: pointRect(x, y), spot: { rect, radius } });
}

function MessageMenu({ item, at }: { item: MenuItem; at: Rect }) {
	// Which reactions are the user's as the menu opens: each emoji takes its own back.
	const mine = new Set((item.reactions ?? []).filter((r) => r.user).map((r) => r.emoji));
	const [more, setMore] = useState(false);
	const toggled = useRef(false);
	// More reactions grew the menu: placed again, so it still fits the window.
	useLayoutEffect(() => {
		if (toggled.current) placeMenu(at);
	}, [more]);
	const emojiButton = (emoji: string) => (
		<button
			key={emoji}
			type="button"
			className="menu-emoji"
			aria-pressed={mine.has(emoji)}
			aria-label={mine.has(emoji) ? `Take back ${emoji}` : `React ${emoji}`}
			onClick={() => {
				closeMenu();
				if (item.kind === "assistant" && item.entry !== undefined) react(item.entry, emoji, !mine.has(emoji));
			}}
		>
			{emoji}
		</button>
	);
	const copy = async () => {
		closeMenu();
		// The menu is gone, so the toast says what happened.
		if (await copyToClipboard(copyText(item))) toast("info", "Copied.");
		else toast("error", "Couldn't copy.");
	};
	const editable = actionsFor(item).includes("edit");
	return (
		<>
			{item.kind === "assistant" && item.entry !== undefined && (
				<>
					<div className="menu-emojis">
						{REACTIONS.slice(0, 6).map(emojiButton)}
						<IconButton
							label="More reactions"
							path={SMILE_PLUS}
							className="menu-more"
							aria-expanded={more}
							onClick={() => {
								toggled.current = true;
								setMore(!more);
							}}
						/>
					</div>
					<div className="menu-emojis more" hidden={!more}>
						{REACTIONS.slice(6).map(emojiButton)}
					</div>
				</>
			)}
			<button type="button" className="menu-row" onClick={() => void copy()}>
				<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
					<path d={COPY} />
				</svg>
				<span>Copy</span>
			</button>
			{editable && item.kind === "user" && (
				<button
					type="button"
					className="menu-row"
					title="Put these words in the message box, to change and send as a new message"
					onClick={() => {
						closeMenu();
						editAsNew(item);
					}}
				>
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
						<path d={EDIT} />
					</svg>
					<span>Edit and resend</span>
				</button>
			)}
		</>
	);
}

/* ---------- A long press on a phone ---------- */

/** The press under way: one at a time, page-wide. */
let press: { x: number; y: number; timer: ReturnType<typeof setTimeout> } | undefined;

function endPress(): void {
	clearTimeout(press?.timer);
	press = undefined;
}

/**
 * A message row's handlers: a long press on Android arrives as a touch "contextmenu", which opens the menu; a right-click
 * with a mouse keeps the browser's own menu. A link keeps the browser's own too. `item` is undefined for a row with no
 * menu (a live reply).
 */
export function pressHandlers(item: MenuItem | undefined) {
	return {
		onContextMenu(event: ReactMouseEvent<HTMLElement>) {
			if ((event.nativeEvent as PointerEvent).pointerType !== "touch" || !item) return;
			if ((event.target as Element).closest("a, img, video, audio")) return;
			event.preventDefault();
			openPressedMenu(item, event.currentTarget, event.clientX, event.clientY);
		},
		// A long press on a phone. One that moves is a scroll; the browser's own text selection cancels it.
		onPointerDown(event: ReactPointerEvent<HTMLElement>) {
			if (event.pointerType !== "touch" || !item) return;
			if ((event.target as Element).closest("a, button, summary, video, audio")) return;
			clearTimeout(press?.timer);
			const { clientX: x, clientY: y, currentTarget: row } = event;
			press = {
				x,
				y,
				timer: setTimeout(() => {
					press = undefined;
					getSelection()?.removeAllRanges();
					openPressedMenu(item, row, x, y);
				}, 450),
			};
		},
	};
}

/** The log's handlers that end a press: moved too far, lifted, cancelled. */
export const logPressHandlers = {
	onPointerMove(event: ReactPointerEvent<HTMLElement>) {
		if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) endPress();
	},
	onPointerUp: endPress,
	onPointerCancel: endPress,
};
