/**
 * Task contracts (docs/task-contracts.md): for a request that takes several steps, the model keeps a small durable
 * record of the goal, the checks that say it is done, and where it stands. While it is "working", a turn that ends is
 * carried on by PiTerm (`decide`), within limits, until the checks are met, the task waits on something, or it can't go
 * on. One per chat, kept in the Durable Object's KV; this file is the record and its rules, `extension.ts` the tool
 * and the harness hooks.
 */

/** `cancelled` (by the model) and `stopped` (by the user) are kept, unseen, for what they spent and did. */
export type ContractState = "working" | "waiting" | "blocked" | "review" | "done" | "stopped" | "cancelled";
export type WaitingFor = "approval" | "user" | "helper" | "machine";
export type Check = { readonly text: string; readonly by: "agent" | "user"; readonly met?: true; readonly evidence?: string };

/** What PiTerm itself keeps about carrying the task on; reset when the user writes again. */
export type Auto = {
	/** Automatic continuations since the user last wrote. */
	readonly count: number;
	/** Of those, how many in a row changed nothing. */
	readonly idle: number;
	/** When the first of them started: the spend limit counts from here. */
	readonly since?: number;
	/** A new successful tool call or a newly met check since the last one. */
	readonly progressed: boolean;
};

export type Contract = {
	readonly id: string;
	readonly conversationId: number;
	readonly goal: string;
	readonly checks: readonly Check[];
	readonly state: ContractState;
	readonly waitingFor?: WaitingFor;
	/** Why it waits or is blocked, or what holds it back right now, in words for the card. */
	readonly note?: string;
	readonly progress?: string;
	readonly next?: string;
	readonly files?: readonly string[];
	/** Outward actions made while it was open: never to be repeated. */
	readonly made: readonly string[];
	/** Successful tool calls made while it was open, by signature (name and arguments, hashed). */
	readonly seen: readonly string[];
	readonly auto: Auto;
	/** The inputs of runs it has been through: one not among them is new (the user wrote, or a wait is over). */
	readonly inputs: readonly string[];
	/** While waiting or under review, the inputs its run had when that began; once stopped, those seen by then. */
	readonly waitInputs?: readonly string[];
	/** While waiting for a machine: which one. */
	readonly runnerId?: string;
	/** Written by a run that had read other people's words: a run PiTerm starts for it asks for everything outward. */
	readonly untrusted?: true;
	/** A run PiTerm is starting for it, saved before it is sent: a restart sends it again, under the same id. */
	readonly wake?: { readonly requestId: string; readonly content: string };
	/** The last continuation decided, by generation task, so a hook run again after a restart answers the same. */
	readonly yielded?: { readonly taskId: string; readonly content: string };
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly endedAt?: number;
};

/** What the app's card shows. */
export type ContractCard = Pick<Contract, "id" | "goal" | "checks" | "state" | "waitingFor" | "note" | "progress" | "next" | "files" | "updatedAt"> & { readonly turns: number; readonly maxTurns: number };

export const limits = {
	/** Automatic continuations between two messages of the user's. */
	continuations: 6,
	/** Continuations in a row that change nothing before the task is blocked. */
	idle: 2,
	/** Dollars the chat's own model calls may cost after the first continuation (list price for a subscription's). */
	spendUsd: 2,
};

/** How long a finished card stays, and how long the model is told the user stopped a task. */
export const KEEP_DONE_MS = 3 * 3_600_000;
export const TELL_STOPPED_MS = 3_600_000;

export const MAX_GOAL_CHARS = 500;
export const MAX_CHECKS = 8;
export const MAX_CHECK_CHARS = 300;
export const MAX_TEXT_CHARS = 600;
export const MAX_FILES = 12;
const MAX_MADE = 30;
const MAX_SEEN = 100;
const MAX_INPUTS = 40;

/**
 * How the words PiTerm itself puts in a chat for a task start. They are a user message to the model, but not the
 * user's: memory, search, previews and the app tell them by this (public/app/state.js has its own copy).
 */
