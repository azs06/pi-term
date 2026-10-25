import { useLayoutEffect, useRef } from "react";
import { MAIN_CONVERSATION } from "../../state.js";
import { useApp, useConv, useTab, useTranscriptIds } from "../../store/hooks.ts";
import { AgentNext } from "../agents/AgentNext.tsx";
import { logPressHandlers } from "./MessageMenu.tsx";
import { Row } from "./Rows.tsx";

/**
 * #scroller: the chat's transcript (#log) and its empty state. Hidden off the chat. Each row is its own memo'd
 * component (Rows.tsx), keyed by the chat it belongs to as well as its id: entry ids repeat across chats, and a
 * chat opened afresh starts its rows (and their folds) over.
 */
export function ChatView() {
	const tab = useTab();
	const epoch = useApp((s) => s.session.epoch);
	const ids = useTranscriptIds();
	const scroller = useStickToBottom(tab, epoch);
	return (
		<div id="scroller" className="scroller" role="region" aria-label="Chat" hidden={tab !== "agent"} ref={scroller.ref} onScroll={scroller.onScroll}>
			<ol id="log" className="log" aria-live="polite" aria-relevant="additions" {...logPressHandlers}>
				{ids.map((id) => (
					<Row key={`${epoch}:${id}`} id={id} />
				))}
			</ol>
			<Empty />
			<AgentNext />
		</div>
	);
}

/** The empty state: shown while the chat has no rows and isn't busy, in words for the kind of chat it is. */
function Empty() {
	const hasItems = useConv((c) => c.hasItems);
	const busy = useConv((c) => c.busy);
	const kind = useConv((c) => (c.focusId === MAIN_CONVERSATION ? "main" : c.focus.kind === "temp" ? "temp" : c.focus.kind === "agent" ? "agent" : "thread"));
	// An agent's says its name.
	const title = useConv((c) => c.focus.title);
	return (
		<section id="empty" className="empty" hidden={hasItems || busy} data-kind={kind === "agent" ? `agent:${title}` : kind}>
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
		</section>
	);
}

/**
 * Keep the chat pinned to its newest message while the user is at the bottom (within 80px), and leave it where it is
 * once they scroll up. It is pinned again when something asks (ui.stick: a send, a note saved, a chat opened), when
 * another chat is opened (session.epoch), and when the chat comes back after another view took its place, if it was
 * pinned when it went. Growth is seen by a ResizeObserver on what the chat holds (a streamed line, an image that
 * loaded, the composer growing under it), so the scroll height is read only then, and only while pinned.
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

	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		const observer = new ResizeObserver(pin);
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
