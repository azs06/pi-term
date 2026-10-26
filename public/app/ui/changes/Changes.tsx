/*
 * A coding session's changes: its changed files, each opening onto its diff in place, against where its branch left
 * the base ("Branch", as its pull request shows them) or against HEAD ("Uncommitted"). Docked beside the session's
 * chat on a wide screen (ChangesPanel, while prefs.changesOpen), a page over it on a phone (ChangesPage, #changes).
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { baseName, type ChangedFile, type ChangeScope, changesQuery, closeChangesPanel, patchQuery, totals } from "../../store/changes.ts";
import { useApp, useConv, useTab } from "../../store/hooks.ts";
import { qk } from "../../store/queries.ts";
import { closePage, useRoute } from "../../store/route.ts";
import { Dialog } from "../common/Dialog.tsx";
import { diffNote, drawPatch } from "../projects/patch.ts";

const CLOSE_ICON = "M5 5l10 10M15 5L5 15";
const BACK_ICON = "M12.5 4.5L7 10l5.5 5.5";

/** Docked beside a coding session's chat on a wide screen: body[data-changes], which style.css makes room for. */
export function ChangesPanel() {
	const wide = useMediaQuery(MEDIA.wide);
	const open = useApp((s) => s.prefs.changesOpen);
	const tab = useTab();
	const session = useConv((c) => (c.focus.kind === "session" ? c.focusId : undefined));
	const shown = wide && open && tab === "agent" && session !== undefined;
	useEffect(() => {
		document.body.toggleAttribute("data-changes", shown);
		return () => document.body.removeAttribute("data-changes");
	}, [shown]);
	if (!shown) return null;
	return (
		<aside
			className="changes-panel"
			aria-label="Changes"
			onKeyDown={(event) => {
				if (event.key === "Escape") closeChangesPanel();
			}}
		>
			<ChangesView key={session} session={session} onClose={closeChangesPanel} />
		</aside>
	);
}

/** #changes?session=<id>: the page over the chat on a phone (a wide screen shows the panel instead). */
export function ChangesPage() {
	const { name, params } = useRoute();
	const session = Number(params.get("session"));
	const open = name === "changes" && Number.isInteger(session) && session > 0;
	/** The session shown, kept once closed so the page doesn't empty as it goes. */
	const shown = useRef<number | undefined>(undefined);
	if (open) shown.current = session;
	return (
		<Dialog open={open} onClose={() => closePage("changes")} id="changes-page" className="diff changes-page" aria-label="Changes">
			{shown.current !== undefined && <ChangesView key={shown.current} session={shown.current} back onClose={(event) => event.currentTarget.closest("dialog")?.close()} />}
		</Dialog>
	);
}

function ChangesView({ session, back = false, onClose }: { session: number; back?: boolean; onClose: (event: React.MouseEvent<HTMLButtonElement>) => void }) {
	const [scope, setScope] = useState<ChangeScope>("branch");
	const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
	const { data, error, isPending } = useQuery(changesQuery(session, scope));
	const queryClient = useQueryClient();
	// The session's run ended: what it changed is asked for at once, not at the next 15 seconds.
	const busy = useConv((c) => c.focusId === session && c.busy);
	const wasBusy = useRef(busy);
	useEffect(() => {
		if (wasBusy.current && !busy) void queryClient.invalidateQueries({ queryKey: qk.changes(session) });
		wasBusy.current = busy;
	}, [busy, session, queryClient]);

	const files = data?.files ?? [];
	const { added, removed } = totals(files);
	const toggle = (path: string) =>
		setOpened((was) => {
			const next = new Set(was);
			if (!next.delete(path)) next.add(path);
			return next;
		});
	const where = data ? `${data.branch} → ${baseName(data.base)} · ${data.source === "github" ? "pushed, on GitHub" : data.source === "mac" ? `on ${data.machine ?? "your computer"}` : "on the cloud machine"}` : "";
	return (
		<>
			<header className="changes-head">
				{back && (
					<button type="button" className="icon-button" aria-label="Back to the chat" title="Back to the chat" onClick={onClose}>
						<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d={BACK_ICON} /></svg>
					</button>
				)}
				<h2 className="changes-title">Changes</h2>
				{files.length > 0 && (
					<span className="changes-counts">
						<span className="changes-added">+{added}</span>
						<span className="changes-removed">−{removed}</span>
					</span>
				)}
				{!back && (
					<button type="button" className="icon-button" aria-label="Close the changes" title="Close" onClick={onClose}>
						<svg className="icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d={CLOSE_ICON} /></svg>
					</button>
				)}
			</header>
			<div className="changes-tools">
				<div className="changes-scope" role="group" aria-label="Compare with">
					{(["branch", "uncommitted"] as const).map((each) => (
						<button key={each} type="button" aria-pressed={scope === each} onClick={() => setScope(each)} title={each === "branch" ? "Everything since the branch left its base, as its pull request shows it" : "What isn't committed yet"}>
							{each === "branch" ? "Branch" : "Uncommitted"}
						</button>
					))}
				</div>
				{opened.size > 0 && (
					<button type="button" className="changes-collapse" onClick={() => setOpened(new Set())}>
						Collapse all
					</button>
				)}
				<p className="changes-where" title={where}>
					{where}
				</p>
			</div>
			<div className="changes-scroll">
				{isPending ? (
					<p className="changes-note">Reading the changes…</p>
				) : error ? (
					<p className="changes-note">{error.message}</p>
				) : files.length === 0 ? (
					<p className="changes-note">{scope === "branch" ? `No changes against ${baseName(data.base)} yet.` : "Nothing uncommitted."}</p>
				) : (
					<ul className="changes-list" aria-label="Changed files">
						{files.map((file) => (
							<FileRow key={file.path} session={session} scope={scope} file={file} open={opened.has(file.path)} onToggle={() => toggle(file.path)} />
						))}
					</ul>
				)}
				{data?.more && <p className="changes-note">More files changed than are listed.</p>}
			</div>
		</>
	);
}