export const TASK_CHECK_PREFIX = "[pi-term, not the user: task check";

const KEY_PREFIX = "task-contract:";
export const contractKey = (conversationId: number) => `${KEY_PREFIX}${conversationId}`;

export class Contracts {
	constructor(
		private readonly kv: SyncKvStorage,
		private readonly changed: (conversationId: number) => void = () => {},
		readonly now: () => number = Date.now,
	) {}

	get(conversationId: number): Contract | undefined {
		return this.kv.get<Contract>(contractKey(conversationId));
	}

	list(): Contract[] {
		return Array.from(this.kv.list<Contract>({ prefix: KEY_PREFIX }), ([, contract]) => contract);
	}

	put(contract: Contract): Contract {
		this.kv.put(contractKey(contract.conversationId), contract);
		this.changed(contract.conversationId);
		return contract;
	}

	/** Change the chat's contract, if it has one. */
	update(conversationId: number, change: (contract: Contract) => Contract): Contract | undefined {
		const before = this.get(conversationId);
		if (before === undefined) return undefined;
		const after = change(before);
		return after === before ? before : this.put({ ...after, updatedAt: this.now() });
	}

	remove(conversationId: number): void {
		if (this.kv.delete(contractKey(conversationId))) this.changed(conversationId);
	}

	/** The card pinned in a chat: none for a stopped task, nor one done a while ago. */
	card(conversationId: number): ContractCard | undefined {
		const contract = this.get(conversationId);
		if (contract === undefined || contract.state === "stopped" || contract.state === "cancelled") return undefined;
		if (contract.state === "done" && this.now() - (contract.endedAt ?? contract.updatedAt) > KEEP_DONE_MS) return undefined;
		const { id, goal, checks, state, waitingFor, note, progress, next, files, updatedAt, auto } = contract;
		return { id, goal, checks, state, waitingFor, note, progress, next, files, updatedAt, turns: auto.count, maxTurns: limits.continuations };
	}

	/** The user's Stop, on the card or the composer: the task is over, for good. */
	stop(conversationId: number): Contract | undefined {
		return this.update(conversationId, ({ wake: _wake, ...contract }) => (isOpen(contract) ? { ...contract, state: "stopped", waitInputs: contract.inputs, endedAt: this.now() } : contract));
	}

	/** The user's "Looks good": the checks only they could judge are met. */
	accept(conversationId: number): Contract | undefined {
		return this.update(conversationId, (contract) =>
			contract.state === "review" ? { ...contract, state: "done", endedAt: this.now(), checks: contract.checks.map((check) => (check.by === "user" ? { ...check, met: true, evidence: "Accepted by the user" } : check)) } : contract,
		);
	}

	/** Forgotten words go from every record (src/agent-do.ts `applyPendingForgets`). */
	erase(erase: (text: string) => string): void {
		const scrub = (value: unknown): unknown =>
			typeof value === "string" ? erase(value) : Array.isArray(value) ? value.map(scrub) : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([key, each]) => [key, scrub(each)])) : value;
		for (const [key, contract] of this.kv.list<Contract>({ prefix: KEY_PREFIX })) this.kv.put(key, scrub(contract));
	}
}

export const freshAuto: Auto = { count: 0, idle: 0, progressed: false };

/** Still to be finished: the model is reminded of it, and the user can stop it. */
export const isOpen = (contract: Contract) => contract.state !== "done" && contract.state !== "stopped" && contract.state !== "cancelled";

export const unmet = (contract: Contract, by: Check["by"]) => contract.checks.flatMap((check, i) => (check.by === by && check.met !== true ? [i + 1] : []));

/** A successful tool call: what was done is noted, and a call not made before counts as progress. */
export function noteCall(contract: Contract, signature: string, made: string | undefined): Contract {
	const fresh = !contract.seen.includes(signature);
	const action = made !== undefined && !contract.made.includes(made) ? made : undefined;
	if (!fresh && action === undefined) return contract;
	return {
		...contract,
		...(fresh && { seen: [...contract.seen, signature].slice(-MAX_SEEN), auto: { ...contract.auto, progressed: true } }),
		...(action !== undefined && { made: [...contract.made, action].slice(-MAX_MADE) }),
	};
}

