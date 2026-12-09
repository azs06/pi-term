/* Recently deleted: a folder's replaced and deleted files, kept 30 days, each to restore. */
import { useQuery } from "@tanstack/react-query";
import { ago, settleRestore, sizeLabel, trashSession } from "../../state.js";
import { app } from "../../store/app.ts";
import { useApp } from "../../store/hooks.ts";
import { api, queryClient } from "../../store/queries.ts";
import { Dialog } from "../common/Dialog.tsx";
import { Icon } from "../common/Icon.tsx";
import { CLOSE_ICON } from "../common/icons.ts";
import { closeTrash, local, shownProject, trashChanged, trashQuery, useLocal } from "./data.ts";
import { type Project, projectsQuery, type TrashedFile } from "../../store/projects.ts";
import { ProjectButton, TRASH_ICON } from "./parts.tsx";

/** Open Recently deleted for the project shown: a new opening, its list asked for afresh. */
export function openProjectTrash(): void {
	const project = shownProject();
	if (!project) return;
	local.setState({ trash: trashSession(project.id) });
	// Listed afresh on opening: the agent may have deleted something since the page was drawn.
	void queryClient.refetchQueries({ queryKey: trashQuery(project.id).queryKey, exact: true });
}

/** #project-trash: a folder project's recently deleted files. */
export function ProjectTrashDialog() {
	const opening = useLocal((s) => s.trash);
	useLocal((s) => s.trashSeq);
	const projectShown = useApp((s) => s.ui.projectShown);
	const { data: projects } = useQuery(projectsQuery);
	const project = projects?.list.find((p) => p.id === projectShown);
	const folder = project?.kind === "folder";
	const { data: deleted } = useQuery({ ...trashQuery(projectShown ?? ""), enabled: folder });
	return (
		<Dialog open={opening !== undefined} onClose={closeTrash} closeOnBackdrop id="project-trash" className="sheet page modal project-trash" aria-labelledby="project-trash-title">
			<header className="panel-head">
				<h2 id="project-trash-title">Recently deleted</h2>
				<button type="button" id="project-trash-close" className="icon-button" aria-label="Close" title="Close" onClick={closeTrash}>
					<Icon path={CLOSE_ICON} size={20} />
				</button>
			</header>
			<div className="modal-body">{project && <Trash project={project} deleted={deleted} />}</div>
		</Dialog>
	);
}

function Trash({ project, deleted }: { project: Project; deleted: TrashedFile[] | { error: string } | undefined }) {
	const { id } = project;
	const opening = local.getState().trash;
	const shown = opening?.id === id ? opening : undefined;
	const error = shown?.error ? (
		<span className="project-trash-error" role="alert">
			{shown.error}
		</span>
	) : null;
	const empty = Array.isArray(deleted) && !deleted.length;
	return (
		<>
			{/* The page's middle, not two grey lines at its top, when there is nothing: what would be here, and for how long. */}
			<p id="project-trash-note" className="sheet-note" hidden={empty && !shown?.error}>
				Files deleted or overwritten in {project.name}. Kept 30 days.{error}
			</p>
			<div id="project-trash-list">
				{!deleted ? (
					<p className="sheet-note">Loading…</p>
				) : !Array.isArray(deleted) ? (
					<p className="sheet-note">Could not list them: {deleted.error}</p>
				) : empty ? (
					<div className="empty-state modal-empty">
						<div className="empty-state-icon">
							<Icon path={TRASH_ICON} />
						</div>
						<h3 className="empty-state-title">Nothing deleted</h3>
						<p className="empty-state-body">Files deleted or replaced in {project.name} wait here for 30 days, each to restore.</p>
					</div>
				) : (
					// A card each, with room between them.
					<ul className="project-files trash-cards">
						{deleted.map((file) => (
							<TrashedRow key={file.key} id={id} file={file} restoring={shown?.restoring.has(file.key) ?? false} />
						))}
					</ul>
				)}
			</div>
		</>
	);
}

function TrashedRow({ id, file, restoring }: { id: string; file: TrashedFile; restoring: boolean }) {
	const what = file.reason === "replaced" ? `older version, replaced ${ago(file.deletedAt)}` : `deleted ${ago(file.deletedAt)}`;
	return (
		<li className="project-file">
			<span className="project-file-text">
				<span className="project-file-path">{file.path}</span>
				<small className="">
					{sizeLabel(file.size)} · {what}
				</small>
			</span>
			<ProjectButton
				aria-label={`Restore ${file.path}`}
				// Drawn again while it restores: still going.
				disabled={restoring}
				run={async () => {
					// This opening's: closed, or another opened since (this project's or another's), it no longer speaks there.
					const now = local.getState().trash;
					const from = now?.id === id ? now : trashSession(id);
					from.error = undefined;
					from.restoring.add(file.key);
					trashChanged();
					try {
						await api(`/projects/${id}/trash/restore`, { method: "POST", body: JSON.stringify({ key: file.key }) });
						settleRestore(local.getState().trash, from, file.key);
						trashChanged();
					} catch (error) {
						const message = `Could not restore ${file.path}: ${error instanceof Error ? error.message : String(error)}`;
						if (settleRestore(local.getState().trash, from, file.key, message)) trashChanged();
						throw error;
					}
				}}
			>
				Restore
			</ProjectButton>
		</li>
	);
}

// Off a project's page (or on another's), its trash goes with it.
app.subscribe(
	(s) => s.ui.projectShown,
	() => closeTrash(),
);
