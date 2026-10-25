/** #project-trash: a folder project's recently deleted files. Stub: the region's static markup from index.html until it is ported. */
export function ProjectTrashDialog() {
	return (
		<dialog id="project-trash" className="sheet page modal project-trash" aria-labelledby="project-trash-title">
			<header className="panel-head">
				<h2 id="project-trash-title">Recently deleted</h2>
				<button type="button" id="project-trash-close" className="icon-button" aria-label="Close" title="Close">
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" /></svg>
				</button>
			</header>
			<div className="modal-body">
				<p id="project-trash-note" className="sheet-note"></p>
				<div id="project-trash-list"></div>
			</div>
		</dialog>
	);
}
