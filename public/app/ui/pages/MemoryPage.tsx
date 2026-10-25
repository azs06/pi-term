import { useTab } from "../../store/hooks.ts";

/** #memory: what the agent remembers, with correct and forget. Stub: the region's static markup from index.html until it is ported. */
export function MemoryPage() {
	const tab = useTab();
	return (
		<section id="memory" className="page-view" aria-label="Memory" hidden={tab !== "memory"}>
			<div className="memory-head">
				<p id="memory-stats" className="sheet-note"></p>
				<button type="button" id="memory-compact" className="ghost" title="Fold what the agent remembers into fewer, shorter lines now, instead of waiting until it grows past its budget: every message after sends less">Compact now</button>
			</div>
			<label className="visually-hidden" htmlFor="memory-filter">Filter memory</label>
			<input id="memory-filter" className="sheet-filter" type="search" placeholder="Filter what the agent remembers" />
			<ol id="memory-lines" className="settings-card page-list memory-lines"></ol>
		</section>
	);
}
