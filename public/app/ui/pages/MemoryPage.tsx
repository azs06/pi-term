/*
 * #memory: the live context window the agent carries into every turn (src/memory/).
 * Compact budget strip at top, unified search + filter + sort toolbar, scannable grouped Summaries list (with smart
 * fold on All so Recent turns stay visible), and individual expandable Recent turn cards with inline KB weight bars.
 */
import { useQuery } from "@tanstack/react-query";
import { type CSSProperties, type KeyboardEvent, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { mainLabel, parseMemoryView } from "../../state.js";
import { app } from "../../store/app.ts";
import { useApp, useShownAgain, useTab } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Icon } from "../common/Icon.tsx";
import { Quoted } from "../common/Quoted.tsx";
import { CHEVRON_RIGHT_ICON as CHEVRON_ICON, COMPACT_ICON, MORE_ICON, PENCIL_ICON, SEARCH_ICON, TOOL_ICON, TRASH_ICON } from "../common/icons.ts";
import { closeMenu, MenuRow, MenuSeparator, openMenu } from "../common/Menu.tsx";
import { PageHead } from "./PageHead.tsx";
import {
	buildMemory,
	byteSize,
	formatKB,
	type Group,
	groupBytes,
	groupMatches,
	groupSummaryParts,
	type Item,
	labelOf,
	matches,
	type MemoryLine,
	type Message,
	messageCount,
	sourceBadge,
	type SourceKind,
	sourceKind,
	type Summary,
	summaryClauses,
	type ToolItem,
} from "./memory.ts";

/** GET /memory?view: the lines as text, how much they hold, and the server's budget/floor. */
type MemoryAnswer = { view: string; messages: number; lines: number; bytes: number; unbuilt?: number; budget?: number; floor?: number };
/** The dry run's answer: what a forget would erase. */
type ForgetPlan = { messages: number; first?: number; last?: number; repeating?: number; inInstructions?: boolean };

type ViewTab = "all" | "summaries" | "recent";
type SourceFilter = "all" | SourceKind;
type SortMode = "newest" | "largest";

const DEFAULT_BUDGET = 32_000;
const DEFAULT_FLOOR = 24_000;
/** Summaries shown on the All tab before folding behind "Show all N". */
const INITIAL_SUMMARIES = 5;
/** Compact icon for the Newest / Largest sort button. */
const SORT_ICON = "M4 6h12M6 10h8M8 14h4";

const SOURCE_LABELS: readonly [SourceKind, string][] = [
	["you", "You"],
	["github", "GitHub"],
	["job", "Jobs & reminders"],
	["other", "Other"],
];

/** app.js memoryApi: a GET, or a POST of `body`. */
function memoryApi<T>(path: string, body?: unknown): Promise<T> {
	return body === undefined ? api<T>(path) : api<T>(path, { method: "POST", body: JSON.stringify(body) });
}

const memoryQuery = {
	queryKey: qk.memory,
	queryFn: () => memoryApi<MemoryAnswer>("/memory?view"),
};

const message = (error: unknown) => (error as Error).message ?? error;

/** Exchanges drawn at most (the rest stay in memory, and the filter finds them). */
const MOST_GROUPS = 200;

