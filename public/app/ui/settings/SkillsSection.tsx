import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useRef, useState } from "react";
import { toast } from "../../lib/toast.ts";
import { api, type ApiError, authHeaders, qk, queryClient } from "../../store/queries.ts";
import { askToConfirm } from "../common/confirm.ts";
import { Icon } from "../common/Icon.tsx";
import { PENCIL_ICON, PLUS_ICON, SKILLS_ICON, TRASH_ICON } from "../common/icons.ts";
import { MarkdownEditor } from "../common/MarkdownEditor.tsx";
import { PageSkeleton } from "../pages/PageSkeleton.tsx";
import {
	type SkillDetailItem,
	type SkillFilePayloadItem,
	type SkillImportPreviewAnswer,
	type SkillSummaryItem,
	skillsQuery,
} from "./types.ts";
import { RowTile } from "./RowTile.tsx";

const reloadSkills = () =>
	Promise.all([
		queryClient.invalidateQueries({ queryKey: qk.skills }),
		queryClient.invalidateQueries({ queryKey: qk.agents }),
	]);

function slugify(input: string): string {
	return input
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/^[^a-z0-9]+|[-._]+$/g, "")
		.slice(0, 64);
}

const SOURCE_LABEL: Record<SkillSummaryItem["source"], string> = {
	app: "PiTerm",
	workspace: "Workspace",
	github: "GitHub",
	zip: "ZIP",
	agent: "Agent",
};

/** Where a skill came from, who has it and its files, in one quiet line. */
function skillFacts(skill: SkillSummaryItem): string {
	const agents = skill.assignedAgents?.map((agent) => agent.name) ?? [];
	const who = skill.shared ? "Shared" : agents.length > 0 ? "" : "Selected agents";
	const files = skill.files.length;
	return [SOURCE_LABEL[skill.source], who, agents.length > 0 ? `Assigned to ${agents.join(", ")}` : "", files > 0 ? `${files} ${files === 1 ? "file" : "files"}` : ""].filter(Boolean).join(" · ");
}

type EditorState =
	| { mode: "closed" }
	| { mode: "new" }
	| { mode: "edit-loading"; slug: string }
	| { mode: "edit"; detail: SkillDetailItem }
	| { mode: "import" };

