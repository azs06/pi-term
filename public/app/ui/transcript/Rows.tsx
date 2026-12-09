/*
 * The transcript's rows (app.js renderItem): one memo'd component per row, reading its own item from the store, so a
 * frame re-renders only the rows that changed (while a reply streams, just the live one). React keeps each row's
 * element, so a <details> the user opened stays open while its row changes: what app.js's wasOpen carried over.
 */
import { type MouseEvent, memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { agentAskParts, askBody, askNotSent, askNotSentBody, askParts, briefRequestView, chatHash, sessionCard, sessionHash, tapOpensCard, toolSummary } from "../../state.js";
import { liveBlocks, markdown } from "../../lib/markdown.ts";
import { useDayNow } from "../../lib/time.ts";
import { useApp, useConv, useShallow, useTranscriptItem } from "../../store/hooks.ts";
import type {
	AgentAskItem,
	AgentMessageItem,
	AskItem,
	AssistantItem,
	CardItem,
	ErrorItem,
	LineItem,
	LinkCardItem,
	ReportItem,
	SessionItem,
	ThinkingItem,
	ToolItem,
	ToolsItem,
	TranscriptItem,
	UserItem,
} from "../../store/types.ts";
import { useMainName, useMainTile } from "../agents/main.ts";
import { Avatar, Icon, IconButton, StatusDot } from "../common/Icon.tsx";
import { Quoted } from "../common/Quoted.tsx";
import {
	ASKED_ICON,
	BELL_ICON as BELL,
	BRAIN_ICON,
	CHEVRON_RIGHT_ICON,
	GITHUB_ICON,
	GLOBE_ICON,
	HAMMER_ICON,
	LINK_ICON,
	NOTE_ICON,
	PENCIL_ICON,
	PROMPT_ICON,
	REFRESH_ICON,
	REPEAT_ICON as REPEAT,
	SEARCH_ICON,
	VIEW_ICON,
} from "../common/icons.ts";
import { cardWhen, runDigest, validTimestamp } from "./cards.ts";
import { editAsNew, type MenuItem, openMessageMenu, pressHandlers, react } from "./MessageMenu.tsx";
import { actionsFor, copyText } from "./actions.ts";
import { COPIED_MS, copyToClipboard, enhanceCodeBlocks } from "./codeBlocks.ts";
import { failureReason, groupLabel, shellCursor, summaryParts, TOOL_STATE_WORDS, type ToolState, toolState, traceSummary, waitingOnYou } from "./live.ts";
import { ToolOutput } from "./ToolOutput.tsx";
import { CHECK, CHEVRON_RIGHT, COPY, EDIT, errorHead, peek, SMILE_PLUS } from "./text.ts";

/**
 * One row of the chat, by id. `last`: the newest reply, the chat's last word (actions.ts lastReplyId). `trace`: on a
 * settled work run's first row, the ids of all the thinking and tool rows it holds in order (live.ts turnTraces).
 * `run`: on the first of several job reports in a row, all of their ids in order (cards.ts cardRuns).
 */
export const Row = memo(function Row({ id, last = false, trace, run }: { id: string; last?: boolean; trace?: string; run?: string }) {
	const item = useTranscriptItem(id);
	if (trace && (item?.kind === "thinking" || item?.kind === "tools")) return <Trace ids={trace} />;
	if (run && item?.kind === "job") return <CardRun ids={run} />;
	return item ? <Item item={item} last={last} /> : null;
});

function Item({ item, last }: { item: TranscriptItem; last: boolean }) {
	switch (item.kind) {
		case "user":
			return <User item={item} />;
		case "agent-message":
			return <AgentMessage item={item} />;
		case "report":
			return <Report item={item} />;
		case "agent-ask":
			return <AgentAsk item={item} />;
		case "assistant":
			return <Assistant item={item} last={last} />;
		case "thinking":
			return <Thinking item={item} />;
		case "tools":
			return <Tools item={item} />;
		case "tool":
			return <Tool item={item} standalone />;
		case "ask":
			return <Ask item={item} />;
		case "session":
			return <Session item={item} />;
		case "divider":
		case "notice":
			return <Line item={item} />;
		case "brief":
			return <BriefCard item={item} own />;
		case "job":
		case "capture":
		case "ticker":
		case "github":
		case "plugin":
			return <Card item={item} own />;
		case "error":
			return <ErrorRow item={item} />;
	}
}

/** A settled reply's HTML, cached by its words (lib/markdown.ts); a streaming one is LiveBody's. */
function useMarkdown(text: string): string {
	// The addresses from /whoami change how links and images are drawn: HTML from before them is drawn again.
	const appsUrl = useApp((s) => s.session.appsUrl);
	const formerUrls = useApp((s) => s.session.formerUrls);
	return useMemo(() => markdown(text), [text, appsUrl, formerUrls]);
}

/**
 * A reply's .body: its HTML once settled; while it streams, block by block (lib/markdown.ts liveBlocks), each block's
 * nodes kept while its HTML is the same, so a delta replaces only the last block's (the whole reply's, app.js). The
 * blocks are the body's own children, as style.css's `.body > :first-child` wants them. A reply that streamed here keeps
 * its body when it settles: drawn whole, the same HTML is left as it is (no nodes replaced, no height jump), and only
 * HTML the blocks drew otherwise is drawn again, as a reply loaded finished is.
 */
function MarkdownBody({ text, live }: { text: string; live: boolean }) {
	const streamed = useRef(live);
	if (live) streamed.current = true;
	return streamed.current ? <LiveBody text={text} live={live} /> : <SettledBody text={text} />;
}

function SettledBody({ text }: { text: string }) {
	return <HtmlBody html={useMarkdown(text)} />;
}

/** A .body of finished HTML, its code blocks given their header and colours (codeBlocks.ts). */
function HtmlBody({ html }: { html: string }) {
	const ref = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		if (ref.current) enhanceCodeBlocks(ref.current);
	}, [html]);
	return <div className="body" ref={ref} dangerouslySetInnerHTML={{ __html: html }} />;
}

