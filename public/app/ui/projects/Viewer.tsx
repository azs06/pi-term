/*
 * #viewer: a shared file, shown over whatever was showing (viewing.ts opens it). Markdown files open in MarkdownEditor
 * and code/text/CSV files open in CodeEditor (read-only for immutable shared links; editable with Save for project folder
 * files). It comes in with the other project pages' chunk (App.tsx later).
 */
import { type KeyboardEvent, useEffect, useState } from "react";
import { markdown } from "../../lib/markdown.ts";
import { authHeaders } from "../../store/queries.ts";
import { CodeEditor } from "../common/CodeEditor.tsx";
import { Dialog } from "../common/Dialog.tsx";
import { Icon } from "../common/Icon.tsx";
import { CLOSE_ICON, DOWNLOAD_ICON } from "../common/icons.ts";
import { MarkdownEditor } from "../common/MarkdownEditor.tsx";
import { local, type Shown, useLocal } from "./data.ts";
import { type Kind, textMode, viewerKind } from "./viewing.ts";

/** Closed, it lets go of the file, so a video stops playing. */
function closeViewer(): void {
	const was = local.getState().viewer;
	if (!was) return;
	if (was.revoke) URL.revokeObjectURL(was.url);
	local.setState({ viewer: undefined });
}

type TextState =
	| { status: "loading"; note: string }
	| { status: "error"; note: string }
	| { status: "ready"; saved: string; draft: string; saving: boolean; saveError?: string };

/** #viewer: a project file or an artifact, viewed (and edited in MarkdownEditor / CodeEditor when `onSave` is present). */
export function Viewer() {
	const shown = useLocal((s) => s.viewer);
	const kind = shown ? viewerKind(shown.type) : undefined;
	const isMarkdown = kind === "text" && shown !== undefined && textMode(shown.name) === "markdown";
	const [textState, setTextState] = useState<TextState>({ status: "loading", note: "Loading…" });

	useEffect(() => {
		if (!shown || kind !== "text") return;
		let gone = false;
		setTextState({ status: "loading", note: "Loading…" });
		fetch(shown.url, { headers: authHeaders() })
			.then((response) => (response.ok ? response.text() : Promise.reject(new Error(`HTTP ${response.status}`))))
			.then(
				(read) => !gone && setTextState({ status: "ready", saved: read, draft: read, saving: false }),
				(error: unknown) => !gone && setTextState({ status: "error", note: `Could not load ${shown.name} (${error instanceof Error ? error.message : String(error)}).` }),
			);
		return () => {
			gone = true;
		};
		// Keyed by shown.seq so replacing the blob URL after Save does not re-fetch or remount the editor.
	}, [shown?.seq, kind]);

	const editable = Boolean(kind === "text" && shown?.onSave);
	const ready = textState.status === "ready";
	const dirty = Boolean(editable && ready && textState.draft !== textState.saved);
	const saving = Boolean(ready && textState.saving);

	const save = async () => {
		if (!shown?.onSave || textState.status !== "ready" || textState.saving || textState.draft === textState.saved) return;
		const content = textState.draft;
		setTextState((prev) => (prev.status === "ready" ? { ...prev, saving: true, saveError: undefined } : prev));
		try {
			await shown.onSave(content);
			// Refresh the blob URL so Download fetches the newly saved version without remounting the editor.
			const current = local.getState().viewer;
			if (current && current.seq === shown.seq && current.revoke) {
				const nextUrl = URL.createObjectURL(new Blob([content], { type: current.type }));
				URL.revokeObjectURL(current.url);
				local.setState({ viewer: { ...current, url: nextUrl } });
			}
			setTextState((prev) => (prev.status === "ready" ? { ...prev, saved: content, saving: false, saveError: undefined } : prev));
		} catch (error: unknown) {
			const message = error instanceof Error ? error.message : String(error);
			setTextState((prev) => (prev.status === "ready" ? { ...prev, saving: false, saveError: message } : prev));
		}
	};

	const requestClose = () => {
		if (saving) return;
		if (dirty && !window.confirm("Discard unsaved changes?")) return;
		closeViewer();
	};

	const onDialogKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
		if (editable && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "s") {
			event.preventDefault();
			void save();
		}
	};

	return (
		<Dialog
			surface="page"
			open={shown !== undefined}
			onClose={closeViewer}
			onCancel={(event) => {
				if (saving || (dirty && !window.confirm("Discard unsaved changes?"))) event.preventDefault();
			}}
			onKeyDown={onDialogKeyDown}
			id="viewer"
			className="sheet page viewer"
			aria-labelledby="viewer-title"
		>
			<header className="panel-head">
				<h2 id="viewer-title">{shown?.name}</h2>
				<span className="viewer-actions">
					{editable && ready && (dirty || saving) && (
						<>
							{!saving && <span className="viewer-dirty">Unsaved</span>}
							<button type="button" id="viewer-save" className="primary viewer-save" disabled={saving} onClick={() => void save()}>
								{saving ? "Saving…" : "Save"}
							</button>
						</>
					)}
					<a id="viewer-download" className="icon-button" href={shown?.url} download={shown?.name ?? true} aria-label="Download" title="Download">
						<Icon path={DOWNLOAD_ICON} size={20} />
					</a>
					<button type="button" id="viewer-close" className="icon-button" aria-label="Close" title="Close" onClick={requestClose}>
						<Icon path={CLOSE_ICON} size={20} />
					</button>
				</span>
			</header>
			<div id="viewer-body" className="viewer-body" data-kind={kind}>
				{shown && (
					<Media
						key={shown.seq}
						shown={shown}
						kind={kind}
						isMarkdown={isMarkdown}
						textState={textState}
						onDraftChange={(next) => setTextState((prev) => (prev.status === "ready" ? { ...prev, draft: next, saveError: undefined } : prev))}
					/>
				)}
			</div>
		</Dialog>
	);
}