export function SkillsSection({ open }: { open: boolean }) {
	const { data, error, isFetching } = useQuery(skillsQuery(open));
	const [panel, setPanel] = useState<EditorState>({ mode: "closed" });
	const [note, setNote] = useState<{ text: string; ok?: boolean }>();
	// Monotonic request counter so stale async `openEdit` responses never overwrite a newer selection or closed panel.
	const editReqRef = useRef(0);

	const closePanel = () => {
		editReqRef.current++;
		setPanel({ mode: "closed" });
	};

	const openEdit = async (slug: string) => {
		const seq = ++editReqRef.current;
		setNote(undefined);
		setPanel({ mode: "edit-loading", slug });
		try {
			const res = await api<{ skill: SkillDetailItem }>(`/skills/${encodeURIComponent(slug)}`);
			if (editReqRef.current !== seq) return;
			setPanel({ mode: "edit", detail: res.skill });
		} catch (err) {
			if (editReqRef.current !== seq) return;
			setPanel({ mode: "closed" });
			setNote({ text: `Could not open skill: ${(err as Error).message}` });
		}
	};

	const deleteSkill = (skill: SkillSummaryItem) => {
		askToConfirm({
			title: `Delete skill "${skill.name}"?`,
			body: `Removes ${skill.slug} from PiTerm and synced workspaces. Agents referencing it will no longer see it.`,
			action: "Delete",
			run: async () => {
				try {
					await api(`/skills/${encodeURIComponent(skill.slug)}`, { method: "DELETE" });
					if (
						(panel.mode === "edit" && panel.detail.slug === skill.slug) ||
						(panel.mode === "edit-loading" && panel.slug === skill.slug)
					) {
						closePanel();
					}
					await reloadSkills();
					toast("info", `Deleted skill ${skill.name}.`);
				} catch (err) {
					toast("error", `Could not delete skill: ${(err as Error).message}`);
				}
			},
		});
	};

	const skills = data?.skills;
	const syncLine = data
		? `Synced with ${data.workspace}/pi-term/skills (${data.connectedRunners === 0 ? "stored in PiTerm; syncs when a machine connects" : `${data.connectedRunners} ${data.connectedRunners === 1 ? "machine" : "machines"} connected`}).`
		: "Reusable procedures and reference bundles for Main and your dedicated agents.";

	return (
		<section className="skills-settings" data-page="skills" aria-labelledby="skills-title">
			<div className="settings-sec-head skills-head-row">
				<div>
					<h2 id="skills-title" className="settings-head">
						Skills
					</h2>
					<p className="sheet-note">{syncLine}</p>
				</div>
				<div className="skills-head-actions">
					<button
						type="button"
						className="ghost"
						onClick={() => {
							editReqRef.current++;
							setNote(undefined);
							setPanel((p) => (p.mode === "import" ? { mode: "closed" } : { mode: "import" }));
						}}
					>
						Import
					</button>
					<button
						type="button"
						className="primary"
						onClick={() => {
							editReqRef.current++;
							setNote(undefined);
							setPanel((p) => (p.mode === "new" ? { mode: "closed" } : { mode: "new" }));
						}}
					>
						<Icon path={PLUS_ICON} size={15} />
						<span>New skill</span>
					</button>
				</div>
			</div>

			{error && <p className="sheet-note connectors-warn">{`Could not load skills: ${error.message}`}</p>}
			{note && <p className={`sheet-note connectors-warn${note.ok ? " connectors-ok" : ""}`}>{note.text}</p>}

			{panel.mode === "new" && (
				<SkillEditor
					key="new"
					onClose={closePanel}
					onSaved={async (saved) => {
						await reloadSkills();
						closePanel();
						setNote({ text: `Saved skill "${saved.name}".`, ok: true });
					}}
				/>
			)}

			{panel.mode === "edit-loading" && (
				<div className="settings-card skill-editor-card">
					<div className="skill-editor-head">
						<h3>{`Loading skill: ${panel.slug}`}</h3>
						<button type="button" className="ghost" onClick={closePanel}>
							Cancel
						</button>
					</div>
					<PageSkeleton layout="list" label="Loading skill" />
				</div>
			)}

			{panel.mode === "edit" && (
				<SkillEditor
					key={`${panel.detail.slug}:${panel.detail.contentHash}`}
					initial={panel.detail}
					onClose={closePanel}
					onReload={() => void openEdit(panel.detail.slug)}
					onSaved={async (saved) => {
						await reloadSkills();
						closePanel();
						setNote({ text: `Updated skill "${saved.name}".`, ok: true });
					}}
				/>
			)}

			{panel.mode === "import" && (
				<SkillImporter
					onClose={closePanel}
					onImported={async (count) => {
						await reloadSkills();
						closePanel();
						setNote({ text: `Imported ${count} ${count === 1 ? "skill" : "skills"}.`, ok: true });
					}}
				/>
			)}

			{!data && isFetching && <PageSkeleton layout="list" label="Loading skills" />}

			{skills && (
				<ul className="skills-list settings-card">
					{skills.length === 0 ? (
						<li className="connector-empty">
							No skills yet. Create one here, import a GitHub or .zip Agent Skill, or drop a folder in{" "}
							<code>{`${data?.workspace ?? "~/workspace"}/pi-term/skills/<name>/SKILL.md`}</code>.
						</li>
					) : (
						skills.map((skill) => (
							<li key={skill.slug} className="skill-row">
								<div className="setting">
									<RowTile icon={SKILLS_ICON} />
									<div className="setting-text">
										<div className="skill-row-title">
											<span>{skill.name}</span>
											{/* The slug only where the name doesn't already say it. */}
											{skill.slug !== skill.name && <code className="skill-slug">{skill.slug}</code>}
											<small>{skillFacts(skill)}</small>
										</div>
										<small className="skill-about" title={skill.description || undefined}>
											{skill.description || "No description"}
										</small>
									</div>
									<div className="skill-row-actions">
										<button type="button" className="icon-button" aria-label={`Edit ${skill.name}`} title="Edit" onClick={() => void openEdit(skill.slug)}>
											<Icon path={PENCIL_ICON} size={18} />
										</button>
										<button type="button" className="icon-button skill-delete" aria-label={`Delete ${skill.name}`} title="Delete" onClick={() => deleteSkill(skill)}>
											<Icon path={TRASH_ICON} size={18} />
										</button>
									</div>
								</div>
							</li>
						))
					)}
				</ul>
			)}
		</section>
	);
}

