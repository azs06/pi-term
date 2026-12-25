import { app } from "../../store/app.ts";
import { api } from "../../store/queries.ts";
import { leaveProject } from "../../store/route.ts";
import { askToConfirm } from "../common/confirm.ts";
import { BRANCH_ICON } from "../common/icons.ts";
import { closeMenu, MenuRow, openMenu } from "../common/Menu.tsx";
import { endEdit, local, projectFileUrl, refreshGit, setProjectIconPicker, shownProject, startSession } from "./data.ts";
import { projectIcon, TRASH_ICON, UPLOAD_ICON } from "./parts.tsx";
import { pickProjectFiles } from "./ProjectFilesInput.tsx";
import type { Project } from "../../store/projects.ts";

/** Remove a project, once confirmed: its records go now, a folder's files after 30 days (src/projects/projects.ts remove). */
export function askRemoveProject(project: Project): void {
	const { id } = project;
	askToConfirm({
		title: `Remove ${project.name}?`,
		body:
			project.kind === "folder"
				? `Its instructions and the agent's notes are deleted now, and its files after 30 days.${project.open ? " The chat stops working in it." : ""}`
				: `Its instructions and the agent's notes are deleted. ${project.repo ?? "The repo"} on GitHub stays as it is.`,
		action: "Remove",
		run: async () => {
			await api(`/projects/${id}`, { method: "DELETE" });
			endEdit(id);
			if (app.getState().ui.projectShown === id) leaveProject();
			await refreshGit();
		},
	});
}

/** Delete one of a folder's files, once confirmed: it waits in Recently deleted for 30 days (src/projects/files.ts). */
export function askDeleteFile(project: Project, path: string): void {
	askToConfirm({
		title: `Delete ${path.split("/").at(-1) ?? path}?`,
		body: `It moves to Recently deleted in ${project.name}, where you can restore it for 30 days.`,
		action: "Delete",
		run: async () => {
			await api(projectFileUrl(project.id, path), { method: "DELETE" });
			await refreshGit();
		},
	});
}

export function openProjectMenu(at: HTMLElement): void {
	const project = shownProject();
	if (!project) return;
	const { id } = project;
	openMenu(
		<>
			{project.kind === "github" && (
				<MenuRow
					icon={BRANCH_ICON}
					label="Start coding session"
					onClick={() => {
						closeMenu();
						// With what the box holds, or none: straight to a session, with no chat reading it first.
						void startSession(project, local.getState().sessionDrafts[id] ?? "");
					}}
				/>
			)}
			<MenuRow
				icon={projectIcon(project)}
				label="Change icon…"
				onClick={() => {
					closeMenu();
					setProjectIconPicker(id);
				}}
			/>
			{project.kind === "folder" && (
				<MenuRow
					icon={UPLOAD_ICON}
					label="Upload files"
					onClick={() => {
						closeMenu();
						pickProjectFiles(id);
					}}
				/>
			)}
			<MenuRow
				icon={TRASH_ICON}
				label="Remove project…"
				className="danger"
				onClick={() => {
					closeMenu();
					askRemoveProject(project);
				}}
			/>
		</>,
		at.getBoundingClientRect(),
	);
}
