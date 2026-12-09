/*
 * Inline file viewer & editor inside a folder project's Files card: clicking a file opens it right in place
 * (Markdown in MarkdownEditor, code/config/CSV/text in CodeEditor with Save, media/PDF inline, binary fallback with
 * Download), with an optional button to pop out to the full-screen #viewer dialog.
 */
import { type KeyboardEvent, useEffect, useState } from "react";
import { markdown } from "../../lib/markdown.ts";
import { sizeLabel } from "../../state.js";
import { CodeEditor } from "../common/CodeEditor.tsx";
import { Icon } from "../common/Icon.tsx";
import { CLOSE_ICON, DOWNLOAD_ICON, EXTERNAL_ICON, FILE_ICON } from "../common/icons.ts";
import { MarkdownEditor } from "../common/MarkdownEditor.tsx";
import { downloadProjectFile, failed, projectFileBlob, saveProjectFile } from "./data.ts";
import { isBinaryBytes, projectFileType, textMode, viewerKind } from "./viewing.ts";

/** Maximum text file size opened inline in the editor (larger files stay downloadable without freezing the tab). */
const MAX_INLINE_TEXT_BYTES = 2 * 1024 * 1024;

type Loaded =
	| { status: "loading" }
	| { status: "error"; message: string }
	| { status: "binary"; size: number; reason: "binary" | "large" }
	| { status: "text"; saved: string; draft: string; saving: boolean; saveError?: string }
	| { status: "media"; url: string };

