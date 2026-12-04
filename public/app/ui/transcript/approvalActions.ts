/*
 * What each approval card offers, in the order it draws them: the way out first, the primary last, at the row's right
 * end (under the thumb on a phone). The cards (ApprovalCards.tsx) draw their buttons from these lists and act on each
 * by its `action`, so a card's choices and what they do are pinned here, one list per kind of card
 * (test/node/app-approval-actions.test.ts). The one look unified the cards' header and layout, never their choices:
 * One pair for one act on every card: Deny refuses, Approve lets this one request through; a standing permission ("Always
 * allow …", "Always", CI's "Allow pushes", which grants the repository from then on) keeps its own name, and "Edit" stays.
 */
import { approvalLead, approvalView, cloudWakeView, MAIN_CONVERSATION, mainName } from "../../state.js";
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
	const actions: CardAction[] = [{ action: "deny", label: label("deny", "Deny"), primary: false }];
	if (lead?.change) actions.push({ action: "change", label: label("change", "Change it"), title: titled("change") ?? "Deny this, and say what to change", primary: false });
	if (push || offered) actions.push({ action: "always", label: offered?.label ?? "Always", title: offered?.title ?? "Allow plain pushes from now on, without asking (revoke in Settings)", primary: false });
	actions.push({ action: "once", label: label("once", ci ? "Allow pushes" : "Approve"), primary: true });
	return actions;
}

/** The cloud machine's wake (CloudWakeCard): Deny (not now), then Approve (wake it). */
export function cloudWakeActions(approval: Approval, macOnline: boolean): CardAction[] {
	const view = cloudWakeView(approval as Approval & { wake?: { at?: number; reason?: string } }, macOnline);
	const button = (action: "once" | "deny"): CardAction => ({ action, label: view.buttons.find((each: { action: string }) => each.action === action)?.label ?? "", primary: action === "once" });
	return [button("deny"), button("once")];
}

/** Main's proposed agent, or its proposed change to one (AgentProposalCard): Deny (drops it), Edit (a new agent only), Approve. */
export function proposalActions(approval: Approval): CardAction[] {
	const edit = (approval as Card).edit !== undefined;
	return [{ action: "reject", label: "Deny", primary: false }, ...(edit ? [] : [{ action: "edit" as const, label: "Edit", primary: false }]), { action: "approve", label: "Approve", primary: true }];
}

/**
 * Who asked for a card, by name, for its header when another chat is shown: the agent a helper works for, else the chat
 * it came from as the sidebar lists it (Main's chat is "Main", an agent's its name, a thread its title), else its title
 * as the card carries it, else "Another chat". "Main" only for Main's own chat.
 */
