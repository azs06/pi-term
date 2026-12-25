import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MAIN_CONVERSATION, mainLabel, severalMachines, type SummaryAgent } from "../../state.js";
import { composerInput, focusComposer } from "../../lib/focus.ts";
import { app, type ConvView } from "../../store/app.ts";
import { retryChat, setDraftText } from "../../store/chat.ts";
import { setReadingPlace } from "../../store/seen.ts";
import { loadEarlier } from "../../store/history.ts";
import { useApp, useChatFailed, useChatLoading, useConv, useLiveConv, useShownAgent, useTab, useTranscriptIds } from "../../store/hooks.ts";
import { useChatFace } from "../agents/BarAgent.tsx";
import { useMainRun, useMainTile } from "../agents/main.ts";
import { ErrorCard } from "../common/ErrorCard.tsx";
import { Avatar, BrandMark, pictureTile, StatusDot } from "../common/Icon.tsx";
import { logPressHandlers } from "./MessageMenu.tsx";
import { lastReplyId } from "./actions.ts";
import { emptyTitle, faceExpression, mainWaiting, RUN_TONE, RUN_WORDS, STAGE_WORDS, type RunState, runState, turnTraces, waitingOnYou } from "./live.ts";
import { cardRuns, reportMask, RUN_MIN } from "./cards.ts";
import { Row } from "./Rows.tsx";
import { EARLIER_ROWS, landedAnchor, TAIL_LIMIT, tailOf } from "./tail.ts";

/**
 * Each row is keyed by the chat it belongs to as well as its id: entry ids repeat across chats, and a chat opened afresh
 * starts its rows (and their folds) over.
 */
export function ChatView() {
	const tab = useTab();
	const epoch = useApp((s) => s.session.epoch);
	const all = useTranscriptIds();
	// The newest reply, while it is the chat's last word: its actions always show (a string, so only a change re-renders).
	const lastReply = useLiveConv((c) => lastReplyId(c.ids, c.items));
	const scroller = useStickToBottom(tab, () => tail.geometry, () => tail.ids[0]);
	const loading = useChatLoading();
	// Whether the rows are the server's whole copy of the chat: not while drawn from what was kept, or from a partial
	// snapshot, nor after the server said it couldn't send it (the loaders stop then; the rows are still not its copy).
	const whole = useApp((s) => s.session.loadedFocus === s.conv.focusId && !s.session.partial);
	// More on the server than the snapshot brought: offered once its whole copy is in.
	const earlier = useConv((c) => c.earlier) && whole;
	const tail = useTail(all, epoch, scroller, !whole, earlier);
	const ids = tail.ids;
	const keys = useRowKeys(ids, epoch);
	// Track which transcript row currently holds focus so settling a turn never unmounts an open tool or thinking fold the reader is in.
	const [focusedRow, setFocusedRow] = useState<string | undefined>(undefined);
	useEffect(() => setFocusedRow(undefined), [epoch]);
	const traces = useTurnTraces(ids, focusedRow);
	const openCards = useOpenCards(epoch);
	const runs = useCardRuns(ids, focusedRow, openCards.open);
	useOffscreenRows(openCards.ref, keys);
	useMessageArrival(openCards.ref, keys, tab === "agent" && whole && !tail.quiet && scroller.isStuck());
	// The run's state, once, for the stylesheet (data-run): a turn waiting on you draws nothing as working.
	const run = useRun();
	return (
		<div id="scroller" className="scroller" role="region" aria-label="Chat" aria-busy={loading !== undefined} hidden={tab !== "agent"} ref={scroller.ref} onScroll={scroller.onScroll}>
			{(tail.hidden > 0 || earlier) && (
				<button type="button" id="show-earlier" className="show-earlier" onClick={tail.showMore} disabled={tail.loading} aria-busy={tail.loading}>
					{tail.loading ? "Loading earlier messages…" : tail.hidden > 0 ? `Show earlier messages (${tail.hidden})` : "Show earlier messages"}
				</button>
			)}
			<ol
				id="log"
				className="log"
				data-run={run}
				aria-live={tail.quiet ? "off" : "polite"}
				aria-relevant="additions"
				ref={openCards.ref}
				{...logPressHandlers}
				onFocus={(event) => {
					const rowId = event.target instanceof Element ? (event.target.closest<HTMLElement>("[data-row-id]")?.dataset.rowId ?? undefined) : undefined;
					setFocusedRow(rowId);
				}}
				onBlur={(event) => {
					const next = event.relatedTarget instanceof Element ? (event.relatedTarget.closest<HTMLElement>("[data-row-id]")?.dataset.rowId ?? undefined) : undefined;
					if (next === undefined || !event.currentTarget.contains(event.relatedTarget as Node)) setFocusedRow(undefined);
				}}
			>
				{ids.map((id, i) => (traces.hidden.has(id) || runs.hidden.has(id) ? null : <Row key={keys[i]} id={id} last={id === lastReply} trace={traces.merged.get(id)} run={runs.merged.get(id)} />))}
				<Working />
			</ol>
			{loading === "first" && <Skeleton />}
			<Failed />
			<Empty />
		</div>
	);
}

