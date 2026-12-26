import { isSizeId, largerSize } from "../cloud/providers.ts";
import type { AgentInput, AgentRecord, AgentSchedule } from "./agents.ts";

/**
 * What Main proposes and only the user's card makes real (docs/threads.md §18.2, §18.9): a new agent (`propose_agent`)
 * or a change that widens one (`propose_edit`). Each draft is KV `agent-draft:<code>`, read for `AGENT_DRAFT_TTL_MS`
 * after it was made (KV has no expiry: an older one is marked expired at the next look). The app shows each as a
 * `kind:'agent'` card (src/agent-do.ts `pendingWithProposals`), answered by `POST /agents/drafts/<code>`. A draft
 * remembers the tool call that made it (`requestId`), so a rerun of that call finds it rather than making another.
 *
 * An answered draft isn't deleted: it is kept a day more with how it ended (`decided`), its card gone. So a rerun of the
 * tool call finds that outcome (and neither makes a new card nor replaces a newer edit's), an Approve sent again finds
 * what it did, and a second answer finds the first. The answer is written before anything is awaited (`decide`): two
 * tabs answering at once give one answer.
 */

export const AGENT_DRAFT_TTL_MS = 24 * 60 * 60_000;
/** How the user answered a draft, as a line in the main chat (src/agent-do.ts `tellMain`): pi-term's, not a run. */
export const AGENT_ANSWER_KIND = "pt.agent-answer";
export type AgentAnswerData = { readonly text: string; readonly at: number };
const PREFIX = "agent-draft:";
const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export type CreateDraft = { readonly kind: "create"; readonly input: AgentInput; readonly brief: string };
/** New settings for an agent, at least one of which widens it: the PATCH body it becomes. */
export type EditDraft = { readonly kind: "edit"; readonly agentId: string; readonly changes: AgentInput };

/**
 * How a draft ended: approved (with the agent it made or changed, once that is stored), rejected, an edit that only
 * narrowed and was applied at once (no card), replaced by a newer edit of its agent, its agent deleted, or unanswered
 * for a day.
 */
export type Decided = { readonly decision: "approve" | "reject" | "applied" | "superseded" | "deleted" | "expired"; readonly at: number; readonly agentId?: string };

export type AgentDraft = (CreateDraft | EditDraft) & { readonly code: string; readonly at: number; readonly requestId: string; readonly decided?: Decided };

export function decidedText(decided: Decided): string {
	switch (decided.decision) {
		case "approve":
			return "the user approved it";
		case "applied":
			return "it only narrowed the agent, so it was applied at once";
		case "reject":
			return "the user rejected it";
		case "superseded":
			return "a newer proposal for that agent replaced it";
		case "deleted":
			return "its agent was deleted";
		case "expired":
			return "it went unanswered for a day";
	}
}

/**
 * The fields of an edit Main may propose, and whether each change narrows the agent (applied at once) or widens it
 * (the user's card): fewer tools or connectors, a lower limit, waiting for the Mac rather than paying, and not sharing
 * USER.md narrow, and so does removing its schedule (it then runs only when messaged). A new model or purpose, more of
 * anything, a limit raised or removed, and a schedule or gate added or changed widen (§18.15, 6).
 */
export const EDIT_FIELDS = ["purpose", "model", "extensions", "connectors", "dailyUsd", "runsPerDay", "whenMacSleeps", "sandboxSize", "shareUserMd", "skillMode", "skills", "schedule", "gate"] as const;
export type EditField = (typeof EDIT_FIELDS)[number];

const subset = (a: readonly string[], b: readonly string[]) => a.every((each) => b.includes(each));
/** A limit no higher than another: none (null) is the highest. */
const lower = (to: number | null, from: number | null) => to === from || (to !== null && (from === null || to <= from));

/** Whether setting `field` to `to` narrows the agent `from`, whose schedule is `scheduled` (or leaves it as it is). */
export function narrows(field: EditField, to: unknown, from: AgentRecord, scheduled?: AgentSchedule): boolean {
	switch (field) {
		case "schedule":
			return to === null || JSON.stringify(to) === JSON.stringify(scheduled?.schedule);
		case "gate":
			// Without a gate it runs every time, which is more: only the gate it has (none included) narrows.
			return to === null ? scheduled?.gate === undefined : JSON.stringify(to) === JSON.stringify(scheduled?.gate);
		case "extensions":
			return Array.isArray(to) && subset(to as string[], from.extensions);
		case "connectors":
			return to === null || (Array.isArray(to) && subset(to as string[], from.connectors ?? []));
		case "dailyUsd":
			return (to === null || typeof to === "number") && lower(to as number | null, from.dailyUsd);
		case "runsPerDay":
			return (to === null || typeof to === "number") && lower(to as number | null, from.runsPerDay);
		case "whenMacSleeps":
			return to === "wait" || to === from.whenMacSleeps;
		case "sandboxSize":
			// Without one it is the size in Settings, or any the agent asks for: only tiny is surely no bigger.
			return to === "tiny" || (to ?? undefined) === from.sandboxSize || (isSizeId(to) && from.sandboxSize !== undefined && largerSize(to, from.sandboxSize) === from.sandboxSize);
		case "shareUserMd":
			return to === false || to === from.shareUserMd;
		case "skillMode":
			return to === "none" || to === from.skillMode;
		case "skills":
			return to === null || (from.skillMode === "selected" && Array.isArray(to) && subset(to as string[], from.skills ?? []));
		case "model": {
			const model = to as { provider?: unknown; modelId?: unknown } | null;
			return model?.provider === from.model.provider && model?.modelId === from.model.modelId;
		}
		case "purpose":
			return typeof to === "string" && to.trim() === from.purpose;
	}
}

