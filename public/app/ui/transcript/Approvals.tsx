import { useState } from "react";
import { approvalView, cloudWakeView } from "../../state.js";
import { useConv } from "../../store/hooks.ts";
import type { Approval } from "../../store/types.ts";
import { Icon } from "../common/Icon.tsx";
import { AgentProposalCard, ApprovalCard, CloudWakeCard } from "./ApprovalCards.tsx";
import { openCard } from "./live.ts";
import { CHEVRON_DOWN } from "./text.ts";

/**
 * #approvals: outward actions the agent wants to take, waiting for the user's OK (src/approvals/), in view on every
 * view: they have deadlines. Each card keeps its element while it waits, so one someone is reading keeps its open
 * details and its deadline when another arrives; one that parks (the agent stopped waiting) is drawn afresh with its
 * note, and a cloud wake's when the Mac comes or goes (its line says where tools run).
 *
 * Several at once: one is open, the first unless the user opened another, and the rest wait under it as one line each
 * ("Next:" and its question, its place among them, and a chevron to open it), so every card's buttons stay in reach above the composer. A folded card is
 * only hidden, never unmounted: its deadline and anything opened in it are kept.
 */
export function Approvals() {
	const approvals = useConv((c) => c.approvals);
	const summaries = useConv((c) => c.summaries);
	// state.js macRunner: the Mac is listed only while it is connected.
	const macOnline = useConv((c) => c.runners.some((runner) => runner.runnerId === "mac"));
	/** Cards answered elsewhere or past their deadline that the user dismissed. */
	const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
	/** The card the user opened in a stack. */
	const [picked, setPicked] = useState<string | undefined>(undefined);
	const pending = approvals.filter((a) => !dismissed.has(a.id));
	const dismiss = (id: string) => setDismissed((set) => new Set(set).add(id));
	const open = openCard(
		pending.map((a) => a.id),
		picked,
	);
	return (
		<section id="approvals" className="approvals" aria-label="Waiting for your approval" hidden={pending.length === 0}>
			{pending.map((approval, i) => {
				const folded = approval.id !== open;
				// Where it stands among the cards waiting ("2 of 3"), said only while there are several.
				const place = pending.length > 1 ? `${i + 1} of ${pending.length}` : undefined;
				const after = i > pending.findIndex((each) => each.id === open);
				return (
					<div key={cardKey(approval, macOnline)} className="approval-slot">
						{folded && (
							<button type="button" className="approval-folded" aria-expanded="false" onClick={() => setPicked(approval.id)}>
								<span className="approval-folded-what">{`${after ? "Next" : "Also waiting"}: ${foldedLine(approval, summaries, macOnline)}`}</span>
								<span className="approval-folded-place">{place}</span>
								<Icon path={CHEVRON_DOWN} size={18} />
							</button>
						)}
						<div hidden={folded}>
							<Card approval={approval} macOnline={macOnline} place={place} onDismiss={() => dismiss(approval.id)} />
						</div>
					</div>
				);
			})}
		</section>
	);
}

/** A folded card's one line: its question as the card says it. */
function foldedLine(approval: Approval, summaries: Parameters<typeof approvalView>[1], macOnline: boolean): string {
	const a = approval as Approval & { what?: string; ci?: { repo: string }; conversationTitle?: string };
	if (approval.kind === "cloud-wake") return cloudWakeView(approval as Approval & { wake?: { at?: number; reason?: string } }, macOnline).title;
	const view = approvalView(approval, summaries);
	const what = view ? `${view.agent.name} wants to ${view.wants}` : a.ci ? `Allow pushes to ${a.ci.repo}?` : String(a.what ?? "Needs your approval");
	return a.conversationTitle && !view ? `${a.conversationTitle} · ${what}` : what;
}

/** A card is drawn afresh when it parks, and a cloud wake's when the Mac comes or goes. */
function cardKey(approval: Approval, macOnline: boolean): string {
	return `${approval.id}:${Boolean(approval.parkedAt)}${approval.kind === "cloud-wake" ? `:${macOnline}` : ""}`;
}

function Card({ approval, macOnline, place, onDismiss }: { approval: Approval; macOnline: boolean; place?: string; onDismiss: () => void }) {
	if (approval.kind === "agent") return <AgentProposalCard approval={approval} place={place} onDismiss={onDismiss} />;
	if (approval.kind === "cloud-wake") return <CloudWakeCard approval={approval} macOnline={macOnline} place={place} onDismiss={onDismiss} />;
	return <ApprovalCard approval={approval} place={place} onDismiss={onDismiss} />;
}
