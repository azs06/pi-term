/*
 * The app's one store (Zustand, vanilla, no immer): what more than one component reads and nothing fetched over HTTP
 * holds (that is TanStack Query's, store/queries.ts). Slices:
 * - conv: the published view of the conversation (store/conversation.ts flush): never written anywhere else.
 * - session: the connection and the protocol state the UI shows (store/connection.ts, store/chat.ts).
 * - composer: the draft on screen; other chats' drafts are store/chat.ts's, not drawn anywhere.
 * - chats: the unread marks and the chat in sight (sidebar).
 * - prefs: this device's choices, kept in localStorage by store/persist.ts under today's keys.
 * - ui: what one region opens in another (a sheet, a Settings page, the tab), and requests between them.
 * Write with `app.setState` replacing each slice (`{ ui: { ...s.ui, tab } }`); a Map or Set kept here is replaced on
 * write, never changed in place, or no selector sees it.
 */
import { subscribeWithSelector } from "zustand/middleware";
import { createStore } from "zustand/vanilla";
import { emptyState, MAIN_CONVERSATION } from "../state.js";
import type { Approval, ChatMachine, Draft, Focus, LastMessage, Mark, Meter, Notice, Runner, State, Summary, Tab, Temp, Ticker, TranscriptItem } from "./types.ts";

/** The conversation as components see it: immutable, rebuilt once per frame with unchanged rows keeping their refs. */
export type ConvView = {
	/** Bumped on every flush. */
	version: number;
	/** The rows' ids in order; the same array while the sequence is unchanged. */
	ids: readonly string[];
	/** Each row by id; a row's object is the same while it is unchanged (during streaming only the live rows change). */
	items: ReadonlyMap<string, TranscriptItem>;
	/** Whether the chat has any row (the empty state shows while it has none and isn't busy). */
	hasItems: boolean;
	/** The server holds entries before the oldest here: its snapshot left them out (state.js readEarlier reads them). */
	earlier: boolean;
	busy: boolean;
	focusId: number;
	focus: Focus;
	summaries: Summary[];
	conversations: State["conversations"];
	approvals: Approval[];
	tickers: Ticker[];
	tickerSkew: number;
	runners: Runner[];
	/** Where the chat shown runs its tools, and who relays its models: the server's `machine` frame (state.js ChatMachine). */
	machine: ChatMachine | null;
	choices: State["choices"];
	plugins: unknown[];
	agent: State["agent"];
	usage: State["usage"];
	inbox: State["inbox"];
	/** The last 20 notices (the strip shows the fresh ones); a new array only when one came or went. */
	notices: readonly Notice[];
	meter: Meter;
	/** The last thing said in this chat, live words included, for its sidebar row (state.js lastMessage). */
	last: LastMessage | undefined;
};

export type SessionSlice = {
	/** The socket is open. */
	connected: boolean;
	/** This device was removed in Settings on another one: off the line until it is used again (store/connection.ts). */
	removed: boolean;
	/** Sends not yet acknowledged (the connection chip counts them while offline). */
	unsent: number;
	/** The chat whose snapshot is shown (not one still loading after openChat). */
	loadedFocus?: number;
	/** That chat drawn from its newest entries only (a partial snapshot): the whole one is on its way. */
	partial?: boolean;
	/** The chat the server couldn't send (an `error` naming it as `attach`): its snapshot won't come unless asked again. */
	attachFailed?: number;
	/** The temporary chat, while there is one (store/chat.ts). */
	temp?: Temp;
	/** A keep sent and not yet answered: the chat stays temporary until its ack. */
	keeping: boolean;
	/** The token dialog is asked for; `refused` when the stored token was turned away. */
	tokenAsk?: { refused: boolean };
	/** Where the agent's apps live, and former addresses to draw links at (from /whoami). */
	appsUrl?: string;
	formerUrls: Record<string, string>;
	/** Bumped when the server refused a model: the picker goes back to the chat's own. */
	pickerReset: number;
	/** Bumped each time another chat is opened: the transcript starts over (scroll pinned, folds forgotten). */
	epoch: number;
};

export type Theme = "system" | "light" | "dark";

export type PrefsSlice = {
	theme: Theme;
	/** The sidebar is open (docked on a wide screen, a drawer on a phone): body[data-sidebar]. */
	sidebarOpen: boolean;
	/** The Agents section is unfolded. */
	agentsOpen: boolean;
	/** The Projects section is unfolded. */
	projectsOpen: boolean;
	/** The added projects whose sessions are folded away under their row in the sidebar, by id. */
	foldedProjects: readonly string[];
	/** Settings → Experimental → Multiple chats per agent, on this device. */
	threadsOn: boolean;
	/** A coding session's Changes panel is docked beside its chat (a wide screen): body[data-changes]. */
	changesOpen: boolean;
};