function LiveBody({ text, live }: { text: string; live: boolean }) {
	const appsUrl = useApp((s) => s.session.appsUrl);
	const formerUrls = useApp((s) => s.session.formerUrls);
	const ref = useRef<HTMLDivElement>(null);
	/** What is drawn: each block's HTML and its nodes. */
	const drawn = useRef<{ html: string; nodes: ChildNode[] }[]>([]);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el) return;
		// Settled: one block, the whole reply's HTML (cached as any finished reply's).
		const blocks = live ? liveBlocks(text) : [markdown(text)];
		const was = drawn.current;
		if (!live && was.map((block) => block.html).join("") === blocks[0]) {
			drawn.current = [{ html: blocks[0], nodes: was.flatMap((block) => block.nodes) }];
			enhanceCodeBlocks(el);
			return;
		}
		let kept = 0;
		while (kept < was.length && kept < blocks.length && was[kept]?.html === blocks[kept]) kept++;
		for (const block of was.slice(kept)) for (const node of block.nodes) node.remove();
		const next = was.slice(0, kept);
		for (const html of blocks.slice(kept)) {
			const template = document.createElement("template");
			template.innerHTML = html;
			const nodes = [...template.content.childNodes];
			el.append(...nodes);
			next.push({ html, nodes });
		}
		drawn.current = next;
		// The last block's code may still be growing: its header now, its colours once it is done.
		enhanceCodeBlocks(el, live ? (next.at(-1)?.nodes ?? []) : []);
	}, [text, live, appsUrl, formerUrls]);
	return <div className="body" ref={ref} />;
}

/** An agent's name as its sidebar row has it now, for a step that names it by id: a string, so only a rename re-renders. */
function useAgentName(agentId: unknown): string | undefined {
	return useConv((c) => (typeof agentId === "string" ? c.summaries.find((row) => row.agent?.id === agentId)?.agent?.name : undefined));
}

/** An agent's sidebar record by id (referentially stable while summaries don't change), for tile and name before a call settles. */
function useAgentMeta(agentId: unknown) {
	return useConv((c) => (typeof agentId === "string" ? c.summaries.find((row) => row.agent?.id === agentId)?.agent : undefined));
}

function User({ item }: { item: UserItem }) {
	return (
		<li className="item user" {...pressHandlers(item)}>
			<span className="item-label">You</span>
			{/* A message the user tagged this agent in, in another chat: said where, over it. */}
			{item.via !== undefined && <span className="via-label">{`You tagged it in ${item.via}`}</span>}
			<div className="body">
				<Tagged text={item.text} tags={item.tags} />
			</div>
			{(item.images?.length ?? 0) > 0 && (
				<div className="photos">
					{item.images.map((src, i) => (
						<img key={i} src={src} alt={`Photo ${i + 1}`} loading="lazy" />
					))}
				</div>
			)}
			<MessageActions item={item} last={false} />
		</li>
	);
}

/** A user message's words with each "@name" it tagged marked, as typed (the tags' own lines are not shown). */
function Tagged({ text, tags }: { text: string; tags?: UserItem["tags"] }) {
	const pieces = useMemo(() => tagPieces(text, tags), [text, tags]);
	return pieces.map((piece, i) =>
		typeof piece === "string" ? (
			piece
		) : (
			<span key={i} className="mention" data-kind={piece.kind}>
				{piece.text}
			</span>
		),
	);
}

/** The words cut at each "@label" of `tags`, the longest label first where two start alike. */
function tagPieces(text: string, tags: UserItem["tags"]): (string | { kind: string; text: string })[] {
	if (!tags?.length) return [text];
	const sorted = [...tags].sort((a, b) => b.label.length - a.label.length);
	const out: (string | { kind: string; text: string })[] = [];
	let rest = text;
	while (rest !== "") {
		let found: { at: number; tag: { kind: string; label: string } } | undefined;
		for (const tag of sorted) {
			const at = rest.indexOf(`@${tag.label}`);
			if (at >= 0 && (found === undefined || at < found.at)) found = { at, tag };
		}
		if (found === undefined) break;
		if (found.at > 0) out.push(rest.slice(0, found.at));
		out.push({ kind: found.tag.kind, text: `@${found.tag.label}` });
		rest = rest.slice(found.at + found.tag.label.length + 1);
	}
	if (rest !== "") out.push(rest);
	return out;
}

/**
 * A message from another agent or Main (Main.dc.html): "from <name>" over a bordered bubble, on the left. Quoted: it is
 * another agent's words, which may quote what it read, so its formatting shows and nothing in it is a link.
 */
function AgentMessage({ item }: { item: AgentMessageItem }) {
	return (
		<li className="item agent-message">
			<span className="from-label">{`from ${item.name}`}</span>
			<Quoted text={item.text} />
		</li>
	);
}