export function MemoryPage() {
	const shown = useTab() === "memory";
	// Asked for once the socket is open: before the token is entered it would be a 401, kept as the page's answer.
	const connected = useApp((s) => s.session.connected);
	// Asked afresh each time the page shows.
	const { data, error, isFetching, dataUpdatedAt } = useQuery({ ...memoryQuery, enabled: shown && connected });
	useShownAgain("memory", () => void queryClient.refetchQueries({ queryKey: qk.memory }, { cancelRefetch: false }));
	const [filter, setFilter] = useState("");
	const [viewTab, setViewTab] = useState<ViewTab>("all");
	const [source, setSource] = useState<SourceFilter>("all");
	const [sort, setSort] = useState<SortMode>("newest");
	const [allSummaries, setAllSummaries] = useState(false);
	const compact = useRef<HTMLButtonElement>(null);

	const memory = useMemo(() => buildMemory(data ? (parseMemoryView(data.view) as MemoryLine[]) : []), [data]);
	const wanted = filter.trim().toLowerCase();

	const summaries = useMemo(() => {
		const filtered = memory.summaries.filter((summary) => matches(summary.text, wanted));
		if (sort === "largest") return [...filtered].sort((a, b) => byteSize(b.line.text) - byteSize(a.line.text));
		return filtered;
	}, [memory.summaries, wanted, sort]);

	const matchedGroups = useMemo(() => memory.groups.filter((group) => groupMatches(group, wanted)), [memory.groups, wanted]);

	const sourceCounts = useMemo(() => {
		const counts: Record<SourceKind, number> = { you: 0, github: 0, job: 0, other: 0 };
		for (const group of matchedGroups) counts[sourceKind(group)] += 1;
		return counts;
	}, [matchedGroups]);

	const availableSources = useMemo(() => SOURCE_LABELS.filter(([kind]) => sourceCounts[kind] > 0), [sourceCounts]);
	// If the chosen source disappears after a search or compaction, fall back cleanly to all sources.
	const activeSource: SourceFilter = source !== "all" && sourceCounts[source] === 0 ? "all" : source;

	const groups = useMemo(() => {
		const scoped = activeSource === "all" ? matchedGroups : matchedGroups.filter((group) => sourceKind(group) === activeSource);
		const ordered = sort === "largest" ? [...scoped].sort((a, b) => groupBytes(b) - groupBytes(a)) : scoped;
		return ordered.slice(0, MOST_GROUPS);
	}, [matchedGroups, activeSource, sort]);

	const maxTurnBytes = useMemo(() => Math.max(1, ...groups.map(groupBytes)), [groups]);

	const foldSummaries = viewTab === "all" && wanted === "" && !allSummaries && summaries.length > INITIAL_SUMMARIES;
	const shownSummaries = foldSummaries ? summaries.slice(0, INITIAL_SUMMARIES) : summaries;

	const empty = data !== undefined && memory.summaries.length === 0 && memory.groups.length === 0;
	const budget = data?.budget ?? DEFAULT_BUDGET;
	const floor = data?.floor ?? DEFAULT_FLOOR;
	const unbuilt = data?.unbuilt ?? 0;

	const stats =
		isFetching && !data
			? "Loading…"
			: error
				? `Could not load memory: ${message(error)}`
				: data && data.messages > 0
					? `${formatKB(data.bytes)} / ${formatKB(budget)} · ${messageCount(data.messages)}${unbuilt > 0 ? ` · ${unbuilt} summarizing` : ""}`
					: "";

	return (
		<section id="memory" className="page-view memory-page page-solo" aria-label="Memory" hidden={!shown}>
			{/* The bar names the page; live size and message count are its summary, Compact now its primary action. */}
			<PageHead shown={shown} summary={stats ? <span id="memory-stats">{stats}</span> : undefined}>
				{!empty && (
					<button
						type="button"
						id="memory-compact"
						className="primary"
						title="Summarize older turns now to free context space"
						ref={compact}
						onClick={() => void compactMemory(compact.current)}
					>
						Compact now
					</button>
				)}
			</PageHead>

			{empty ? (
				<div className="memory-empty-card is-page">
					<span className="setting-icon-tile" aria-hidden="true">
						<Icon path={COMPACT_ICON} size={18} />
					</span>
					<div className="memory-empty-text">
						<h2 className="memory-empty-title">No memory yet</h2>
						<p className="memory-empty-copy">Context from your chats with {mainLabel()} appears here and summarizes automatically past {formatKB(budget)}.</p>
					</div>
				</div>
			) : data ? (
				<>
					<BudgetStrip
						bytes={data.bytes}
						budget={budget}
						floor={floor}
						messages={data.messages}
						summaryBytes={memory.summaryBytes}
						verbatimBytes={memory.verbatimBytes}
						unbuilt={unbuilt}
					/>

					<div className="memory-toolbar">
						<div className="memory-search">
							<Icon path={SEARCH_ICON} className="icon memory-search-icon" />
							<label className="visually-hidden" htmlFor="memory-filter">
								Search memory
							</label>
							<input
								id="memory-filter"
								className="sheet-filter"
								type="search"
								placeholder="Search memory…"
								value={filter}
								onChange={(event) => setFilter(event.target.value)}
							/>
						</div>
						<div className="segmented memory-view-tabs" role="group" aria-label="Memory view">
							<button type="button" aria-pressed={viewTab === "all"} onClick={() => setViewTab("all")}>
								All
							</button>
							<button type="button" aria-pressed={viewTab === "summaries"} onClick={() => setViewTab("summaries")}>
								Summaries <span className="memory-tab-count">{summaries.length}</span>
							</button>
							<button type="button" aria-pressed={viewTab === "recent"} onClick={() => setViewTab("recent")}>
								Recent <span className="memory-tab-count">{matchedGroups.length}</span>
							</button>
						</div>
						<button
							type="button"
							className="memory-sort-btn"
							aria-pressed={sort === "largest"}
							title={sort === "newest" ? "Sort by largest context weight" : "Sort by newest first"}
							onClick={() => setSort((was) => (was === "newest" ? "largest" : "newest"))}
						>
							<Icon path={SORT_ICON} size={14} />
							<span>{sort === "largest" ? "Largest" : "Newest"}</span>
						</button>
					</div>

					{viewTab !== "recent" && (
						<section className="memory-section" aria-labelledby="memory-summaries-title">
							<div className="memory-section-head">
								<h2 id="memory-summaries-title" className="settings-head">
									Summaries
								</h2>
								{summaries.length > 0 && (
									<span className="memory-section-sub">
										{summaries.length} {summaries.length === 1 ? "entry" : "entries"}
									</span>
								)}
							</div>
							{summaries.length ? (
								<div className="memory-sum-card">
									<ol className="memory-sum-list">
										{shownSummaries.map((summary) => (
											<SummaryRow key={`${dataUpdatedAt}:${summary.line.id}+${summary.line.n}`} summary={summary} />
										))}
									</ol>
									{viewTab === "all" && wanted === "" && summaries.length > INITIAL_SUMMARIES && (
										<div className="memory-sum-foot">
											<span>{allSummaries ? `Showing all ${summaries.length} summaries` : `Showing ${INITIAL_SUMMARIES} of ${summaries.length} summaries`}</span>
											<button type="button" className="text-button" aria-expanded={allSummaries} onClick={() => setAllSummaries((was) => !was)}>
												{allSummaries ? "Show fewer" : `Show all ${summaries.length}`}
											</button>
										</div>
									)}
								</div>
							) : (
								<div className="memory-empty-card">
									<span className="setting-icon-tile" aria-hidden="true">
										<Icon path={COMPACT_ICON} size={18} />
									</span>
									<div className="memory-empty-text">
										<span className="memory-empty-title">{wanted ? "No matching summaries" : "No summaries yet"}</span>
										<p className="memory-empty-copy">
											{wanted
												? "Try a different search term or switch to Recent."
												: `Older turns summarize automatically once context exceeds ${formatKB(budget)}.`}
										</p>
									</div>
								</div>
							)}
						</section>
					)}

					{viewTab !== "summaries" && (
						<section className="memory-section" aria-labelledby="memory-recent-title">
							<div className="memory-section-head">
								<h2 id="memory-recent-title" className="settings-head">
									Recent turns
								</h2>
								{groups.length > 0 && (
									<span className="memory-section-sub">
										{groups.length} {groups.length === 1 ? "turn" : "turns"}
									</span>
								)}
							</div>
							{availableSources.length > 1 && (
								<div className="memory-source-pills" role="group" aria-label="Filter by source">
									<button type="button" className="memory-source-pill" aria-pressed={activeSource === "all"} onClick={() => setSource("all")}>
										All sources
									</button>
									{availableSources.map(([kind, label]) => (
										<button key={kind} type="button" className="memory-source-pill" aria-pressed={activeSource === kind} onClick={() => setSource(kind)}>
											{label} <span className="memory-pill-count">{sourceCounts[kind]}</span>
										</button>
									))}
								</div>
							)}
							{groups.length ? (
								<ol className="memory-turns">
									{groups.map((group) => (
										<GroupRow key={`${dataUpdatedAt}:${group.key}`} group={group} maxBytes={maxTurnBytes} startOpen={wanted !== ""} />
									))}
								</ol>
							) : (
								<div className="memory-empty-card">
									<div className="memory-empty-text">
										<span className="memory-empty-title">{wanted ? "No matching turns" : "All turns summarized"}</span>
										<p className="memory-empty-copy">{wanted ? "Try a different search term." : "Recent turns have been folded into summaries above."}</p>
									</div>
								</div>
							)}
						</section>
					)}
				</>
			) : null}
		</section>
	);
}

