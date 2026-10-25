/* A folder's files: uploaded one at a time from the picker, into the folder's top level under each file's own name. */
import { sizeLabel } from "../../state.js";
import { authHeaders, queryClient } from "../../store/queries.ts";
import { failed, filesQuery, listedProjects, local, projectFileUrl, refreshGit, withKey } from "./data.ts";

/** A file the server would take as an attachment, when /projects names no limit of its own. */
const MAX_ATTACHMENT_BYTES = 95 * 1024 * 1024;

let input: HTMLInputElement | null = null;

/** Upload, for project `id`: the picker opens. */
export function pickProjectFiles(id: string): void {
	if (!input) return;
	input.dataset.project = id;
	input.click();
}

function setUpload(id: string, text: string | undefined): void {
	local.setState((s) => ({ uploads: withKey(s.uploads, id, text) }));
}

async function upload(picked: HTMLInputElement): Promise<void> {
	const files = [...(picked.files ?? [])];
	picked.value = "";
	const id = picked.dataset.project;
	if (!id || !files.length) return;
	const limit = listedProjects()?.limits.fileBytes ?? MAX_ATTACHMENT_BYTES;
	for (const [i, file] of files.entries()) {
		// On its page, in the line under its name.
		setUpload(id, `Uploading ${i + 1} of ${files.length}…`);
		try {
			if (file.size > limit) throw new Error(`${file.name} is over ${sizeLabel(limit)}`);
			const response = await fetch(projectFileUrl(id, file.name), { method: "PUT", headers: authHeaders({ "content-type": "application/octet-stream" }), body: file });
			const result = (await response.json().catch(() => ({}))) as { error?: string };
			if (!response.ok) throw new Error(result.error ?? `${file.name}: upload failed (${response.status})`);
		} catch (error) {
			failed(error);
		}
	}
	setUpload(id, undefined);
	await queryClient.fetchQuery({ ...filesQuery(id), staleTime: 0 });
	await refreshGit();
}

/** #project-files-input: a folder project's Upload, inside the composer's form (not an attach-input). */
export function ProjectFilesInput() {
	return (
		<input
			type="file"
			id="project-files-input"
			multiple
			hidden
			ref={(el) => {
				input = el;
			}}
			onChange={(event) => void upload(event.currentTarget)}
		/>
	);
}
