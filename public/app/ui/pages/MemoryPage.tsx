/*
 * #memory: what the agent carries into every turn (src/memory/), in the person's terms. First what it remembers in its
 * own words (the summaries and notes), at reading size; then the messages it still keeps word for word, one quiet line
 * per exchange, opened to the messages, a tool call and its result as one item (memory.ts sorts and labels them).
 * Correct and Forget are in each entry's ⋯ menu: Correct writes over its line, Forget erases its messages everywhere
 * after a dry run says what goes.
 */
import { useQuery } from "@tanstack/react-query";
import { type CSSProperties, type KeyboardEvent, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { parseMemoryView } from "../../state.js";
import { app } from "../../store/app.ts";
import { useApp, useShownAgain, useTab } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { Icon } from "../common/Icon.tsx";
import { closeMenu, MenuRow, MenuSeparator, openMenu } from "../common/Menu.tsx";
import { buildMemory, type Group, groupMatches, type Item, labelOf, matches, type MemoryLine, type Message, messageCount, type Summary, type ToolItem } from "./memory.ts";

/** GET /memory?view: the lines as text, and how much they hold. */
type MemoryAnswer = { view: string; messages: number; lines: number; bytes: number; unbuilt?: number };
/** The dry run's answer: what a forget would erase. */
type ForgetPlan = { messages: number; first?: number; last?: number; repeating?: number; inInstructions?: boolean };

const MORE_ICON = "M5 10h.01M10 10h.01M15 10h.01";
const PENCIL_ICON = "M13.5 4l2.5 2.5L7.5 15H5v-2.5Z";
const TRASH_ICON = "M4 6h12M8.5 6V4.5h3V6M5.5 6l.7 10a1 1 0 0 0 1 .9h5.6a1 1 0 0 0 1-.9l.7-10M8.5 9v5M11.5 9v5";
const CHEVRON_ICON = "M8 5l5 5-5 5";
const TOOL_ICON = "M12.5 4.5a3 3 0 0 0-3.9 3.9L4.5 12.5a1.4 1.4 0 0 0 2 2l4.1-4.1a3 3 0 0 0 3.9-3.9l-1.9 1.9-1.6-.4-.4-1.6Z";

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
	const compact = useRef<HTMLButtonElement>(null);
	const memory = useMemo(() => buildMemory(data ? (parseMemoryView(data.view) as MemoryLine[]) : []), [data]);
	const wanted = filter.trim().toLowerCase();
	const summaries = memory.summaries.filter((summary) => matches(summary.text, wanted));
	const groups = memory.groups.filter((group) => groupMatches(group, wanted)).slice(0, MOST_GROUPS);
	const empty = data !== undefined && memory.summaries.length === 0 && memory.groups.length === 0;

	const stats = isFetching && !data ? "Loading…" : error ? `Could not load memory: ${message(error)}` : data && data.messages > 0 ? `Built from ${messageCount(data.messages)} · ${Math.max(1, Math.round(data.bytes / 1024))} KB` : "";
	return (
		<section id="memory" className="page-view memory-page" aria-label="Memory" hidden={!shown}>
			<div className="memory-head" hidden={empty}>
				<p id="memory-stats" className="sheet-note">{stats}</p>
				<button
					type="button"
					id="memory-compact"
					className="ghost"
					hidden={empty}
					title="Fold what the agent remembers into fewer, shorter lines now, instead of waiting until it grows past its budget: every message after sends less"
					ref={compact}
					onClick={() => void compactMemory(compact.current)}
				>
					Compact now
				</button>
			</div>
			<p className="sheet-note memory-intro">
				What the agent carries into every conversation: older messages as short summaries in its own words, recent ones word for word. Correct a line that is wrong, or forget it to erase it everywhere.
			</p>
			<label className="visually-hidden" htmlFor="memory-filter">Filter memory</label>
			<input id="memory-filter" className="sheet-filter" hidden={empty} type="search" placeholder="Filter what the agent remembers" value={filter} onChange={(event) => setFilter(event.target.value)} />
			{empty ? (
				<p className="page-empty">Nothing remembered yet. What you tell Main, and what it does for you, is kept here: word for word at first, then folded into short summaries as it grows.</p>
			) : data ? (
				<>
					<section className="memory-section" aria-labelledby="memory-summaries-title">
						<h3 id="memory-summaries-title" className="settings-head">What it remembers</h3>
						{summaries.length ? (
							<ol className="settings-card memory-summaries">
								{summaries.map((summary) => (
									<SummaryRow key={`${dataUpdatedAt}:${summary.line.id}+${summary.line.n}`} summary={summary} />
								))}
							</ol>
						) : (
							<p className="page-empty">
								{wanted
									? "No summary matches."
									: "Nothing summarized yet. Your recent messages are kept word for word, below; as memory grows past its budget, the oldest are folded into short summaries that show here."}
							</p>
						)}
					</section>
					<section className="memory-section" aria-labelledby="memory-recent-title">
						<h3 id="memory-recent-title" className="settings-head">
							Kept word for word <small>Newest first</small>
						</h3>
						{groups.length ? (
							<ol className="settings-card memory-groups">
								{groups.map((group) => (
									<GroupRow key={`${dataUpdatedAt}:${group.key}`} group={group} startOpen={wanted !== ""} />
								))}
							</ol>
						) : (
							<p className="page-empty">{wanted ? "No message matches." : "None right now: every message is in a summary above."}</p>
						)}
					</section>
				</>
			) : null}
		</section>
	);
}