export function InlineFileViewer({
	projectId,
	path,
	onClose,
	onExpand,
	onDirtyChange,
}: {
	projectId: string;
	path: string;
	onClose: () => void;
	onExpand: () => void;
	onDirtyChange?: (dirty: boolean) => void;
}) {
	const name = path.split("/").at(-1) ?? path;
	const type = projectFileType(path) ?? "";
	const kind = viewerKind(type);
	const isMarkdown = kind === "text" && textMode(name) === "markdown";
	const [state, setState] = useState<Loaded>({ status: "loading" });

	useEffect(() => {
		let gone = false;
		let objectUrl: string | undefined;
		setState({ status: "loading" });
		void projectFileBlob(projectId, path)
			.then(async (blob) => {
				if (gone) return;
				if (kind === "text") {
					if (blob.size > MAX_INLINE_TEXT_BYTES) {
						setState({ status: "binary", size: blob.size, reason: "large" });
						return;
					}
					const sample = new Uint8Array(await blob.slice(0, 8192).arrayBuffer());
					if (gone) return;
					if (isBinaryBytes(sample)) {
						setState({ status: "binary", size: blob.size, reason: "binary" });
						return;
					}
					const text = await blob.text();
					if (!gone) setState({ status: "text", saved: text, draft: text, saving: false });
					return;
				}
				objectUrl = URL.createObjectURL(blob.slice(0, blob.size, type));
				setState({ status: "media", url: objectUrl });
			})
			.catch((error: unknown) => {
				if (!gone) setState({ status: "error", message: `Could not load ${name} (${error instanceof Error ? error.message : String(error)}).` });
			});
		return () => {
			gone = true;
			if (objectUrl) URL.revokeObjectURL(objectUrl);
		};
	}, [projectId, path, kind, name, type]);

	const editable = state.status === "text";
	const dirty = Boolean(state.status === "text" && state.draft !== state.saved);
	const saving = Boolean(state.status === "text" && state.saving);

	useEffect(() => {
		onDirtyChange?.(dirty);
		return () => onDirtyChange?.(false);
	}, [dirty, onDirtyChange]);

	const save = async () => {
		if (state.status !== "text" || state.saving || state.draft === state.saved) return;
		const content = state.draft;
		setState((prev) => (prev.status === "text" ? { ...prev, saving: true, saveError: undefined } : prev));
		try {
			await saveProjectFile(projectId, path, content);
			setState((prev) => (prev.status === "text" ? { ...prev, saved: content, saving: false, saveError: undefined } : prev));
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : String(error);
			setState((prev) => (prev.status === "text" ? { ...prev, saving: false, saveError: message } : prev));
		}
	};

	const guardDiscard = () => !saving && (!dirty || window.confirm("Discard unsaved changes?"));

	const handleClose = () => {
		if (guardDiscard()) onClose();
	};

	const handleExpand = () => {
		if (guardDiscard()) onExpand();
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (editable && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
			event.preventDefault();
			void save();
		}
	};

	return (
		<div className="project-file-inline" aria-label={`Viewing ${path}`} onKeyDown={onKeyDown}>
			<div className="project-file-inline-head">
				<span className="project-file-inline-title" title={path}>
					<Icon path={FILE_ICON} size={16} />
					<span className="project-file-inline-name">{path}</span>
				</span>
				<span className="project-file-inline-actions">
					{editable && (dirty || saving) && (
						<>
							{!saving && <span className="viewer-dirty">Unsaved</span>}
							<button type="button" className="primary viewer-save" disabled={saving} onClick={() => void save()}>
								{saving ? "Saving…" : "Save"}
							</button>
						</>
					)}
					{state.status !== "binary" && (
						<button type="button" className="icon-button" aria-label="Open full screen" title="Open full screen" onClick={handleExpand}>
							<Icon path={EXTERNAL_ICON} size={16} />
						</button>
					)}
					<button
						type="button"
						className="icon-button"
						aria-label={`Download ${name}`}
						title="Download"
						onClick={() => void downloadProjectFile(projectId, path).catch(failed)}
					>
						<Icon path={DOWNLOAD_ICON} size={16} />
					</button>
					<button type="button" className="icon-button" aria-label={`Close ${name}`} title="Close" onClick={handleClose}>
						<Icon path={CLOSE_ICON} size={16} />
					</button>
				</span>
			</div>
			<div className="project-file-inline-body" data-kind={kind}>
				{state.status === "loading" ? (
					<p className="file-note project-file-inline-note">Loading…</p>
				) : state.status === "error" ? (
					<p className="file-note project-file-inline-note">{state.message}</p>
				) : state.status === "binary" ? (
					<div className="project-file-inline-binary">
						<p className="file-note">
							{state.reason === "large" ? `Too large to edit inline (${sizeLabel(state.size)}).` : `Binary file (${sizeLabel(state.size)}).`}
						</p>
						<button type="button" className="action-pill" onClick={() => void downloadProjectFile(projectId, path).catch(failed)}>
							<Icon path={DOWNLOAD_ICON} size={16} />
							Download
						</button>
					</div>
				) : state.status === "text" ? (
					<>
						{state.saveError && (
							<p className="viewer-save-error" role="alert">
								{state.saveError}
							</p>
						)}
						{isMarkdown ? (
							<MarkdownEditor
								key={`${projectId}:${path}`}
								initialMode="write"
								render={markdown}
								value={state.draft}
								disabled={state.saving}
								aria-label={name}
								placeholder="Write Markdown…"
								emptyPreview="This file is empty."
								onChange={(event) => {
									const next = event.currentTarget.value;
									setState((prev) => (prev.status === "text" ? { ...prev, draft: next, saveError: undefined } : prev));
								}}
							/>
						) : (
							<CodeEditor
								key={`${projectId}:${path}`}
								name={name}
								initialMode="write"
								value={state.draft}
								disabled={state.saving}
								aria-label={name}
								onChange={(next) => {
									setState((prev) => (prev.status === "text" ? { ...prev, draft: next, saveError: undefined } : prev));
								}}
							/>
						)}
					</>
				) : (
					<div className="project-file-inline-media">
						{kind === "image" && <img src={state.url} alt={name} />}
						{kind === "video" && <video src={state.url} controls playsInline />}
						{kind === "audio" && <audio src={state.url} controls />}
						{kind === "frame" && <iframe src={state.url} title={name} />}
					</div>
				)}
			</div>
		</div>
	);
}
