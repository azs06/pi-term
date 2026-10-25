import { useTab } from "../../store/hooks.ts";

/** #artifacts: the apps the agent built and the files it shared. Stub: the region's static markup from index.html until it is ported. */
export function ArtifactsPage() {
	const tab = useTab();
	return (
		<section id="artifacts" className="page-view" aria-label="Artifacts" hidden={tab !== "artifacts"}>
			<div id="artifacts-filter" className="artifact-filter" role="group" aria-label="Show"></div>
			<p id="artifacts-empty" className="sheet-note" hidden>Apps the agent builds and files it shares show up here.</p>
			<ul id="artifacts-grid" className="artifact-grid"></ul>
		</section>
	);
}

/** #artifacts-count: how many, after Artifacts in the sidebar's views. Stub: the region's static markup from index.html until it is ported. */
export function ArtifactsCount() {
	return <span id="artifacts-count" className="nav-hint"></span>;
}