/* ---------- What Correct and Forget act on ---------- */

/**
 * An entry's line (Correct writes over it) and its messages (Forget erases them). A word-for-word message is edited as
 * its words and saved with its kind in front again, so the agent still reads whose they are; a message that shares its
 * line with others is corrected as that whole line, and forgotten alone.
 */
type Target = { line: MemoryLine; edit: string; prefix: string; forget: { id: number; n: number }; noun: string };

function summaryTarget(summary: Summary): Target {
	const { line } = summary;
	return { line, edit: summary.state === "note" ? summary.text : line.text, prefix: summary.state === "note" ? "note: " : "", forget: { id: line.id, n: line.n }, noun: summary.state === "note" ? "note" : "summary" };
}

function messageTarget(item: Message): Target {
	const own = item.line.n === 1;
	return { line: item.line, edit: own ? item.text : item.line.text, prefix: own ? `${item.kind}: ` : "", forget: { id: item.id, n: 1 }, noun: "message" };
}

type Mode = { kind: "view" } | { kind: "correct"; target: Target } | { kind: "forget"; target: Target; what: string } | { kind: "forgetting" };

/** An entry's state while it is corrected or forgotten, and the ⋯ menu that starts either. */
function useEntry(): { mode: Mode; setMode: (mode: Mode) => void; menu: (button: HTMLElement, rows: { label: string; target: Target; correct?: boolean }[]) => void } {
	const [mode, setMode] = useState<Mode>({ kind: "view" });
	async function askForget(target: Target) {
		try {
			// Always a dry run first: the person sees what goes before anything is erased.
			const plan = await memoryApi<ForgetPlan>("/memory/forget", { ...target.forget, dryRun: true });
			const day = (at?: number) => (at ? new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "?");
			const span = plan.first === plan.last ? day(plan.first) : `${day(plan.first)} – ${day(plan.last)}`;
			const what = `Erase ${messageCount(plan.messages)} (${span})${plan.repeating ? `, plus ${plan.repeating} later ${plan.repeating === 1 ? "copy" : "copies"} of the same text` : ""}, from the chat and from memory. This can't be undone; text already sent to a model provider can't be recalled.${plan.inInstructions ? " Some of it is also in your standing instructions (USER.md), which stay as they are." : ""}`;
			setMode({ kind: "forget", target, what });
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
						label={rows.length > 1 ? `Correct ${row.label}` : "Correct"}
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
	return { mode, setMode, menu };
}

/** The ⋯ button an entry's menu opens from: shown on hover or focus with a mouse, always on a touch screen. */
function MoreButton({ label, onOpen }: { label: string; onOpen: (button: HTMLElement) => void }) {
	return (
		<button type="button" className="icon-button memory-entry-more" aria-label={label} aria-haspopup="menu" title="Correct, forget" onClick={(event) => onOpen(event.currentTarget)}>
			<Icon path={MORE_ICON} />
		</button>
	);
}

/** Under an entry while it is corrected or forgotten: the editor, the confirmation, or the restart notice. */
function EntryPanel({ mode, setMode }: { mode: Mode; setMode: (mode: Mode) => void }) {
	if (mode.kind === "correct") return <Editor target={mode.target} onDone={() => setMode({ kind: "view" })} />;
	if (mode.kind === "forget") return <ForgetConfirm what={mode.what} target={mode.target} onCancel={() => setMode({ kind: "view" })} onDone={() => setMode({ kind: "forgetting" })} />;
	if (mode.kind === "forgetting") return <p className="memory-note">Forgetting. pi-term restarts for a moment once it is idle.</p>;
	return null;
}

/* ---------- What it remembers ---------- */

const SummaryRow = memo(function SummaryRow({ summary }: { summary: Summary }) {
	const { mode, setMode, menu } = useEntry();
	const pending = summary.state === "pending";
	const meta = summary.state === "note" ? "From before this chat" : pending ? `Not summarized yet · ${messageCount(summary.line.n)}` : `Covers ${messageCount(summary.line.n)}`;
	return (
		<li className="memory-entry" title={`Line ${summary.line.id}+${summary.line.n}`}>
			<div className="memory-entry-main">
				{mode.kind === "correct" ? null : <Clamped className={pending ? "memory-prose is-pending" : "memory-prose"} text={pending ? "Its summary is still being written; the messages it stands for are kept until then." : summary.text} lines={6} />}
				<div className="memory-entry-foot" hidden={mode.kind === "correct"}>
					<small>{meta}</small>
					{/* A line not summarized yet can't be corrected (the server has no text for it); it can be forgotten. */}
					<MoreButton label={`More for this ${summary.state === "note" ? "note" : "summary"}`} onOpen={(button) => menu(button, [{ label: "this", target: summaryTarget(summary), correct: !pending }])} />
				</div>
			</div>
			<EntryPanel mode={mode} setMode={setMode} />
		</li>
	);
});

/* ---------- Kept word for word ---------- */

const GroupRow = memo(function GroupRow({ group, startOpen }: { group: Group; startOpen: boolean }) {
	const [open, setOpen] = useState(startOpen);
	useEffect(() => setOpen(startOpen), [startOpen]);
	const id = `memory-group-${group.key}`;
	return (
		<li className="memory-group" data-open={open}>
			<button type="button" className="memory-group-head" aria-expanded={open} aria-controls={id} onClick={() => setOpen((was) => !was)}>
				<Icon path={CHEVRON_ICON} className="icon memory-chevron" />
				<span className="memory-group-text">
					{/* Opened, its messages show in full below: the head keeps only what happened in it. */}
					{open ? (
						<span className="memory-group-label">{group.detail || group.tag}</span>
					) : (
						<>
							<span className="memory-group-label">
								<span className="memory-kind">{group.tag}</span>
								{group.label}
							</span>
							{group.detail && <small>{group.detail}</small>}
						</>
					)}
				</span>
			</button>
			{open && (
				<ol id={id} className="memory-items">
					{group.items.map((item) => (
						<ItemRow key={item.type === "tool" ? `t${item.call.id}` : `m${item.message.id}`} item={item} />
					))}
				</ol>
			)}
		</li>
	);
});

function ItemRow({ item }: { item: Item }) {
	return item.type === "tool" ? <ToolRow item={item} /> : <MessageRow item={item.message} />;
}

function MessageRow({ item }: { item: Message }) {
	const { mode, setMode, menu } = useEntry();
	const { label, body } = labelOf(item);
	return (
		<li className="memory-item" title={`Message ${item.id}`}>
			<div className="memory-item-main">
				<span className="memory-kind">{label}</span>
				{mode.kind !== "correct" && <Clamped className="memory-words" text={body} lines={4} />}
				<MoreButton label={`More for this ${label.toLowerCase()} message`} onOpen={(button) => menu(button, [{ label: "this", target: messageTarget(item) }])} />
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
		<li className="memory-item memory-tool" title={`Message ${item.call.id}${item.result ? ` and ${item.result.id}` : ""}`}>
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
	const ref = useRef<HTMLParagraphElement>(null);
	const [open, setOpen] = useState(false);
	const [cut, setCut] = useState(false);
	useLayoutEffect(() => {
		const el = ref.current;
		if (el && !open) setCut(el.scrollHeight > el.clientHeight + 1);
	}, [text, open]);
	return (
		<div className="memory-clamp">
			<p ref={ref} className={className} data-clamped={open ? undefined : "true"} style={{ "--lines": lines } as CSSProperties}>
				{text}
			</p>
			{(cut || open) && (
				<button type="button" className="text-button memory-show" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
					{open ? "Show less" : "Show all"}
				</button>
			)}
		</div>
	);
}

/* ---------- Correcting and forgetting ---------- */

/** The line in a box that grows with it, then Save and Cancel, as a project's instructions are edited. */
function Editor({ target, onDone }: { target: Target; onDone: () => void }) {
	const [value, setValue] = useState(target.edit);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<string>();
	const box = useRef<HTMLTextAreaElement>(null);
	// As tall as its text (whole lines, never one cut in half), up to the cap style.css sets; then it scrolls.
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
	// Esc puts the entry back rather than closing the page; Cmd/Ctrl+Enter saves.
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
				{shared ? `Correct the line this message shares with ${target.line.n - 1} other${target.line.n === 2 ? "" : "s"}` : `Correct this ${target.noun}`}
			</label>
			<textarea id={`memory-edit-${target.line.id}-${target.line.n}`} ref={box} rows={2} value={value} autoFocus disabled={busy} onChange={(event) => setValue(event.target.value)} onKeyDown={keys} />
			{failed && <p className="memory-error" role="alert">{failed}</p>}
			<div className="project-edit-actions">
				<button type="button" className="primary" disabled={busy || value.trim() === "" || value === target.edit} onClick={() => void save()}>
					Save
				</button>
				<button type="button" disabled={busy} onClick={onDone}>
					Cancel
				</button>
			</div>
			<p className="memory-note">The agent reads your words in its place from now on; the summaries above it are written again from them.</p>
		</div>
	);
}

/** What a forget would erase, then Cancel and a red Forget, as the app's other deletes are confirmed. */
function ForgetConfirm({ what, target, onCancel, onDone }: { what: string; target: Target; onCancel: () => void; onDone: () => void }) {
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<string>();
	const cancel = useRef<HTMLButtonElement>(null);
	// Focus lands on Cancel, never on the erase.
	useEffect(() => cancel.current?.focus(), []);
	return (
		<div className="memory-confirm" role="group" aria-label={`Forget this ${target.noun}`}>
			<p>{what}</p>
			{failed && <p className="memory-error" role="alert">{failed}</p>}
			<div className="chat-delete-actions">
				<button type="button" ref={cancel} disabled={busy} onClick={onCancel}>
					Cancel
				</button>
				<button
					type="button"
					className="danger-button"
					disabled={busy}
					onClick={async () => {
						setBusy(true);
						try {
							await memoryApi("/memory/forget", target.forget);
							onDone();
						} catch (error) {
							setFailed(`Not forgotten: ${message(error)}`);
							setBusy(false);
						}
					}}
				>
					Forget
				</button>
			</div>
		</div>
	);
}

/** Both compact buttons, the Memory panel's and the composer's + menu's, run this. */
export async function compactMemory(button?: HTMLButtonElement | null): Promise<void> {
	if (button) button.disabled = true;
	try {
		const { before, after } = await memoryApi<{ before: number; after: number }>("/memory/compact", {});
		const kb = (n: number) => `${Math.max(1, Math.round(n / 1024))} KB`;
		// Only summarized lines merge: right after a burst of messages there may be nothing to fold yet. The context meter
		// counts the last answer, so it shows the saving from the next one.
		toast("info", after < before ? `Memory compacted: ${kb(before)} → ${kb(after)}.` : "Nothing to compact yet: the recent lines are still being summarized.");
		if (app.getState().ui.tab === "memory") await queryClient.refetchQueries({ queryKey: qk.memory });
	} catch (error) {
		toast("error", `Could not compact memory: ${message(error)}`);
	} finally {
		if (button) button.disabled = false;
	}
}

