/**
 * Handoffs: what became of each message between agents (docs/threads.md §18.5), for whoever sent it and for the cards.
 *
 * A message is one tool call (Main's `agents message`, an agent's `message_agent` or `agent_report {tellMain}`), and its
 * handoff is one record keyed by that call's ref (`<conversation>:<call>`, the ref its header shows and its requestId
 * carries). The record says who sent it, who it is for (by id: a retry or a deferred delivery goes to that agent, never
 * to whoever has its name now), its words, its deadline, where it stands and how it ended:
 *
 * - `pending`: not in the recipient's chat yet. `wait` says for what: its day's limit to start again (`limit`), someone
 *   resuming it (`paused`), or the Mac (`mac`). The first two only when the sender asked to defer; a pause is never
 *   lifted for a message.
 * - `accepted`: delivered, in the recipient's chat, its run not started yet (queued behind the turn in progress).
 * - `working`: the run that answers it is going.
 * - `completed`: that run answered; `result` is the start of its answer. Delivery and completion are different things:
 *   a completed handoff means the recipient answered in its own chat, not that the sender was sent anything back.
 * - `failed`: that run ended without an answer, or the recipient is gone.
 * - `declined`: refused. `reached` says whether its words are in the recipient's chat anyway (refused after admission,
 *   they are written there as a note for its next turn) or reached nobody (refused at send time).
 * - `cancelled`, `expired`: the user cancelled it, or its deadline passed, while it was pending. Neither ever starts.
 *
 * This store only keeps the records and guards their order; `AgentDO` does the delivering. Records are kept a week.
 */
import { isMcpClient } from "../mcp/access.ts";

export type HandoffStatus = "pending" | "accepted" | "working" | "completed" | "failed" | "declined" | "cancelled" | "expired";
export type HandoffWait = "limit" | "paused" | "mac";
export type HandoffParty = { readonly id: string; readonly name: string };

export type Handoff = {
	/** The sending tool call's ref, `<conversation>:<call>`; an MCP client's, `<client>:<random>`. */
	readonly id: string;
	readonly from: HandoffParty;
	readonly to: HandoffParty;
	/** The original request, as the sender wrote it. */
	readonly text: string;
	/** The conversation it was sent from; none for an MCP client's. */
	readonly origin?: number;
	readonly createdAt: number;
	readonly updatedAt: number;
	/** Pending past this, it expires instead of being delivered. */
	readonly deadline: number;
	readonly status: HandoffStatus;
	/** Whether its words are in the recipient's chat. */
	readonly reached: boolean;
	readonly wait?: HandoffWait;
	/** Why it waits, was declined, failed, was cancelled or expired, in words for the sender and the card. */
	readonly reason?: string;
	/** The start of the recipient's answer, once completed. */
	readonly result?: string;
	/** The sender asked for it to wait out a pause or a limit rather than be refused. */
	readonly defer?: true;
	/** Sent by a run holding outside words: the run it starts asks for everything outward, on a later delivery too. */
	readonly untrusted?: true;
	/** Its input in the recipient's chat, once delivered. */
	readonly submissionId?: string;
};

/** A handoff as the app is sent it: no words of the request (its card has them), the answer's first lines only. */
export type HandoffView = Omit<Handoff, "text" | "untrusted" | "submissionId" | "origin">;

export const HANDOFF_PREFIX = "handoff:";
const INPUT_PREFIX = "handoff-input:";
/** How long a pending handoff waits before it expires. */
export const HANDOFF_WAIT_MS = 24 * 60 * 60_000;
export const HANDOFF_KEEP_MS = 7 * 24 * 60 * 60_000;
const MAX_HANDOFFS = 300;
export const HANDOFF_RESULT_CHARS = 400;
/** An MCP client reads the answer from its handoff, having no chat to read it in: kept longer. */
export const CLIENT_RESULT_CHARS = 12_000;

const TERMINAL: readonly HandoffStatus[] = ["completed", "failed", "declined", "cancelled", "expired"];
export const handoffSettled = (status: HandoffStatus) => TERMINAL.includes(status);

/**
 * The statuses a handoff may move to from each one. A settled handoff never moves again, with one exception: one
 * declined before it reached anyone may be tried again (`pending`), by the user from its card. An expired or cancelled
 * one has no way back, so it can never start.
 */
