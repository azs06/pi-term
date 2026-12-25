import { type ReactNode, useEffect, useRef, useState } from "react";
import { agentNotesNearLine, agentNotesTidyLine, agentNotesVersionLine } from "../../state.js";
import { notesMarkdown } from "../../lib/markdown.ts";
import { useNow } from "../../lib/time.ts";
import { toast } from "../../lib/toast.ts";
import { api, type ApiError } from "../../store/queries.ts";
import { Dialog } from "../common/Dialog.tsx";
import { type NotesUpkeep, notesUpkeep, notesUpkeepPath, type Sheet } from "./sheet.ts";

const said = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The tidies under way, by agent: kept here since one outlives the tab, and the page, it was started from. */
const underWay = new Map<string, { since: number; done: Promise<NotesUpkeep> }>();
/** The agent whose tidy dialog is open: it shows how that one ended; any other is told in a toast. */
let watched: string | undefined;

const POLL_MS = 2000;
/** The server gives up on a tidy after 90 seconds. */
const POLL_FOR_MS = 150_000;

/** The end of a tidy under way on the server, asked for until it comes: one found on opening the page, or whose request was lost. */
async function tidyEnd(id: string, lost?: unknown): Promise<NotesUpkeep> {
	const until = Date.now() + POLL_FOR_MS;
	for (;;) {
		const read = await api<NotesUpkeep>(notesUpkeepPath(id)).catch((failure: ApiError) => {
			// No answer at all: offline, or the app was in the background. Ask again.
			if (failure.status !== undefined || Date.now() > until) throw failure;
			return undefined;
		});
		if (read && typeof read.tidying !== "number") {
			if (read.tidy) return read;
			throw new Error(read.tidyError ?? (lost === undefined ? "The tidy ended with nothing to review." : `Not tidied: ${said(lost)}`));
		}
		if (Date.now() > until) throw new Error("Not tidied: PiTerm stopped answering. The notes are as they were.");
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
	}
}

/** Ask for a tidy. A request the network dropped isn't its end: the server goes on. */
const askTidy = (key: number, id: string) =>
	notesUpkeep(key, id, "/tidy", "POST").catch((failure: ApiError) => {
		if (failure.status !== undefined) throw failure;
		return tidyEnd(id, failure);
	});

/** Start an agent's tidy, or join the one under way (`ago`: how long it has run already). */
function tidyOf(id: string, name: string, ask: () => Promise<NotesUpkeep>, ago = 0) {
	const going = underWay.get(id);
	if (going) return going;
	const started = { since: Date.now() - ago, done: ask() };
	underWay.set(id, started);
	const ended = (level: "info" | "error", text: string) => {
		underWay.delete(id);
		if (watched !== id) toast(level, text);
	};
	started.done.then(
		() => ended("info", `${name}'s tidied notes are ready to review.`),
		(failure) => ended("error", said(failure)),
	);
	return started;
}

/** Seconds since then, counting. */
function useSeconds(since: number) {
	const count = () => Math.max(0, Math.round((Date.now() - since) / 1000));
	const [seconds, setSeconds] = useState(count);
	useEffect(() => {
		const timer = setInterval(() => setSeconds(count), 1000);
		return () => clearInterval(timer);
	}, [since]);
	return seconds;
}

/** The notes field, saying so over the notes while they are tidied, with the dialog closed or the page opened again. */
export function TidyingField({ since, children }: { since: number | undefined; children: ReactNode }) {
	return (
		<div className="agent-notes-field" aria-busy={since !== undefined}>
			{children}
			{since !== undefined && <TidyingBadge since={since} />}
		</div>
	);
}

function TidyingBadge({ since }: { since: number }) {
	const seconds = useSeconds(since);
	return (
		<div className="agent-notes-working">
			<div>
				<span role="status">Tidying these notes…</span>
				<small aria-hidden="true">{`${seconds}s`}</small>
				<progress aria-label="Tidying the notes" />
			</div>
		</div>
	);
}

/** A tidy under way: a model rewrites the whole notes, which takes a while, so it shows that it is moving. */
function Tidying({ since }: { since: number }) {
	const seconds = useSeconds(since);
	return (
		<div className="agent-notes-tidying">
			<p role="status">Rewriting the notes into sections. This usually takes under a minute.</p>
			<progress aria-label="Tidying the notes" />
			<small aria-hidden="true">{`${seconds}s`}</small>
			<p>You can close this, or PiTerm: it goes on, and the result waits here. Nothing is replaced until you apply it.</p>
		</div>
	);
}

