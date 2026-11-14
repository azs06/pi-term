import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MAIN_CONVERSATION } from "../../state.js";
import { composerInput, focusComposer } from "../../lib/focus.ts";
import { app } from "../../store/app.ts";
import { setDraftText } from "../../store/chat.ts";
import { PENDING_CHAT } from "../../store/protocol.ts";
import { useApp, useConv, useTab, useTranscriptIds } from "../../store/hooks.ts";
import { AgentNext } from "../agents/AgentNext.tsx";
import { BrandMark, Icon } from "../common/Icon.tsx";
import { logPressHandlers } from "./MessageMenu.tsx";
import { lastReplyId } from "./actions.ts";
import { workingLabel } from "./live.ts";
import { Row } from "./Rows.tsx";
import { EARLIER_ROWS, tailOf } from "./tail.ts";
import { PAUSE } from "./text.ts";

/**
 * #scroller: the chat's transcript (#log) and its empty state. Hidden off the chat. Each row is its own memo'd
 * component (Rows.tsx), keyed by the chat it belongs to as well as its id: entry ids repeat across chats, and a
 * chat opened afresh starts its rows (and their folds) over.
 *
 * A long chat opens with its newest rows drawn (tail.ts, useTail); the older ones come on "Show earlier messages".
 */
export function ChatView() {
	const tab = useTab();
	const epoch = useApp((s) => s.session.epoch);
	const all = useTranscriptIds();
	// The newest reply, while it is the chat's last word: its actions always show (a string, so only a change re-renders).
	const lastReply = useConv((c) => lastReplyId(c.ids, c.items));
	const scroller = useStickToBottom(tab, epoch);
	const tail = useTail(all, epoch, scroller.ref);
	const ids = tail.ids;
	const keys = useRowKeys(ids, epoch);
	return (
		<div id="scroller" className="scroller" role="region" aria-label="Chat" hidden={tab !== "agent"} ref={scroller.ref} onScroll={scroller.onScroll}>
			{tail.hidden > 0 && (
				<button type="button" id="show-earlier" className="show-earlier" onClick={tail.showMore}>
					Show earlier messages ({tail.hidden})
				</button>
			)}
			<ol id="log" className="log" aria-live={tail.quiet ? "off" : "polite"} aria-relevant="additions" {...logPressHandlers}>
				{ids.map((id, i) => (
					<Row key={keys[i]} id={id} last={id === lastReply} />
				))}
				<Working />
			</ol>
			<Empty />
			<AgentNext />
		</div>
	);
}

/**
 * The chat's tail while it is busy: one line under the newest row, on the reply's left edge, from the moment a message
 * is sent until the run ends, so a chat that is working never looks like one that is idle. Its mark leads it: the live
 * dot, beating, beside "Working"; two still bars beside "Waiting for your approval", which is not working (style.css
 * .live-mark). A reply that is streaming, or thinking that is, carries the live mark itself, and the line steps aside.
 * Inside the log, so its coming and going pins the chat like any row; a polite live region, so it is read out once as
 * it appears.
 *
 * No elapsed time: the store knows only that a run is going (run_start and a snapshot's run carry its inputs, not when
 * it began), and this device's clock at the frame would be wrong after a reload.
 */
function Working() {
	const busy = useConv((c) => c.busy);
	const label = useConv((c) => workingLabel(c.approvals, c.focusId));
	if (!busy) return null;
	const waiting = label !== "Working";
	return (
		<li className="item working" data-waiting={waiting ? "true" : undefined}>
			{waiting ? <Icon path={PAUSE} size={20} className="icon live-mark" /> : <span className="live-mark" aria-hidden="true"></span>}
			<span className="live-label">{label}</span>
		</li>
	);
}

