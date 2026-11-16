import { useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, type MouseEvent, memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { groupChats, holdsChat, MAIN_CONVERSATION, mainLabel, previewText, relativeTime } from "../../state.js";
import { useNow } from "../../lib/time.ts";
import { goToChat } from "../../store/chat.ts";
import { useApp, useShallow } from "../../store/hooks.ts";
import { closeDrawer } from "../../store/persist.ts";
import { api, qk } from "../../store/queries.ts";
import { Icon, StatusDot } from "../common/Icon.tsx";
import { RUN_TONE, RUN_WORDS, type RunState, runState } from "../transcript/live.ts";
import { closeMenu, MenuRow, openMenu, pointRect, type Rect } from "../common/Menu.tsx";
import { type Chat, chatName, confirmDelete, patchChat } from "./chats.ts";
import { UnreadBadge } from "./MainRow.tsx";
import { chatSummary, summaryInputs } from "../../store/unread.ts";

/** How many threads the list shows before "Show all". */
const THREADS_SHOWN = 8;

const PENCIL_ICON = "M13.5 4l2.5 2.5L7.5 15H5v-2.5Z";
const PIN_ICON = "M7.5 3.5h5l-.6 4.3 2.6 2.7h-9l2.6-2.7ZM10 10.5v6";
const TRASH_ICON = "M4 6h12M8.5 6V4.5h3V6M5.5 6l.7 10a1 1 0 0 0 1 .9h5.6a1 1 0 0 0 1-.9l.7-10M8.5 9v5M11.5 9v5";
const MORE_ICON = "M5 10h.01M10 10h.01M15 10h.01";

/** A search's hit (GET /conversations?q=): a chat whose words match, with the words around the match. */
type Hit = { conversationId: number; title: string; snippet: string };

/** What the menu acts on: the chat as its row was drawn. */
type MenuChat = { id: number; title: string; pinned: boolean };

/** One row as drawn, in plain values, so a row re-renders only when what it shows changed. */
type RowView = {
	id: number;
	title: string;
	name: string;
	pinned: boolean;
	busy: boolean;
	unread: number;
	preview: string;
	time: string;
	timeTitle: string;
	current: boolean;
	/** A search's words around the match, which take the preview's and the time's place. */
	snippet?: string;
};

/** The list as drawn: the threads (Main's own chat first, "Show all" past THREADS_SHOWN), or a search's rows. */
type ListView = { search: false; shown: number | undefined; rows: RowView[]; total: number } | { search: true; rows: RowView[]; empty?: string };

/**
 * Experimental: Main's threads, under its row (docs/threads.md §5): search, the main chat, the threads pinned first then
 * by when each was last active, and the temporary chat's note that it isn't among them.
 */
export function Threads() {
	const threadsOn = useApp((s) => s.prefs.threadsOn);
	const temporary = useApp((s) => s.conv.focus.kind === "temp");
	const [typed, setTyped] = useState("");
	const query = typed.trim();
	const search = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key !== "Escape" || !event.currentTarget.value) return;
		// Escape clears the search first; a second closes the drawer.
		event.stopPropagation();
		setTyped("");
	};
	return (
		<div id="chats" className="agent-threads" hidden={!threadsOn}>
			<label className="visually-hidden" htmlFor="chat-search">Search chats</label>
			<input id="chat-search" className="chat-search" type="search" placeholder="Search chats" autoComplete="off" spellCheck={false} value={typed} onChange={(event) => setTyped(event.currentTarget.value)} onKeyDown={search} />
			<div id="chat-list" className="chat-list">
				{threadsOn && <ChatList query={query} />}
			</div>
			{/* With the threads listed, say why it isn't among them. */}
			<p id="temp-unlisted" className="chat-empty" hidden={!temporary || !threadsOn}>The temporary chat isn't listed here.</p>
		</div>
	);
}

/** Search the chats' words on the server (GET /conversations?q=), a moment after typing stops. */
function useSearchHits(query: string): Hit[] | undefined {
	const [asked, setAsked] = useState("");
	useEffect(() => {
		const timer = setTimeout(() => setAsked(query), 250);
		return () => clearTimeout(timer);
	}, [query]);
	const { data } = useQuery({
		queryKey: qk.chatSearch(asked),
		queryFn: () => api<{ results?: Hit[] }>(`/conversations?q=${encodeURIComponent(asked)}&limit=30`).then((found) => found.results ?? [], () => []),
		enabled: asked !== "",
	});
	// Hits for another query than the one typed (still typing, or still asking) aren't shown.
	return asked === query && query !== "" ? data : undefined;
}