export class AgentDrafts {
	constructor(
		private readonly kv: Pick<SyncKvStorage, "get" | "put" | "delete" | "list">,
		private readonly now: () => number = Date.now,
	) {}

	/**
	 * Every draft kept, answered or not, oldest first. One unanswered for a day is marked expired; one answered a day
	 * ago is dropped.
	 */
	private all(): AgentDraft[] {
		const drafts: AgentDraft[] = [];
		for (const [key, stored] of this.kv.list<AgentDraft>({ prefix: PREFIX })) {
			let draft = stored;
			if (draft.decided === undefined && this.now() - draft.at >= AGENT_DRAFT_TTL_MS) {
				draft = { ...draft, decided: { decision: "expired", at: draft.at + AGENT_DRAFT_TTL_MS } };
				this.kv.put(key, draft);
			}
			if (draft.decided !== undefined && this.now() - draft.decided.at >= AGENT_DRAFT_TTL_MS) this.kv.delete(key);
			else drafts.push(draft);
		}
		return drafts.sort((a, b) => a.at - b.at);
	}

	/**
	 * Whether `brief` (trimmed) is the brief Main wrote for one of its proposed agents still kept, answered or not (an
	 * expired or answered one is kept a day more): text Main wrote, never the user's own words.
	 */
	mainWrote(brief: string): boolean {
		const text = brief.trim();
		return text !== "" && this.all().some((draft) => draft.kind === "create" && draft.brief.trim() === text);
	}

	list(): AgentDraft[] {
		return this.all().filter((draft) => draft.decided === undefined);
	}

	/** A draft by its code, answered or not, while it is kept. */
	find(code: string): AgentDraft | undefined {
		const draft = this.kv.get<AgentDraft>(`${PREFIX}${code.toLowerCase()}`);
		if (draft === undefined) return undefined;
		return this.all().find((each) => each.code === draft.code);
	}

	/** The draft a tool call made, answered or not, while it is kept. */
	made(requestId: string): AgentDraft | undefined {
		return this.all().find((each) => each.requestId === requestId);
	}

	/** A draft still waiting, by its code. */
	get(code: string): AgentDraft | undefined {
		const draft = this.find(code);
		return draft?.decided === undefined ? draft : undefined;
	}

	expiresAt(draft: AgentDraft): number {
		return draft.at + AGENT_DRAFT_TTL_MS;
	}

	/**
	 * Keep a draft (`decided` given: one that needed no card). The one this requestId made already, if it is kept,
	 * answered or not (a rerun of the tool call), with nothing else changed. An edit replaces any edit of the same agent
	 * still waiting: one card per agent, the latest.
	 */
	add(draft: CreateDraft | EditDraft, requestId: string, decided?: Decided): AgentDraft {
		const all = this.all();
		const made = all.find((each) => each.requestId === requestId);
		if (made !== undefined) return made;
		if (draft.kind === "edit") for (const each of all) if (each.decided === undefined && each.kind === "edit" && each.agentId === draft.agentId) this.decide(each.code, { decision: "superseded", at: this.now() });
		let code: string;
		do code = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
		while (this.kv.get(`${PREFIX}${code}`) !== undefined);
		const stored: AgentDraft = { ...draft, code, at: this.now(), requestId, ...(decided === undefined ? {} : { decided }) };
		this.kv.put(`${PREFIX}${code}`, stored);
		return stored;
	}

	/** Record how a draft ended (its card goes); `undefined` puts it back, waiting (an approval that failed). */
	decide(code: string, decided: Decided | undefined): void {
		const key = `${PREFIX}${code.toLowerCase()}`;
		const draft = this.kv.get<AgentDraft>(key);
		if (draft === undefined) return;
		const { decided: _, ...waiting } = draft;
		this.kv.put(key, decided === undefined ? waiting : { ...waiting, decided });
	}

	forgetAgent(agentId: string): void {
		for (const draft of this.list()) if (draft.kind === "edit" && draft.agentId === agentId) this.decide(draft.code, { decision: "deleted", at: this.now() });
	}
}