/**
 * A run of the chat is about to ask the model: inputs not seen before are new. Any of them ends a wait (the user
 * answered, a helper reported, a late approval came in); one of the user's gives the task its automatic turns again.
 */
export function newInputs(contract: Contract, inputs: readonly string[], fromUser: boolean): Contract {
	const fresh = inputs.filter((input) => !contract.inputs.includes(input));
	const waitOver = contract.state === "waiting" && inputs.some((input) => !(contract.waitInputs ?? []).includes(input));
	// A hold's note ("a helper is running") says nothing once a run is going again.
	const stale = contract.state === "working" && contract.note !== undefined;
	if (fresh.length === 0 && !waitOver && !stale) return contract;
	const { note, waitingFor, waitInputs, runnerId, ...rest } = contract;
	return {
		...rest,
		...(waitOver ? { state: "working" as const } : contract.state === "working" ? {} : { note, waitingFor, waitInputs, runnerId }),
		inputs: [...contract.inputs, ...fresh].slice(-MAX_INPUTS),
		...(fresh.length > 0 && fromUser && { auto: freshAuto }),
		// A cancelled task's outward actions bind only the turn it was cancelled in.
		...(fresh.length > 0 && fromUser && contract.state === "cancelled" && { made: [] }),
	};
}

/** What the world says at the end of a turn. */
export type Facts = {
	/** The generation task asking, so the same one asked again answers the same. */
	readonly taskId: string;
	/** A message is queued: it runs next, so nothing is added. */
	readonly queued: boolean;
	/** Something it waits on that the record doesn't say (an approval, a helper, a machine away). */
	readonly hold?: { readonly waitingFor: WaitingFor; readonly note: string; readonly runnerId?: string };
	readonly spentUsd: number;
	/** The run's inputs. */
	readonly inputs: readonly string[];
	readonly now: number;
};

export type Decision = {
	readonly contract: Contract;
	/** What to say to the model to carry on; none lets the turn end. */
	readonly continue?: string;
	/** PiTerm gave up on it now: the line that tells the user. */
	readonly blocked?: string;
};

/**
 * One more turn PiTerm starts or adds on its own, counted against the limits; or why it may not. Every one goes through
 * here, so nothing carries a task past them.
 */
export function takeTurn(contract: Contract, spentUsd: number, now: number): { readonly contract: Contract } | { readonly blocked: Contract; readonly line: string } {
	const { auto } = contract;
	const idle = auto.count === 0 || auto.progressed ? 0 : auto.idle + 1;
	const stop =
		idle >= limits.idle
			? `the last ${limits.idle} automatic turns changed nothing`
			: auto.count >= limits.continuations
				? `it reached the limit of ${limits.continuations} automatic turns`
				: auto.count > 0 && spentUsd >= limits.spendUsd
					? `its automatic turns cost $${spentUsd.toFixed(2)} (limit $${limits.spendUsd.toFixed(2)})`
					: undefined;
	if (stop === undefined) return { contract: { ...contract, auto: { count: auto.count + 1, idle, since: auto.since ?? now, progressed: false } } };
	const { waitingFor: _waiting, waitInputs: _inputs, runnerId: _runner, ...rest } = contract;
	return {
		blocked: { ...rest, state: "blocked", note: `PiTerm stopped carrying it on: ${stop}.`, auto: { ...auto, idle } },
		line: `Task "${contract.goal}" is blocked: ${stop}. Reply to carry on, or stop it on its card.`,
	};
}

