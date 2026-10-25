/** #diff: a changed file's diff, a page in the URL (#diff?repo=…&path=…). Stub: the region's static markup from index.html until it is ported. */
export function DiffDialog() {
	return (
		<dialog id="diff" className="diff" aria-labelledby="diff-title" data-view="diff">
			<header className="diff-head">
				<button type="button" className="ghost files-back diff-back">Files</button>
				<h2 id="diff-title" className="diff-title"></h2>
				<button type="button" className="icon-button diff-close" aria-label="Close" title="Close">
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" /></svg>
				</button>
			</header>
			<div className="diff-panes">
				<nav className="diff-files" aria-label="Changed files"><p className="diff-repo"></p><p className="diff-more" hidden>… more not shown</p></nav>
				<div className="diff-body"></div>
			</div>
		</dialog>
	);
}
