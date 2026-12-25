import { useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, type MouseEvent, memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { groupChats, holdsChat, MAIN_CONVERSATION, mainLabel, previewText, relativeTime } from "../../state.js";
import { useNow } from "../../lib/time.ts";
import { goToChat } from "../../store/chat.ts";
import { useApp, useLiveApp, useShallow } from "../../store/hooks.ts";
import { closeDrawer } from "../../store/persist.ts";
import { api, qk } from "../../store/queries.ts";
import { Icon, StatusDot } from "../common/Icon.tsx";
import { MORE_ICON, PENCIL_ICON, PIN_ICON, TRASH_ICON } from "../common/icons.ts";
import { RUN_TONE, RUN_WORDS, type RunState, runState } from "../transcript/live.ts";
import { closeMenu, MenuRow, openMenu, pointRect, type Rect } from "../common/Menu.tsx";
import { type Chat, chatName, confirmDelete, patchChat } from "./chats.ts";
import { UnreadBadge } from "./MainRow.tsx";
import { chatSummary, summaryInputs } from "../../store/unread.ts";

const THREADS_SHOWN = 8;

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
	snippet?: string;
};

type ListView = { search: false; shown: number | undefined; rows: RowView[]; total: number } | { search: true; rows: RowView[]; empty?: string };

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
			<p id="temp-unlisted" className="chat-empty" hidden={!temporary || !threadsOn}>The temporary chat isn't listed here.</p>
		</div>
	);
}

export function useSearchHits(query: string): Hit[] | undefined {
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
	const { conversations, tab, ...inputs } = useLiveApp(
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
		// A project's chats are under their project.
		const ordered = groupChats(list.filter((chat) => chat.project === undefined), now).flatMap((g) => g.chats);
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
		{ closeOnMove: true },
	);
}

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

function ChatRunDot({ run }: { run: RunState }) {
	return (
		<span className="chat-run" title={RUN_WORDS[run]}>
			<StatusDot tone={RUN_TONE[run]} />
		</span>
	);
}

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