/** A turn of the chat ended with an answer: carry the task on, or let it rest. */
export function decide(contract: Contract, facts: Facts): Decision {
	if (contract.state !== "working" || facts.queued) return { contract };
	if (contract.yielded?.taskId === facts.taskId) return { contract, continue: contract.yielded.content };
	const { hold } = facts;
	if (hold !== undefined) {
		// An approval or a helper most often brings its own input when it clears; the record keeps "working" and says what
		// it waits on (the card's Continue is there if nothing comes).
		if (hold.waitingFor !== "machine") return { contract: { ...contract, note: hold.note } };
		return { contract: { ...contract, state: "waiting", waitingFor: "machine", note: hold.note, waitInputs: facts.inputs, ...(hold.runnerId !== undefined && { runnerId: hold.runnerId }) } };
	}
	const turn = takeTurn(contract, facts.spentUsd, facts.now);
	if ("blocked" in turn) return { contract: turn.blocked, blocked: turn.line };
	const content = continuationText(turn.contract);
	return { contract: { ...turn.contract, yielded: { taskId: facts.taskId, content } }, continue: content };
}

export function recordText(contract: Contract): string {
	const checks = contract.checks.map((check, i) => `${i + 1}. [${check.met ? "met" : "open"}] ${check.text}${check.by === "user" ? " (the user reviews this)" : ""}${check.evidence ? ` — evidence: ${check.evidence}` : ""}`);
	return [
		`Goal: ${contract.goal}`,
		`State: ${contract.state}${contract.state === "waiting" && contract.waitingFor ? ` (for ${contract.waitingFor})` : ""}${contract.note ? ` — ${contract.note}` : ""}`,
		"Done when:",
		...checks,
		contract.progress && `Progress: ${contract.progress}`,
		contract.next && `Next: ${contract.next}`,
		contract.files?.length && `Files: ${contract.files.join(", ")}`,
		contract.made.length > 0 && `Already done, never do these again:\n${contract.made.map((line) => `- ${line}`).join("\n")}`,
	]
		.filter(Boolean)
		.join("\n");
}

const CARRY_ON =
	'Carry on with the next step now, using your tools; don\'t just say what you will do. Don\'t repeat anything already done (publishing, sending, posting): check its result instead. If you need the user (a question, an approval), call task_contract with state "waiting" and say what you need; if you can\'t go on, state "blocked" with why; when every check is met, action "done".';

function continuationText(contract: Contract): string {
	const last = contract.auto.idle > 0 ? "\nThe last automatic turn changed nothing: if this one doesn't either, the task is marked blocked." : "";
	return `${TASK_CHECK_PREFIX} ${contract.auto.count} of ${limits.continuations}]\nYour turn ended, but the task below is still "working".\n${recordText(contract)}\n${CARRY_ON}${last}`;
}

/** What starts a run PiTerm begins itself (a machine back, the card's Continue). */
export function resumeText(contract: Contract, why: string): string {
	return `${TASK_CHECK_PREFIX} resumed]\n${why}\n${recordText(contract)}\n${CARRY_ON}`;
}

/** Added after the user's (or a helper's) message in a request, never stored: what is open, and that their words come first. */
export function reminderText(contract: Contract, now: number): string | undefined {
	const head = `${TASK_CHECK_PREFIX}]`;
	if (contract.state === "stopped") {
		if (now - (contract.endedAt ?? contract.updatedAt) > TELL_STOPPED_MS) return undefined;
		return `${head} The user stopped your task "${contract.goal}". Don't take it up again unless they ask.`;
	}
	if (contract.state === "done" || contract.state === "cancelled") return undefined;
	const how =
		contract.state === "review"
			? 'It waits for the user\'s review. If they accept it, call task_contract action "done" with user_accepted true; if they want changes, set state "working" and carry on.'
			: contract.state === "blocked"
				? 'It is blocked. If the message above unblocks it or asks you to go on, set state "working" first.'
				: "If the message above changes, replaces or cancels the task, update the contract before answering. If it is about something else, just answer it: PiTerm brings you back to the task afterwards.";
	return `${head} This chat has an open task contract. The message above comes first.\n${recordText(contract)}\n${how}`;
}
