/** #git and #git-empty: the sidebar's Projects. Stub: the region's static markup from index.html until it is ported. */
export function ProjectsSection() {
	return (
		<>
			<section id="git" className="sidebar-section git" aria-label="Projects" hidden></section>
			<p id="git-empty" className="sidebar-empty">Projects the agent works in show up here: their branch, changes, and the agent's pull requests.</p>
		</>
	);
}