export function askerName(approval: Approval, summaries: readonly Summary[]): string {
	const a = approval as Card & { agent?: { name?: unknown }; conversationTitle?: string };
	// A proposed agent, or a proposed change to one, is always Main's ask; its card carries no chat id.
	if (a.kind === "agent") return mainName(summaries);
	if (typeof a.agent?.name === "string" && a.agent.name) return a.agent.name;
	const id = String(a.conversationId ?? "");
	if (id === String(MAIN_CONVERSATION)) return mainName(summaries);
	const row = summaries.find((each) => String(each.id) === id);
	if (row?.kind === "main") return mainName(summaries);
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

/**
 * Where the waiting cards show (Approvals.tsx): whole in a chat, above the composer; on any page that is not a chat
 * (Settings, an agent's page, Today, Usage, Memory, a project's, Files, Artifacts) docked as one slim bar at the page's
 * foot, whose Review takes the person to the chat that holds the card. `tab` is the view shown (store ui.tab; "agent" is
 * the chat).
 */
export function docksCards(tab: string): boolean {
	return tab !== "agent";
}

/**
 * The cards a view shows: all of them, except on the New agent form opened from Main's proposal (#a/new?from=<card>),
 * where that proposal is the form's own decision (its Create answers it) and is not shown again as a card or a bar.
 * Other cards still show there.
 */
export function shownCards<T extends { id: string }>(cards: readonly T[], route: { kind: string; new?: boolean; from?: string }): T[] {
	const form = route.kind === "agent-page" && route.new ? route.from : undefined;
	return form === undefined ? [...cards] : cards.filter((card) => card.id !== form);
}

/** The chat that holds a card, where Review on the docked bar goes: the asking agent's, else the card's own, else Main's. */
export function cardChat(approval: Approval): number {
	const a = approval as Card & { agent?: { conversationId?: unknown } };
	// A proposal's `agent` is the agent proposed, not who asks: Main's chat holds it.
	if (a.kind !== "agent" && typeof a.agent?.conversationId === "number") return a.agent.conversationId;
	const id = Number(a.conversationId);
	return Number.isInteger(id) && id > 0 ? id : MAIN_CONVERSATION;
}

/**
 * The docked bar's line for a card, in its header's words (ApprovalCards.tsx TurnHead) and what it waits for:
 * "Your turn:" then "Inbox is waiting for your approval to send an email". A card the agent stopped waiting on holds no
 * turn: no "Your turn", "Inbox stopped waiting". `more`: how many others wait besides it.
 */
export function waitLine(approval: Approval, summaries: readonly Summary[], more = 0): { turn: boolean; words: string } {
	const a = approval as Card & { agent?: { name?: string }; edit?: { name?: string } };
	const name = askerName(approval, summaries);
	const also = more > 0 ? `, and ${more} more` : "";
	if (approval.parkedAt) return { turn: false, words: `${name} stopped waiting${also}` };
	const view = approvalView(a, summaries as Summary[]);
	const lower = (what: string) => (what && !/^[A-Z]{2}/.test(what) ? what[0].toLowerCase() + what.slice(1) : what);
	const what =
		a.kind === "agent"
			? a.edit
				? `change ${a.edit.name ?? "an agent"}'s settings`
				: `make a new agent${a.agent?.name ? `, ${a.agent.name}` : ""}`
			: a.kind === "cloud-wake"
				? "wake the cloud machine again"
				: view
					? view.wants
					: a.ci
						? `push to ${a.ci.repo}`
						: lower(String(a.what ?? "").trim().replace(/\?$/, "")); // a question ("Move this chat to your Mac?") reads as what it asks
	return { turn: true, words: `${name} is waiting for your approval${what ? ` to ${what}` : ""}${also}` };
}

/** Every card's choices, by its kind (Approvals.tsx Card picks the card the same way). */
export function cardActions(approval: Approval, summaries: readonly Summary[], macOnline: boolean): CardAction[] {
	if (approval.kind === "agent") return proposalActions(approval);
	if (approval.kind === "cloud-wake") return cloudWakeActions(approval, macOnline);
	return approvalActions(approval, summaries);
}

/** Parsed command detail for Refined Hairline cards: command text, shell prompt cue, and optional git diff summary. */
export type ParsedCommandDetail = {
	command: string;
	shell: boolean;
	diff?: {
		filesChanged: number;
		insertions?: number;
		deletions?: number;
		files: string[];
	};
};

const DIFF_STAT_RE = /^(\d+)\s+files?\s+changed(?:,\s+(\d+)\s+insertions?\(\+\))?(?:,\s+(\d+)\s+deletions?\([-−]\))?$/;
const FILE_BULLET_RE = /^[•*-]\s+(.+)$/;
const SHELL_WHAT_RE = /^(?:push|run|execute|deploy|publish|sync|copy|open\s+a\s+remote\s+shell)\b/i;

/**
 * Splits a non-prose approval detail into its command and an optional git-stat summary block (e.g. "2 files changed,
 * 18 insertions(+), 2 deletions(-)" followed by bulleted file paths). Falls back verbatim if any line in the trailing
 * block does not match so nothing is ever hidden from the user.
 */
export function parseCommandDetail(detail: string, kind?: string, what?: string): ParsedCommandDetail {
	const trimmed = detail.trim();
	const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[");
	const shell = !looksJson && (kind === "push" || SHELL_WHAT_RE.test(what ?? ""));
	const split = detail.indexOf("\n\n");
	if (split < 0) return { command: detail, shell };

	const head = detail.slice(0, split);
	const tailLines = detail
		.slice(split + 2)
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	if (tailLines.length === 0) return { command: detail, shell };

	const stat = DIFF_STAT_RE.exec(tailLines[0]!);
	if (!stat) return { command: detail, shell };

	const files: string[] = [];
	for (let i = 1; i < tailLines.length; i++) {
		const match = FILE_BULLET_RE.exec(tailLines[i]!);
		if (!match) return { command: detail, shell };
		files.push(match[1]!.trim());
	}

	return {
		command: head,
		shell: shell || !head.trim().startsWith("{"),
		diff: {
			filesChanged: Number(stat[1]),
			...(stat[2] !== undefined ? { insertions: Number(stat[2]) } : {}),
			...(stat[3] !== undefined ? { deletions: Number(stat[3]) } : {}),
			files,
		},
	};
}