const NEXT: Readonly<Record<HandoffStatus, readonly HandoffStatus[]>> = {
	pending: ["pending", "accepted", "working", "completed", "failed", "declined", "cancelled", "expired"],
	accepted: ["accepted", "working", "completed", "failed"],
	working: ["working", "completed", "failed"],
	completed: [],
	failed: [],
	declined: ["pending"],
	cancelled: [],
	expired: [],
};

export type HandoffsDeps = {
	readonly kv: SyncKvStorage;
	/** A record changed: the app's cards. */
	readonly changed?: () => void;
	readonly now?: () => number;
};

export class Handoffs {
	constructor(private readonly deps: HandoffsDeps) {}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	get(id: string): Handoff | undefined {
		return this.deps.kv.get<Handoff>(`${HANDOFF_PREFIX}${id}`);
	}

	/** Every handoff kept, oldest first. */
	list(): Handoff[] {
		return Array.from(this.deps.kv.list<Handoff>({ prefix: HANDOFF_PREFIX }), ([, handoff]) => handoff)
			.filter((handoff) => typeof handoff?.id === "string")
			.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
	}

	/** As the app is sent them. */
	views(): HandoffView[] {
		// An MCP client's are its own to ask for (src/mcp/server.ts): no card shows them.
		return this.list().filter((handoff) => !isMcpClient(handoff.from.id)).map(({ text: _text, untrusted: _untrusted, submissionId: _submission, origin: _origin, ...view }) => view);
	}

	/**
	 * The handoff of a message being sent: made `pending` now, or, for a call that ran before (a rerun after a restart),
	 * the one it made then, unchanged.
	 */
	open(message: { readonly id: string; readonly from: HandoffParty; readonly to: HandoffParty; readonly text: string; readonly origin?: number; readonly defer?: boolean; readonly untrusted?: boolean }): Handoff {
		const known = this.get(message.id);
		if (known !== undefined) return known;
		this.prune();
		const now = this.now();
		const handoff: Handoff = {
			id: message.id,
			from: message.from,
			to: message.to,
			text: message.text,
			...(message.origin === undefined ? {} : { origin: message.origin }),
			createdAt: now,
			updatedAt: now,
			deadline: now + HANDOFF_WAIT_MS,
			status: "pending",
			reached: false,
			...(message.defer === true ? { defer: true as const } : {}),
			...(message.untrusted === true ? { untrusted: true as const } : {}),
		};
		this.deps.kv.put(`${HANDOFF_PREFIX}${handoff.id}`, handoff);
		this.deps.changed?.();
		return handoff;
	}

	/**
	 * Move a handoff on. A move its status doesn't allow (`NEXT`) changes nothing and returns undefined: a settled one
	 * stays settled, and an event that arrives late (a run's start seen after its end) doesn't take it back. `wait` and
	 * `reason` are replaced by what is given, and dropped otherwise, so they always describe the status it is in.
	 */
	move(id: string, status: HandoffStatus, more: { readonly reached?: boolean; readonly wait?: HandoffWait; readonly reason?: string; readonly result?: string; readonly submissionId?: string; readonly deadline?: number } = {}): Handoff | undefined {
		const known = this.get(id);
		if (known === undefined || !NEXT[known.status].includes(status)) return undefined;
		const { wait: _wait, reason: _reason, ...kept } = known;
		const result = more.result?.trim();
		const most = isMcpClient(known.from.id) ? CLIENT_RESULT_CHARS : HANDOFF_RESULT_CHARS;
		const next: Handoff = {
			...kept,
			status,
			updatedAt: this.now(),
			reached: more.reached ?? known.reached,
			...(more.deadline === undefined ? {} : { deadline: more.deadline }),
			...(more.wait === undefined ? {} : { wait: more.wait }),
			...(more.reason === undefined ? {} : { reason: more.reason }),
			...(result === undefined || result === "" ? {} : { result: result.length > most ? `${result.slice(0, most - 1)}…` : result }),
			...(more.submissionId === undefined ? {} : { submissionId: more.submissionId }),
		};
		if (JSON.stringify(next) === JSON.stringify({ ...known, updatedAt: next.updatedAt })) return known;
		this.deps.kv.put(`${HANDOFF_PREFIX}${id}`, next);
		if (more.submissionId !== undefined) this.deps.kv.put(`${INPUT_PREFIX}${more.submissionId}`, id);
		this.deps.changed?.();
		return next;
	}

