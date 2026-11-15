/*
 * What each approval card offers, in the order it draws them: the way out first, the primary last, at the row's right
 * end (under the thumb on a phone). The cards (ApprovalCards.tsx) draw their buttons from these lists and act on each
 * by its `action`, so a card's choices and what they do are pinned here, one list per kind of card
 * (test/node/app-approval-actions.test.ts). The one look unified the cards' header and layout, never their choices:
 * "Allow once" and "Always allow" stay apart, and each keeps its own words.
 */
import { approvalLead, approvalView, cloudWakeView, MAIN_CONVERSATION } from "../../state.js";
import type { Approval, Summary } from "../../store/types.ts";

/**
 * A choice on a card. `action`: what it does. Main's and an agent's cards: "once" approves this one request, "always"
 * approves it and every like one from now on (a grant, revocable in Settings or the agent's settings), "change" denies it
 * and puts "Change …" in the asking chat's composer, "deny" denies it (a schedule's proposal is dropped). A cloud wake:
 * "once" wakes the machine, "deny" is Not now. Main's proposal: "approve" makes (or changes) the agent, "edit" opens the
 * form prefilled (its Create is the approval), "reject" drops it. `primary`: the card's one primary action (the amber
 * button); never "always", which goes further than the request asked.
 */
export type CardAction = { action: "once" | "always" | "change" | "deny" | "approve" | "edit" | "reject"; label: string; title?: string; primary: boolean };

type Card = Approval & { what?: string; ci?: { repo: string }; edit?: unknown; grant?: { label?: string } };

/** Main's card or a dedicated agent's (ApprovalCard): a plain request, a push, a repository's CI, a schedule, a post. */
export function approvalActions(approval: Approval, summaries: readonly Summary[]): CardAction[] {
	const a = approval as Card;
	const view = approvalView(a, summaries as Summary[]);
	const lead = approvalLead(a);
	const ci = a.ci !== undefined;
	// A plain push may be allowed for good: No, Allow (this once), Always (every plain push from now on, on any machine).
	const push = !view && !ci && a.kind === "push";
	const label = (action: string, fallback: string) => view?.buttons.find((button: { action: string }) => button.action === action)?.label ?? fallback;
	const titled = (action: string) => view?.buttons.find((button: { action: string; title?: string }) => button.action === action)?.title;
	const offered = view?.buttons.find((button: { action: string }) => button.action === "always");
	const actions: CardAction[] = [{ action: "deny", label: label("deny", push ? "No" : "Deny"), primary: false }];
	if (lead?.change) actions.push({ action: "change", label: label("change", "Change it"), title: titled("change") ?? "Deny this, and say what to change", primary: false });
	if (push || offered) actions.push({ action: "always", label: offered?.label ?? "Always", title: offered?.title ?? "Allow plain pushes from now on, without asking (revoke in Settings)", primary: false });
	actions.push({ action: "once", label: label("once", ci ? "Allow pushes" : push ? "Allow" : "Approve"), primary: true });
	return actions;
}

/** The cloud machine's wake (CloudWakeCard): Not now, then Wake it. */
export function cloudWakeActions(approval: Approval, macOnline: boolean): CardAction[] {
	const view = cloudWakeView(approval as Approval & { wake?: { at?: number; reason?: string } }, macOnline);
	const button = (action: "once" | "deny"): CardAction => ({ action, label: view.buttons.find((each: { action: string }) => each.action === action)?.label ?? "", primary: action === "once" });
	return [button("deny"), button("once")];
}

/** Main's proposed agent, or its proposed change to one (AgentProposalCard): Reject, Edit (a new agent only), Approve. */
export function proposalActions(approval: Approval): CardAction[] {
	const edit = (approval as Card).edit !== undefined;
	return [{ action: "reject", label: "Reject", primary: false }, ...(edit ? [] : [{ action: "edit" as const, label: "Edit", primary: false }]), { action: "approve", label: "Approve", primary: true }];
}

/**
 * Who asked for a card, by name, for its header when another chat is shown: the agent a helper works for, else the chat
 * it came from as the sidebar lists it (Main's chat is "Main", an agent's its name, a thread its title), else its title
 * as the card carries it, else "Another chat". "Main" only for Main's own chat.
 */
export function askerName(approval: Approval, summaries: readonly Summary[]): string {
	const a = approval as Card & { agent?: { name?: unknown }; conversationTitle?: string };
	// A proposed agent, or a proposed change to one, is always Main's ask; its card carries no chat id.
	if (a.kind === "agent") return "Main";
	if (typeof a.agent?.name === "string" && a.agent.name) return a.agent.name;
	const id = String(a.conversationId ?? "");
	if (id === String(MAIN_CONVERSATION)) return "Main";
	const row = summaries.find((each) => String(each.id) === id);
	if (row?.kind === "main") return "Main";
	return row?.agent?.name || row?.title || a.conversationTitle || "Another chat";
}

/**
 * Whether Main asked for a card, so its header may wear Main's face: a card from Main's own chat, with no agent a helper
 * works for (a proposed agent, kind "agent", is what Main asks about, not who asks). By id, never by a name.
 */
export function askedByMain(approval: Approval): boolean {
	const a = approval as Card & { agent?: { name?: unknown } };
	if (a.kind === "agent") return true;
	if (typeof a.agent?.name === "string" && a.agent.name) return false;
	return String(a.conversationId ?? "") === String(MAIN_CONVERSATION);
}

/** Every card's choices, by its kind (Approvals.tsx Card picks the card the same way). */
export function cardActions(approval: Approval, summaries: readonly Summary[], macOnline: boolean): CardAction[] {
	if (approval.kind === "agent") return proposalActions(approval);
	if (approval.kind === "cloud-wake") return cloudWakeActions(approval, macOnline);
	return approvalActions(approval, summaries);
}