/** Let the browser skip offscreen replies in expanded chats, keeping the DOM searchable.
 * Measure once before containment so prepending history still restores the exact scroll offset. */
function useOffscreenRows(log: RefObject<HTMLOListElement | null>, keys: readonly string[]) {
	useEffect(() => {
		if (keys.length <= TAIL_LIMIT || !log.current || typeof ResizeObserver === "undefined" || !CSS.supports("content-visibility", "auto")) return;
		const observer = new ResizeObserver((entries) => {
			for (const { target, contentRect } of entries) {
				if (!(target instanceof HTMLElement) || !contentRect.height) continue;
				observer.unobserve(target);
				target.style.setProperty("--reply-height", contentRect.height + "px");
				target.dataset.measured = "true";
			}
		});
		for (const reply of log.current.querySelectorAll(":scope > .item.assistant:not([data-live=true], [data-measured])")) observer.observe(reply);
		return () => observer.disconnect();
	}, [keys, log]);
}

/** Animate only a new tail, once. A live reply keeps its React key when the final entry replaces it. */
function useMessageArrival(log: RefObject<HTMLOListElement | null>, keys: readonly string[], active: boolean) {
	const history = useConv((c) => c.historyVersion);
	const previous = useRef({ keys, history, active });
	useLayoutEffect(() => {
		const was = previous.current;
		previous.current = { keys, history, active };
		if (!active || !was.active || history !== was.history || document.hidden) return;
		if (keys.length !== was.keys.length + 1 || keys.at(-2) !== was.keys.at(-1)) return;
		const { ids, items } = app.getState().conv;
		const kind = items.get(ids.at(-1) ?? "")?.kind;
		if (kind !== "user" && kind !== "assistant") return;
		const last = log.current?.lastElementChild;
		const row = last?.classList.contains("working") ? last.previousElementSibling : last;
		if (!row?.classList.contains(kind)) return;
		row.setAttribute("data-arriving", "");
		return () => row.removeAttribute("data-arriving");
	}, [log, keys, history, active]);
}

/**
 * Rows of the skeleton: yours (a bubble on the right, its width) or a reply's lines (each one's width).
 */
const SKELETON: readonly (number | readonly number[])[] = [62, [92, 84, 58], 44, [88, 70], 54, [90, 76, 40]];

/**
 * Fades in after a moment (style.css), so a quick answer draws no flash of it. Hidden from screen readers, whom
 * ChatAnnounce tells instead.
 */
function Skeleton() {
	const offline = useApp((s) => !s.session.connected);
	return (
		<div className="chat-skeleton" aria-hidden="true">
			{SKELETON.map((row, i) =>
				typeof row === "number" ? (
					<div key={i} className="skeleton-block skeleton-mine" style={{ width: `${row}%` }} />
				) : (
					<div key={i} className="skeleton-reply">
						{row.map((width, j) => (
							<div key={j} className="skeleton-block skeleton-line" style={{ width: `${width}%` }} />
						))}
					</div>
				),
			)}
			{offline && <p className="skeleton-offline">Waiting for the connection…</p>}
		</div>
	);
}

