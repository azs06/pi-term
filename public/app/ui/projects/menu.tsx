/* A project's ⋯ menu, from its page's head and, on a phone, the bar: Upload (a folder's), Remove. */
import { app } from "../../store/app.ts";
import { api } from "../../store/queries.ts";
import { leaveProject } from "../../store/route.ts";
import { ArmedMenuRow, closeMenu, MenuRow, openMenu } from "../common/Menu.tsx";
import { endEdit, failed, refreshGit, shownProject } from "./data.ts";
import { TRASH_ICON, UPLOAD_ICON } from "./parts.tsx";
import { pickProjectFiles } from "./ProjectFilesInput.tsx";

/** `run`, then the bar listed afresh; a failure becomes a notice (an armed row's, as app.js armedMenuRow did). */
export function armedRun(run: () => Promise<unknown>): () => void {
	return () =>
		void (async () => {
			try {
				await run();
			} catch (error) {
				failed(error);
			}
			await refreshGit();
		})();
}

export function openProjectMenu(at: HTMLElement): void {
	const project = shownProject();
	if (!project) return;
	const { id } = project;
	openMenu(
		<>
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
			<ArmedMenuRow
				icon={TRASH_ICON}
				label="Remove project"
				armedLabel="Tap again to remove"
				onConfirm={armedRun(async () => {
					await api(`/projects/${id}`, { method: "DELETE" });
					endEdit(id);
					if (app.getState().ui.projectShown === id) leaveProject();
				})}
			/>
		</>,
		at.getBoundingClientRect(),
	);
}