type EditableFile = {
	path: string;
	content: string;
	encoding: "utf8" | "base64";
	binary: boolean;
	size: number;
};

const NEW_SKILL_TEMPLATE = "---\nname: \ndescription: \n---\n\n# Steps\n\n1. ";

export function SkillEditor({
	initial,
	onClose,
	onReload,
	onSaved,
}: {
	initial?: SkillDetailItem;
	onClose: () => void;
	onReload?: () => void;
	onSaved: (skill: SkillDetailItem) => Promise<void>;
}) {
	const isEdit = initial !== undefined;
	const [name, setName] = useState(initial?.name ?? "");
	const [slug, setSlug] = useState(initial?.slug ?? "");
	const [slugTouched, setSlugTouched] = useState(false);
	const [description, setDescription] = useState(initial?.description ?? "");
	const [shared, setShared] = useState(initial?.shared ?? true);
	const [body, setBody] = useState(initial?.body ?? NEW_SKILL_TEMPLATE);
	const [files, setFiles] = useState<EditableFile[]>(
		() =>
			initial?.files.map((f: SkillFilePayloadItem) => ({
				path: f.path,
				content: f.content,
				encoding: f.encoding,
				binary: f.binary,
				size: f.size,
			})) ?? [],
	);
	const [editingFilePath, setEditingFilePath] = useState<string | null>(null);
	const [newFilePath, setNewFilePath] = useState("");
	const [newFileContent, setNewFileContent] = useState("");
	const [addingFile, setAddingFile] = useState(false);
	const [saving, setSaving] = useState(false);
	const [conflict, setConflict] = useState(false);
	const [err, setErr] = useState<string>();

	const isDirty = isEdit
		? name !== initial.name ||
			description !== initial.description ||
			shared !== initial.shared ||
			body !== initial.body ||
			files.length !== initial.files.length ||
			files.some((f, i) => f.path !== initial.files[i]?.path || f.content !== initial.files[i]?.content)
		: name.trim() !== "" || description.trim() !== "" || body !== NEW_SKILL_TEMPLATE || files.length > 0;

	const requestClose = () => {
		if (!isDirty) return onClose();
		askToConfirm({
			title: "Discard unsaved skill changes?",
			body: "Your edits to this skill haven't been saved yet.",
			action: "Discard",
			run: onClose,
		});
	};

	const onSubmit = async (event: FormEvent) => {
		event.preventDefault();
		setErr(undefined);
		setConflict(false);
		const targetSlug = (isEdit ? initial.slug : slug.trim() || slugify(name)).trim();
		if (!targetSlug) {
			setErr("Give the skill a slug or name.");
			return;
		}
		if (!body.trim()) {
			setErr("SKILL.md content cannot be empty.");
			return;
		}
		setSaving(true);
		try {
			const payloadFiles = files.map((f) => ({ path: f.path, content: f.content, encoding: f.encoding }));
			const res = isEdit
				? await api<{ skill: SkillDetailItem }>(`/skills/${encodeURIComponent(initial.slug)}`, {
						method: "PATCH",
						body: JSON.stringify({
							name: name.trim() || targetSlug,
							description: description.trim(),
							body,
							shared,
							files: payloadFiles,
							expectedHash: initial.contentHash,
						}),
					})
				: await api<{ skill: SkillDetailItem }>("/skills", {
						method: "POST",
						body: JSON.stringify({
							slug: targetSlug,
							name: name.trim() || targetSlug,
							description: description.trim(),
							body,
							shared,
							files: payloadFiles,
						}),
					});
			await onSaved(res.skill);
		} catch (error) {
			const apiErr = error as ApiError;
			if (isEdit && apiErr.status === 409) setConflict(true);
			setErr(apiErr.message);
		} finally {
			setSaving(false);
		}
	};

	const addSupportingFile = () => {
		const cleaned = newFilePath.trim().replace(/^\/+/, "");
		if (!cleaned) {
			setErr("Enter a relative path like references/guide.md.");
			return;
		}
		if (cleaned.toLowerCase() === "skill.md") {
			setErr("Edit SKILL.md in the main editor above.");
			return;
		}
		setErr(undefined);
		const size = new TextEncoder().encode(newFileContent).byteLength;
		setFiles((prev) => [
			...prev.filter((f) => f.path !== cleaned),
			{ path: cleaned, content: newFileContent, encoding: "utf8", binary: false, size },
		]);
		setNewFilePath("");
		setNewFileContent("");
		setAddingFile(false);
	};

	return (
		<form className="settings-card skill-editor-card" onSubmit={(e) => void onSubmit(e)}>
			<div className="skill-editor-head">
				<h3>{isEdit ? `Edit skill: ${initial.slug}` : "New skill"}</h3>
				<button type="button" className="ghost" onClick={requestClose}>
					Cancel
				</button>
			</div>

			<div className="skill-editor-grid">
				<label className="skill-field">
					<span>Name</span>
					<input
						type="text"
						maxLength={64}
						placeholder="Weekly review"
						value={name}
						onChange={(e) => {
							const v = e.target.value;
							setName(v);
							if (!isEdit && !slugTouched) setSlug(slugify(v));
						}}
					/>
				</label>
				<label className="skill-field">
					<span>Slug (folder name)</span>
					<input
						type="text"
						maxLength={64}
						placeholder="weekly-review"
						value={slug}
						disabled={isEdit}
						onChange={(e) => {
							setSlugTouched(true);
							setSlug(e.target.value);
						}}
					/>
				</label>
			</div>

			<label className="skill-field">
				<span>Description (when agents should use it)</span>
				<input
					type="text"
					maxLength={300}
					placeholder="Use on Fridays to compile progress, open PRs, and next week's priorities."
					value={description}
					onChange={(e) => setDescription(e.target.value)}
				/>
			</label>

			<label className="setting skill-shared-toggle">
				<span className="setting-text">
					<span>Shared with Main &amp; agents</span>
					<small>Included automatically for Main, threads, and agents in Shared mode. Scouts only see skills explicitly selected for them.</small>
				</span>
				<input
					type="checkbox"
					className="switch"
					role="switch"
					checked={shared}
					onChange={(e) => setShared(e.target.checked)}
				/>
			</label>

			<div className="skill-field">
				<span>SKILL.md</span>
				<MarkdownEditor
					id="skill-body-editor"
					className="agent-long"
					rows={10}
					value={body}
					onChange={(event) => setBody(event.target.value)}
					placeholder="Write step-by-step instructions for agents..."
				/>
			</div>

			<div className="skill-files-box">
				<div className="skill-files-head">
					<span>Supporting files (references/, scripts/, assets/)</span>
					<button type="button" className="ghost" onClick={() => setAddingFile((v) => !v)}>
						{addingFile ? "Close" : "+ Add file"}
					</button>
				</div>

				{addingFile && (
					<div className="skill-file-add">
						<input
							type="text"
							placeholder="references/api.md"
							value={newFilePath}
							onChange={(e) => setNewFilePath(e.target.value)}
						/>
						<textarea
							rows={4}
							placeholder="File content (UTF-8 text)..."
							value={newFileContent}
							onChange={(e) => setNewFileContent(e.target.value)}
						/>
						<div className="skill-file-add-actions">
							<button type="button" className="primary" onClick={addSupportingFile}>
								Add file
							</button>
						</div>
					</div>
				)}

				{files.length === 0 ? (
					<small className="skill-files-empty">No supporting files attached.</small>
				) : (
					<ul className="skill-files-list">
						{files.map((file) => (
							<li key={file.path} className="skill-file-item">
								<div className="skill-file-row">
									<code>{file.path}</code>
									<small>{`${file.size} B${file.binary ? " · binary" : ""}`}</small>
									<div className="skill-file-actions">
										{!file.binary && (
											<button
												type="button"
												className="ghost"
												onClick={() => setEditingFilePath((cur) => (cur === file.path ? null : file.path))}
											>
												{editingFilePath === file.path ? "Done" : "Edit"}
											</button>
										)}
										<button
											type="button"
											className="ghost danger"
											onClick={() => {
												setFiles((prev) => prev.filter((f) => f.path !== file.path));
												if (editingFilePath === file.path) setEditingFilePath(null);
											}}
										>
											Remove
										</button>
									</div>
								</div>
								{editingFilePath === file.path && !file.binary && (
									<textarea
										className="skill-file-textarea"
										rows={6}
										value={file.content}
										onChange={(e) => {
											const text = e.target.value;
											const size = new TextEncoder().encode(text).byteLength;
											setFiles((prev) => prev.map((f) => (f.path === file.path ? { ...f, content: text, size } : f)));
										}}
									/>
								)}
							</li>
						))}
					</ul>
				)}
			</div>

			{err && (
				<div className="skill-editor-conflict">
					<p className="agent-error" role="alert">
						{err}
					</p>
					{conflict && onReload && (
						<button type="button" className="ghost" onClick={onReload}>
							Reload latest version
						</button>
					)}
				</div>
			)}

			<div className="skill-editor-foot">
				<button type="button" className="ghost" onClick={requestClose}>
					Cancel
				</button>
				<button type="submit" className="primary" disabled={saving}>
					{saving ? "Saving…" : isEdit ? "Save changes" : "Create skill"}
				</button>
			</div>
		</form>
	);
}