/**
 * An agent's message to Main: its tile, "Scout answered", when, and Open chat over its words, then chips for what its
 * integrations read that the words cite. Its words are quoted Markdown (common/Quoted.tsx): their formatting shows, and
 * since they quote what it read, only a link to one of its integrations' own hosts is a link.
 */
function Report({ item }: { item: ReportItem }) {
	return (
		<li className="item report">
			<article className="report-card">
				{/* Its head opens its chat while the agent is there, not only the Open chat link in it. */}
				<header className="report-head" data-openable={item.chat !== undefined ? "" : undefined} onClick={(event) => openOnTap(event, "report-open")}>
					<Avatar agent={item.tile ?? { name: item.name }} className="agent-avatar agent-tile report-tile" />
					<span className="report-title">
						{item.answers ? (
							<>
								<span className="report-name">{item.name}</span> <span className="report-verb">answered</span>
							</>
						) : (
							<>
								<span className="report-verb">From</span> <span className="report-name">{item.name}</span>
							</>
						)}
					</span>
					<span className="report-meta">
						<CardTime at={item.at} />
						{/* Its chat, while the agent is there (transcript's followAgents). */}
						<a className="report-open" href={item.chat !== undefined ? chatHash(item.chat) : undefined} hidden={item.chat === undefined} aria-label={`Open ${item.name}'s chat`}>
							Open chat
							<Icon path={CHEVRON_RIGHT_ICON} size={14} />
						</a>
					</span>
				</header>
				<Quoted className="body report-body" text={item.text} hosts={item.hosts} />
				{item.sources.length > 0 && (
					<div className="report-sources">
						{item.sources.map((source, i) => (
							<a key={i} className="report-source" href={source.url} target="_blank" rel="noopener noreferrer" title={source.url}>
								<Icon path={LINK_ICON} size={12} />
								<span>{[source.source, source.title, source.figure].filter(Boolean).join(" · ")}</span>
							</a>
						))}
					</div>
				)}
			</article>
		</li>
	);
}

/**
 * A card's tap: the card opens what its Open link names (`link`, a class), wherever on the card it was tapped. The link
 * stays the way in for a keyboard and a screen reader, and a link or button on the card keeps its own click.
 */
function openOnTap(event: MouseEvent<HTMLElement>, link: string): void {
	const target = event.target instanceof Element ? event.target : null;
	if (!tapOpensCard(event, Boolean(target?.closest("a, button, summary, input, textarea, select")), Boolean(getSelection()?.toString()))) return;
	event.currentTarget.querySelector<HTMLAnchorElement>(`a.${link}:not([hidden])`)?.click();
}

/**
 * Main's message to an agent: a quiet left-ruled disclosure (like Trace) so an outgoing handoff stays lighter than the
 * Report card that answers it. Collapsed: chevron, agent tile, "Asked Name · state", single-line preview, and Open chat
 * as a sibling pill on the right. Expanded: preview hides so the first line isn't duplicated, and what Main sent (or why
 * it wasn't sent) sits along the left rail.
 */
function AgentAsk({ item }: { item: AgentAskItem }) {
	const [open, setOpen] = useState(false);
	const panelId = useId();
	const agentId = item.agentId ?? item.args?.agentId;
	const agent = useAgentMeta(agentId);
	const parts = agentAskParts(item, agent?.name !== undefined && typeof item.args?.agentId === "string" ? new Map([[item.args.agentId, agent.name]]) : undefined);
	const tile = item.tile ?? (agent ? { name: agent.name, avatar: agent.avatar, ...(agent.color && { color: agent.color }), ...(agent.face && { face: agent.face }) } : { name: parts.who });
	const notSent = askNotSent(item);
	const why = notSent ? askNotSentBody(item) : undefined;
	const bodyText = String(item.args?.text ?? "");
	const hasBody = Boolean(why || bodyText.trim());
	return (
		// Not sent: "· not sent" and the left rail in the colour of a failure, not of a step that went.
		<li className="item agent-ask" data-status={item.status} data-working={String(Boolean(item.working))} data-error={notSent ? "true" : undefined} data-open={open ? "true" : undefined}>
			<div className="agent-ask-bar">
				<button type="button" className="agent-ask-toggle" aria-expanded={open} aria-controls={hasBody ? panelId : undefined} disabled={!hasBody} data-static={hasBody ? undefined : ""} onClick={() => setOpen((v) => !v)}>
					<Icon path={CHEVRON_RIGHT} size={14} />
					<Avatar agent={tile} className="agent-avatar agent-tile agent-ask-tile" />
					<span className="agent-ask-who">
						<span className="agent-ask-verb">{parts.verb}</span> <span className="agent-ask-name">{parts.who}</span>
					</span>
					{parts.state && <span className="ask-state">{`· ${parts.state}`}</span>}
					{parts.preview && <span className="agent-ask-preview">{parts.preview}</span>}
				</button>
				{item.chat !== undefined && (
					<a className="report-open agent-ask-open" href={chatHash(item.chat)} aria-label={`Open ${parts.who}'s chat`}>
						Open chat
						<Icon path={CHEVRON_RIGHT_ICON} size={14} />
					</a>
				)}
			</div>
			{hasBody && (
				<div id={panelId} className="agent-ask-rail" hidden={!open}>
					{why ? (
						<p className="ask-why">
							{why.text}
							{why.setup && (
								<>
									{" "}
									<a className="setup-chip" href={`#settings/connectors/${why.setup.id}`}>
										{why.setup.label}
									</a>
								</>
							)}
						</p>
					) : (
						// What Main sent, as it wrote it: its formatting drawn, nothing in it a link (it may quote what it read).
						<Quoted className="body agent-ask-sent" text={bodyText} />
					)}
				</div>
			)}
		</li>
	);
}