/** What an agent's page shows (agents region): the New agent form, an agent's settings, or Main's proposal's form. */
export type AgentSheetTarget = { mode: "new" } | { mode: "settings"; agentId: string } | { mode: "proposal"; approval: Approval };

export type UiSlice = {
	tab: Tab;
	/** Bumped by every showTab, the view already shown included: a view picked again lists afresh (useShownAgain). */
	viewAsked: number;
	/** The added project whose page is shown (#p/<id>), while one is. */
	projectShown?: string;
	/** Add project's sheet is open. */
	projectSheet: boolean;
	/** Leaving a temporary chat with messages asks first (composer's #temp-end dialog); `keep`: Keep it is offered. */
	tempLeave?: { keep: boolean };
	/** Bumped to pin the chat to its newest message (after a send, a note saved, a chat opened). */
	stick: number;
	/** The passing word over the page (lib/toast.ts); `seq` tells two equal ones apart, optional `action` offers one-tap undo. */
	toast?: { level: "info" | "error"; text: string; seq: number; action?: { label: string; run: () => void } };
	/** A newer build of the app than this page runs, by its name (lib/version.ts), while a reload is offered. */
	update?: string;
	/** The build whose offer the user put off: not offered again. */
	updateDismissed?: string;
};

export type ComposerSlice = {
	draft: Draft;
	/** A newer draft of this chat's from another device, offered over the input (store/drafts.ts): the chip's words. */
	offer?: { conversationId: number; at: number; label: string; preview: string };
	/** The model picked in the picker, until the chat's own catches up or the server refuses it. */
	picked?: string;
};

export type ChatsSlice = {
	/** Each conversation's unread mark (state.js markUnread), kept in pi-term.seen. */
	marks: Record<string, Mark>;
	/** The chat the user has in sight (nothing covering it): its row counts no unread. */
	inSight?: number;
};

export type AppState = { conv: ConvView; session: SessionSlice; composer: ComposerSlice; chats: ChatsSlice; prefs: PrefsSlice; ui: UiSlice };

let draftKeys = 0;
/** A draft with nothing in it, under a key of its own. */
export function newDraft(): Draft {
	return { key: ++draftKeys, text: "", photos: [], attachments: [] };
}

export function emptyView(state: State = emptyState()): ConvView {
	return {
		version: 0,
		ids: [],
		items: new Map(),
		hasItems: false,
		earlier: false,
		busy: state.busy,
		focusId: state.focusId ?? MAIN_CONVERSATION,
		focus: state.focus,
		summaries: state.summaries,
		conversations: state.conversations,
		approvals: state.approvals ?? [],
		tickers: state.tickers ?? [],
		tickerSkew: state.tickerSkew ?? 0,
		runners: state.runners,
		machine: state.machine ?? null,
		choices: state.choices,
		plugins: state.plugins ?? [],
		agent: state.agent,
		usage: state.usage,
		inbox: state.inbox,
		notices: [],
		meter: { total: 0, models: [], memory: 0 },
		last: undefined,
	};
}

/** Prefs as the page starts with them: filled from localStorage by store/persist.ts before the first render. */
const startPrefs: PrefsSlice = { theme: "system", sidebarOpen: false, agentsOpen: true, projectsOpen: true, foldedProjects: [], threadsOn: false, changesOpen: false };

export const app = createStore<AppState>()(
	subscribeWithSelector((): AppState => ({
		conv: emptyView(),
		session: { connected: false, removed: false, unsent: 0, keeping: false, formerUrls: {}, pickerReset: 0, epoch: 0 },
		composer: { draft: newDraft() },
		chats: { marks: {} },
		prefs: startPrefs,
		ui: { tab: "agent", viewAsked: 0, projectSheet: false, stick: 0 },
	})),
);

/** Merge `change` into one slice. */
export function patch<K extends keyof AppState>(slice: K, change: Partial<AppState[K]>): void {
	app.setState((s) => ({ [slice]: { ...s[slice], ...change } }) as Pick<AppState, K>);
}

/** Pin the chat to its newest message (the transcript scrolls there on its next paint). */
export function pinToBottom(): void {
	app.setState((s) => ({ ui: { ...s.ui, stick: s.ui.stick + 1 } }));
}
