import { useTab } from "../../store/hooks.ts";

/** #project: an added project's page (#p/<id>). Stub: the region's static markup from index.html until it is ported. */
export function ProjectPage() {
	const tab = useTab();
	return (
		<section id="project" className="page-view project-page" aria-labelledby="project-name" hidden={tab !== "project"}>
			<header className="project-head">
				<span id="project-icon" className="project-icon" aria-hidden="true"></span>
				<div className="project-title">
					<h1 id="project-name"></h1>
					<p id="project-where" className="project-where-line"></p>
				</div>
				<button type="button" id="project-open" className="project-open-button"></button>
				<button type="button" id="project-more" className="icon-button project-head-more" aria-label="More for this project" aria-haspopup="menu" title="Upload, remove">
					<svg className="icon" viewBox="0 0 20 20" width="20" height="20" aria-hidden="true"><path d="M5 10h.01M10 10h.01M15 10h.01" /></svg>
				</button>
			</header>
			<p id="project-status" className="sheet-note" hidden></p>
			<div id="project-grid" className="project-grid">
				<div className="project-col">
					{/* A GitHub project's coding sessions and New session (docs/coding-sessions.md §6); hidden for a folder. */}
					<section id="project-sessions" className="project-card" aria-label="Coding sessions" hidden></section>
					<section id="project-instructions" className="project-card" aria-label="Instructions"></section>
					<section id="project-files" className="project-card project-fold" aria-label="Files"></section>
				</div>
				<section id="project-notes" className="project-card project-fold" aria-label="Agent's notes"></section>
				{/* A phone's row for the trash; a wide screen has the link at the Files card's foot. */}
				<button type="button" id="project-trash-row" className="project-fold-toggle project-trash-row"></button>
			</div>
		</section>
	);
}
