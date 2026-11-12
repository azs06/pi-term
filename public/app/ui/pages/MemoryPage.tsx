import { useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, memo, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { parseMemoryView } from "../../state.js";
import { app } from "../../store/app.ts";
import { useApp, useShownAgain, useTab } from "../../store/hooks.ts";
import { api, qk, queryClient } from "../../store/queries.ts";
import { IconButton } from "../common/Icon.tsx";

/** GET /memory?view: the lines as text, and how much they hold. */
type MemoryAnswer = { view: string; messages: number; lines: number; bytes: number };
/** One line: the first message it covers, how many, and its summary. */
type MemoryLine = { id: number; n: number; text: string };
/** The dry run's answer: what a forget would erase. */
type ForgetPlan = { messages: number; first?: number; last?: number; repeating?: number; inInstructions?: boolean };

const CHECK_PATH = "M4.5 10.5l3.5 3.5 7.5-8";
const CROSS_PATH = "M5.5 5.5l9 9M14.5 5.5l-9 9";

/** app.js memoryApi: a GET, or a POST of `body`. */
function memoryApi<T>(path: string, body?: unknown): Promise<T> {
	return body === undefined ? api<T>(path) : api<T>(path, { method: "POST", body: JSON.stringify(body) });
}

const memoryQuery = {
	queryKey: qk.memory,
	queryFn: () => memoryApi<MemoryAnswer>("/memory?view"),
};

const message = (error: unknown) => (error as Error).message ?? error;

/** #memory: what the agent remembers, with correct and forget. */
export function MemoryPage() {
	const shown = useTab() === "memory";
	// Asked for once the socket is open: before the token is entered it would be a 401, kept as the page's answer.
	const connected = useApp((s) => s.session.connected);
	// Asked afresh each time the page shows.
	const { data, error, isFetching, dataUpdatedAt } = useQuery({ ...memoryQuery, enabled: shown && connected });
	useShownAgain("memory", () => void queryClient.refetchQueries({ queryKey: qk.memory }, { cancelRefetch: false }));
	const [filter, setFilter] = useState("");
	/** The filter was typed in: its answer shows even before the lines have loaded. */
	const [typed, setTyped] = useState(false);
	const compact = useRef<HTMLButtonElement>(null);
	const lines = useMemo(() => (data ? (parseMemoryView(data.view) as MemoryLine[]).reverse() : []), [data]);
	const wanted = filter.trim().toLowerCase();
	const rows = useMemo(() => lines.filter((line) => !wanted || line.text.toLowerCase().includes(wanted)).slice(0, 300), [lines, wanted]);

	const stats = isFetching ? "Loading…" : error ? `Could not load memory: ${message(error)}` : data ? `${data.messages} messages remembered as ${data.lines} lines (${Math.round(data.bytes / 1024)} KB). Newest first.` : "";
	return (
		<section id="memory" className="page-view" aria-label="Memory" hidden={!shown}>
			<div className="memory-head">
				<p id="memory-stats" className="sheet-note">{stats}</p>
				<button
					type="button"
					id="memory-compact"
					className="ghost"
					title="Fold what the agent remembers into fewer, shorter lines now, instead of waiting until it grows past its budget: every message after sends less"
					ref={compact}
					onClick={() => void compactMemory(compact.current)}
				>
					Compact now
				</button>
			</div>
			<label className="visually-hidden" htmlFor="memory-filter">Filter memory</label>
			<input
				id="memory-filter"
				className="sheet-filter"
				type="search"
				placeholder="Filter what the agent remembers"
				value={filter}
				onChange={(event) => {
					setFilter(event.target.value);
					setTyped(true);
				}}
			/>
			<ol id="memory-lines" className="settings-card page-list memory-lines">
				{data || typed
					? rows.length
						? // Each load draws the rows afresh (an open correction or forget goes back), as before.
							rows.map((line) => <MemoryRow key={`${dataUpdatedAt}:${line.id}+${line.n}`} line={line} />)
						: <li className="today-empty">{wanted ? "No line matches." : "Nothing remembered yet."}</li>
					: null}
			</ol>
		</section>
	);
}

type RowMode = { kind: "view"; forgetFailed?: string; forgetAsking?: boolean } | { kind: "correct" } | { kind: "forget"; what: string } | { kind: "forgotten" };

/**
 * What kind of message a line holds, as src/memory/log.ts writes it at its start ("user: …", "talk: …"): said plainly in
 * a quiet label over the text. A summary of several messages has none.
 */
const KINDS: Record<string, string> = { user: "You", talk: "Reply", tool: "Tool call", echo: "Tool result", note: "Note" };
function memoryKind(text: string): { label?: string; kind?: string; body: string } {
	const found = text.match(/^(user|talk|tool|echo|note): /);
	return found ? { label: KINDS[found[1]!], kind: found[1], body: text.slice(found[0].length) } : { body: text };
}

/** A line's text, cut to four lines with Show all when longer (a tool's arguments run on). */
function LineText({ text }: { text: string }) {
	const { label, kind, body } = memoryKind(text);
	const ref = useRef<HTMLParagraphElement>(null);
	const [open, setOpen] = useState(false);
	const [cut, setCut] = useState(false);
	useLayoutEffect(() => {
		const el = ref.current;
		if (el && !open) setCut(el.scrollHeight > el.clientHeight + 1);
	}, [body, open]);
	return (
		<div className="memory-text">
			{label && <span className="memory-kind">{label}</span>}
			<p ref={ref} className={`${kind === "tool" ? "memory-code" : ""}${open ? "" : " clamped"}`.trim()}>
				{body}
			</p>
			{(cut || open) && (
				<button type="button" className="text-button memory-more" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
					{open ? "Show less" : "Show all"}
				</button>
			)}
		</div>
	);
}

const MemoryRow = memo(function MemoryRow({ line }: { line: MemoryLine }) {
	const [mode, setMode] = useState<RowMode>({ kind: "view" });
	const metaText = line.n === 1 ? `message ${line.id}` : `messages ${line.id}–${line.id + line.n - 1}`;
	const text = <LineText text={line.text} />;

	async function askForget() {
		setMode({ kind: "view", forgetAsking: true });
		try {
			// Always a dry run first: the user sees what goes before anything is erased.
			const plan = await memoryApi<ForgetPlan>("/memory/forget", { id: line.id, n: line.n, dryRun: true });
			const day = (at?: number) => (at ? new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "?");
			const what = `Erase ${plan.messages} message${plan.messages === 1 ? "" : "s"} (${day(plan.first)} – ${day(plan.last)})${plan.repeating ? `, plus ${plan.repeating} later ${plan.repeating === 1 ? "copy" : "copies"} of the same text` : ""}. This can't be undone; text already sent to a model provider can't be recalled.${plan.inInstructions ? " Some of it is also in your standing instructions (USER.md), which stay as they are." : ""}`;
			setMode({ kind: "forget", what });
		} catch (error) {
			// The button says so, and stays off until the list is drawn again.
			setMode({ kind: "view", forgetAsking: true, forgetFailed: `Failed: ${message(error)}` });
		}
	}

	if (mode.kind === "forgotten") {
		return (
			<li>
				<p className="sheet-note">Forgetting. pi-term restarts for a moment once it is idle.</p>
			</li>
		);
	}
	if (mode.kind === "correct") return <CorrectRow line={line} meta={metaText} onDone={() => setMode({ kind: "view" })} />;
	if (mode.kind === "forget") {
		return (
			<li>
				{text}
				<p className="sheet-note">{mode.what}</p>
				<ConfirmBox
					meta={metaText}
					checkLabel="Forget it"
					checkClass="danger"
					focusCancel
					onCancel={() => setMode({ kind: "view" })}
					onCheck={async () => {
						await memoryApi("/memory/forget", { id: line.id, n: line.n });
						setMode({ kind: "forgotten" });
					}}
				/>
			</li>
		);
	}
	return (
		<li>
			{text}
			<div className="memory-actions">
				<small>{metaText}</small>
				<button type="button" onClick={() => setMode({ kind: "correct" })}>
					Correct
				</button>
				<button type="button" className="danger" disabled={mode.forgetAsking} onClick={() => void askForget()}>
					{mode.forgetFailed ?? "Forget"}
				</button>
			</div>
		</li>
	);
});

/** A row being corrected: its summary in a box, then a cross and a check. */
function CorrectRow({ line, meta, onDone }: { line: MemoryLine; meta: string; onDone: () => void }) {
	const [value, setValue] = useState(() => line.text.replace(/^\w+: /, ""));
	const check = useRef<HTMLButtonElement>(null);
	const box = useRef<HTMLTextAreaElement>(null);
	// As tall as its text (whole lines, never one cut in half), up to the cap style.css sets; then it scrolls.
	useLayoutEffect(() => {
		const el = box.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
	}, [value]);
	// Esc puts the row back rather than closing the panel; Cmd/Ctrl+Enter saves.
	const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			onDone();
		} else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			check.current?.click();
		}
	};
	return (
		<li className="editing">
			<textarea ref={box} rows={3} value={value} aria-label="Corrected summary" autoFocus onChange={(event) => setValue(event.target.value)} onKeyDown={keys} />
			<ConfirmBox
				meta={meta}
				checkLabel="Save correction"
				checkRef={check}
				onCancel={onDone}
				onCheck={async () => {
					await memoryApi("/memory/correct", { id: line.id, n: line.n, text: value.trim() });
					await queryClient.invalidateQueries({ queryKey: qk.memory });
					// Loaded, the rows are drawn afresh; not loaded, the row goes back as it was rather than staying with both
					// buttons off.
					onDone();
				}}
			/>
		</li>
	);
}