function Assistant({ item, last }: { item: AssistantItem; last: boolean }) {
	return (
		<li className="item assistant" data-live={item.live ? "true" : undefined} {...pressHandlers(item.entry !== undefined ? item : undefined)}>
			<MarkdownBody text={item.text} live={item.live} />
			<MessageActions item={item} last={last} />
		</li>
	);
}

/**
 * A settled run of thinking and tool bursts merged into one left-ruled disclosure (live.ts turnTraces): one muted line
 * on the reply's left edge, and opened, each thought and tool call in chronological order along a single rail.
 */
function Trace({ ids }: { ids: string }) {
	const list = useMemo(() => ids.split(" "), [ids]);
	// Re-render only when any of this trace's own items change (not on unrelated streaming rows).
	const items = useConv(useShallow((c) => list.map((id) => c.items.get(id))));
	const parts: (ThinkingItem | ToolsItem)[] = [];
	const allTools: ToolItem[] = [];
	let hasThinking = false;
	for (const entry of items) {
		if (!entry) continue;
		if (entry.kind === "thinking") {
			if (entry.text.trim()) {
				hasThinking = true;
				parts.push(entry);
			}
		} else if (entry.kind === "tools") {
			parts.push(entry);
			for (const tool of entry.tools) allTools.push(tool);
		}
	}
	const { words, state } = traceSummary(hasThinking, allTools);
	return (
		<li className="item trace" data-failed={String(Boolean(state))}>
			<details className="trace-fold">
				<summary>
					<Icon path={workIcon(hasThinking, allTools)} size={16} className="icon work-icon" />
					<span>
						{words}
						{state && (
							<>
								{" · "}
								<span className="tool-group-failed">{state}</span>
							</>
						)}
					</span>
				</summary>
				<div className="trace-rail" data-tools-only={hasThinking ? undefined : "true"}>
					{parts.map((part) =>
						part.kind === "thinking" ? (
							<Quoted key={String(part.id)} className="body thinking-part" text={part.text} />
						) : (
							<ol key={String(part.id)} className="trace-tools surface-graphite">
								{part.tools.map((tool) => (
									<Tool key={String(tool.id)} item={tool} />
								))}
							</ol>
						),
					)}
				</div>
			</details>
		</li>
	);
}

function Thinking({ item, fold }: { item: ThinkingItem; fold?: string }) {
	// A turn's thoughts in one fold, in the order they came (a string, so only a change in them re-renders).
	const texts = useConv((c) => (fold ? JSON.stringify(fold.split(" ").map((id) => (c.items.get(id) as ThinkingItem | undefined)?.text ?? "")) : ""));
	const parts = texts ? (JSON.parse(texts) as string[]).filter((text) => text.trim()) : [item.text];
	return (
		<li className="item thinking" data-row-id={String(item.id)} data-live={item.live ? "true" : undefined}>
			<details>
				<summary>
					{/* The brain turns green only while it is the newest row and still thinking (style.css). */}
					<Icon path={BRAIN_ICON} size={16} className="icon work-icon" />
					<span className="live-label">Thinking</span>
				</summary>
				<div className="body">
					{parts.map((text, i) => (
						<Quoted key={i} className="thinking-part" text={text} live={item.live} />
					))}
				</div>
			</details>
		</li>
	);
}

/**
 * A burst of tool calls is one muted line on the reply's left edge; tap it for the calls, each foldable as before. Only
 * its "· 2 failed" takes the danger colour, as only a failed call's state word and cross do.
 */
function Tools({ item }: { item: ToolsItem }) {
	const details = useRef<HTMLDetailsElement>(null);
	// Open while a call runs; once they are done it stays as it was (open, unless the user folded it).
	useLayoutEffect(() => {
		if (item.active && details.current) details.current.open = true;
	}, [item.active]);
	const parts = summaryParts(item.summary, item.tools.filter((tool) => tool.status === "done" && tool.isError).length);
	// While its calls go, a count: the calls under it say what each does, and whether it runs or waits.
	const words = groupLabel(parts.words, item.active, item.tools.length);
	const state = parts.state;
	return (
		<li className="item tools" data-row-id={String(item.id)} data-failed={String(item.failed)}>
			<details className="tool-group" ref={details}>
				<summary>
					<Icon path={workIcon(false, item.tools)} size={16} className="icon work-icon" />
					<span>
						{words}
						{state && (
							<>
								{" · "}
								<span className="tool-group-failed">{state}</span>
							</>
						)}
					</span>
				</summary>
				<ol className="tool-list surface-graphite">
					{item.tools.map((tool) => (
						<Tool key={String(tool.id)} item={tool} />
					))}
				</ol>
			</details>
		</li>
	);
}

/** Each kind of call's mark, grouped as state.js toolGroupSummary counts them; any other tool takes the hammer. */
const TOOL_ICONS: Record<string, string> = {
	bash: PROMPT_ICON,
	read: VIEW_ICON,
	write: PENCIL_ICON,
	edit: PENCIL_ICON,
	grep: SEARCH_ICON,
	find: SEARCH_ICON,
	ls: SEARCH_ICON,
	recall: SEARCH_ICON,
	zoom: SEARCH_ICON,
	web_search: GLOBE_ICON,
	web_fetch: GLOBE_ICON,
	message_agent: ASKED_ICON,
};

