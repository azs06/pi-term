/** #project-sheet: Add project, from GitHub or a new folder. Stub: the region's static markup from index.html until it is ported. */
export function ProjectSheet() {
	return (
		<dialog id="project-sheet" className="sheet modal project-sheet" aria-labelledby="project-sheet-title">
			<header className="panel-head">
				<button type="button" id="project-sheet-back" className="icon-button" aria-label="Back" title="Back" hidden>
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M12.5 4.5L7 10l5.5 5.5" /></svg>
				</button>
				<h2 id="project-sheet-title">New project</h2>
				<button type="button" id="project-sheet-close" className="icon-button" aria-label="Close" title="Close">
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15" /></svg>
				</button>
			</header>
			<div id="project-sheet-pick" className="settings-card">
				<button type="button" id="project-pick-github" className="setting setting-link">
					<span className="setting-text"><span>From GitHub</span><small>A repo the pi-term App can reach</small></span>
					<svg className="icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M8 5l5 5-5 5" /></svg>
				</button>
				<button type="button" id="project-pick-folder" className="setting setting-link">
					<span className="setting-text"><span>New folder</span><small>Documents, PDFs, images: kept in your storage</small></span>
					<svg className="icon" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M8 5l5 5-5 5" /></svg>
				</button>
			</div>
			<div id="project-sheet-github" className="project-sheet-github" hidden>
				<div className="repo-search">
					<svg className="icon" viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M9 15a6 6 0 1 0 0-12 6 6 0 0 0 0 12ZM17 17l-3.8-3.8" /></svg>
					<label className="visually-hidden" htmlFor="project-repo-filter">Search repos</label>
					<input id="project-repo-filter" className="sheet-filter" type="search" placeholder="Search your repos" autoComplete="off" />
				</div>
				<p id="project-repo-note" className="sheet-note"></p>
				<ul id="project-repo-list" className="settings-card page-list project-repos"></ul>
			</div>
			<form id="project-folder-form" className="connector-form settings-card" noValidate hidden>
				<label>Name<input name="name" required maxLength={60} placeholder="Taxes 2026" autoComplete="off" /></label>
				<p id="project-folder-error" className="connector-error" role="alert" hidden></p>
				<button type="submit" className="primary">Create and open</button>
			</form>
		</dialog>
	);
}