function useTail(all: readonly string[], epoch: number, scroller: RefObject<HTMLDivElement | null>) {
	const kept = useRef<{ epoch: number; anchor: string | null | undefined }>({ epoch, anchor: undefined });
	const [, redraw] = useState(0);
	// Another chat: decided afresh.
	if (kept.current.epoch !== epoch) kept.current = { epoch, anchor: undefined };
	// Nothing to decide on before its rows come (the snapshot).
	const { from, anchor } = all.length === 0 ? { from: 0, anchor: undefined } : tailOf(all, kept.current.anchor);
	kept.current.anchor = anchor;
	const ids = useMemo(() => (from === 0 ? all : all.slice(from)), [all, from]);
	/** The scroller's height and position when more was asked for: its new rows are above what the reader sees. */
	const before = useRef<{ height: number; top: number } | undefined>(undefined);
	useLayoutEffect(() => {
		const el = scroller.current;
		if (!before.current || !el) return;
		el.scrollTop = before.current.top + (el.scrollHeight - before.current.height);
		before.current = undefined;
	}, [from, scroller]);
	/**
	 * The log is a live region: earlier rows drawn into it would be read out as new messages, all of them. It is quiet
	 * while they come, and live again two frames on, once the browser has taken them in (the click's effects run in the
	 * same task as its render, so restoring there would be no quiet at all).
	 */
	const [quiet, setQuiet] = useState(false);
	useEffect(() => {
		if (!quiet) return;
		let frame = requestAnimationFrame(() => (frame = requestAnimationFrame(() => setQuiet(false))));
		return () => cancelAnimationFrame(frame);
	}, [quiet, from]);
	const showMore = () => {
		const el = scroller.current;
		if (el) before.current = { height: el.scrollHeight, top: el.scrollTop };
		const to = Math.max(0, from - EARLIER_ROWS);
		kept.current.anchor = to === 0 ? null : (all[to] ?? null);
		setQuiet(true);
		redraw((n) => n + 1);
	};
	return { ids, hidden: from, quiet, showMore };
}

/** Rows that streamed so far: each live row's key is its own, so a reply streamed after one settled can't take it. */
let streamed = 0;

/**
 * Each row's key: its chat's epoch and its id. A reply's rows are "live:<n>" while it streams and "<entry>:<n>" once its
 * entry comes (state.js pushAssistant); the row that comes in a live one's place keeps the key it streamed under, so
 * React keeps its element (the reply's nodes stay as drawn, a fold stays open) instead of drawing it anew.
 */
function useRowKeys(ids: readonly string[], epoch: number): string[] {
	const last = useRef<{ epoch: number; byId: Map<string, string> }>({ epoch, byId: new Map() });
	return useMemo(() => {
		const was = last.current.epoch === epoch ? last.current.byId : new Map<string, string>();
		const present = new Set(ids);
		/** The keys of live rows gone in this change, by what follows "live" in their id (":0", ":model"). */
		const settled = new Map<string, string>();
		for (const [id, key] of was) if (id.startsWith("live:") && !present.has(id)) settled.set(id.slice(4), key);
		const byId = new Map<string, string>();
		for (const id of ids) {
			let key = was.get(id);
			if (key === undefined && settled.size > 0) {
				const rest = id.slice(id.indexOf(":"));
				key = settled.get(rest);
				settled.delete(rest);
			}
			byId.set(id, key ?? (id.startsWith("live:") ? `${epoch}:${id}#${++streamed}` : `${epoch}:${id}`));
		}
		last.current = { epoch, byId };
		return ids.map((id) => byId.get(id) ?? id);
	}, [ids, epoch]);
}

/**
 * What Main does that a plain chat doesn't, as things to ask: each puts its words in the composer to finish or send,
 * so nothing goes out on a stray tap. One that ends in a space waits for the rest.
 */
const STARTERS: [label: string, text: string][] = [
	["Brief me every morning", "Every morning at 8, send me a short brief: the weather, today's reminders and anything new in my inbox."],
	["Remind me about something", "Remind me tomorrow at 9am to "],
	["Watch a page for changes", "Watch this page and tell me when it changes: "],
	["What do you remember about me?", "What do you remember about me?"],
];

function start(text: string): void {
	setDraftText(text);
	focusComposer();
	// The caret goes after the words, once React has put them in the field.
	requestAnimationFrame(() => composerInput.current?.setSelectionRange(text.length, text.length));
}