function toolIcon(name: string): string {
	return TOOL_ICONS[name] ?? HAMMER_ICON;
}

/**
 * The mark on a line of work: the brain for thoughts alone, a kind's own mark when every call in it is that kind
 * (all commands, all reads), else the hammer for mixed work.
 */
function workIcon(hasThinking: boolean, tools: readonly { name: string }[]): string {
	if (tools.length === 0) return BRAIN_ICON;
	if (hasThinking) return HAMMER_ICON;
	const icons = new Set(tools.map((tool) => toolIcon(tool.name)));
	return icons.size === 1 ? [...icons][0]! : HAMMER_ICON;
}

/** Each state's node on the group's line: a ring while it starts or waits, a dot while it runs, a check, a cross. */
const NODES: Record<ToolState, string> = {
	starting: "M6 2.75a3.25 3.25 0 1 1 0 6.5a3.25 3.25 0 1 1 0-6.5Z",
	waiting: "M6 2.75a3.25 3.25 0 1 1 0 6.5a3.25 3.25 0 1 1 0-6.5Z",
	running: "M6 2a4 4 0 1 1 0 8a4 4 0 1 1 0-8Z",
	done: "M2.75 6.25l2.25 2.25 4.25-4.75",
	failed: "M3.5 3.5l5 5M8.5 3.5l-5 5",
};

function Tool({ item, standalone = false }: { item: ToolItem; standalone?: boolean }) {
	const output = item.result ?? item.output ?? "";
	// While this chat waits on an approval, its calls still going wait with it, not "running" (live.ts waitingOnYou).
	const waiting = useConv((c) => item.status !== "done" && waitingOnYou(c.approvals, c.focusId, c.focus.agentId));
	const state = toolState(item.status, Boolean(item.isError), waiting);
	// A failure's first words, as the result has them, on the line under the call: the raw output stays folded.
	const reason = state === "failed" ? failureReason(output) : "";
	// message_agent's receiver by name, from the sidebar's agent rows.
	const to = item.name === "message_agent" && item.args && typeof (item.args as { to?: unknown }).to === "string" ? (item.args as { to: string }).to.trim() : undefined;
	const name = useAgentName(to);
	const details = useRef<HTMLDetailsElement>(null);
	// Running commands open so their output streams in view; finished ones fold away, a failed one too (its reason shows).
	const open = item.status !== "done";
	useLayoutEffect(() => {
		if (details.current) details.current.open = open;
	}, [open]);
	// The block cursor's one place: the end of a shell command while it runs (not while it waits on you, or once done).
	const shell = shellCursor(item.name, state);
	const command = toolSummary(item.name, item.args, to !== undefined && name !== undefined ? new Map([[to, name]]) : undefined);
	return (
		<li className={standalone ? "item tool tool-solo surface-graphite" : "item tool"} data-status={item.status} data-error={String(Boolean(item.isError))} data-state={state} data-shell={shell ? "running" : undefined}>
			<svg className="tool-node" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
				<path d={NODES[state]} />
			</svg>
			<details className="tool-card" ref={details}>
				<summary>
					<Icon path={toolIcon(item.name)} size={14} className="icon tool-prompt" />
					<span className="tool-name">{item.name}</span>
					{shell ? (
						// The command and its cursor share the line's rest: a long command is cut short, the cursor kept after it.
						<span className="tool-shell">
							<span className="tool-cmd">{command}</span>
							<span className="shell-cursor" aria-hidden="true"></span>
						</span>
					) : (
						command && <span className="tool-cmd">{command}</span>
					)}
					<span className="tool-state">{TOOL_STATE_WORDS[state]}</span>
					{reason && <span className="tool-reason">{reason}</span>}
				</summary>
				<ToolOutput output={output} status={item.status} failed={state === "failed"} />
			</details>
		</li>
	);
}

/**
 * An agent's question to Main's memory (Main.dc.html): a quiet left-ruled disclosure (matching AgentAsk and Trace).
 * Collapsed: chevron, Main's tile, "Asked Main's memory · state", and a state-adaptive preview (the question while
 * asking, the answer's first prose sentence once settled, or the error's first line). Expanded: preview hides, and
 * along the 2px left rail sit the asking agent's turn (with its avatar) and Main's memory's answer.
 */