function Failed() {
	const failed = useChatFailed();
	if (!failed) return null;
	return (
		<ErrorCard title="This chat couldn't be loaded." className="chat-failed">
			<button type="button" className="ghost" onClick={retryChat}>
				Try again
			</button>
			<button type="button" className="ghost" onClick={() => location.reload()}>
				Reload
			</button>
		</ErrorCard>
	);
}

/**
 * What the chat's loaders show, for a screen reader: one status line, always in the page (outside the chat, which is
 * busy while it loads), whose words change, so each change is read out once.
 */
export function ChatAnnounce() {
	const tab = useTab();
	const loading = useChatLoading();
	const failed = useChatFailed();
	const offline = useApp((s) => !s.session.connected);
	const words = tab !== "agent" ? "" : failed ? "This chat couldn't be loaded" : loading === "first" ? (offline ? "Waiting for the connection" : "Loading chat") : loading === "stale" ? "Updating chat" : "";
	return (
		<span className="visually-hidden" role="status">
			{words}
		</span>
	);
}

/** Late by a moment (style.css), so a quick answer shows none */
export function ChatSyncing() {
	const tab = useTab();
	const loading = useChatLoading();
	return tab === "agent" && loading === "stale" ? <span className="chat-syncing" aria-hidden="true" /> : null;
}

/**
 * Inside the log, so its coming and going pins the chat like any row; a polite live region, so it is read out once as
 * it appears.
 *
 * No elapsed time: the store knows only that a run is going (run_start and a snapshot's run carry its inputs, not when
 * it began), and this device's clock at the frame would be wrong after a reload.
 */
function Working() {
	const run = useRun();
	const compacting = useConv((c) => c.compacting);
	const stage = useConv((c) => c.machine?.stage);
	const writing = useLiveConv((c) => {
		const last = c.items.get(c.ids.at(-1) ?? "");
		return last?.kind === "assistant" && last.live;
	});
	if (run !== "working") return null;
	return (
		<li className="item working">
			<StatusDot tone={RUN_TONE.working} />
			<span className="live-label">{compacting ? "Compacting older context" : writing ? "Writing" : stage ? STAGE_WORDS[stage] : RUN_WORDS.working}</span>
		</li>
	);
}

/**
 * The chat shown's run (live.ts runState): waiting on you, working, or nothing while idle. Main's chat also waits on
 * you while its proposal card does (live.ts mainWaiting), so nothing says "Working" beside it.
 */
function useRun(): RunState | undefined {
	return useConv((c) => runState({ waiting: c.focusId === MAIN_CONVERSATION ? mainWaiting(c.approvals) : waitingOnYou(c.approvals, c.focusId, c.focus.agentId), busy: c.busy }));
}

/** Grouping needs row kinds and activity, never the words of a streamed reply. */
function byStructure<T>(select: (view: ConvView) => T) {
	let version = -1;
	let value: T;
	return (view: ConvView) => {
		if (version !== view.structureVersion) {
			value = select(view);
			version = view.structureVersion;
		}
		return value;
	};
}

/**
 * One trace rail per contiguous run of finished thinking and tool bursts in a settled turn (live.ts turnTraces): the
 * run's first row holds all of its thoughts and tool calls in order, and the later rows aren't drawn. Read as a string
 * of the merged groups, so streaming words re-render nothing here. A run whose first row is above the rows drawn
 * (tail.ts), or whose rows currently hold keyboard focus (`focusedRow`), keeps its rows as they are.
 */