function Media({
	shown,
	kind,
	isMarkdown,
	textState,
	onDraftChange,
}: {
	shown: Shown;
	kind: Kind | undefined;
	isMarkdown: boolean;
	textState: TextState;
	onDraftChange: (next: string) => void;
}) {
	if (kind === "image") return <img src={shown.url} alt={shown.name} />;
	if (kind === "video") return <video src={shown.url} controls playsInline />;
	if (kind === "audio") return <audio src={shown.url} controls />;
	if (kind === "text") return <TextBody shown={shown} isMarkdown={isMarkdown} textState={textState} onDraftChange={onDraftChange} />;
	return <iframe src={shown.url} title={shown.name} />;
}

/**
 * Text is read here and shown in the app's own type: Markdown opens in MarkdownEditor and code/CSV/text opens in
 * CodeEditor (Preview by default, editable with Save when `onSave` is present).
 */
function TextBody({ shown, isMarkdown, textState, onDraftChange }: { shown: Shown; isMarkdown: boolean; textState: TextState; onDraftChange: (next: string) => void }) {
	return (
		<div className="viewer-text">
			<div className="viewer-doc">
				{textState.status !== "ready" ? (
					<p className="file-note">{textState.note}</p>
				) : (
					<>
						{textState.saveError && (
							<p className="viewer-save-error" role="alert">
								{textState.saveError}
							</p>
						)}
						{isMarkdown ? (
							<MarkdownEditor
								key={shown.seq}
								initialMode={shown.onSave ? "write" : "preview"}
								render={markdown}
								value={textState.draft}
								readOnly={!shown.onSave}
								disabled={textState.saving}
								aria-label={shown.name}
								placeholder="Write Markdown…"
								emptyPreview="This file is empty."
								onChange={(event) => onDraftChange(event.currentTarget.value)}
							/>
						) : (
							<CodeEditor
								key={shown.seq}
								name={shown.name}
								initialMode={shown.onSave ? "write" : "preview"}
								value={textState.draft}
								readOnly={!shown.onSave}
								disabled={textState.saving}
								aria-label={shown.name}
								onChange={onDraftChange}
							/>
						)}
					</>
				)}
			</div>
		</div>
	);
}