/* ---------- Compact Context Budget Strip ---------- */

function BudgetStrip({
	bytes,
	budget,
	floor,
	messages,
	summaryBytes,
	verbatimBytes,
	unbuilt,
}: {
	bytes: number;
	budget: number;
	floor: number;
	messages: number;
	summaryBytes: number;
	verbatimBytes: number;
	unbuilt: number;
}) {
	const safeBudget = Math.max(1, budget);
	const pct = Math.round((bytes / safeBudget) * 100);
	const over = bytes > safeBudget;
	const parsedTotal = summaryBytes + verbatimBytes;
	const sumBytes = parsedTotal > 0 ? Math.round((bytes * summaryBytes) / parsedTotal) : 0;
	const rawBytes = Math.max(0, bytes - sumBytes);
	const headroom = Math.max(0, safeBudget - bytes);
	const denom = Math.max(safeBudget, bytes);
	const sumWidth = sumBytes > 0 ? Math.max(1.5, (sumBytes / denom) * 100) : 0;
	const rawWidth = rawBytes > 0 ? Math.max(1.5, (rawBytes / denom) * 100) : 0;

	return (
		<section className="memory-budget-card" aria-label="Context budget">
			<div className="memory-budget-row">
				<div className={over ? "memory-budget-inline is-over" : "memory-budget-inline"}>
					<strong>{formatKB(bytes)}</strong>
					<span>/ {formatKB(budget)}</span>
					<span className="memory-budget-pct">{over ? "Over budget" : `${pct}%`}</span>
				</div>
				<span className="memory-mono memory-meter-hint">
					{unbuilt > 0 ? `Summarizing ${unbuilt} ${unbuilt === 1 ? "line" : "lines"}…` : `Compacts at ${formatKB(budget)} → ${formatKB(floor)}`}
				</span>
			</div>
			<div className="memory-meter" role="img" aria-label={`${formatKB(bytes)} of ${formatKB(budget)} used: ${formatKB(sumBytes, true)} summaries, ${formatKB(rawBytes, true)} recent`}>
				{sumWidth > 0 && <span className="memory-meter-seg is-summary" style={{ width: `${Math.min(100, sumWidth)}%` }} title={`Summaries: ${formatKB(sumBytes, true)}`} />}
				{rawWidth > 0 && <span className="memory-meter-seg is-verbatim" style={{ width: `${Math.min(100 - sumWidth, rawWidth)}%` }} title={`Recent: ${formatKB(rawBytes, true)}`} />}
			</div>
			<div className="memory-budget-foot">
				<div className="memory-legend-items">
					<span className="memory-legend-item">
						<span className="memory-dot is-summary" aria-hidden="true" />
						Summaries <span className="memory-mono">{formatKB(sumBytes, true)}</span>
					</span>
					<span className="memory-legend-item">
						<span className="memory-dot is-verbatim" aria-hidden="true" />
						Recent <span className="memory-mono">{formatKB(rawBytes, true)}</span>
					</span>
					<span className="memory-legend-item">
						<span className="memory-dot is-headroom" aria-hidden="true" />
						Available <span className="memory-mono">{formatKB(headroom, true)}</span>
					</span>
				</div>
				<span className="memory-budget-msgs">{`${messageCount(messages)} in active context`}</span>
			</div>
		</section>
	);
}

