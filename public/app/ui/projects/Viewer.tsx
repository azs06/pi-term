/*
 * A shared file opens in the app, over whatever was showing, with a close button: followed as a link, it would replace
 * the app (an app added to the Home Screen has no back button). Pictures, video, audio, PDFs and text show here; other
 * files download as before.
 */
import { useEffect, useState } from "react";
import { authHeaders } from "../../store/queries.ts";
import { Dialog } from "../common/Dialog.tsx";
import { local, useLocal } from "./data.ts";

export const FILE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", svg: "image/svg+xml", mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", pdf: "application/pdf", txt: "text/plain", md: "text/plain", csv: "text/plain", log: "text/plain" };

type Kind = "image" | "video" | "audio" | "frame" | "text";

/** How the viewer shows a type, or undefined for a file it leaves to the browser (a download). */
export function viewerKind(type: string): Kind | undefined {
	if (/^(image|video|audio)\//.test(type)) return type.split("/")[0] as Kind;
	if (type === "application/pdf") return "frame";
	if (type.startsWith("text/plain")) return "text";
	return undefined;
}

let seq = 0;

/** Show `url` in the viewer. `revoke`: a blob URL of this page's, let go of when the viewer closes. */
export function openViewer(url: string, name: string, type: string, { revoke = false } = {}): void {
	const was = local.getState().viewer;
	if (was?.revoke && was.url !== url) URL.revokeObjectURL(was.url);
	local.setState({ viewer: { url, name, type, seq: ++seq, revoke } });
}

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
	useEffect(() => installSharedLinks(), []);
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

/** Text is read here and shown as text, in the app's own type, whatever the browser would do with the file. */
function TextFile({ url, name }: { url: string; name: string }) {
	const [text, setText] = useState("Loading…");
	useEffect(() => {
		let gone = false;
		fetch(url, { headers: authHeaders() })
			.then((response) => (response.ok ? response.text() : Promise.reject(new Error(`HTTP ${response.status}`))))
			.then(
				(read) => !gone && setText(read),
				(error: unknown) => !gone && setText(`Could not load ${name} (${error instanceof Error ? error.message : String(error)}).`),
			);
		return () => {
			gone = true;
		};
	}, [url, name]);
	return <pre className="viewer-text">{text}</pre>;
}

/** Any link to a shared file, on the Artifacts page or in the chat (/files/<id>/<name>, or its public /s/ link). */
function installSharedLinks(): () => void {
	const click = (event: MouseEvent) => {
		const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
		if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || link.hasAttribute("download")) return;
		const url = new URL(link.href, location.href);
		const match = url.origin === location.origin && /^\/(?:files|s)\/[A-Za-z0-9_-]+\/([^/]+)$/.exec(url.pathname);
		if (!match) return;
		let name: string;
		try {
			name = decodeURIComponent(match[1] ?? "");
		} catch {
			return;
		}
		const type = link.dataset.type || FILE_TYPES[name.split(".").at(-1)?.toLowerCase() ?? ""] || "";
		if (!viewerKind(type)) return;
		event.preventDefault();
		openViewer(url.href, name, type);
	};
	document.addEventListener("click", click);
	return () => document.removeEventListener("click", click);
}