function Ask({ item }: { item: AskItem }) {
	const main = useMainName();
	const mainTile = useMainTile();
	const focus = useConv(useShallow((c) => ({ agentId: c.focus.agentId, title: c.focus.title, kind: c.focus.kind })));
	const asker = useAgentMeta(focus.agentId);
	const askerName = asker?.name || (focus.kind === "agent" && focus.title ? focus.title : "This agent");
	const askerTile = asker
		? { name: asker.name, avatar: asker.avatar, ...(asker.color && { color: asker.color }), ...(asker.face && { face: asker.face }) }
		: focus.kind === "agent" && focus.title
			? { name: focus.title }
			: undefined;
	const parts = askParts(item, main);
	const body = askBody(item, main);
	return (
		<li className="item ask" data-status={item.status} data-error={item.isError ? "true" : undefined}>
			<details className="ask-disclosure">
				<summary>
					<Icon path={CHEVRON_RIGHT} size={14} />
					<Avatar agent={mainTile} className="agent-avatar agent-tile ask-tile" />
					<span className="ask-who">
						<span className="ask-verb">{parts.verb}</span> <span className="ask-target">{parts.target}</span>
					</span>
					<span className="ask-state">{`· ${parts.state}`}</span>
					{parts.preview && (
						<span className="ask-preview" data-kind={parts.previewKind}>
							{parts.preview}
						</span>
					)}
				</summary>
				<div className="ask-rail">
					<div className="ask-turn">
						<div className="ask-turn-head">
							{askerTile && <Avatar agent={askerTile} className="agent-avatar agent-tile ask-asker-tile" />}
							<span className="ask-turn-label">
								<span className="ask-turn-actor">{askerName}</span> asked
							</span>
						</div>
						<p className="ask-prompt">{item.question}</p>
					</div>
					<div className="ask-turn ask-answer">
						<div className="ask-turn-head">
							<span className="ask-turn-label">
								<span className="ask-turn-actor">{parts.target}</span>
								{parts.answerVerb ? ` ${parts.answerVerb}` : ""}
							</span>
						</div>
						{/* The reader answers in Markdown, as any reply does: rendered (and sanitized) like one. */}
						{"markdown" in body ? <AskAnswer text={body.markdown} live={item.status !== "done"} /> : <div className="body ask-empty">{body.text}</div>}
					</div>
				</div>
			</details>
		</li>
	);
}

/** The answer while it streams in (its tool output) is drawn as a live reply's, not cached. */
function AskAnswer({ text, live }: { text: string; live: boolean }) {
	return <MarkdownBody text={text} live={live} />;
}

/** Main handed coding work to a session (docs/coding-sessions.md §5): one line, its title and state, with a link. */
function Session({ item }: { item: SessionItem }) {
	const card = sessionCard(item);
	return (
		<li className="item session" data-status={item.status} data-error={String(Boolean(item.isError))}>
			<div className="ask-card session-card" data-openable={card.sessionId !== undefined ? "" : undefined} onClick={(event) => openOnTap(event, "session-open")}>
				<span className="ask-question">{`Coding session: ${card.title}`}</span>
				{/* Where it went (repo · branch), or why it didn't: the card is the only place the user sees either. */}
				<span className="ask-state">{` · ${card.state}${card.detail ? ` · ${card.detail}` : ""}`}</span>
				<a className="session-open" href={card.sessionId !== undefined ? sessionHash(card.sessionId) : undefined} hidden={card.sessionId === undefined}>
					Open
				</a>
			</div>
		</li>
	);
}

function Line({ item }: { item: LineItem }) {
	return <li className={`item ${item.kind}`}>{item.text}</li>;
}

/** A card's mark by what it is: the bell or repeat sign Today draws before a job, not an emoji. */
function cardIcon(item: CardItem | LinkCardItem): string {
	switch (item.kind) {
		case "job":
			return item.title === "Reminder" ? BELL : REPEAT;
		case "brief":
			return ASKED_ICON;
		case "capture":
			return NOTE_ICON;
		case "ticker":
			return REFRESH_ICON;
		case "github":
			return GITHUB_ICON;
		case "plugin":
			return LINK_ICON;
	}
}

/** A card's date/time pill: updates on local day/year rollover via one shared timer and ignores invalid timestamps. */
function CardTime({ at }: { at?: number }) {
	const now = useDayNow();
	const when = cardWhen(at, now);
	if (!when || !validTimestamp(at)) return null;
	// HTML's datetime syntax allows >4-digit years but forbids the leading "+" that Date#toISOString adds.
	const dateTime = new Date(at).toISOString().replace(/^\+/, "");
	return (
		<time className="card-when" dateTime={dateTime} title={new Date(at).toLocaleString()}>
			{when}
		</time>
	);
}

/**
 * pi-term's request to Main (agent brief / refresh, or project-notes update): a white card with a grey border, ruled
 * inside like AgentAsk and Trace. Collapsed: chevron, title, muted single-line purpose/scope peek, and date pill on
 * the right. Expanded: 2px left rail with the purpose/scope up front and large prior briefs/notes + LLM instructions
 * folded into secondary disclosures so system prompts never crowd the transcript.
 */
function BriefCard({ item, own = false }: { item: CardItem; own?: boolean }) {
	const main = useMainName();
	const view = useMemo(() => briefRequestView(item.title, item.text, main), [item.title, item.text, main]);
	return (
		<li className="item brief" data-row-id={own ? String(item.id) : undefined}>
			<details className="brief-disclosure">
				<summary>
					<Icon path={CHEVRON_RIGHT} size={14} className="icon brief-chevron" />
					<span className="brief-title">
						{view.verb && <span className="brief-verb">{`${view.verb} `}</span>}
						<span className="brief-subject">{view.subject}</span>
					</span>
					{view.peek && <span className="brief-peek">{view.peek}</span>}
					<CardTime at={item.at} />
				</summary>
				<div className="brief-rail">
					{view.primary && (
						<div className="brief-primary">
							<div className="brief-section-label">{view.primary.label}</div>
							<p className="brief-purpose">{view.primary.text}</p>
						</div>
					)}
					{view.sections.map((section) => (
						<BriefSection key={section.label} section={section} />
					))}
					{view.fallback && <Quoted className="body brief-quoted" text={view.fallback} />}
				</div>
			</details>
		</li>
	);
}

/** A brief section's size beside its label: its words, as a fold says how much it holds. */
function wordCount(text: string): string {
	const n = text.split(/\s+/).filter(Boolean).length;
	return `${n.toLocaleString("en")} word${n === 1 ? "" : "s"}`;
}