/* ---------- What Edit and Forget act on ---------- */

type Target = { line: MemoryLine; edit: string; prefix: string; forget: { id: number; n: number }; noun: string };

function summaryTarget(summary: Summary): Target {
	const { line } = summary;
	return { line, edit: summary.state === "note" ? summary.text : line.text, prefix: summary.state === "note" ? "note: " : "", forget: { id: line.id, n: line.n }, noun: summary.state === "note" ? "note" : "summary" };
}

function messageTarget(item: Message): Target {
	const own = item.line.n === 1;
	return { line: item.line, edit: own ? item.text : item.line.text, prefix: own ? `${item.kind}: ` : "", forget: { id: item.id, n: 1 }, noun: "message" };
}

type Mode = { kind: "view" } | { kind: "correct"; target: Target } | { kind: "forgetting" };

/** An entry's state while it is edited or forgotten, its dry-run Forget flow, and the ⋯ menu for multi-target rows. */
function useEntry(): {
	mode: Mode;
	setMode: (mode: Mode) => void;
	askForget: (target: Target) => Promise<void>;
	menu: (button: HTMLElement, rows: { label: string; target: Target; correct?: boolean }[]) => void;
} {
	const [mode, setMode] = useState<Mode>({ kind: "view" });
	async function askForget(target: Target) {
		try {
			// Always a dry run first: the person sees what goes before anything is erased.
			const plan = await memoryApi<ForgetPlan>("/memory/forget", { ...target.forget, dryRun: true });
			const day = (at?: number) => (at ? new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "?");
			const span = plan.first === plan.last ? day(plan.first) : `${day(plan.first)} – ${day(plan.last)}`;
			const what = `Erase ${messageCount(plan.messages)} (${span})${plan.repeating ? `, plus ${plan.repeating} later ${plan.repeating === 1 ? "copy" : "copies"} of the same text` : ""}, from the chat and from memory. This can't be undone; text already sent to a model provider can't be recalled.${plan.inInstructions ? " Some of it is also in your standing instructions (USER.md), which stay as they are." : ""}`;
			askToConfirm({
				title: `Forget this ${target.noun}?`,
				body: what,
				action: "Forget",
				run: async () => {
					try {
						await memoryApi("/memory/forget", target.forget);
					} catch (error) {
						throw new Error(`Not forgotten: ${message(error)}`);
					}
					setMode({ kind: "forgetting" });
				},
			});
		} catch (error) {
			toast("error", `Could not check what would be forgotten: ${message(error)}`);
		}
	}
	const menu = (button: HTMLElement, rows: { label: string; target: Target; correct?: boolean }[]) => {
		const corrections = rows.filter((row) => row.correct !== false);
		openMenu(
			<>
				{corrections.map((row) => (
					<MenuRow
						key={`c:${row.label}`}
						icon={PENCIL_ICON}
						label={rows.length > 1 ? `Edit ${row.label}` : "Edit"}
						onClick={() => {
							closeMenu();
							setMode({ kind: "correct", target: row.target });
						}}
					/>
				))}
				{corrections.length > 0 && <MenuSeparator />}
				{rows.map((row) => (
					<MenuRow
						key={`f:${row.label}`}
						icon={TRASH_ICON}
						label={rows.length > 1 ? `Forget ${row.label}…` : "Forget…"}
						className="danger"
						onClick={() => {
							closeMenu();
							void askForget(row.target);
						}}
					/>
				))}
			</>,
			button.getBoundingClientRect(),
		);
	};
	return { mode, setMode, askForget, menu };
}

