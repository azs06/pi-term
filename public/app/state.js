// Client-side conversation state, built from the AgentDO's client protocol (snapshot + pi-durable agent events).
// Plain JavaScript so the browser loads it without a build step; the `pt` CLI imports the same file.

/**
 * @typedef {{ type: string, text?: string, thinking?: string, id?: string, name?: string, arguments?: any }} Block
 * @typedef {{ id: number, kind: string, model?: any[], data?: any }} Entry
 * @typedef {{ callId: string, name: string, args?: any, output: string, status: string }} LiveTool
 * @typedef {{ runnerId: string, hostname: string, online: boolean, models: string[] }} Runner
 * @typedef {{
 *   entries: Entry[],
 *   live: any | null,
 *   tools: Map<string, LiveTool>,
 *   busy: boolean,
 *   inbox: { id: number, mode: string }[],
 *   agent: any,
 *   usage: any,
 *   runners: Runner[],
 *   choices: { value: string, label: string, viaMac: boolean, fallbacks?: string[] }[],
 *   notices: { level: "info" | "error", text: string, at: number }[],
 *   memorySpend: number,
 *   pendingReactions: { key: string, entry: number, emoji: string, on: boolean }[],
 *   focusId: number,
 *   focus: { kind: "main" | "thread", title: string },
 *   conversations: { id: number, kind: string, title: string, model?: { provider: string, modelId: string }, updatedAt: number, pinned: boolean, busy: boolean }[],
 * }} State
 */

/** The main chat's conversation id (pi-durable's root): what a client watches unless it opens another. */
export const MAIN_CONVERSATION = 1;

/** @returns {State} */
export function emptyState() {
	return { entries: [], live: null, tools: new Map(), busy: false, inbox: [], agent: {}, usage: { models: {}, tools: {} }, runners: [], choices: [], notices: [], memorySpend: 0, pendingReactions: [], focusId: MAIN_CONVERSATION, focus: { kind: "main", title: "" }, conversations: [] };
}

/**
 * Whether a frame is about the conversation shown: one that names another (still in flight from before a switch) is
 * not. Frames that name none (an older server, or ones about everything) are.
 */
export function inFocus(state, message) {
	return message.conversationId === undefined || message.conversationId === (state.focusId ?? MAIN_CONVERSATION);
}

/** The reactions offered, quick ones first; the same list as src/reactions.ts, which accepts only these. */
export const REACTIONS = ["👍", "👎", "❤️", "😂", "🎉", "😮", "🙏", "👀", "🔥", "✅", "❌", "💯", "🤔", "😢", "😅", "🙌", "👏", "⭐", "🚀", "💡", "⚠️", "😍", "🤯", "😴", "😎", "☕", "✨", "🐛", "📌", "🤝"];

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function appendEntry(state, entry) {
	if (!entry || state.entries.some((e) => e.id === entry.id)) return;
	state.entries.push(entry);
	state.entries.sort((a, b) => a.id - b.id);
	if (entry.kind === "pt.reaction") dropArrived(state);
}

/** Forget the app's own copies of reactions the server has now recorded. */
function dropArrived(state) {
	const arrived = new Set(state.entries.filter((e) => e.kind === "pt.reaction" && e.data?.key).map((e) => e.data.key));
	state.pendingReactions = (state.pendingReactions ?? []).filter((r) => !arrived.has(r.key));
}

/**
 * Show the user's reaction at once, before the server records it (which waits for the agent's tool round to end while
 * it works). Returns the message to send.
 */
export function addReaction(state, entry, emoji, on) {
	const key = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
	state.pendingReactions = [...(state.pendingReactions ?? []), { key, entry, emoji, on }];
	return { type: "react", entry, emoji, on, key, requestId: key };
}

/** Take back the app's copy of a reaction the server refused. */
export function dropReaction(state, key) {
	state.pendingReactions = (state.pendingReactions ?? []).filter((r) => r.key !== key);
}

function notice(state, level, text) {
	state.notices.push({ level, text, at: Date.now() });
	if (state.notices.length > 20) state.notices.shift();
}