/**
 * One of a brief request's folded sections (a previous brief, the agent's notes, the instructions sent to Main): its
 * label with its date and size, and opened, its text as Markdown, cut at about ten lines with a fade until Show all.
 * The instructions also carry a Copy, which copies all of them however much is shown.
 */
function BriefSection({ section }: { section: ReturnType<typeof briefRequestView>["sections"][number] }) {
	const [opened, setOpened] = useState(false);
	const [all, setAll] = useState(false);
	const [cut, setCut] = useState(false);
	const text = useRef<HTMLDivElement>(null);
	// Show all only where something is cut: measured once opened, and again whenever the box's size changes.
	useLayoutEffect(() => {
		const el = text.current;
		if (!el || !opened || all) return;
		const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
		measure();
		const watch = new ResizeObserver(measure);
		watch.observe(el);
		return () => watch.disconnect();
	}, [section.text, opened, all]);
	const meta = [section.meta, wordCount(section.text)].filter(Boolean).join(" · ");
	return (
		<details className="brief-sub" onToggle={(event) => setOpened(event.currentTarget.open)}>
			<summary>
				<Icon path={CHEVRON_RIGHT} size={14} className="icon brief-chevron" />
				<span className="brief-sub-label">{section.label}</span>
				<span className="brief-sub-meta">{`· ${meta}`}</span>
			</summary>
			<div className="brief-sub-body">
				{section.instructions && <TextCopy text={section.text} label="Copy instructions" />}
				<Quoted ref={text} className={all ? "body brief-quoted" : `body brief-quoted brief-clamped${cut ? " cut" : ""}`} text={section.text} />
				{(cut || all) && (
					<button type="button" className="link-button brief-more" aria-expanded={all} onClick={() => setAll(!all)}>
						{all ? "Show less" : "Show all"}
					</button>
				)}
			</div>
		</details>
	);
}

/**
 * A job report, a note, a GitHub event, an integration's notice or a ticker folds to one line:
 * its mark, its label, the first line of its text and, on the right, when it came (always with the date). A tap shows
 * the rest. `own`: a row of the chat, not one inside a run; it carries its row id, so a report open or in focus there
 * holds off a run forming around it (ChatView.tsx useCardRuns).
 */
function Card({ item, own = false }: { item: CardItem | LinkCardItem; own?: boolean }) {
	const title = item.kind === "capture" ? "Note" : item.title;
	return (
		<li className={`item ${item.kind}`} data-row-id={own ? String(item.id) : undefined}>
			<details className="card">
				<summary>
					<Icon path={cardIcon(item)} size={14} className="icon card-icon" />
					{title && <span className="item-label">{title}</span>}
					<span className="card-peek">{peek(item.text)}</span>
					<CardTime at={item.at} />
				</summary>
				{/* Names and quoted words come from GitHub, an integration or a ticker's web source, and a note is the user's own words: quoted, so their formatting shows and nothing in them is a link. */}
				{item.kind === "job" ? <JobBody text={item.text} /> : <CardBody item={item} />}
			</details>
		</li>
	);
}

/**
 * Job reports that came one after another, as one fold between messages (cards.ts cardRuns): how many and the days they
 * span, and under it which jobs ran and the newest one's first line. Open, each report is its own card, as it would be
 * on its own.
 */
function CardRun({ ids }: { ids: string }) {
	const list = useMemo(() => ids.split(" "), [ids]);
	const items = useConv(useShallow((c) => list.map((id) => c.items.get(id))));
	const now = useDayNow();
	const reports = items.filter((item): item is CardItem => item?.kind === "job");
	const digest = runDigest(reports, now);
	return (
		<li className="item card-run">
			<details className="card-run-fold">
				<summary>
					<span className="card-run-head">
						<Icon path={REPEAT} size={14} className="icon card-icon" />
						<span className="card-run-title">{digest.title}</span>
						{digest.range && <span className="card-run-range">{digest.range}</span>}
					</span>
					<span className="card-run-mix">{digest.mix}</span>
				</summary>
				<ol className="card-run-rows">
					{reports.map((item) => (
						<Card key={String(item.id)} item={item} />
					))}
				</ol>
			</details>
		</li>
	);
}

function JobBody({ text }: { text: string }) {
	return <HtmlBody html={useMarkdown(text)} />;
}

/** A card's plain text, and its one link (GitHub's page, an integration's) as a button under it, apart from the words. */
function CardBody({ item }: { item: CardItem | LinkCardItem }) {
	const url = "url" in item ? item.url : "";
	// The server keeps an integration's link only when it goes to one of that integration's own hosts.
	const link = item.kind === "github" && url.startsWith("https://github.com/") ? "Open on GitHub" : item.kind === "plugin" && url.startsWith("https://") ? "Open" : "";
	return (
		<div className="body">
			<Quoted className="card-text" text={item.text} />
			{link && (
				<p className="card-actions">
					<a className="card-action" href={url} target="_blank" rel="noopener noreferrer">
						{link}
					</a>
				</p>
			)}
		</div>
	);
}

/**
 * A reply that failed: the failed status dot and "Couldn't reply", never the whole error in red. A long error folds to
 * its first clause on one line, as a finished run of tools does (Trace), the whole inside; a short one, or one with no
 * clause to stand for it (text.ts errorHead), shows whole under the label.
 */