/** Edit and Forget controls; `quiet` renders borderless inline actions for dense summary lists. */
function EntryActions({
	target,
	canCorrect = true,
	quiet = false,
	onCorrect,
	onForget,
}: {
	target: Target;
	canCorrect?: boolean;
	quiet?: boolean;
	onCorrect: () => void;
	onForget: () => void;
}) {
	return (
		<div className={quiet ? "memory-entry-actions is-quiet" : "memory-entry-actions"}>
			{canCorrect && (
				<button type="button" className="action-pill memory-act-correct" aria-label={`Edit this ${target.noun}`} onClick={onCorrect}>
					{!quiet && <Icon path={PENCIL_ICON} />}
					<span>Edit</span>
				</button>
			)}
			<button type="button" className="memory-act-forget" aria-label={`Forget this ${target.noun}`} onClick={onForget}>
				Forget
			</button>
		</div>
	);
}

/** The ⋯ button for tool rows, which have two targets (the call and its result). */
function MoreButton({ label, onOpen }: { label: string; onOpen: (button: HTMLElement) => void }) {
	return (
		<button type="button" className="icon-button memory-entry-more" aria-label={label} aria-haspopup="menu" title="Edit, forget" onClick={(event) => onOpen(event.currentTarget)}>
			<Icon path={MORE_ICON} />
		</button>
	);
}