/** The empty state: shown while the chat has no rows and isn't busy, in words for the kind of chat it is. */
function Empty() {
	const hasItems = useConv((c) => c.hasItems);
	const busy = useConv((c) => c.busy);
	// Not "nothing here" while the chat's snapshot is still on its way (a chat just opened has no rows until it comes).
	const loading = useApp((s) => s.session.connected && s.conv.focusId !== PENDING_CHAT && s.session.loadedFocus !== s.conv.focusId);
	const kind = useConv((c) => (c.focusId === MAIN_CONVERSATION ? "main" : c.focus.kind === "temp" ? "temp" : c.focus.kind === "agent" ? "agent" : "thread"));
	// An agent's says its name.
	const title = useConv((c) => c.focus.title);
	return (
		<section id="empty" className="empty" hidden={hasItems || busy || loading} data-kind={kind === "agent" ? `agent:${title}` : kind}>
			{/* Main's empty chat carries PiTerm's mark: the first thing a new install shows. */}
			{kind === "main" && <BrandMark className="brand-mark empty-mark" />}
			<p id="empty-title" className="empty-title">
				{{ main: "Nothing here yet.", thread: "What can I help with?", temp: "What can Main help with?", agent: `What can ${title || "this agent"} help with?` }[kind]}
			</p>
			{/* What "temporary" honestly means (docs/threads.md §7): kept out of memory, the chat list and search; its words are
			    in storage until the next sweep, about a day at most. */}
			<p id="empty-text">
				{
					{
						main: "Ask anything. Your agent keeps working after you close this tab, and its tools run on your Mac while it's awake.",
						thread: "A new chat starts fresh: it has your instructions and skills, not the main chat's memory.",
						temp: "Nothing said here goes into Main's memory, your chats or search. Once it ends, it's deleted from storage within about a day.",
						agent: "Its own ongoing chat: it has your instructions and skills, not Main's memory, and runs on its own model and tools.",
					}[kind]
				}
			</p>
			{kind === "main" && (
				<ul className="starters" aria-label="Things to ask">
					{STARTERS.map(([label, text]) => (
						<li key={label}>
							<button type="button" className="starter" onClick={() => start(text)}>
								{label}
							</button>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

/**
 * Keep the chat pinned to its newest message while the user is at the bottom (within 80px), and leave it where it is
 * once they scroll up. It is pinned again when something asks (ui.stick: a send, a note saved, a chat opened), when
 * another chat is opened (session.epoch), and when the chat comes back after another view took its place, if it was
 * pinned when it went. Growth is seen by a ResizeObserver on what the chat holds, so the scroll height is read only
 * then, and only while pinned. Only growth a frame brought pins it (app.js pinned as it drew each frame): a fold the
 * user opened, or the composer growing as they type, leaves the chat where it is until the next frame grows it.
 */
function useStickToBottom(tab: string, epoch: number) {
	const ref = useRef<HTMLDivElement>(null);
	const stuck = useRef(true);
	/** Whether the chat was pinned to its newest message when another view took its place. */
	const stuckBefore = useRef(true);
	const shownTab = useRef(tab);
	const stick = useApp((s) => s.ui.stick);

	const pin = () => {
		const el = ref.current;
		if (stuck.current && el && !el.hidden) el.scrollTop = el.scrollHeight;
	};

	// Pinned on request, and on another chat opened.
	useLayoutEffect(() => {
		stuck.current = true;
		pin();
	}, [stick]);
	useLayoutEffect(() => {
		stuck.current = true;
		stuckBefore.current = true;
		pin();
	}, [epoch]);

	// A hidden chat can't scroll, so replies that came in meanwhile are below the fold until it is pinned again.
	useLayoutEffect(() => {
		const before = shownTab.current;
		shownTab.current = tab;
		if (before === "agent" && tab !== "agent") stuckBefore.current = stuck.current;
		if (before !== "agent" && tab === "agent") {
			stuck.current = stuckBefore.current;
			pin();
		}
	}, [tab]);

	// A frame came in: what it drew this frame (the observer's answer comes after layout, this frame) may pin the chat.
	// Next frame it is over, so a frame that changed no size leaves nothing for a later fold to pin with.
	const framed = useRef(true);
	useEffect(
		() =>
			app.subscribe(
				(s) => s.conv.version,
				() => {
					framed.current = true;
					requestAnimationFrame(() => void (framed.current = false));
				},
			),
		[],
	);

	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const observer = new ResizeObserver(() => {
			if (!framed.current) return;
			pin();
		});
		// The chat's own box (the composer, the keyboard, the window) and each thing in it: the log, the empty state, the
		// agent's next check.
		observer.observe(el);
		for (const child of el.children) observer.observe(child);
		return () => observer.disconnect();
	}, []);

	const onScroll = () => {
		const el = ref.current;
		if (!el || el.hidden) return;
		const { scrollTop, scrollHeight, clientHeight } = el;
		stuck.current = scrollHeight - scrollTop - clientHeight < 80;
	};

	return { ref, onScroll };
}