function ErrorRow({ item }: { item: ErrorItem }) {
	// The error as it came, its whitespace kept (a stack's indent): only the head is trimmed.
	const text = item.text;
	const head = errorHead(text);
	const label = (
		<>
			<StatusDot tone="failed" />
			<span className="error-label">Couldn't reply</span>
		</>
	);
	return (
		<li className="item error">
			{head ? (
				<details className="trace-fold error-fold">
					<summary>
						{label}
						<span className="error-head">· {head}</span>
					</summary>
					<div className="error-text">{text}</div>
				</details>
			) : (
				<>
					<div className="error-line">{label}</div>
					<div className="error-text">{text}</div>
				</>
			)}
		</li>
	);
}

/**
 * Under a message: its reactions, then its actions (actions.ts actionsFor): Copy and React under a settled reply, Copy
 * and Edit under the user's own. With a mouse the actions show on hover or keyboard focus, their row's room kept so
 * nothing moves, and always under the last reply; a phone shows them only there, the rest in the long-press menu
 * (style.css .message-actions). The agent's reactions on the user's messages are only shown; the user's on a reply take
 * it back when tapped.
 */
function MessageActions({ item, last }: { item: MenuItem; last: boolean }) {
	const reactions = item.reactions ?? [];
	const actions = actionsFor(item);
	const reply = item.kind === "assistant";
	if (reactions.length === 0 && actions.length === 0) return null;
	return (
		<div className="reactions message-actions" data-last={last ? "true" : undefined}>
			{reactions.map((r) =>
				reply && r.user ? (
					<button key={r.emoji} type="button" className="reaction" data-mine="true" title="Take back your reaction" onClick={() => item.entry !== undefined && react(item.entry, r.emoji, false)}>
						{r.emoji}
					</button>
				) : (
					<span key={r.emoji} className="reaction" title={reply ? "" : "The agent reacted"}>
						{r.emoji}
					</span>
				),
			)}
			{actions.length > 0 && (
				<span className="message-buttons">
					{actions.includes("copy") && <CopyButton text={copyText(item)} />}
					{actions.includes("edit") && item.kind === "user" && <IconButton label="Edit and resend as a new message" path={EDIT} className="message-action" onClick={() => editAsNew(item)} />}
					{actions.includes("react") && (
						<IconButton
							label="React"
							path={SMILE_PLUS}
							className="message-action react-add"
							onClick={(event) => {
								// Opened from the keyboard (a click with no pointer): carry on in the menu.
								openMessageMenu(item, event.currentTarget.getBoundingClientRect(), event.detail === 0 ? "first" : "none");
							}}
						/>
					)}
				</span>
			)}
		</div>
	);
}

/**
 * Copy for a block of text in a card (the instructions a brief request sent Main): the code blocks' Copy, on the block's
 * top right, with "Copied" beside its check for a moment. When the browser won't copy, the text beside it is selected
 * instead, so the reader's own copy takes it, and the button says so.
 */
function TextCopy({ text, label }: { text: string; label: string }) {
	const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
	useEffect(() => {
		if (state === "idle") return;
		const timer = setTimeout(() => setState("idle"), COPIED_MS * (state === "copied" ? 1 : 2.5));
		return () => clearTimeout(timer);
	}, [state]);
	const onClick = async (event: MouseEvent<HTMLButtonElement>) => {
		const button = event.currentTarget;
		const copied = await copyToClipboard(text);
		const block = button.nextElementSibling;
		if (!copied && block) {
			const range = document.createRange();
			range.selectNodeContents(block);
			getSelection()?.removeAllRanges();
			getSelection()?.addRange(range);
		}
		setState(copied ? "copied" : "failed");
	};
	return (
		<button type="button" className="code-copy text-copy" title={label} aria-label={label} data-state={state === "idle" ? undefined : state} onClick={(event) => void onClick(event)}>
			<Icon path={state === "copied" ? CHECK : COPY} size={16} />
			<span className="code-copy-status" aria-live="polite">
				{state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy, text selected" : ""}
			</span>
		</button>
	);
}

/**
 * Copy: the message's words as written onto the clipboard (codeBlocks.ts copyToClipboard, the code blocks' own), its icon
 * a check and "Copied" beside it for a moment. When the browser won't copy, the message's text is selected instead, so
 * the reader's own copy takes it, and the button says so.
 */
function CopyButton({ text }: { text: string }) {
	const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
	useEffect(() => {
		if (state === "idle") return;
		const timer = setTimeout(() => setState("idle"), COPIED_MS * (state === "copied" ? 1 : 2.5));
		return () => clearTimeout(timer);
	}, [state]);
	const onClick = async (event: MouseEvent<HTMLButtonElement>) => {
		const button = event.currentTarget;
		const copied = await copyToClipboard(text);
		if (!copied) {
			const body = button.closest(".item")?.querySelector(".body");
			if (body) {
				const range = document.createRange();
				range.selectNodeContents(body);
				getSelection()?.removeAllRanges();
				getSelection()?.addRange(range);
			}
		}
		setState(copied ? "copied" : "failed");
	};
	return (
		<button type="button" className="icon-button message-action message-copy" title="Copy" aria-label="Copy message" data-state={state === "idle" ? undefined : state} onClick={(event) => void onClick(event)}>
			<Icon path={state === "copied" ? CHECK : COPY} size={20} />
			<span className="message-copy-status" aria-live="polite">
				{state === "copied" ? "Copied" : state === "failed" ? "Couldn't copy, text selected" : ""}
			</span>
		</button>
	);
}
