import { useTab } from "../../store/hooks.ts";

/** #usage: what the models cost (usage.js draws it). Stub: the region's static markup from index.html until it is ported. */
export function UsagePage() {
	const tab = useTab();
	return (
		<section id="usage" className="page-view" aria-label="Usage" hidden={tab !== "usage"}>
			<p id="usage-status" className="sheet-note"></p>
			<div id="usage-body"></div>
		</section>
	);
}
