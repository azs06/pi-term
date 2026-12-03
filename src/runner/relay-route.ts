import type { ClaudeCodeState } from "./protocol.ts";

/**
 * Which of the user's machines relays a chat's subscription model, and which runs its claude_code (docs/multi-device.md,
 * Relay order). Both are pure, so tests can pin the order; src/agent-do.ts feeds them and checks a machine answers
 * before it is used. Neither ever names the cloud machine: it has no login of the user's.
 */

/** The cloud machine's runner id (src/cloud/box.ts), repeated so this stays importable outside the Worker. */
const CLOUD_RUNNER = "cloud";

/** One of the user's machines as the relay sees it, for one model. */
export type RelayMachine = {
	readonly id: string;
	/** It may relay at all (the `relay` cap): a Restricted machine never does. */
	readonly relay: boolean;
	/** Connected now and listing the model. */
	readonly serves: boolean;
	/** Its account tag for the model's provider (the hello's `relayAccounts`), as last reported, awake or not. */
	readonly account?: string;
};

export type RelayInput = {
	/** The user's machines, the primary first, then in the order they were paired. */
	readonly machines: readonly RelayMachine[];
	/** The chat's machine (where its work is: src/agent-do.ts `workMachine`); unknown for a request no chat is known for. */
	readonly chat?: string;
	readonly primary?: string;
	/** The machine that last answered this chat's relayed requests, and on which account. */
	readonly sticky?: { readonly machine: string; readonly account?: string };
};

/**
 * The machines to try for one relayed request, in order. The machine that answered last stays first while it serves,
 * since switching accounts loses the provider's prompt cache and its encrypted reasoning replay. Then the chat's own
 * machine, the primary, and any other machine that serves the model, those on the same account as the chat had (else
 * as its machine or the primary has) first. A machine that may not relay is never among them. After these, the API
 * chain answers (src/runner/relay-provider.ts).
 */
export function relayOrder(input: RelayInput): string[] {
	const usable = (id: string | undefined) => (id === undefined ? undefined : input.machines.find((m) => m.id === id && m.relay && m.serves));
	const accountOf = (id: string | undefined) => (id === undefined ? undefined : input.machines.find((m) => m.id === id)?.account);
	const order: string[] = [];
	for (const id of [input.sticky?.machine, input.chat, input.primary]) {
		if (id !== CLOUD_RUNNER && usable(id) !== undefined && !order.includes(id!)) order.push(id!);
	}
	const account = input.sticky?.account ?? accountOf(input.chat) ?? accountOf(input.primary);
	const others = input.machines.filter((m) => m.relay && m.serves && m.id !== CLOUD_RUNNER && !order.includes(m.id));
	const same = (m: RelayMachine) => account !== undefined && m.account === account;
	return [...order, ...others.filter(same).map((m) => m.id), ...others.filter((m) => !same(m)).map((m) => m.id)];
}

/** One of the user's machines as claude_code sees it. */
export type CodeMachine = {
	readonly id: string;
	/** It may run Claude Code (the `claudeCode` cap): a Restricted machine never does. */
	readonly claudeCode: boolean;
	/** Connected now (whether it answers is checked before it is used). */
	readonly online: boolean;
	/** Claude Code's state there, as its hello said; unknown for a runner too old to say. */
	readonly state?: ClaudeCodeState;
};

export type CodeInput = {
	readonly machines: readonly CodeMachine[];
	/** The machine the agent named (`machine`), resolved to an id ("cloud" for the cloud machine); undefined: none named. */
	readonly asked?: string;
	/** The agent named a machine that isn't paired. */
	readonly unknownAsked?: true;
	/** A resume, and the machine its session ran on (undefined: a session from before machines were recorded). */
	readonly resume?: { readonly machine?: string };
	readonly chat?: string;
	readonly primary?: string;
};

/**
 * Where a claude_code call may run: machines to try in order (`try`; each is checked to answer first, and the first
 * that does runs it), or why none may. `only` marks one the call can't leave: the machine named, or a resumed
 * session's (a session lives on the machine that ran it, so its resume fails while that machine sleeps).
 */
export type CodeChoice =
	| { readonly kind: "try"; readonly machines: readonly string[]; readonly only?: "asked" | "resume" }
	| { readonly kind: "refused"; readonly why: "cloud" | "unknown" | "restricted" | "state"; readonly machine?: string; readonly state?: ClaudeCodeState };

/** The machine claude_code used before machines were recorded: every session then ran on the Mac. */
const LEGACY_MACHINE = "mac";

/**
 * The machine a resume runs on is its session's; otherwise the one named, else the chat's machine, the primary, then
 * any machine connected and signed in. Never the cloud machine, and never one without the `claudeCode` cap. Another
 * machine that said it is signed out (or signed in some other way) is passed over unless named, where the call says
 * why (while it is awake; asleep, that it is offline). The chat's machine and the primary are never refused for what
 * their hello said: it is rechecked only every few minutes (a `claude /login` doesn't reach it sooner), so one signed
 * in since would be refused meanwhile. Each is tried after any machine that said it is signed in, and its command
 * checks the login itself, as every call did with one Mac. One too old to say is tried as signed in.
 */
export function claudeCodeOrder(input: CodeInput): CodeChoice {
	const machine = (id: string) => input.machines.find((m) => m.id === id);
	const own = (id: string) => id === input.chat || id === input.primary;
	const pinned = (id: string, only: "asked" | "resume"): CodeChoice => {
		if (id === CLOUD_RUNNER) return { kind: "refused", why: "cloud" };
		const m = machine(id);
		if (m === undefined) return { kind: "refused", why: "unknown", machine: id };
		if (!m.claudeCode) return { kind: "refused", why: "restricted", machine: id };
		// Only while it is up: asleep, the call says so, since its sign-in may be current again by the time it wakes.
		if (!own(id) && m.online && m.state !== undefined && m.state !== "ok") return { kind: "refused", why: "state", machine: id, state: m.state };
		return { kind: "try", machines: [id], only };
	};
	if (input.resume !== undefined) return pinned(input.resume.machine ?? LEGACY_MACHINE, "resume");
	if (input.unknownAsked) return { kind: "refused", why: "unknown" };
	if (input.asked !== undefined) return pinned(input.asked, "asked");
	const fits = (id: string | undefined) => {
		const m = id === undefined || id === CLOUD_RUNNER ? undefined : machine(id);
		return m !== undefined && m.claudeCode && m.online && (m.state === undefined || m.state === "ok");
	};
	const order: string[] = [];
	for (const id of [input.chat, input.primary]) if (fits(id) && !order.includes(id!)) order.push(id!);
	for (const m of input.machines) if (!order.includes(m.id) && m.id !== CLOUD_RUNNER && m.claudeCode && m.online && m.state === "ok") order.push(m.id);
	// Last, the chat's machine and the primary whatever their hello said: their command checks the login live.
	for (const id of [input.chat, input.primary]) {
		const m = id === undefined || id === CLOUD_RUNNER ? undefined : machine(id);
		if (m !== undefined && m.claudeCode && m.online && !order.includes(m.id)) order.push(m.id);
	}
	return { kind: "try", machines: order };
}