function ChatList({ query }: { query: string }) {
	const now = useNow(60_000);
	const hits = useSearchHits(query);
	const [all, setAll] = useState(false);
	const { conversations, tab, ...inputs } = useApp(
		useShallow((s) => {
			const all = summaryInputs(s);
			const conversations = s.conv.conversations;
			// The chat shown's live words count only when it is in this list: another's streaming redraws nothing here.
			const live = all.loadedFocus === all.focusId && conversations.some((c) => c.id === all.focusId);
			return { conversations, tab: s.ui.tab, ...(live ? all : { ...all, last: undefined, busy: false }) };
		}),
	);
	const [renaming, setRenaming] = useState<{ id: number; view: ListView }>();

	const list = (conversations ?? []).map((chat) => ({ ...chat, ...chatSummary(chat.id, inputs, chat), title: chat.title }));
	const row = (chat: (typeof list)[number] | (Partial<Chat> & { id: number; title: string; unread?: number }), shown: number | undefined, snippet?: string): RowView => {
		const at = chat.last?.at;
		return {
			id: chat.id,
			title: chat.title,
			name: chatName(chat),
			pinned: Boolean(chat.pinned),
			busy: Boolean(chat.busy),
			unread: chat.unread ?? 0,
			preview: snippet ?? previewText(chat.last),
			time: !snippet && at ? relativeTime(at, now) : "",
			timeTitle: at ? new Date(at).toLocaleString() : "",
			current: chat.id === shown,
			snippet,
		};
	};
	let view: ListView;
	if (query) {
		// What a search found: chats whose name matches, then those whose words do (one row each, with the words around it).
		const lower = query.toLowerCase();
		const byTitle = list.filter((c) => chatName(c).toLowerCase().includes(lower));
		const seen = new Set(byTitle.map((c) => c.id));
		const rows = byTitle.map((chat) => row(chat, inputs.focusId));
		for (const hit of hits ?? []) {
			if (seen.has(hit.conversationId)) continue;
			seen.add(hit.conversationId);
			const chat = list.find((c) => c.id === hit.conversationId) ?? { id: hit.conversationId, title: hit.title, pinned: false, busy: false };
			rows.push(row(chat, inputs.focusId, hit.snippet));
		}
		view = { search: true, rows, empty: rows.length === 0 ? (hits === undefined ? "Searching…" : "No chats match.") : undefined };
	} else {
		const shown = tab === "agent" ? inputs.focusId : undefined;
		// Pinned first, then by when each was last active (groupChats' order, without its labels: a nested list is short).
		const ordered = groupChats(list, now).flatMap((g) => g.chats);
		view = { search: false, shown, rows: (all ? ordered : ordered.slice(0, THREADS_SHOWN)).map((chat) => row(chat, shown)), total: ordered.length };
	}
	// A row being renamed stays as it is until the name is in: the list as it was when the rename began.
	const drawn = renaming?.view ?? view;

	// The list drawn last is the one a rename freezes (a menu opened from it names one of its rows); a ref, so the rows'
	// callbacks stay the same and their memo holds.
	const drawnRef = useRef(drawn);
	useLayoutEffect(() => void (drawnRef.current = drawn));
	const startRename = useCallback((chat: MenuChat) => {
		const frozen = drawnRef.current;
		// Not in the list any more (it changed under the menu): nothing to rename in place.
		if (!frozen.rows.some((r) => r.id === chat.id)) return;
		setRenaming((was) => was ?? { id: chat.id, view: frozen });
	}, []);
	const stopRename = useCallback(() => setRenaming(undefined), []);

	if (drawn.search) {
		if (drawn.empty) return <p className="chat-empty">{drawn.empty}</p>;
		return drawn.rows.map((r) => <ChatRow key={`${r.id}:${r.snippet !== undefined}`} {...r} renaming={renaming?.id === r.id} onRename={startRename} onRenamed={stopRename} />);
	}
	return (
		<>
			<MainChatRow current={drawn.shown === MAIN_CONVERSATION} />
			{drawn.rows.map((r) => (
				<ChatRow key={r.id} {...r} renaming={renaming?.id === r.id} onRename={startRename} onRenamed={stopRename} />
			))}
			{drawn.total > THREADS_SHOWN && (
				<button type="button" className="chat-all" onClick={() => setAll((was) => !was)}>
					{all ? "Show fewer" : `Show all ${drawn.total} chats`}
				</button>
			)}
		</>
	);
}

/** "The main chat": Main's endless conversation, first among its chats. */
const MainChatRow = memo(function MainChatRow({ current }: { current: boolean }) {
	return (
		<div className="chat-row chat-row-main">
			<a
				className="chat-link"
				href="#agent"
				aria-current={current ? "page" : undefined}
				title={`${mainLabel()}'s own chat: it remembers across conversations`}
				onClick={(event) => {
					event.preventDefault();
					closeDrawer();
					goToChat(MAIN_CONVERSATION);
				}}
			>
				<span className="chat-text">The main chat</span>
			</a>
		</div>
	);
});

