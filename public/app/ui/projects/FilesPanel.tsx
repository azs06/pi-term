import { useEffect, useRef } from "react";
import { useStore } from "zustand";
import { MEDIA, useMediaQuery } from "../../lib/media.ts";
import { useApp, useShownAgain, useTab } from "../../store/hooks.ts";
import { PageHead } from "../pages/PageHead.tsx";
import { FileText } from "./FileText.tsx";
import { backToFolders, type FileBody, type FileFacts, files, filesPath, loadTree, treeList } from "./folders.ts";
import { fileFacts } from "./viewing.ts";

/** #files: the agent's folders and a file. */
export function FilesPanel() {
	const tab = useTab();
	const { machine, view, path, facts, body, listed } = useStore(files);
	// Which machine serves the folders: the Mac's state, as body[data-mac] has it.
	const mac = useApp((s) => (!s.session.connected ? "unknown" : s.conv.runners.find((runner) => runner.runnerId === "mac")?.online ? "online" : "offline"));
	const shown = tab === "files";
	// On a computer the bar's summary carries the whole path, and the file's own name heads it here.
	const wide = useMediaQuery(MEDIA.wide);
	// Listed afresh each time Files opens: the agent may have written files since, and the open folders reopen as they were.
	useEffect(() => {
		if (shown) void loadTree();
	}, [shown]);
	useShownAgain("files", () => void loadTree());
	// Another machine (or none) serves the folders now: the listed tree is stale, so list it again when it is in view.
	const macWas = useRef(mac);
	useEffect(() => {
		if (mac === macWas.current) return;
		macWas.current = mac;
		if (shown) void loadTree();
	}, [mac]);
	return (
		// Nothing listed (listing, no machine, no folders) and no file open: the tree's state alone, never a prompt to pick a file.
		<section id="files" className="files-panel" aria-label="Files" data-view={view} data-alone={!listed && body.kind === "pick" ? "" : undefined} hidden={!shown}>
			<PageHead shown={shown} summary={path} mono inline={false} />
			<div className="files-panes">
				<div className="files-tree">
					<p id="tree-machine" className="files-machine" hidden={!machine}>
						{machine ? `On ${machine}` : ""}
					</p>
					{/* The tree's own (folders.ts): React never draws in it. */}
					<div
						id="tree"
						className="tree"
						role="region"
						aria-label="Folders"
						ref={(el) => {
							treeList.current = el;
						}}
					></div>
				</div>
				<section className="files-view" aria-label="File">
					<div className="files-view-head">
						<button type="button" id="files-back" className="ghost files-back" onClick={backToFolders}>
							Folders
						</button>
						<p
							id="files-path"
							className="files-path"
							tabIndex={-1}
							ref={(el) => {
								filesPath.current = el;
							}}
						>
							{path ? path.slice(path.lastIndexOf("/") + 1) : path}
						</p>
						{/* The file's name is its title at every width; narrower, where the bar has no room for its path, the
						    path follows it here (a computer's bar shows it after the page's name). */}
						{!wide && path && <p className="files-where">{path}</p>}
						<Facts facts={facts} />
					</div>
					<div id="files-body" className="files-body">
						{/* Keyed by the file: another file opens in its own first view (Rendered, not the last one's Source). */}
						<Body key={path} body={body} path={path} />
					</div>
				</section>
			</div>
		</section>
	);
}

/**
 * When the open file last changed and how big it is, as its folder's listing said: words with values in them, so one
 * face for the line (the page's, its digits even-width), never switching to the mono word by word.
 */
function Facts({ facts }: { facts: FileFacts | undefined }) {
	const { modified, size } = fileFacts(facts);
	if (!modified && !size) return null;
	return (
		<p className="files-facts">
			{modified && `Changed ${modified}`}
			{modified && size && <span className="files-facts-sep"> · </span>}
			{size}
		</p>
	);
}

function Body({ body, path }: { body: FileBody; path: string | undefined }) {
	switch (body.kind) {
		case "pick":
			return (
				<div className="files-pick">
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5.5 3h6l3.5 3.5v9a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15.5v-11A1.5 1.5 0 0 1 5.5 3ZM11 3v4h4M7 10.5h6M7 13h4" /></svg>
					<p>Pick a file to read it here.</p>
				</div>
			);
		case "note":
			return <p className="files-note">{body.text}</p>;
		case "media":
			return (
				<a href={`/file?path=${encodeURIComponent(body.path)}`} target="_blank" rel="noopener">
					Open this file
				</a>
			);
		case "text":
			return <FileText name={path ?? ""} text={body.text} />;
	}
}