/** A file's status as its badge: modified, added (untracked too), deleted, renamed… */
function badge(code: string): { letter: string; kind: string; title: string } {
	if (code === "?" || code === "A") return { letter: "A", kind: "added", title: code === "?" ? "New, not committed" : "Added" };
	if (code === "D") return { letter: "D", kind: "removed", title: "Deleted" };
	if (code === "R" || code === "C") return { letter: code, kind: "moved", title: code === "R" ? "Renamed" : "Copied" };
	return { letter: "M", kind: "modified", title: "Modified" };
}

function FileRow({ session, scope, file, open, onToggle }: { session: number; scope: ChangeScope; file: ChangedFile; open: boolean; onToggle: () => void }) {
	const slash = file.path.lastIndexOf("/");
	const name = file.path.slice(slash + 1);
	const folder = slash > 0 ? file.path.slice(0, slash) : "";
	const status = badge(file.code);
	return (
		<li className="changes-file">
			<button type="button" className="changes-row" aria-expanded={open} title={file.path} onClick={onToggle}>
				<svg className="icon changes-chevron" viewBox="0 0 20 20" width="14" height="14" aria-hidden="true"><path d="M8 5.5l4.5 4.5L8 14.5" /></svg>
				<span className="changes-name">
					<b>{name}</b>
					{folder && <span className="changes-folder">{folder}</span>}
				</span>
				<span className="changes-counts">
					{file.added ? <span className="changes-added">+{file.added}</span> : null}
					{file.removed ? <span className="changes-removed">−{file.removed}</span> : null}
				</span>
				<span className={`changes-badge changes-${status.kind}`} title={status.title}>
					{status.letter}
				</span>
			</button>
			{open && <FileDiff session={session} scope={scope} file={file} />}
		</li>
	);
}

/** A file's diff, asked for when its row opens and drawn below it (the renderer's own elements, so not React's). */
function FileDiff({ session, scope, file }: { session: number; scope: ChangeScope; file: ChangedFile }) {
	const { data, error, isPending } = useQuery(patchQuery(session, scope, file));
	const body = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const el = body.current;
		if (!el || !data?.diff) return;
		let gone = false;
		let clear = () => {};
		void drawPatch(el, data.diff, false, () => gone).then((drawn) => {
			if (gone) return drawn();
			clear = drawn;
			if (data.cut) el.append(diffNote("The diff is longer; this is its start."));
		});
		return () => {
			gone = true;
			clear();
			el.replaceChildren();
		};
	}, [data]);
	return (
		<div className="changes-patch">
			{isPending ? <p className="changes-note">Loading…</p> : error ? <p className="changes-note">Can't show this diff: {error.message}</p> : !data.diff ? <p className="changes-note">No text diff to show (a binary or very large file).</p> : null}
			<div ref={body}></div>
		</div>
	);
}
