/**
 * Which chat `pt` talks to (docs/threads.md §10): the `--chat` flag and `PI_TERM_CHAT`, an agent found by its name in
 * GET /agents, the prompt that names the chat, and the gate that holds a message back until the server streams the chat
 * asked for. Kept apart from pt.ts, which signs in and connects as soon as it loads, so tests can import it.
 */

/** The main chat's conversation id (pi-durable's root), as state.js has it. */
export const MAIN_CHAT = 1;

/** The commands `pt` knows; with `--chat`, any other first word is the start of a message to send. */
const COMMANDS = new Set(["attach", "send", "status", "runner-token", "revoke-runner"]);

export type Args = {
	readonly command: string;
	readonly args: readonly string[];
	/** The chat asked for: `--chat`, else `PI_TERM_CHAT`; none for the main chat. */
	readonly chat?: string;
};

/**
 * `pt [--chat <chat>] [command] [args]`. The flag goes before the command, or right after `attach` or `send` (before the
 * message, so a message may hold "--chat" itself). With the flag given, words that aren't a command are a message:
 * `pt --chat Writer "draft the intro"` sends it. Without the flag a mistyped command stays an error, never a message.
 */
export function parseArgs(argv: readonly string[], env: { readonly PI_TERM_CHAT?: string } = {}): Args {
	let flag: string | undefined;
	let at = 0;
	const options = () => {
		while (at < argv.length) {
			const word = argv[at];
			if (word === "--chat") {
				const value = argv[at + 1];
				if (value === undefined || value.trim() === "") throw new Error("usage: pt --chat <id|main|new|temp|agent name> …");
				flag = value;
				at += 2;
			} else if (word.startsWith("--chat=")) {
				if (word.slice("--chat=".length).trim() === "") throw new Error("usage: pt --chat <id|main|new|temp|agent name> …");
				flag = word.slice("--chat=".length);
				at += 1;
			} else return;
		}
	};
	options();
	let command = argv[at] ?? "attach";
	let rest = argv.slice(at + 1);
	if (command === "attach" || command === "send") {
		at += 1;
		options();
		rest = argv.slice(at);
	} else if (!COMMANDS.has(command) && flag !== undefined) {
		command = "send";
		rest = argv.slice(at);
	}
	const fromEnv = env.PI_TERM_CHAT?.trim();
	const chat = flag?.trim() ?? (fromEnv ? fromEnv : undefined);
	return { command, args: rest, ...(chat === undefined ? {} : { chat }) };
}

/** What a `--chat` value names. */
export type ChatTarget = "main" | { readonly new: "thread" | "temp" } | { readonly id: number } | { readonly name: string };

/**
 * A `--chat` (or `/chat`) value: `main`, `new` (a new thread), `temp` (a new temporary chat) and a number (a chat's id)
 * come first, in that order and in any case; anything else is an agent's name. An agent named "temp" or "42" is
 * reached by its chat's id.
 */
export function chatTarget(value: string): ChatTarget {
	const text = value.trim();
	const lower = text.toLowerCase();
	if (lower === "main") return "main";
	if (lower === "new") return { new: "thread" };
	if (lower === "temp") return { new: "temp" };
	if (/^\d+$/.test(text)) {
		const id = Number(text);
		// The server shows the main chat for `?c=0` without saying so, which the gate would wait on forever.
		if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`no chat has id ${text}`);
		return id === MAIN_CHAT ? "main" : { id };
	}
	return { name: text };
}

/** An agent as GET /agents lists it (the fields `pt` reads). */
export type AgentRow = {
	readonly id: string;
	readonly conversationId: number;
	readonly name: string;
	readonly avatar?: string;
	readonly purpose?: string;
	readonly model?: { readonly provider: string; readonly modelId: string };
	readonly status?: "active" | "paused";
	readonly pausedReason?: string;
	readonly dailyUsd?: number | null;
	readonly runsPerDay?: number | null;
	readonly today?: { readonly usd: number; readonly runs: number; readonly overLimit?: boolean };
	readonly deletedAt?: number;
};

const PAUSED_BY: Record<string, string> = { user: "by you", main: "by Main", cap: "over today's limit", failures: "after failed runs" };

/** "paused by you", or "active". */
export function agentState(agent: AgentRow): string {
	if (agent.status !== "paused") return "active";
	const why = agent.pausedReason === undefined ? undefined : PAUSED_BY[agent.pausedReason];
	return why === undefined ? "paused" : `paused ${why}`;
}

/** The agents named in an error, one a line: "✍️ Writer (active)". */
function named(agents: readonly AgentRow[]): string {
	if (agents.length === 0) return "you have no agents";
	return agents.map((agent) => `  ${agent.avatar ? `${agent.avatar} ` : ""}${agent.name} (${agentState(agent)})`).join("\n");
}

/**
 * The live agent with this name, in any case (names are unique among live agents in any case, docs/threads.md §18.14
 * PR 5). A paused one is found: the user can still chat with it. None, or more than one, is an error that lists them.
 */
export function resolveAgent(name: string, agents: readonly AgentRow[]): AgentRow {
	const live = agents.filter((agent) => agent.deletedAt === undefined);
	const wanted = name.trim().toLowerCase();
	const found = live.filter((agent) => agent.name.trim().toLowerCase() === wanted);
	if (found.length === 1) return found[0];
	if (found.length > 1) throw new Error(`more than one agent is called "${name}"; use its chat's id (--chat <id>):\n${found.map((a) => `  ${a.name}: --chat ${a.conversationId}`).join("\n")}`);
	throw new Error(`no agent called "${name}". Your agents:\n${named(live)}`);
}