/** Under an entry while it is edited or forgotten: the editor, or the restart notice. */
function EntryPanel({ mode, setMode }: { mode: Mode; setMode: (mode: Mode) => void }) {
	if (mode.kind === "correct") return <Editor target={mode.target} onDone={() => setMode({ kind: "view" })} />;
	if (mode.kind === "forgetting") return <p className="memory-note">Removing from memory…</p>;
	return null;
}

/* ---------- Summaries (scannable grouped list) ---------- */

const SummaryRow = memo(function SummaryRow({ summary }: { summary: Summary }) {
	const { mode, setMode, askForget } = useEntry();
	const pending = summary.state === "pending";
	const isNote = summary.state === "note";
	const target = summaryTarget(summary);
	const clauses = useMemo(() => (pending ? undefined : summaryClauses(summary.text)), [pending, summary.text]);
	const sizeLabel = useMemo(() => formatKB(byteSize(summary.line.text), true), [summary.line.text]);
	const badgeText = isNote ? "Standing note" : pending ? "Summarizing" : messageCount(summary.line.n);
	const badgeClass = isNote ? "memory-sum-badge is-note" : pending ? "memory-sum-badge is-pending" : "memory-sum-badge";
	return (
		<li className="memory-sum-row" title={`Line ${summary.line.id}+${summary.line.n}`}>
			<div className="memory-sum-top" hidden={mode.kind === "correct"}>
				<span className="memory-sum-meta">
					<span className={badgeClass}>{badgeText}</span>
					<span className="memory-mono">{sizeLabel}</span>
				</span>
				<EntryActions
					target={target}
					canCorrect={!pending}
					quiet
					onCorrect={() => setMode({ kind: "correct", target })}
					onForget={() => void askForget(target)}
				/>
			</div>
			{mode.kind === "correct" ? null : pending ? (
				<p className="memory-prose is-pending">Summarizing…</p>
			) : clauses ? (
				<SummaryFacts clauses={clauses} />
			) : (
				<Clamped className="memory-prose" text={summary.text} lines={4} />
			)}
			<EntryPanel mode={mode} setMode={setMode} />
		</li>
	);
});

const INITIAL_FACTS = 5;

function SummaryFacts({ clauses }: { clauses: readonly string[] }) {
	const [open, setOpen] = useState(false);
	const clipped = !open && clauses.length > INITIAL_FACTS + 1;
	const shown = clipped ? clauses.slice(0, INITIAL_FACTS) : clauses;
	return (
		<div className="memory-facts-wrap">
			<ul className="memory-facts">
				{shown.map((clause, index) => (
					<li key={index}>
						<Quoted className="body memory-fact" text={clause} />
					</li>
				))}
			</ul>
			{(clipped || (open && clauses.length > INITIAL_FACTS + 1)) && (
				<button type="button" className="text-button memory-show" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
					{open ? "Show less" : `Show ${clauses.length - INITIAL_FACTS} more`}
				</button>
			)}
		</div>
	);
}

/* ---------- Recent turns (clean individual cards, no timeline rail) ---------- */

