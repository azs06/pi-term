import { useState } from "react";
import { useConv } from "../../store/hooks.ts";
import type { Approval } from "../../store/types.ts";
import { AgentProposalCard, ApprovalCard, CloudWakeCard } from "./ApprovalCards.tsx";

/**
 * #approvals: outward actions the agent wants to take, waiting for the user's OK (src/approvals/), in view on every
 * view: they have deadlines. Each card keeps its element while it waits, so one someone is reading keeps its open
 * details and its deadline when another arrives; one that parks (the agent stopped waiting) is drawn afresh with its
 * note, and a cloud wake's when the Mac comes or goes (its line says where tools run).
 */
export function Approvals() {
	const approvals = useConv((c) => c.approvals);
	// state.js macRunner: the Mac is listed only while it is connected.
	const macOnline = useConv((c) => c.runners.some((runner) => runner.runnerId === "mac"));
	/** Cards answered elsewhere or past their deadline that the user dismissed. */
	const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
	const pending = approvals.filter((a) => !dismissed.has(a.id));
	const dismiss = (id: string) => setDismissed((set) => new Set(set).add(id));
	return (
		<section id="approvals" className="approvals" aria-label="Waiting for your approval" hidden={pending.length === 0}>
			{pending.map((approval) => (
				<Card key={cardKey(approval, macOnline)} approval={approval} macOnline={macOnline} onDismiss={() => dismiss(approval.id)} />
			))}
		</section>
	);
}

/** A card is drawn afresh when it parks, and a cloud wake's when the Mac comes or goes. */
function cardKey(approval: Approval, macOnline: boolean): string {
	return `${approval.id}:${Boolean(approval.parkedAt)}${approval.kind === "cloud-wake" ? `:${macOnline}` : ""}`;
}

function Card({ approval, macOnline, onDismiss }: { approval: Approval; macOnline: boolean; onDismiss: () => void }) {
	if (approval.kind === "agent") return <AgentProposalCard approval={approval} onDismiss={onDismiss} />;
	if (approval.kind === "cloud-wake") return <CloudWakeCard approval={approval} macOnline={macOnline} onDismiss={onDismiss} />;
	return <ApprovalCard approval={approval} onDismiss={onDismiss} />;
}
