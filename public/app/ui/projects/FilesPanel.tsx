import { useTab } from "../../store/hooks.ts";

/** #files: the agent's folders and a file. Stub: the region's static markup from index.html until it is ported. */
export function FilesPanel() {
	const tab = useTab();
	return (
		<section id="files" className="files-panel" aria-label="Files" data-view="tree" hidden={tab !== "files"}>
			<div className="files-panes">
				<div className="files-tree">
					<p id="tree-machine" className="files-machine" hidden></p>
					<div id="tree" className="tree" role="region" aria-label="Folders"></div>
				</div>
				<section className="files-view" aria-label="File">
					<div className="files-view-head">
						<button type="button" id="files-back" className="ghost files-back">Folders</button>
						<p id="files-path" className="files-path" tabIndex={-1}></p>
					</div>
					<div id="files-body" className="files-body">
						<div className="files-pick">
							<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5.5 3h6l3.5 3.5v9a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15.5v-11A1.5 1.5 0 0 1 5.5 3ZM11 3v4h4M7 10.5h6M7 13h4" /></svg>
							<p>Pick a file to read it here.</p>
						</div>
					</div>
				</section>
			</div>
		</section>
	);
}