/** Append `delta` to the string at `path` inside `target`, creating it as needed. */
function appendAtPath(target, path, delta) {
	let node = target;
	for (let i = 0; i < path.length - 1; i++) {
		const key = path[i];
		if (node[key] === undefined || node[key] === null) node[key] = typeof path[i + 1] === "number" ? [] : {};
		node = node[key];
	}
	const leaf = path[path.length - 1];
	node[leaf] = (typeof node[leaf] === "string" ? node[leaf] : "") + delta;
}

function applyChange(message, change) {
	const content = message.content;
	switch (change.type) {
		case "text_start":
		case "thinking_start":
		case "toolcall_start":
		case "block":
			content[change.contentIndex] = clone(change.block);
			break;
		case "text_delta":
			content[change.contentIndex].text = (content[change.contentIndex].text ?? "") + change.delta;
			break;
		case "thinking_delta":
			content[change.contentIndex].thinking = (content[change.contentIndex].thinking ?? "") + change.delta;
			break;
		case "toolcall_delta":
			appendAtPath(content[change.contentIndex], change.path, change.delta);
			break;
		case "message":
			return clone(change.message);
	}
	return message;
}

/**
 * Apply one server message to `state` (mutating it) and return it.
 * @param {State} state
 * @param {any} message
 */
export function reduce(state, message) {
	if ((message.type === "snapshot" || message.type === "events" || message.type === "ack") && !inFocus(state, message)) return state;
	if (message.type === "snapshot") {
		const s = message.snapshot;
		const next = emptyState();
		next.entries = [...s.entries];
		next.live = s.generation?.message ? clone(s.generation.message) : null;
		for (const slot of s.tools ?? []) {
			if (slot.status !== "done") next.tools.set(slot.callId, { callId: slot.callId, name: slot.name, output: slot.output ?? "", status: slot.status });
		}
		next.busy = s.run !== undefined;
		next.inbox = [...(s.inbox ?? [])];
		next.agent = s.agent ?? {};
		next.usage = s.usage ?? next.usage;
		next.runners = message.runners ?? [];
		next.choices = message.choices ?? state.choices;
		next.notices = state.notices;
		next.approvals = state.approvals ?? [];
		next.tickers = state.tickers ?? [];
		next.tickerSkew = state.tickerSkew ?? 0;
		next.memorySpend = state.memorySpend ?? 0;
		next.pendingReactions = state.pendingReactions ?? [];
		next.focusId = state.focusId ?? MAIN_CONVERSATION;
		next.focus = state.focus ?? next.focus;
		next.conversations = state.conversations ?? [];
		Object.assign(state, next);
		dropArrived(state);
		return state;
	}
	// The server now streams another conversation (after `open`, `/client?c=`, or a fallback to the main chat): its
	// snapshot follows, and only its frames are kept from here on. Reactions not yet confirmed were for the one before.
	if (message.type === "opened") {
		if (message.conversationId !== state.focusId) state.pendingReactions = [];
		state.focusId = message.conversationId ?? MAIN_CONVERSATION;
		state.focus = { kind: message.kind ?? "main", title: message.title ?? "" };
		return state;
	}
	// The user's threads, as the sidebar lists them.
	if (message.type === "conversations") {
		state.conversations = message.list ?? [];
		const shown = state.conversations.find((c) => c.id === state.focusId);
		if (shown) state.focus = { kind: "thread", title: shown.title };
		return state;
	}
	if (message.type === "runners") {
		state.runners = message.runners;
		if (message.choices) state.choices = message.choices;
		return state;
	}
	if (message.type === "memory_spend") {
		state.memorySpend = message.usd ?? 0;
		return state;
	}
	if (message.type === "approvals") {
		state.approvals = message.pending ?? [];
		return state;
	}
	// Live ticker cards (src/ticker/); the skew turns the server's times into this device's clock.
	if (message.type === "tickers") {
		state.tickers = message.tickers ?? [];
		state.tickerSkew = typeof message.now === "number" ? Date.now() - message.now : 0;
		return state;
	}
	if (message.type === "error") {
		notice(state, "error", message.message);
		return state;
	}
	if (message.type === "notice") {
		notice(state, "info", message.message);
		return state;
	}
	if (message.type !== "events") return state;

	for (const event of message.events) {
		switch (event.type) {
			case "run_start":
				state.busy = true;
				break;
			case "run_end":
				state.busy = false;
				state.live = null;
				break;
			case "message_start":
				if (event.message.role === "assistant") state.live = clone(event.message);
				break;
			case "message_update":
				if (state.live) for (const change of event.changes) state.live = applyChange(state.live, change);
				break;
			case "message_end":
				if (event.entry?.kind === "pi.assistant") state.live = null;
				appendEntry(state, event.entry);
				break;
			case "entry_appended":
				appendEntry(state, event.entry);
				break;
			case "tool_execution_start":
				state.tools.set(event.toolCallId, { callId: event.toolCallId, name: event.toolName, args: event.args, output: "", status: "running" });
				break;
			case "tool_execution_update": {
				const tool = state.tools.get(event.toolCallId);
				if (!tool || !event.output) break;
				if ("set" in event.output) tool.output = event.output.set;
				else tool.output = tool.output.slice(event.output.trimStart ?? 0) + (event.output.append ?? "");
				break;
			}
			case "tool_execution_end":
				state.tools.delete(event.toolCallId);
				appendEntry(state, event.entry);
				break;
			case "inbox_update":
				state.inbox = [...event.items];
				break;
			case "agent_changed":
				state.agent = event.agent;
				break;
			case "usage_changed":
				state.usage = event.usage;
				break;
			case "auto_retry_start":
				notice(state, "info", `Retrying (attempt ${event.attempt}): ${event.errorMessage}`);
				break;
			case "task_failed":
				notice(state, "error", `${event.kind} failed: ${event.message}`);
				break;
			case "submission":
				if (event.record?.status === "unanswered") notice(state, "error", event.record.detail ?? `Not answered (${event.record.reason})`);
				break;
			case "compaction_start":
				notice(state, "info", "Compacting older context…");
				break;
		}
	}
	return state;
}