	/** The handoffs among a run's inputs (submission ids). */
	ofInputs(inputs: readonly unknown[]): Handoff[] {
		return inputs.flatMap((input) => {
			const id = this.deps.kv.get<string>(`${INPUT_PREFIX}${String(input)}`);
			const handoff = id === undefined ? undefined : this.get(id);
			return handoff === undefined ? [] : [handoff];
		});
	}

	/** Pending ones waiting out a limit or a pause, oldest first; for one recipient, or all. */
	deferred(agentId?: string): Handoff[] {
		return this.list().filter((handoff) => handoff.status === "pending" && (handoff.wait === "limit" || handoff.wait === "paused") && (agentId === undefined || handoff.to.id === agentId));
	}

	/** Delivered and not settled: their runs are looked at again after a restart. */
	inFlight(): Handoff[] {
		return this.list().filter((handoff) => (handoff.status === "accepted" || handoff.status === "working") && handoff.submissionId !== undefined);
	}

	/** Pending ones past their deadline. */
	overdue(): Handoff[] {
		const now = this.now();
		return this.list().filter((handoff) => handoff.status === "pending" && handoff.deadline <= now);
	}

	/** When the next pending one expires. */
	nextDue(): number | undefined {
		const deadlines = this.list().flatMap((handoff) => (handoff.status === "pending" ? [handoff.deadline] : []));
		return deadlines.length === 0 ? undefined : Math.min(...deadlines);
	}

	/** An agent was deleted: what waited for it never starts, and what it was working on is over. */
	forget(agentId: string): void {
		for (const handoff of this.list()) {
			if (handoff.to.id !== agentId || handoffSettled(handoff.status)) continue;
			this.move(handoff.id, "failed", { reason: `${handoff.to.name} was deleted.` });
		}
	}

	/** Settled ones a week old go, and the oldest settled ones past `MAX_HANDOFFS`. One not settled is never dropped. */
	private prune(): void {
		const kv = this.deps.kv;
		const old = this.now() - HANDOFF_KEEP_MS;
		const all = this.list();
		const settled = all.filter((handoff) => handoffSettled(handoff.status));
		const extra = Math.max(0, all.length - MAX_HANDOFFS);
		const drop = new Set([...settled.filter((handoff) => handoff.updatedAt < old), ...settled.slice(0, extra)].map((handoff) => handoff.id));
		if (drop.size === 0) return;
		for (const id of drop) kv.delete(`${HANDOFF_PREFIX}${id}`);
		for (const [key, id] of Array.from(kv.list<string>({ prefix: INPUT_PREFIX }))) if (drop.has(id)) kv.delete(key);
	}
}

/**
 * Forget (docs/threads.md §18.10) reaching the words a handoff keeps: its request, its reason and its answer's start,
 * each with `erase` applied. How many changed.
 */
export function forgetInHandoffs(kv: SyncKvStorage, erase: (text: string) => string): number {
	let changed = 0;
	for (const [key, handoff] of Array.from(kv.list<Handoff>({ prefix: HANDOFF_PREFIX }))) {
		if (typeof handoff?.text !== "string") continue;
		const next = { ...handoff, text: erase(handoff.text), ...(handoff.reason === undefined ? {} : { reason: erase(handoff.reason) }), ...(handoff.result === undefined ? {} : { result: erase(handoff.result) }) };
		if (next.text === handoff.text && next.reason === handoff.reason && next.result === handoff.result) continue;
		kv.put(key, next);
		changed++;
	}
	return changed;
}

/** A handoff's state in a few words, for the sender's `list` and the card. */
export function handoffWords(handoff: Pick<Handoff, "status" | "wait" | "reached">): string {
	switch (handoff.status) {
		case "pending":
			return handoff.wait === "limit" ? "waiting for its daily limit to reset" : handoff.wait === "paused" ? "waiting for it to be resumed" : handoff.wait === "mac" ? "waiting for the Mac" : "sending";
		case "accepted":
			return "delivered, not started";
		case "working":
			return "working on it";
		case "completed":
			return "completed";
		case "failed":
			return "failed";
		case "declined":
			return handoff.reached ? "declined, left in its chat" : "not delivered";
		case "cancelled":
			return "cancelled";
		case "expired":
			return "expired, never delivered";
	}
}
