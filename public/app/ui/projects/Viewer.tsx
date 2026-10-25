/** #viewer: a project file or an artifact, viewed. Stub: the region's static markup from index.html until it is ported. */
export function Viewer() {
	return (
		<dialog id="viewer" className="sheet page viewer" aria-labelledby="viewer-title">
			<header className="panel-head">
				<h2 id="viewer-title"></h2>
				<span className="viewer-actions">
					<a id="viewer-download" className="icon-button" download aria-label="Download" title="Download">
						<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M10 3.5v9M6 8.5l4 4 4-4M4 16h12" /></svg>
					</a>
					<button type="button" id="viewer-close" className="icon-button" aria-label="Close" title="Close">
						<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" /></svg>
					</button>
				</span>
			</header>
			<div id="viewer-body" className="viewer-body"></div>
		</dialog>
	);
}