/** Plain text of a user message's content (a string or text blocks). */
export function userText(message) {
	if (typeof message?.content === "string") return message.content;
	return (message?.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
}

/** Photos in a user message, as data URLs. */
export function userImages(message) {
	if (!Array.isArray(message?.content)) return [];
	return message.content.filter((b) => b.type === "image" && typeof b.data === "string").map((b) => `data:${b.mimeType};base64,${b.data}`);
}

/** Text of a tool result message. */
export function toolResultText(message) {
	return (message?.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
}

/** "12+4|talk: …" lines of the memory view (messages id..id+n-1 as one line) as {id, n, text}. */
export function parseMemoryView(view) {
	return (view ?? "")
		.split("\n")
		.map((line) => line.match(/^(\d+)\+(\d+)\|(.*)$/))
		.filter(Boolean)
		.map(([, id, n, text]) => ({ id: Number(id), n: Number(n), text }));
}

/**
 * The sidebar's Projects rows, each listed once: the user's added projects (GET /projects: the open one first, then in
 * the server's order), then the clones the machines have (/git's repos) and the repos with the agent's PRs (/git's
 * github) that no added project took in. An added GitHub project takes in the first clone of its repo and its PRs,
 * matched by owner/name in any case; a folder never matches.
 * @returns {{ key: string, project?: object, repo?: object, ghProject?: object }[]}
 */
export function projectRows(added, repos, github) {
	const taken = new Set();
	const rows = [...added.filter((p) => p.open), ...added.filter((p) => !p.open)].map((project) => {
		const row = { key: `project:${project.id}`, project };
		if (project.kind !== "github" || !project.repo) return row;
		const name = project.repo.toLowerCase();
		const repo = repos.find((r) => !taken.has(r) && r.github?.toLowerCase() === name);
		const ghProject = github.find((g) => !taken.has(g) && g.repo?.toLowerCase() === name);
		for (const found of [repo, ghProject]) if (found) taken.add(found);
		return { ...row, ...(repo && { repo }), ...(ghProject && { ghProject }) };
	});
	return [
		...rows,
		...repos.filter((repo) => !taken.has(repo)).map((repo) => ({ key: repo.path, repo })),
		...github.filter((ghProject) => !taken.has(ghProject)).map((ghProject) => ({ key: `github:${ghProject.repo}`, ghProject })),
	];
}

/**
 * The transcript as display items: user turns, assistant blocks, and tool calls paired with their results.
 * @param {State} state
 */
export function transcript(state) {
	/** @type {any[]} */
	const items = [];
	const toolItems = new Map();
	const answering = { key: undefined };
	for (const entry of state.entries) {
		const message = entry.model?.[0];
		if (entry.kind === "pi.user") items.push({ kind: "user", id: entry.id, text: userText(message), images: userImages(message) });
		else if (entry.kind === "pi.assistant" && message) pushAssistant(items, toolItems, message, entry.id, false, answering, state);
		else if (entry.kind === "pi.tool-result" && message) {
			const item = toolItems.get(message.toolCallId);
			if (item) Object.assign(item, { result: toolResultText(message), isError: message.isError, status: "done" });
		} else if (entry.kind === "pi.reset") items.push({ kind: "divider", id: entry.id, text: "New context" });
		else if (entry.kind === "pi.compaction") items.push({ kind: "divider", id: entry.id, text: "Older context summarized" });
		else if (entry.kind === "pt.job-report") items.push({ kind: "job", id: entry.id, title: entry.data?.title ?? "Scheduled job", text: entry.data?.text ?? "", at: entry.data?.at });
		else if (entry.kind === "pt.ticker") items.push({ kind: "ticker", id: entry.id, title: entry.data?.title ?? "Ticker", text: entry.data?.text ?? "", at: entry.data?.at });
		else if (entry.kind === "pt.reminder") items.push({ kind: "job", id: entry.id, title: "Reminder", text: entry.data?.text ?? "", at: entry.data?.at });
		else if (entry.kind === "pt.capture") items.push({ kind: "capture", id: entry.id, text: entry.data?.text ?? "", at: entry.data?.at });
		else if (entry.kind === "pt.github-event")
			items.push({ kind: "github", id: entry.id, title: entry.data?.title ?? "GitHub", text: entry.data?.text ?? "", url: entry.data?.url ?? "", at: entry.data?.at });
	}
	if (state.live) pushAssistant(items, toolItems, state.live, "live", true, answering, state);
	for (const tool of state.tools.values()) {
		const item = toolItems.get(tool.callId);
		if (item) Object.assign(item, { output: tool.output, status: tool.status });
	}
	attachReactions(items, reactions(state));
	return items;
}

/**
 * Reactions by the message they are for: entry id → emoji → who reacted. The user's are `pt.reaction` entries (and the
 * app's own not yet recorded), the agent's its `react` results; a later one replaces an earlier one of the same emoji.
 */
function reactions(state) {
	const byEntry = new Map();
	const set = (entry, emoji, who, on) => {
		// A forgotten reaction keeps its target with its emoji erased: it is gone, not a chip of text.
		if (!Number.isInteger(entry) || !REACTIONS.includes(emoji)) return;
		if (!byEntry.has(entry)) byEntry.set(entry, new Map());
		const emojis = byEntry.get(entry);
		emojis.set(emoji, { ...(emojis.get(emoji) ?? { user: false, agent: false }), [who]: on !== false });
	};
	for (const entry of state.entries) {
		if (entry.kind === "pt.reaction") set(entry.data?.entry, entry.data?.emoji, "user", entry.data?.on);
		const message = entry.model?.[0];
		if (entry.kind === "pi.tool-result" && message?.toolName === "react" && !message.isError) set(message.details?.entry, message.details?.emoji, "agent", message.details?.on);
	}
	for (const r of state.pendingReactions ?? []) set(r.entry, r.emoji, "user", r.on);
	return byEntry;
}

/** Each message's reactions on its item: a user message's on it, a reply's on its last text. */
function attachReactions(items, byEntry) {
	const last = new Map();
	for (const item of items) {
		if (item.kind === "user") last.set(item.id, item);
		else if (item.kind === "assistant" && !item.live) {
			item.entry = Number.parseInt(item.id, 10);
			last.set(item.entry, item);
		}
	}
	for (const [entry, emojis] of byEntry) {
		const item = last.get(entry);
		const shown = [...emojis].filter(([, who]) => who.user || who.agent).map(([emoji, who]) => ({ emoji, ...who }));
		if (item && shown.length > 0) item.reactions = shown;
	}
}

/** A model's name as the picker shows it (`openai/gpt-6.1-sol` → "GPT-6.1 Sol"), else its id. */
export function modelLabel(state, value) {
	return state.choices.find((choice) => choice.value === value)?.label ?? value.slice(value.indexOf("/") + 1);
}

/** The Mac's runner, if it is connected (never another machine standing in for it). */
export function macRunner(state) {
	return state.runners.find((runner) => runner.runnerId === "mac");
}

/**
 * Who will answer the next message: the chosen model itself (`direct`, or `mac` when it runs on the Mac's login), or,
 * when the Mac is asleep or doesn't relay that model, the first fallback (`fallback`, with who stands in and why).
 * The same check the server makes (the Mac is connected and lists the model), so this is what will happen.
 * `state` is a few words for the picker ("Mac asleep"); `why` says it in a sentence.
 * @returns {{ kind: "direct" | "mac" | "fallback", label: string, standIn?: string, why?: string, state?: string }}
 */
export function answerPath(state) {
	const model = state.agent?.model;
	if (!model) return { kind: "direct", label: "default model" };
	const value = `${model.provider}/${model.modelId}`;
	const label = modelLabel(state, value);
	const mac = macRunner(state);
	// Relayed: a picker choice via the Mac, another model of a relayed provider (pt's /model takes any), or one the Mac lists.
	const choice =
		state.choices.find((c) => c.value === value && c.viaMac) ??
		state.choices.find((c) => c.viaMac && c.value.startsWith(`${model.provider}/`)) ??
		(mac?.models?.includes(value) ? state.choices.find((c) => c.viaMac) ?? { fallbacks: [] } : undefined);
	if (choice === undefined) return { kind: "direct", label };
	if (mac?.online && mac.models?.includes(value)) return { kind: "mac", label };
	return mac?.online
		? { kind: "fallback", label, standIn: choice.fallbacks?.[0], why: "your Mac isn't relaying it (is its login current?)", state: "not on Mac" }
		: { kind: "fallback", label, standIn: choice.fallbacks?.[0], why: "your Mac is asleep", state: "Mac asleep" };
}

/** Why a fallback answered, from the reasons the relay gave (src/runner/relay-provider.ts): short, for a divider. */
function fallbackWhy(reasons) {
	const first = String(reasons?.[0] ?? "");
	if (first.includes("no connected runner relays it")) return "the Mac was asleep or not relaying it";
	const detail = first.slice(first.indexOf(": ") + 2).split(" (also tried")[0];
	return detail ? `it failed: ${detail.length > 80 ? `${detail.slice(0, 80)}…` : detail}` : "it failed";
}

function pushAssistant(items, toolItems, message, id, live, answering, state) {
	// Say which model answered where that changes, and why when it stood in for the chosen one (a fallback while the Mac
	// sleeps): from the message itself, so it stays right after the choice changes. An error answered nothing.
	const model = message.provider && message.model ? `${message.provider}/${message.model}` : undefined;
	if (model !== undefined && message.stopReason !== "error") {
		const fallback = message.fallback;
		const key = fallback ? `${model}<${fallback.requested}` : model;
		if (key !== answering.key && (answering.key !== undefined || fallback)) {
			const label = modelLabel(state, model);
			const text = fallback ? `${label} answered for ${modelLabel(state, fallback.requested)}: ${fallbackWhy(fallback.reasons)}` : `Now answering: ${label}`;
			items.push({ kind: "divider", id: `${id}:model`, text, ...(fallback && { fallback: true }) });
		}
		answering.key = key;
	}
	message.content.forEach((block, index) => {
		if (!block) return;
		const key = `${id}:${index}`;
		if (block.type === "text" && block.text) items.push({ kind: "assistant", id: key, text: block.text, live });
		else if (block.type === "thinking" && block.thinking) items.push({ kind: "thinking", id: key, text: block.thinking, live });
		// A reaction shows on the message it is for, not as work.
		else if (block.type === "toolCall" && block.name === "react") return;
		else if (block.type === "toolCall") {
			const item = { kind: "tool", id: key, callId: block.id, name: block.name, args: block.arguments, status: live ? "pending" : "running", output: "" };
			items.push(item);
			if (block.id) toolItems.set(block.id, item);
		}
	});
	if (message.stopReason === "error" && message.errorMessage) items.push({ kind: "error", id: `${id}:error`, text: message.errorMessage });
}

/** One-line summary of a tool call's arguments. */
export function toolSummary(name, args) {
	if (!args || typeof args !== "object") return name;
	if (name === "bash" && typeof args.command === "string") return args.command;
	if (name === "zoom" && Number.isInteger(args.id)) return `${args.id}+${args.n}`;
	if (name === "date" && Number.isInteger(args.id)) return `message ${args.id}`;
	if (typeof args.path === "string") return args.path;
	const first = Object.values(args).find((v) => typeof v === "string");
	return typeof first === "string" ? first : name;
}

const TOOL_PHRASES = [
	[["bash"], (n) => `ran ${n} command${n === 1 ? "" : "s"}`],
	[["read"], (n) => `read ${n} file${n === 1 ? "" : "s"}`],
	[["write", "edit"], (n) => `edited ${n} file${n === 1 ? "" : "s"}`],
	[["grep", "find", "ls"], (n) => `searched files ${n === 1 ? "once" : `${n} times`}`],
	[["web_search"], (n) => `${n} web search${n === 1 ? "" : "es"}`],
	[["web_fetch"], (n) => `read ${n} web page${n === 1 ? "" : "s"}`],
	[["helper"], (n) => `${n} helper${n === 1 ? "" : "s"}`],
];

/** "Ran 3 commands, read 2 files": a run of tool calls in a line, Amp style. */
export function toolGroupSummary(tools) {
	const counts = new Map();
	for (const tool of tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1);
	const parts = [];
	for (const [names, phrase] of TOOL_PHRASES) {
		const n = names.reduce((sum, name) => sum + (counts.get(name) ?? 0), 0);
		if (n > 0) parts.push(phrase(n));
		for (const name of names) counts.delete(name);
	}
	for (const [name, n] of counts) parts.push(n === 1 ? `used ${name}` : `used ${name} ${n} times`);
	const text = parts.join(", ");
	const failed = tools.filter((t) => t.status === "done" && t.isError).length;
	return `${text.charAt(0).toUpperCase()}${text.slice(1)}${failed ? ` · ${failed} failed` : ""}`;
}

/** Consecutive tool calls folded into one group item, so the chat reads as prose with one line per burst of work. */
export function groupTools(items) {
	const out = [];
	for (const item of items) {
		const last = out.at(-1);
		if (item.kind === "tool" && last?.kind === "tools") last.tools.push(item);
		else if (item.kind === "tool") out.push({ kind: "tools", id: `group:${item.id}`, tools: [item] });
		else out.push(item);
	}
	for (const group of out) {
		if (group.kind !== "tools") continue;
		group.summary = toolGroupSummary(group.tools);
		group.active = group.tools.some((t) => t.status !== "done");
		group.failed = group.tools.some((t) => t.status === "done" && t.isError);
	}
	return out;
}

/** Total spend across models, in dollars. */
export function totalCost(usage) {
	let total = 0;
	for (const bucket of [usage?.models ?? {}, usage?.tools ?? {}]) for (const u of Object.values(bucket)) total += u?.cost?.total ?? 0;
	return total;
}

/**
 * What the footer shows: this chat's spend so far, by model and on memory's summaries, and how big the last request's
 * context was (its input plus cached tokens), which is what the next turn starts from.
 */
export function meter(state) {
	const models = Object.entries(state.usage?.models ?? {})
		.map(([key, u]) => ({ key, cost: u?.cost?.total ?? 0, input: (u?.input ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0), output: u?.output ?? 0 }))
		.filter((m) => m.cost > 0 || m.input > 0)
		.sort((a, b) => b.cost - a.cost);
	let last;
	for (let i = state.entries.length - 1; i >= 0 && last === undefined; i--) {
		const entry = state.entries[i];
		if (entry.kind === "pi.assistant" && entry.model?.[0]?.usage) last = entry.model[0];
	}
	const u = last?.usage;
	const memory = state.memorySpend ?? 0;
	return {
		total: totalCost(state.usage) + memory,
		models,
		memory,
		context: u ? (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) : undefined,
		lastCost: u?.cost?.total,
		lastModel: last?.provider && last?.model ? `${last.provider}/${last.model}` : undefined,
	};
}

/** "$0.004", "$1.23". */
export function money(dollars) {
	if (!dollars) return "$0";
	return dollars < 0.01 ? `$${dollars.toFixed(4).replace(/0+$/, "")}` : `$${dollars.toFixed(2)}`;
}

/** "980", "18.2k", "1.2M". */
export function tokens(n) {
	if (n < 1000) return String(n);
	if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}
