/* The bar's project pieces: the project chip, a project page's ⋯ on a phone, and Files' Reload. */

/** #project-chip: the project the chat works in. Stub: the region's static markup from index.html until it is ported. */
export function ProjectChip() {
	return (
		<button type="button" id="project-chip" className="chip project-chip" hidden aria-label="Open project" title="This chat works in a project">
			<svg className="icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M3 6a1.5 1.5 0 0 1 1.5-1.5h3.2l1.6 1.8h6.2A1.5 1.5 0 0 1 17 7.8v6.7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5Z" /></svg><span id="project-chip-name"></span>
		</button>
	);
}

/** #bar-project-more: on a project's page on a phone, its ⋯ menu in the bar. Stub: the region's static markup from index.html until it is ported. */
export function BarProjectMore() {
	return (
		<button type="button" id="bar-project-more" className="icon-button bar-project-more" aria-label="More for this project" aria-haspopup="menu" title="Upload, remove">
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 10h.01M10 10h.01M15 10h.01" /></svg>
		</button>
	);
}

/** #tree-refresh: Files' Reload the folders. Stub: the region's static markup from index.html until it is ported. */
export function TreeRefresh() {
	return (
		<button type="button" id="tree-refresh" className="icon-button tree-refresh" aria-label="Reload the folders" title="Reload the folders">
			<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M15.5 10a5.5 5.5 0 1 1-1.6-3.9M15.5 4v3h-3" /></svg>
		</button>
	);
}