function useTurnTraces(shown: readonly string[], focusedRow: string | undefined): { merged: Map<string, string>; hidden: Set<string> } {
	const selectTraces = useMemo(() => byStructure((c) => {
		const rows = c.ids.map((id) => {
			const item = c.items.get(id);
			return {
				id,
				kind: item?.kind,
				live: item?.kind === "thinking" ? item.live : undefined,
				active: item?.kind === "tools" ? item.active : undefined,
			};
		});
		const pinned = focusedRow !== undefined ? new Set([focusedRow]) : undefined;
		const { merged } = turnTraces(rows, c.busy, pinned);
		return JSON.stringify([...merged.values()]);
	}), [focusedRow]);
	const signature = useLiveConv(selectTraces);
	return useMemo(() => {
		const visible = new Set(shown);
		const merged = new Map<string, string>();
		const hidden = new Set<string>();
		for (const group of JSON.parse(signature) as string[][]) {
			if (!visible.has(group[0] as string)) continue;
			merged.set(group[0] as string, group.join(" "));
			for (const id of group.slice(1)) hidden.add(id);
		}
		return { merged, hidden };
	}, [signature, shown]);
}

/**
 * One fold per stretch of scheduled job reports that came one after another (cards.ts cardRuns): its first row draws
 * the run, holding them all, and the later rows aren't drawn. The store is read as one character a row (cards.ts
 * reportMask), so a reply streaming in neither re-renders nor re-works anything here. A stretch with a report the reader
 * has open or is in (`focusedRow`, `open`) waits to fold until they leave it. Of a run reaching above the rows drawn
 * (tail.ts), the part drawn folds, if it is long enough.
 */
function useCardRuns(shown: readonly string[], focusedRow: string | undefined, open: ReadonlySet<string>): { merged: Map<string, string>; hidden: Set<string> } {
	const all = useTranscriptIds();
	const reportRows = useMemo(() => byStructure((c) => reportMask(c.ids, (id) => c.items.get(id))), []);
	const mask = useLiveConv(reportRows);
	return useMemo(() => {
		const pinned = new Set(open);
		if (focusedRow !== undefined) pinned.add(focusedRow);
		const runs = cardRuns(all, mask, pinned);
		const visible = new Set(shown);
		const merged = new Map<string, string>();
		const hidden = new Set<string>();
		// A run reaching above the rows drawn (tail.ts) folds the part that is drawn, held by its first drawn row.
		for (const run of runs.merged.values()) {
			const drawn = run.filter((id) => visible.has(id));
			if (drawn.length < RUN_MIN) continue;
			merged.set(drawn[0] as string, drawn.join(" "));
			for (const id of drawn.slice(1)) hidden.add(id);
		}
		return { merged, hidden };
	}, [all, mask, shown, focusedRow, open]);
}

/**
 * The job reports on their own the reader has open (their row's data-row-id), seen by the log's toggle events: a
 * <details> toggle doesn't bubble, so it is caught on its way down. A report inside a run has no row id of its own and
 * isn't counted: its run is folded already. Forgotten when another chat opens.
 */
function useOpenCards(epoch: number): { ref: RefObject<HTMLOListElement | null>; open: ReadonlySet<string> } {
	const ref = useRef<HTMLOListElement>(null);
	const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
	useEffect(() => setOpen(new Set()), [epoch]);
	useEffect(() => {
		const log = ref.current;
		if (!log) return;
		const onToggle = (event: Event) => {
			const fold = event.target;
			if (!(fold instanceof HTMLDetailsElement) || !fold.classList.contains("card")) return;
			const id = fold.closest<HTMLElement>(".item.job[data-row-id]")?.dataset.rowId;
			if (id === undefined) return;
			setOpen((was) => {
				if (fold.open === was.has(id)) return was;
				const next = new Set(was);
				if (fold.open) next.add(id);
				else next.delete(id);
				return next;
			});
		};
		log.addEventListener("toggle", onToggle, true);
		return () => log.removeEventListener("toggle", onToggle, true);
	}, []);
	return { ref, open };
}