/** A chat's menu: Rename (in its row), Pin or Unpin, Delete (confirmed). */
function openChatMenu(chat: MenuChat, at: Rect, rename: (chat: MenuChat) => void): void {
	openMenu(
		<>
			<MenuRow
				icon={PENCIL_ICON}
				label="Rename"
				onClick={() => {
					closeMenu();
					rename(chat);
				}}
			/>
			<MenuRow
				icon={PIN_ICON}
				label={chat.pinned ? "Unpin" : "Pin"}
				onClick={() => {
					closeMenu();
					void patchChat(chat.id, { pinned: !chat.pinned }, chat.pinned ? "Unpinned." : "Pinned.");
				}}
			/>
			<MenuRow
				icon={TRASH_ICON}
				label="Delete"
				className="danger"
				onClick={() => {
					closeMenu();
					confirmDelete(chat);
				}}
			/>
		</>,
		at,
	);
}

/**
 * One chat in the list: a link to it (#c/<id>) with its last message and when (or a search's words around the match), a
 * dot while it works or a count of unseen replies, and its ⋯ menu.
 */
// Its props are plain values, so memo passes over a row whose words, marks and time are as they were.
const ChatRow = memo(function ChatRow({ renaming, onRename, onRenamed, ...view }: RowView & { renaming: boolean; onRename: (chat: MenuChat) => void; onRenamed: () => void }) {
	const chat: MenuChat = { id: view.id, title: view.title, pinned: view.pinned };
	const waiting = useApp((s) => s.conv.approvals.some((approval) => holdsChat(approval, { id: view.id })));
	const run = runState({ waiting, busy: view.busy });
	if (renaming)
		return (
			<div className="chat-row" data-id={String(view.id)}>
				<RenameField chat={chat} onDone={onRenamed} />
			</div>
		);
	const click = (event: MouseEvent<HTMLAnchorElement>) => {
		// A click to open it in another tab or window is the browser's.
		if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		// Through the URL (pushed, so Back returns), as Main's row; the drawer closes as it does for a view. Not the link's
		// own navigation: a New chat begun here leaves the URL on this thread, and setting the same hash opens nothing.
		event.preventDefault();
		closeDrawer();
		goToChat(view.id);
	};
	return (
		<div
			className="chat-row"
			data-id={String(view.id)}
			// A right-click, or a long press on Android, opens the same menu.
			onContextMenu={(event) => {
				event.preventDefault();
				openChatMenu(chat, pointRect(event.clientX, event.clientY), onRename);
			}}
		>
			<a className="chat-link" href={`#c/${view.id}`} aria-current={view.current ? "page" : undefined} title={view.pinned && !view.snippet ? `${view.name} (pinned)` : undefined} onClick={click}>
				<span className="chat-text">
					<span className="chat-name">{view.name}</span>
					{/* Its run's state in words while it has one (the dot at the row's end beside it), else its last line. */}
					{(run ? RUN_WORDS[run] : view.preview) && <span className="chat-snippet">{run ? RUN_WORDS[run] : view.preview}</span>}
				</span>
				{view.time && (
					<span className="agent-time chat-time" title={view.timeTitle}>
						{view.time}
					</span>
				)}
				{/* Its run's state (live.ts runState): waiting on you wins over working. */}
				{run ? <ChatRunDot run={run} /> : view.unread > 0 ? <UnreadBadge n={view.unread} busy={false} /> : null}
				{view.pinned && !view.snippet && (
					<span className="chat-pin">
						<Icon path={PIN_ICON} />
					</span>
				)}
			</a>
			<button type="button" className="icon-button chat-more" aria-label={`More for ${view.name}`} aria-haspopup="menu" title="Rename, pin, delete" onClick={(event) => openChatMenu(chat, event.currentTarget.getBoundingClientRect(), onRename)}>
				<Icon path={MORE_ICON} />
			</button>
		</div>
	);
});

/** A thread row's status dot; its state in words is the row's second line. */
function ChatRunDot({ run }: { run: RunState }) {
	return (
		<span className="chat-run" title={RUN_WORDS[run]}>
			<StatusDot tone={RUN_TONE[run]} />
		</span>
	);
}

/** Rename in the row: Enter or leaving the field saves, Escape keeps the old name. */
function RenameField({ chat, onDone }: { chat: MenuChat; onDone: () => void }) {
	const input = useRef<HTMLInputElement>(null);
	const done = useRef(false);
	useLayoutEffect(() => {
		input.current?.focus();
		input.current?.select();
	}, []);
	const finish = (save: boolean) => {
		if (done.current) return;
		done.current = true;
		const title = (input.current?.value ?? "").trim();
		onDone();
		if (save && title && title !== chat.title) void patchChat(chat.id, { title });
	};
	return (
		<input
			ref={input}
			type="text"
			className="chat-rename"
			defaultValue={chat.title}
			maxLength={120}
			placeholder="New chat"
			aria-label="Chat name"
			onKeyDown={(event) => {
				if (event.key === "Enter") {
					event.preventDefault();
					finish(true);
				} else if (event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					finish(false);
				}
			}}
			onBlur={() => finish(true)}
		/>
	);
}