const GroupRow = memo(function GroupRow({ group, maxBytes, startOpen }: { group: Group; maxBytes: number; startOpen: boolean }) {
	const [open, setOpen] = useState(startOpen);
	useEffect(() => setOpen(startOpen), [startOpen]);
	const id = `memory-group-${group.key}`;
	const badge = sourceBadge(group);
	const { tools, rest } = useMemo(() => groupSummaryParts(group), [group]);
	const bytes = useMemo(() => groupBytes(group), [group]);
	const sizeLabel = useMemo(() => formatKB(bytes, true), [bytes]);
	const weightPct = Math.max(8, Math.min(100, Math.round((bytes / maxBytes) * 100)));
	return (
		<li className="memory-turn-card" data-open={open}>
			<button type="button" className="memory-turn-head" aria-expanded={open} aria-controls={id} onClick={() => setOpen((was) => !was)}>
				<span className="memory-turn-body">
					<span className="memory-turn-top">
						<span className="memory-turn-lead">
							<span className={badge.kind === "you" ? "memory-src is-you" : "memory-src"}>{badge.label}</span>
							<span className="memory-group-label">{group.label}</span>
						</span>
						<span className="memory-turn-right">
							<span className="memory-weight-bar" aria-hidden="true">
								<span className="memory-weight-fill" style={{ width: `${weightPct}%` }} />
							</span>
							<span className="memory-mono memory-turn-size">{sizeLabel}</span>
							<Icon path={CHEVRON_ICON} className="icon memory-chevron" />
						</span>
					</span>
					{(tools.length > 0 || rest) && (
						<span className="memory-group-meta">
							{tools.map((tool) => (
								<span key={tool} className="tag tag-code tag-fill memory-tool-chip">
									{tool}
								</span>
							))}
							{rest && <span className="memory-group-rest">· {rest}</span>}
						</span>
					)}
				</span>
			</button>
			{open && (
				<div id={id} className="memory-turn-drawer">
					<ol className="memory-turn-items">
						{group.items.map((item) => (
							<ItemRow key={item.type === "tool" ? `t${item.call.id}` : `m${item.message.id}`} item={item} />
						))}
					</ol>
				</div>
			)}
		</li>
	);
});

function ItemRow({ item }: { item: Item }) {
	return item.type === "tool" ? <ToolRow item={item} /> : <MessageRow item={item.message} />;
}

function MessageRow({ item }: { item: Message }) {
	const { mode, setMode, askForget } = useEntry();
	const { label, body } = labelOf(item);
	const target = messageTarget(item);
	return (
		<li className="memory-msg-box" title={`Message ${item.id}`}>
			<div className="memory-item-main">
				<div className="memory-item-body">
					<span className="memory-role">{label}</span>
					{mode.kind !== "correct" && <Clamped className="memory-words" text={body} lines={4} />}
				</div>
				{mode.kind !== "correct" && (
					<EntryActions
						target={target}
						onCorrect={() => setMode({ kind: "correct", target })}
						onForget={() => void askForget(target)}
					/>
				)}
			</div>
			<EntryPanel mode={mode} setMode={setMode} />
		</li>
	);
}

/** A call's arguments as they came, laid out when they are JSON. */
function pretty(args: string): string {
	try {
		return JSON.stringify(JSON.parse(args), null, 2);
	} catch {
		return args;
	}
}

function ToolRow({ item }: { item: ToolItem }) {
	const [open, setOpen] = useState(false);
	const { mode, setMode, menu } = useEntry();
	const rows = [{ label: "the call", target: messageTarget(item.call) }, ...(item.result ? [{ label: "the result", target: messageTarget(item.result) }] : [])];
	return (
		<li className="memory-tool-box" title={`Message ${item.call.id}${item.result ? ` and ${item.result.id}` : ""}`}>
			<div className="memory-item-main">
				<button type="button" className="memory-tool-head" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
					<Icon path={TOOL_ICON} className="icon memory-tool-icon" />
					<span className="memory-tool-name">{item.name}</span>
					{item.brief && <span className="memory-tool-brief">{item.brief}</span>}
					<Icon path={CHEVRON_ICON} className="icon memory-chevron" />
				</button>
				<MoreButton label={`More for the ${item.name} call`} onOpen={(button) => menu(button, rows)} />
			</div>
			{open && (
				<div className="memory-tool-detail">
					<span className="memory-kind">Call</span>
					<pre className="memory-code">{pretty(item.args) || item.name}</pre>
					<span className="memory-kind">Result</span>
					{item.result ? <pre className="memory-code">{item.result.text}</pre> : <p className="memory-note">No result kept with it.</p>}
				</div>
			)}
			<EntryPanel mode={mode} setMode={setMode} />
		</li>
	);
}