/**
 * `stale`: the rows are not yet the server's whole copy of the chat (drawn as last seen here, store/seen.ts, or from a
 * partial snapshot's newest entries). When the whole comes, what is drawn is decided again (a short chat kept, or a
 * partial snapshot's few rows, may be a long chat's, and drawn whole it would be the slow open tail.ts is there to
 * spare), unless the reader asked for earlier rows meanwhile. The rows it brings above stay out of the reader's way:
 * their place on screen kept unless the chat is pinned to its newest, and the log quiet while they come, as for "Show
 * earlier messages".
 *
 * Render only reads the refs: what the render decided is kept by its commit (a layout effect), so a render React
 * throws away changes nothing.
 */
function useTail(all: readonly string[], epoch: number, scroller: { ref: RefObject<HTMLDivElement | null>; isStuck: () => boolean; restore: (top?: number) => void }, stale: boolean, earlier: boolean) {
	/** What the last committed render decided: for which chat, from which row, and whether its rows were the whole. */
	const kept = useRef<{ epoch: number; anchor: string | null | undefined; stale: boolean; expanded: boolean }>({ epoch, anchor: undefined, stale, expanded: false });
	/** The scroller as the last commit left it: its rows' height and where the reader was. */
	const geometry = useRef<{ height: number; top: number } | undefined>(undefined);
	/** "Show earlier messages" asked: the scroller as it was then. */
	const asked = useRef<{ height: number; top: number } | undefined>(undefined);
	/**
	 * Earlier rows asked of the server (the rows here had run out): the chat's first row and how many there were then.
	 * When its page comes in above them, the next EARLIER_ROWS of it are drawn, the rest left behind the button.
	 */
	const reading = useRef<{ epoch: number; first: string | null; length: number } | undefined>(undefined);
	const [loading, setLoading] = useState(false);
	const [, redraw] = useState(0);
	const same = kept.current.epoch === epoch;
	const place = useApp((s) => s.session.restore?.focusId === s.conv.focusId ? s.session.restore : undefined);
	const resume = !same && place && all.includes(place.first) ? place : undefined;
	// The whole copy has just come, after rows drawn from what was kept or from a partial snapshot.
	const settling = same && kept.current.stale && !stale;
	const asking = reading.current;
	// The server's page has come in above the rows that were first.
	const landed = same && asking !== undefined && asking.epoch === epoch && all.length > 0 && all[0] !== asking.first;
	// A snapshot after much was said meanwhile can replace the entire cached window. A pixel offset into
	// unrelated rows is meaningless, so reopen at the newest message if the anchor was lost.
	const lost = settling && kept.current.expanded && !!kept.current.anchor && !all.includes(kept.current.anchor);
	const expanded = !!resume || landed || (same && kept.current.expanded && !lost);
	let base = !same || (settling && !expanded) ? undefined : kept.current.anchor;
	if (resume) base = resume.first;
	if (landed) base = landedAnchor(all, asking);
	// Nothing to decide on before its rows come (the snapshot).
	const { from, anchor } = all.length === 0 ? { from: 0, anchor: undefined } : tailOf(all, base);
	const ids = useMemo(() => (from === 0 ? all : all.slice(from)), [all, from]);
	/**
	 * The log is a live region: earlier rows drawn into it would be read out as new messages, all of them. It is quiet
	 * while they come (from the render that draws them), and live again two frames on, once the browser has taken them
	 * in (the click's effects run in the same task as its render, so restoring there would be no quiet at all).
	 */
	const [quiet, setQuiet] = useState(false);
	useLayoutEffect(() => {
		kept.current = { epoch, anchor, stale, expanded };
		if (landed || (reading.current !== undefined && reading.current.epoch !== epoch)) reading.current = undefined;
		const el = scroller.ref.current;
		// Rows came above: the scroller moves by what they added (or took away), so what the reader sees stays put. Asked
		// for, always (the server's page as it lands, from where the reader is then); brought by the whole snapshot, only
		// for a reader who scrolled up (pinned, the chat pins itself).
		// An anchored cached window keeps its top when the snapshot adds messages below it.
		const adjust = settling && !expanded && !lost && !scroller.isStuck();
		const was = same ? asked.current ?? (landed || adjust ? geometry.current : undefined) : undefined;
		if (!same || lost) scroller.restore(resume?.top);
		asked.current = undefined;
		if (el && was) el.scrollTop = was.top + (el.scrollHeight - was.height);
		if (el) geometry.current = { height: el.scrollHeight, top: el.scrollTop };
		if (settling || landed) setQuiet(true);
	});
	useEffect(() => {
		if (!quiet) return;
		let frame = requestAnimationFrame(() => (frame = requestAnimationFrame(() => setQuiet(false))));
		return () => cancelAnimationFrame(frame);
	}, [quiet, from]);
	const showMore = () => {
		const el = scroller.ref.current;
		if (from === 0) {
			// Every row here is drawn: the rest are on the server.
			// No row at all is possible too: tool results whose calls the snapshot left out draw none. The entries' own
			// cursor drives the read (store/history.ts), so it goes ahead.
			if (!earlier || loading) return;
			reading.current = { epoch, first: all[0] ?? null, length: all.length };
			setLoading(true);
			void loadEarlier().then((came) => {
				if (!came) reading.current = undefined;
				setLoading(false);
			});
			return;
		}
		if (el) asked.current = { height: el.scrollHeight, top: el.scrollTop };
		const to = Math.max(0, from - EARLIER_ROWS);
		kept.current = { ...kept.current, anchor: to === 0 ? null : (all[to] ?? null), expanded: true };
		setQuiet(true);
		redraw((n) => n + 1);
	};
	return { ids, hidden: from, quiet: quiet || settling || landed, showMore, geometry, loading };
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

function Empty() {
	const hasItems = useConv((c) => c.hasItems);
	const busy = useConv((c) => c.busy);
	// Not "nothing here" while the chat's snapshot is still on its way (a chat just opened has no rows until it comes).
	const waiting = useChatLoading() !== undefined;
	const failed = useChatFailed();
	const loading = waiting || failed;
	const kind = useConv((c) => (c.focusId === MAIN_CONVERSATION ? "main" : c.focus.kind === "temp" ? "temp" : c.focus.kind === "agent" ? "agent" : "thread"));
	const several = useConv((c) => severalMachines(c.runners));
	const title = useConv((c) => c.focus.title);
	const agent = useShownAgent()?.agent as SummaryAgent | undefined;
	const expression = useChatFace(agent);
	// Main's face, when it wears one, stands where PiTerm's mark is (as an agent's face does on its own empty chat).
	const mainTile = useMainTile();
	const mainRun = useMainRun();
	return (
		<section id="empty" className="empty" hidden={hasItems || busy || loading} data-kind={kind === "agent" ? `agent:${title}` : kind}>
			{/* Main's empty chat carries PiTerm's mark (the first thing a new install shows), or the face Main wears instead:
			    one figure over the words, never both. */}
			{kind === "main" && (pictureTile(mainTile) ? <Avatar key="main" agent={mainTile} expression={faceExpression(mainRun)} className="agent-avatar empty-face" /> : <BrandMark className="brand-mark empty-mark" />)}
			{kind === "agent" && pictureTile(agent) && <Avatar key={`agent:${agent?.id ?? title}`} agent={agent} expression={expression} className="agent-avatar empty-face" />}
			{/* Who a message here goes to, plainly (live.ts emptyTitle). "Your turn" means only that an agent waits on your
			    answer (dots.ts), and a chat that is merely ready has no dot. */}
			<p id="empty-title" className="empty-title">
				{emptyTitle(kind, agent?.name ?? title)}
			</p>
			{/* What "temporary" honestly means (docs/threads.md §7): kept out of memory, the chat list and search; its words are
			    in storage until the next sweep, about a day at most. */}
			<p id="empty-text">
				{
					{
						main: `Ask anything. Your agent keeps working after you close this tab, and its tools run on ${several ? "your machines while they're" : "your Mac while it's"} awake.`,
						thread: "A new chat starts fresh: it has your instructions and skills, not the main chat's memory.",
						temp: `Nothing said here goes into ${mainLabel()}'s memory, your chats or search. Once it ends, it's deleted from storage within about a day.`,
						agent: `Its own ongoing chat: it has your instructions and skills, not ${mainLabel()}'s memory, and runs on its own model and tools.`,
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
 * once they scroll up. It is pinned again when something asks (ui.stick: a send or a note saved), when
 * another chat opens without a saved place, and when the chat comes back after another view took its place, if it was
 * pinned when it went. Growth is seen by a ResizeObserver on what the chat holds, so the scroll height is read only
 * then, and only while pinned. Growth brought by a frame or a keyboard resize pins it: a fold the
 * user opened, or the composer growing as they type, leaves the chat where it is until the next frame grows it.
 */
/** `geometry`: useTail's record of the scroller, kept current here as the reader scrolls. */
function useStickToBottom(tab: string, geometry: () => RefObject<{ height: number; top: number } | undefined>, first: () => string | undefined) {
	const ref = useRef<HTMLDivElement>(null);
	const stuck = useRef(true);
	/** Whether the chat was pinned to its newest message when another view took its place. */
	const stuckBefore = useRef(true);
	const shownTab = useRef(tab);
	const stick = useApp((s) => s.ui.stick);
	const focusId = useConv((c) => c.focusId);
	const temporary = useConv((c) => c.focus.kind === "temp");
	const pin = () => {
		const el = ref.current;
		if (stuck.current && el && !el.hidden) el.scrollTop = el.scrollHeight;
	};

	const restore = (top?: number) => {
		stuck.current = stuckBefore.current = top === undefined;
		if (top === undefined) {
			setReadingPlace();
			pin();
		} else if (ref.current) ref.current.scrollTop = top;
	};

	useLayoutEffect(() => {
		restore();
	}, [stick]);

	// The chat's snapshot drawn (its first rows, or the whole after its newest): pinned, if it was, in the render that drew
	// them, whatever the frame they came in.
	const loaded = useApp((s) => (s.session.loadedFocus === s.conv.focusId ? (s.session.partial ? "partial" : "whole") : "no"));
	useLayoutEffect(() => {
		if (loaded !== "no") pin();
	}, [loaded]);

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
	// Two frames on it is over, so a frame that changed no size leaves nothing for a later fold to pin with.
	const framed = useRef(true);
	useEffect(() => {
		let pending = 0;
		const stop = app.subscribe(
			(s) => s.conv.version,
			() => {
				framed.current = true;
				cancelAnimationFrame(pending);
				// Keep the latest frame eligible through layout. An older callback must not clear it mid-stream.
				pending = requestAnimationFrame(() => {
					pending = requestAnimationFrame(() => { framed.current = false; });
				});
			},
		);
		return () => {
			stop();
			cancelAnimationFrame(pending);
		};
	}, []);

	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		let keyboard = false;
		const observer = new ResizeObserver((entries) => {
			const open = document.body.hasAttribute("data-chat-keyboard");
			const resized = (open || keyboard) && entries.some((entry) => entry.target === el);
			keyboard = open;
			if (!framed.current && !resized) return;
			pin();
		});
		// The chat's own box (the composer, the keyboard, the window) and each thing in it: the log and empty state.
		observer.observe(el);
		for (const child of el.children) observer.observe(child);
		return () => observer.disconnect();
	}, []);

	const onScroll = () => {
		const el = ref.current;
		if (!el || el.hidden) return;
		const { scrollTop, scrollHeight, clientHeight } = el;
		stuck.current = scrollHeight - scrollTop - clientHeight < 80;
		geometry().current = { height: scrollHeight, top: scrollTop };
		const row = first();
		setReadingPlace(stuck.current || temporary || !row ? undefined : { focusId, first: row, top: scrollTop });
		// Words have gone under the bar: it draws its edge (style.css .scroller[data-scrolled]).
		el.toggleAttribute("data-scrolled", scrollTop > 2);
	};

	return { ref, onScroll, restore, isStuck: () => stuck.current };
}