/** The row's buttons swapped for a cross and a check, keeping the message id where it was. */
function ConfirmBox({
	meta,
	checkLabel,
	checkClass = "",
	checkRef,
	focusCancel = false,
	onCancel,
	onCheck,
}: {
	meta: string;
	checkLabel: string;
	checkClass?: string;
	checkRef?: RefObject<HTMLButtonElement | null>;
	focusCancel?: boolean;
	onCancel: () => void;
	onCheck: () => Promise<void>;
}) {
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState<string>();
	const cancel = useRef<HTMLButtonElement>(null);
	// Focus lands on the cross, never on the erase.
	useEffect(() => {
		if (focusCancel) cancel.current?.focus();
	}, [focusCancel]);
	return (
		<div className="memory-actions">
			<small className={failed ? "memory-error" : undefined}>{failed ?? meta}</small>
			<IconButton label="Cancel" path={CROSS_PATH} ref={cancel} disabled={busy} onClick={onCancel} />
			<IconButton
				label={checkLabel}
				path={CHECK_PATH}
				className={checkClass}
				ref={checkRef}
				disabled={busy}
				onClick={async () => {
					setBusy(true);
					try {
						await onCheck();
					} catch (error) {
						setFailed(`Failed: ${message(error)}`);
						setBusy(false);
					}
				}}
			/>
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