const money = (usd: number) => `$${usd.toFixed(2)}`;

/** `/agents`: one line each, the chat shown marked. */
export function agentLines(agents: readonly AgentRow[], focusId?: number): string[] {
	const live = agents.filter((agent) => agent.deletedAt === undefined);
	if (live.length === 0) return ["no agents yet (make one in the app, or ask Main)"];
	return live.map((agent) => {
		const purpose = (agent.purpose ?? "").replace(/\s+/g, " ").trim();
		const parts = [
			`${agent.conversationId === focusId ? "*" : " "} ${agent.avatar ? `${agent.avatar} ` : ""}${agent.name}`,
			agentState(agent),
			agent.model ? `${agent.model.provider}/${agent.model.modelId}` : undefined,
			agent.today ? `${money(agent.today.usd)}${agent.dailyUsd == null ? "" : ` of ${money(agent.dailyUsd)}`} · ${agent.today.runs} run${agent.today.runs === 1 ? "" : "s"} today` : undefined,
			purpose ? (purpose.length > 60 ? `${purpose.slice(0, 59)}…` : purpose) : undefined,
		];
		return parts.filter((part) => part !== undefined).join("  ·  ");
	});
}

/** The chat a socket watches, as state.js keeps it. */
type Focus = { readonly focusId?: number; readonly focus?: { readonly kind: string; readonly title: string } };

/** The chat's name for the prompt and status line: "Main", an agent's or thread's name, "Temp chat". */
export function chatLabel(state: Focus): string {
	const focus = state.focus ?? { kind: "main", title: "" };
	if (focus.kind === "main" || (state.focusId ?? MAIN_CHAT) === MAIN_CHAT) return "Main";
	if (focus.kind === "temp") return "Temp chat";
	return focus.title.trim() || `Chat ${state.focusId}`;
}

/** The prompt, naming the chat the next line goes to: "Writer › ". */
export function promptFor(state: Focus): string {
	return `${chatLabel(state)} › `;
}

/** How to connect for a chat: the `?c=` query (a chat by id), or an `open` to send once connected (a new one). */
export function connectPlan(target: "main" | { readonly new: "thread" | "temp" } | { readonly id: number }): { readonly query: string; readonly open?: { readonly new: "thread" | "temp" } } {
	if (target === "main") return { query: "" };
	if ("new" in target) return { query: "", open: { new: target.new } };
	return { query: `?c=${target.id}` };
}

/** What the gate says of a frame: keep waiting, the chat asked for is streaming (its snapshot is in), or it won't be. */
export type GateStep = { readonly step: "wait" } | { readonly step: "ready"; readonly conversationId: number } | { readonly step: "fail"; readonly reason: string };

/**
 * Holds a message back until the server streams the chat asked for, so `pt --chat Writer "…"` never lands in another.
 * The server announces the chat it streams with `opened`, then sends its snapshot. Asked for by id (`?c=`), one it
 * can't show (deleted, not the user's) is an `error` and then `opened` for the main chat; a new chat's `open` that
 * fails is an `error` with that open's requestId. Ready only once `opened` names the chat asked for and its snapshot
 * has come; the main chat's snapshot, sent first on connecting, never counts for another chat.
 */
export class OpenGate {
	private matched: number | undefined;
	private error: string | undefined;
	private done: GateStep | undefined;
	private readonly want: { readonly main: true } | { readonly id: number } | { readonly new: "thread" | "temp"; readonly requestId: string };

	constructor(want: { readonly main: true } | { readonly id: number } | { readonly new: "thread" | "temp"; readonly requestId: string }) {
		this.want = want;
	}

	frame(message: { readonly type: string; readonly conversationId?: number; readonly requestId?: string; readonly kind?: string; readonly title?: string; readonly message?: string }): GateStep {
		if (this.done !== undefined) return this.done;
		const want = this.want;
		if (message.type === "error") {
			if ("new" in want && message.requestId === want.requestId) return this.settle({ step: "fail", reason: message.message ?? "can't open that chat" });
			if (message.requestId === undefined) this.error = message.message;
			return { step: "wait" };
		}
		if (message.type === "opened") {
			if ("main" in want) return { step: "wait" };
			if ("new" in want) {
				if (message.requestId !== want.requestId) return { step: "wait" };
				if (message.kind !== want.new) return this.settle({ step: "fail", reason: this.error ?? `the server opened a ${message.kind ?? "main"} chat, not a new ${want.new === "temp" ? "temporary chat" : "thread"}` });
				this.matched = message.conversationId;
				return { step: "wait" };
			}
			if (message.conversationId !== want.id) return this.settle({ step: "fail", reason: this.error ?? `chat ${want.id} isn't open (the server showed chat ${message.conversationId ?? MAIN_CHAT})` });
			this.matched = want.id;
			return { step: "wait" };
		}
		if (message.type === "snapshot") {
			const id = message.conversationId ?? MAIN_CHAT;
			if ("main" in want) return id === MAIN_CHAT ? this.settle({ step: "ready", conversationId: MAIN_CHAT }) : { step: "wait" };
			if (this.matched !== undefined && id === this.matched) return this.settle({ step: "ready", conversationId: id });
		}
		return { step: "wait" };
	}

	/** Settled: ready or failed, and every frame after says the same. */
	get settled(): boolean {
		return this.done !== undefined;
	}

	private settle(step: GateStep): GateStep {
		this.done = step;
		return step;
	}
}