/**
 * Upkeep of an agent's notes, under the notes field (src/agents/notes.ts): a line when they are nearly full, Tidy (a
 * preview the user applies or discards) and History (the versions that were replaced, each of which can be put back).
 * Both work on the saved notes, so they wait while the field holds an unsaved edit.
 */
export function AgentNotesUpkeep({ sheet, onTidying }: { sheet: Sheet; onTidying?: (since: number | undefined) => void }) {
	const id = sheet.id;
	const name = String(sheet.record?.name ?? "The agent");
	const saved = String(sheet.record?.notes ?? "").trim();
	const edited = String(sheet.fields.notes ?? "").trim() !== saved;
	const [open, setOpen] = useState<"tidy" | "history" | undefined>();
	const [upkeep, setUpkeep] = useState<NotesUpkeep | undefined>();
	const [busy, setBusy] = useState(false);
	const [tidying, showTidying] = useState<number | undefined>();
	const setTidying = (since: number | undefined) => {
		showTidying(since);
		onTidying?.(since);
	};
	const [error, setError] = useState<string | undefined>();
	const [shown, setShown] = useState<number | undefined>();
	const now = useNow();
	/** The agent this shows as an answer comes in, long after it was asked. */
	const at = useRef<string | undefined>(undefined);
	const follow = async ({ since, done }: { since: number; done: Promise<NotesUpkeep> }) => {
		setTidying(since);
		setError(undefined);
		try {
			const read = await done;
			if (at.current === id) setUpkeep(read);
		} catch (failure) {
			if (at.current !== id) return;
			setError(said(failure));
			setUpkeep((read) => read && { ...read, tidyError: said(failure) });
		} finally {
			if (at.current === id) setTidying(undefined);
		}
	};
	// Another agent's page, or back on this one: a tidy still under way is taken up where it is.
	useEffect(() => {
		at.current = id;
		setTidying(undefined);
		setOpen(undefined);
		const going = id === undefined ? undefined : underWay.get(id);
		if (going) void follow(going);
		return () => {
			at.current = undefined;
		};
	}, [id]);
	useEffect(() => {
		if (open !== "tidy") return;
		watched = id;
		return () => {
			watched = undefined;
		};
	}, [id, open]);
	// Read again for another agent's page; a tidy left waiting is offered again.
	useEffect(() => {
		setUpkeep(undefined);
		if (id === undefined) return;
		if (!underWay.has(id)) setOpen(undefined);
		let stale = false;
		void api<NotesUpkeep>(notesUpkeepPath(id)).then(
			(read) => {
				if (stale) return;
				// A tidy that ended meanwhile brought newer.
				setUpkeep((newer) => newer ?? read);
				// Started before this page was opened, here or on another device.
				if (typeof read.tidying === "number" && !underWay.has(id)) void follow(tidyOf(id, name, () => tidyEnd(id), read.tidying));
			},
			() => {},
		);
		return () => {
			stale = true;
		};
	}, [id, saved]);
	if (id === undefined) return null;
	const near = agentNotesNearLine(saved);
	const history = upkeep?.history ?? [];
	const tidy = upkeep?.tidy ?? null;
	/** The last tidy's failure, for a page that wasn't open to hear of it. */
	const failed = tidying === undefined && tidy === null ? upkeep?.tidyError : undefined;

	const run = async (rest: string, method: "POST" | "DELETE", body?: unknown): Promise<NotesUpkeep | undefined> => {
		setBusy(true);
		setError(undefined);
		try {
			const read = await notesUpkeep(sheet.key, id, rest, method, body);
			setUpkeep(read);
			return read;
		} catch (failure) {
			setError(said(failure));
			return undefined;
		} finally {
			setBusy(false);
		}
	};
	const startTidy = () => void follow(tidyOf(id, name, () => askTidy(sheet.key, id)));
	const openTidy = () => {
		setOpen("tidy");
		// One under way is shown again, not started twice.
		if (tidying !== undefined) return;
		setError(undefined);
		if (tidy === null) startTidy();
	};
	const apply = async () => {
		if ((await run("/tidy/apply", "POST")) === undefined) return;
		setOpen(undefined);
		toast("info", "Notes tidied. The version before is in History.");
	};
	const restore = async (at: number) => {
		if ((await run("/restore", "POST", { at })) === undefined) return;
		setOpen(undefined);
		toast("info", "Notes restored. The version it replaced is in History.");
	};

	return (
		<div className="agent-notes-upkeep">
			{near && <small className="agent-notes-near">{near}</small>}
			<div className="agent-notes-actions">
				{saved !== "" && (
					<button type="button" className="text-button" disabled={tidying === undefined && (edited || busy)} onClick={openTidy}>
						{tidying !== undefined ? "Tidying…" : tidy === null ? "Tidy notes" : "Review tidy"}
					</button>
				)}
				{history.length > 0 && (
					<button type="button" className="text-button" disabled={edited || busy || tidying !== undefined} onClick={() => (setError(undefined), setOpen("history"))}>
						{`History (${history.length})`}
					</button>
				)}
				{edited && (saved !== "" || history.length > 0) && <small>Save or undo your edit first.</small>}
			</div>
			{failed && open !== "tidy" && <small className="agent-error">{failed}</small>}
			<Dialog id="agent-notes-tidy" className="token agent-notes-dialog" aria-labelledby="agent-notes-tidy-title" open={open === "tidy"} onClose={() => setOpen(undefined)} closeOnBackdrop>
				<p id="agent-notes-tidy-title" className="token-title">Tidy notes</p>
				{tidying !== undefined ? (
					<Tidying since={tidying} />
				) : tidy === null ? (
					<p role="alert" className="agent-error">{error}</p>
				) : (
					<>
						<p>{agentNotesTidyLine(tidy)} The notes it replaces stay in History.</p>
						{tidy.conflicts.length > 0 && (
							<div className="agent-notes-conflicts">
								<p>Disagrees with the brief or purpose. The tidy left these as they were, for you to settle:</p>
								<ul>
									{tidy.conflicts.map((conflict) => (
										<li key={conflict}>{conflict}</li>
									))}
								</ul>
							</div>
						)}
						<div className="agent-notes-preview agent-markdown" dangerouslySetInnerHTML={{ __html: notesMarkdown(tidy.notes) }} />
						{error && <p role="alert" className="agent-error">{error}</p>}
					</>
				)}
				<div className="chat-delete-actions">
					<button type="button" className="ghost" onClick={() => setOpen(undefined)}>Close</button>
					{tidy === null && tidying === undefined && error && (
						<button type="button" onClick={() => startTidy()}>
							Try again
						</button>
					)}
					{tidy !== null && (
						<button type="button" className="ghost" disabled={busy} onClick={() => void run("/tidy", "DELETE").then((read) => read && setOpen(undefined))}>
							Discard
						</button>
					)}
					{tidy !== null && (
						<button type="button" disabled={busy} onClick={() => void apply()}>
							Replace notes
						</button>
					)}
				</div>
			</Dialog>
			<Dialog id="agent-notes-history" className="token agent-notes-dialog" aria-labelledby="agent-notes-history-title" open={open === "history"} onClose={() => setOpen(undefined)} closeOnBackdrop>
				<p id="agent-notes-history-title" className="token-title">Notes history</p>
				<p>Each time the notes were replaced, the version before was kept. Newest first.</p>
				<ul className="agent-notes-versions">
					{history.map((version) => (
						<li key={version.at}>
							<div className="agent-notes-version-head">
								<button type="button" className="text-button" aria-expanded={shown === version.at} onClick={() => setShown(shown === version.at ? undefined : version.at)}>
									{agentNotesVersionLine(version, now)}
								</button>
								<button type="button" className="text-button" disabled={busy} onClick={() => void restore(version.at)}>
									Restore
								</button>
							</div>
							{shown === version.at && <div className="agent-notes-preview agent-markdown" dangerouslySetInnerHTML={{ __html: notesMarkdown(version.notes) }} />}
						</li>
					))}
				</ul>
				{error && <p role="alert" className="agent-error">{error}</p>}
				<div className="chat-delete-actions">
					<button type="button" className="ghost" onClick={() => setOpen(undefined)}>Close</button>
				</div>
			</Dialog>
		</div>
	);
}
