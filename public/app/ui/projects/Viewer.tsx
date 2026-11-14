/*
 * #viewer: a shared file, shown over whatever was showing (viewing.ts opens it). It comes in with the other project
 * pages' chunk (App.tsx later).
 */
import { useEffect, useState } from "react";
import { authHeaders } from "../../store/queries.ts";
import { Dialog } from "../common/Dialog.tsx";
import { local, useLocal } from "./data.ts";
import { FileText } from "./FileText.tsx";
import { type Kind, viewerKind } from "./viewing.ts";

/** Closed, it lets go of the file, so a video stops playing. */
function closeViewer(): void {
	const was = local.getState().viewer;
	if (!was) return;
	if (was.revoke) URL.revokeObjectURL(was.url);
	local.setState({ viewer: undefined });
}

/** #viewer: a project file or an artifact, viewed. */
export function Viewer() {
	const shown = useLocal((s) => s.viewer);
	const kind = shown ? viewerKind(shown.type) : undefined;
	return (
		<Dialog open={shown !== undefined} onClose={closeViewer} id="viewer" className="sheet page viewer" aria-labelledby="viewer-title">
			<header className="panel-head">
				<h2 id="viewer-title">{shown?.name}</h2>
				<span className="viewer-actions">
					<a id="viewer-download" className="icon-button" href={shown?.url} download={shown?.name ?? true} aria-label="Download" title="Download">
						<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M10 3.5v9M6 8.5l4 4 4-4M4 16h12" /></svg>
					</a>
					<button type="button" id="viewer-close" className="icon-button" aria-label="Close" title="Close" onClick={closeViewer}>
						<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" /></svg>
					</button>
				</span>
			</header>
			<div id="viewer-body" className="viewer-body" data-kind={kind}>
				{shown && <Media key={shown.seq} url={shown.url} name={shown.name} kind={kind} />}
			</div>
		</Dialog>
	);
}

function Media({ url, name, kind }: { url: string; name: string; kind: Kind | undefined }) {
	if (kind === "image") return <img src={url} alt={name} />;
	if (kind === "video") return <video src={url} controls playsInline />;
	if (kind === "audio") return <audio src={url} controls />;
	if (kind === "text") return <TextFile url={url} name={name} />;
	return <iframe src={url} title={name} />;
}

/**
 * Text is read here and shown in the app's own type, whatever the browser would do with the file: Markdown drawn, CSV
 * as a table, the rest as written (FileText).
 */
function TextFile({ url, name }: { url: string; name: string }) {
	const [text, setText] = useState<{ read: string } | { note: string }>({ note: "Loading…" });
	useEffect(() => {
		let gone = false;
		fetch(url, { headers: authHeaders() })
			.then((response) => (response.ok ? response.text() : Promise.reject(new Error(`HTTP ${response.status}`))))
			.then(
				(read) => !gone && setText({ read }),
				(error: unknown) => !gone && setText({ note: `Could not load ${name} (${error instanceof Error ? error.message : String(error)}).` }),
			);
		return () => {
			gone = true;
		};
	}, [url, name]);
	// The file on a sheet of its own (on a wide screen), its left edge under the title's.
	return (
		<div className="viewer-text">
			<div className="viewer-doc">{"read" in text ? <FileText name={name} text={text.read} /> : <p className="file-note">{text.note}</p>}</div>
		</div>
	);
}
