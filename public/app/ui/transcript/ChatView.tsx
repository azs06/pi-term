import { useConv, useTab } from "../../store/hooks.ts";
import { AgentNext } from "../agents/AgentNext.tsx";

/**
 * #scroller: the chat's transcript (#log) and its empty state. Stub: the region's static markup from index.html until it is ported. Hidden off the chat; the empty
 * state follows the store (no rows and not busy).
 */
export function ChatView() {
	const tab = useTab();
	const hasItems = useConv((c) => c.hasItems);
	const busy = useConv((c) => c.busy);
	return (
		<div id="scroller" className="scroller" role="region" aria-label="Chat" hidden={tab !== "agent"}>
			<ol id="log" className="log" aria-live="polite" aria-relevant="additions"></ol>
			<section id="empty" className="empty" hidden={hasItems || busy}>
				<p id="empty-title" className="empty-title">Nothing here yet.</p>
				<p id="empty-text">Ask anything. Your agent keeps working after you close this tab, and its tools run on your Mac while it's awake.</p>
			</section>
			<AgentNext />
		</div>
	);
}