type ImportPick = {
	selected: boolean;
	slug: string;
	shared: boolean;
	overwrite: boolean;
};

function SkillImporter({
	onClose,
	onImported,
}: {
	onClose: () => void;
	onImported: (count: number) => Promise<void>;
}) {
	const [tab, setTab] = useState<"github" | "zip">("github");
	const [url, setUrl] = useState("");
	const [zipFile, setZipFile] = useState<File | null>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const [preview, setPreview] = useState<SkillImportPreviewAnswer>();
	const [picks, setPicks] = useState<Record<string, ImportPick>>({});
	const [expandedKey, setExpandedKey] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [err, setErr] = useState<string>();

	const runPreview = async () => {
		setErr(undefined);
		setPreview(undefined);
		setExpandedKey(null);
		setBusy(true);
		try {
			let data: SkillImportPreviewAnswer;
			if (tab === "github") {
				if (!url.trim()) throw new Error("Paste a GitHub URL first.");
				data = await api<SkillImportPreviewAnswer>("/skills/import/preview", {
					method: "POST",
					body: JSON.stringify({ url: url.trim() }),
				});
			} else {
				if (!zipFile) throw new Error("Choose a .zip file first.");
				const form = new FormData();
				form.append("file", zipFile);
				const res = await fetch("/skills/import/preview", {
					method: "POST",
					headers: authHeaders(),
					body: form,
				});
				const body = (await res.json().catch(() => ({}))) as Partial<SkillImportPreviewAnswer> & { error?: string };
				if (!res.ok) throw new Error(body.error ?? `Preview failed (${res.status})`);
				data = body as SkillImportPreviewAnswer;
			}
			const nextPicks: Record<string, ImportPick> = {};
			for (const item of data.skills) {
				nextPicks[item.rootPath] = {
					selected: true,
					slug: item.slug,
					shared: true,
					// Never pre-tick overwrite: require explicit user opt-in before replacing an existing skill.
					overwrite: false,
				};
			}
			setPicks(nextPicks);
			setPreview(data);
			if (data.skills.length === 1) setExpandedKey(`${data.skills[0]!.rootPath}::SKILL.md`);
		} catch (error) {
			setErr((error as Error).message);
		} finally {
			setBusy(false);
		}
	};

	const commitImport = async () => {
		if (!preview) return;
		const chosen = preview.skills
			.filter((s) => picks[s.rootPath]?.selected)
			.map((s) => ({
				rootPath: s.rootPath,
				slug: picks[s.rootPath]!.slug.trim() || s.slug,
				shared: picks[s.rootPath]!.shared,
				overwrite: picks[s.rootPath]!.overwrite,
				expectedHash: s.contentHash,
			}));
		if (chosen.length === 0) {
			setErr("Select at least one skill to import.");
			return;
		}
		setErr(undefined);
		setBusy(true);
		try {
			let resData: { imported?: unknown[] };
			if (preview.source === "github") {
				resData = await api<{ imported?: unknown[] }>("/skills/import", {
					method: "POST",
					body: JSON.stringify({
						url: url.trim(),
						...(preview.commitSha ? { commitSha: preview.commitSha } : {}),
						skills: chosen,
					}),
				});
			} else {
				if (!zipFile) throw new Error("Select the .zip file again.");
				const form = new FormData();
				form.append("file", zipFile);
				form.append("meta", JSON.stringify({ skills: chosen }));
				const res = await fetch("/skills/import", {
					method: "POST",
					headers: authHeaders(),
					body: form,
				});
				const body = (await res.json().catch(() => ({}))) as { imported?: unknown[]; error?: string };
				if (!res.ok) throw new Error(body.error ?? `Import failed (${res.status})`);
				resData = body;
			}
			await onImported(resData.imported?.length ?? chosen.length);
		} catch (error) {
			setErr((error as Error).message);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="settings-card skill-editor-card">
			<div className="skill-editor-head">
				<h3>Import Agent Skill</h3>
				<button type="button" className="ghost" onClick={onClose}>
					Cancel
				</button>
			</div>

			<div className="segmented skill-import-tabs" role="tablist" aria-label="Import source">
				<button
					type="button"
					role="tab"
					aria-selected={tab === "github"}
					aria-pressed={tab === "github"}
					onClick={() => {
						setTab("github");
						setPreview(undefined);
						setErr(undefined);
					}}
				>
					GitHub URL
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={tab === "zip"}
					aria-pressed={tab === "zip"}
					onClick={() => {
						setTab("zip");
						setPreview(undefined);
						setErr(undefined);
					}}
				>
					Upload .zip
				</button>
			</div>

			{tab === "github" ? (
				<div className="skill-import-input-row">
					<input
						type="url"
						placeholder="https://github.com/owner/repo/tree/main/skills/my-skill"
						value={url}
						onChange={(e) => setUrl(e.target.value)}
					/>
					<button type="button" className="primary" disabled={busy} onClick={() => void runPreview()}>
						{busy && !preview ? "Fetching…" : "Inspect"}
					</button>
				</div>
			) : (
				<div className="skill-import-input-row">
					<input
						ref={fileInputRef}
						type="file"
						accept=".zip,application/zip"
						onChange={(e) => {
							setZipFile(e.target.files?.[0] ?? null);
							setPreview(undefined);
						}}
					/>
					<button type="button" className="primary" disabled={busy || !zipFile} onClick={() => void runPreview()}>
						{busy && !preview ? "Reading…" : "Inspect"}
					</button>
				</div>
			)}

			{err && (
				<p className="agent-error" role="alert">
					{err}
				</p>
			)}

			{preview && (
				<div className="skill-import-preview">
					<p className="sheet-note">
						{`Found ${preview.skills.length} ${preview.skills.length === 1 ? "skill" : "skills"}${preview.commitSha ? ` at commit ${preview.commitSha.slice(0, 7)}` : ""}. Review SKILL.md and any scripts before importing.`}
					</p>
					{preview.skills.map((item) => {
						const pick = picks[item.rootPath]!;
						const updatePick = (patch: Partial<ImportPick>) =>
							setPicks((prev) => ({ ...prev, [item.rootPath]: { ...prev[item.rootPath]!, ...patch } }));
						const skillKey = `${item.rootPath}::SKILL.md`;
						return (
							<div key={item.rootPath || item.slug} className="skill-import-item">
								<div className="skill-import-item-head">
									<label className="agent-check">
										<input
											type="checkbox"
											checked={pick.selected}
											onChange={(e) => updatePick({ selected: e.target.checked })}
										/>
										<strong>{item.name}</strong>
									</label>
									{item.exists && <span className="tag tag-wide tag-quiet">Exists</span>}
									{item.hasScripts && <span className="tag tag-wide agent-warning">Includes scripts</span>}
									<button
										type="button"
										className="ghost"
										onClick={() => setExpandedKey((cur) => (cur === skillKey ? null : skillKey))}
									>
										{expandedKey === skillKey ? "Hide SKILL.md" : "Inspect SKILL.md"}
									</button>
								</div>
								<small>{item.description || "No description"}</small>
								{item.hasScripts && (
									<small className="agent-warning">
										Contains executable scripts. Inspect every script below before importing.
									</small>
								)}
								<div className="skill-import-item-opts">
									<label className="skill-inline-field">
										<span>Slug</span>
										<input
											type="text"
											value={pick.slug}
											onChange={(e) => updatePick({ slug: e.target.value })}
										/>
									</label>
									<label className="agent-check">
										<input
											type="checkbox"
											checked={pick.shared}
											onChange={(e) => updatePick({ shared: e.target.checked })}
										/>
										<span>Shared</span>
									</label>
									{item.exists && (
										<label className="agent-check">
											<input
												type="checkbox"
												checked={pick.overwrite}
												onChange={(e) => updatePick({ overwrite: e.target.checked })}
											/>
											<span>Overwrite existing</span>
										</label>
									)}
								</div>
								{expandedKey === skillKey && <pre className="skill-preview-code">{item.body}</pre>}
								{item.fileSummaries.length > 0 && (
									<ul className="skill-files-list">
										{item.fileSummaries.map((f) => {
											const fKey = `${item.rootPath}::${f.path}`;
											return (
												<li key={f.path} className="skill-file-item">
													<div className="skill-file-row">
														<code>{f.path}</code>
														<small>{`${f.size} B${f.isScript ? " · script" : ""}${f.binary ? " · binary" : ""}`}</small>
														{!f.binary && f.preview !== undefined && (
															<button
																type="button"
																className="ghost"
																onClick={() => setExpandedKey((cur) => (cur === fKey ? null : fKey))}
															>
																{expandedKey === fKey ? "Hide" : "Inspect"}
															</button>
														)}
													</div>
													{expandedKey === fKey && f.preview !== undefined && (
														<pre className="skill-preview-code">
															{f.preview + (f.truncated ? "\n[… truncated]" : "")}
														</pre>
													)}
												</li>
											);
										})}
									</ul>
								)}
							</div>
						);
					})}

					<div className="skill-editor-foot">
						<button type="button" className="ghost" onClick={onClose}>
							Cancel
						</button>
						<button type="button" className="primary" disabled={busy} onClick={() => void commitImport()}>
							{busy ? "Importing…" : "Import selected"}
						</button>
					</div>
				</div>
			)}
		</div>
	);
}