/** Text cut to `lines` with Show all when longer; the button sits on the text's last line, taking no row of its own. */
function Clamped({ text, lines, className }: { text: string; lines: number; className: string }) {
	const ref = useRef<HTMLDivElement>(null);
	const [open, setOpen] = useState(false);
	const [cut, setCut] = useState(false);
	useLayoutEffect(() => {
		const el = ref.current;
		if (!el || open) return;
		const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
		measure();
		const watch = new ResizeObserver(measure);
		watch.observe(el);
		return () => watch.disconnect();
	}, [text, open]);
	return (
		<div className="memory-clamp">
			<Quoted ref={ref} className={`body ${className}`} text={text} data-clamped={open ? undefined : "true"} data-cut={!open && cut ? "true" : undefined} style={{ "--lines": lines } as CSSProperties} />
			{(cut || open) && (
				<button type="button" className="text-button memory-show" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
					{open ? "Show less" : "Show all"}
				</button>
			)}
		</div>
	);
}

/* ---------- Editing and forgetting ---------- */

function Editor({ target, onDone }: { target: Target; onDone: () => void }) {
	const [value, setValue] = useState(target.edit);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<string>();
	const box = useRef<HTMLTextAreaElement>(null);
	useLayoutEffect(() => {
		const el = box.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
	}, [value]);
	const save = async () => {
		setBusy(true);
		setFailed(undefined);
		try {
			await memoryApi("/memory/correct", { id: target.line.id, n: target.line.n, text: `${target.prefix}${value.trim()}` });
			await queryClient.invalidateQueries({ queryKey: qk.memory });
			onDone();
		} catch (error) {
			setFailed(`Not saved: ${message(error)}`);
			setBusy(false);
		}
	};
	const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			onDone();
		} else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			void save();
		}
	};
	const shared = target.prefix === "" && target.noun === "message";
	return (
		<div className="memory-editor">
			<label className="memory-kind" htmlFor={`memory-edit-${target.line.id}-${target.line.n}`}>
				{shared ? `Edit the line this message shares with ${target.line.n - 1} other${target.line.n === 2 ? "" : "s"}` : `Edit this ${target.noun}`}
			</label>
			<textarea id={`memory-edit-${target.line.id}-${target.line.n}`} ref={box} rows={2} value={value} autoFocus disabled={busy} onChange={(event) => setValue(event.target.value)} onKeyDown={keys} />
			{failed && (
				<p className="memory-error" role="alert">
					{failed}
				</p>
			)}
			<div className="project-edit-actions">
				<button type="button" className="primary" disabled={busy || value.trim() === "" || value === target.edit} onClick={() => void save()}>
					Save
				</button>
				<button type="button" className="ghost" disabled={busy} onClick={onDone}>
					Cancel
				</button>
			</div>
			<p className="memory-note">Saved text replaces this entry and updates summaries above it.</p>
		</div>
	);
}

/** Both compact buttons, the Memory panel's and the composer's + menu's, run this. */
export async function compactMemory(button?: HTMLButtonElement | null): Promise<void> {
	if (button) button.disabled = true;
	try {
		const { before, after } = await memoryApi<{ before: number; after: number }>("/memory/compact", {});
		const kb = (n: number) => `${Math.max(1, Math.round(n / 1024))} KB`;
		toast("info", after < before ? `Memory compacted: ${kb(before)} → ${kb(after)}.` : "Nothing to compact yet: the recent lines are still being summarized.");
		if (app.getState().ui.tab === "memory") await queryClient.refetchQueries({ queryKey: qk.memory });
	} catch (error) {
		toast("error", `Could not compact memory: ${message(error)}`);
	} finally {
		if (button) button.disabled = false;
	}
}
