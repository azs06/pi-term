// Client-side conversation state, built from the AgentDO's client protocol (snapshot + pi-durable agent events).
// Plain JavaScript so the browser loads it without a build step; the `pt` CLI imports the same file.

/**
 * @typedef {{ type: string, text?: string, thinking?: string, id?: string, name?: string, arguments?: any }} Block
 * @typedef {{ id: number, kind: string, model?: any[], data?: any, conversationId?: number, head?: number }} Entry
 * @typedef {{ callId: string, name: string, args?: any, output: string, status: string }} LiveTool
 * @typedef {{ runnerId: string, hostname: string, online: boolean, models: string[], name?: string, primary?: boolean, state?: "online" | "asleep" | "never", os?: string, lastSeenAt?: number, restricted?: boolean, folders?: { path: string, access: "read" | "read-write", note?: string }[], canHostSessions?: boolean }} Runner
 * @typedef {{ machine: string, home: string, work: string, cloud?: true, why: string, stage?: "machine" | "files" | "checkout", pref: "pin" | "fallback" | "pending" | "primary", locked?: "project" | "helper" | "tools", session?: true, unfit?: string[], handoff?: true, relay: Record<string, string | null> }} ChatMachine
 * @typedef {{
 *   entries: Entry[],
 *   live: any | null,
 *   tools: Map<string, LiveTool>,
 *   busy: boolean,
 *   runFailure?: { taskId?: number, reason?: string, detail?: string } | null,
 *   retrying?: { attempt: number, error: string } | null,
 *   inbox: { id: number, mode: string }[],
 *   agent: any,
 *   usage: any,
 *   runners: Runner[],
 *   machine?: ChatMachine | null,
 *   machineOf?: number,
 *   choices: { value: string, label: string, contextWindow?: number, compactsAt?: number, thinkingLevels?: string[], viaMac: boolean, fallbacks?: string[], signIn?: { state: "ok" | "signed-out" | "failing", reason?: string } }[],
 *   notices: { level: "info" | "error", text: string, at: number }[],
 *   memorySpend: number,
 *   pendingReactions: { key: string, entry: number, emoji: string, on: boolean }[],
 *   sending?: Sending[],
 *   focusId: number,
 *   focus: { kind: "main" | "thread" | "temp" | "agent" | "session", title: string, agentId?: string, project?: string },
 *   conversations: { id: number, kind: string, project?: string, title: string, model?: { provider: string, modelId: string }, updatedAt: number, pinned: boolean, busy: boolean, last?: Last }[],
 *   summaries: Summary[],
 *   earlier?: boolean,
 *   historyFrom?: number,
 *   compacting?: number[],
 * }} State
 * @typedef {{ text: string, at: number, from: "user" | "assistant", entryId: number }} Last
 * @typedef {{ requestId: string, conversationId: number, text: string, images: string[], submission?: number, entry?: number }} Sending
 * @typedef {{ id: number, dailyUsd: number | null, runsPerDay: number | null, today?: { usd: number, runs: number, overLimit: boolean, limit?: "runs" | "budget" | "both", bySource?: Record<string, number>, runsLeft?: number | null, resetAt?: number, timeZone?: string } }} AgentLimits
 * @typedef {{ id: string, name: string, avatar: string, color?: string, face?: string, pickerModels?: string[], paused: boolean, pausedReason?: string, schedule?: any, gate?: any, scheduleText?: string, nextAt?: number | null, checking?: boolean, lastRun?: { at: number, outcome: string, cost: number, text?: string } | null } & Omit<AgentLimits, "id"> } SummaryAgent
 * @typedef {{ id: number, kind: "main" | "thread" | "agent" | "session", title: string, updatedAt: number, pinned: boolean, busy: boolean, last?: Last, seen?: number, face?: string, name?: string, avatar?: string, model?: { provider: string, modelId: string }, thinkingLevel?: string, agent?: SummaryAgent, project?: string, handed?: number, session?: { projectId: string, branch: string, pr?: number } }} Summary
 */

/** The main chat's conversation id (pi-durable's root): what a client watches unless it opens another. */
export const MAIN_CONVERSATION = 1;

/** @returns {State} */
export function emptyState() {
	return { entries: [], live: null, tools: new Map(), busy: false, runFailure: null, inbox: [], agent: {}, usage: { models: {}, tools: {} }, runners: [], machine: null, choices: [], plugins: [], notices: [], memorySpend: 0, pendingReactions: [], sending: [], focusId: MAIN_CONVERSATION, focus: { kind: "main", title: "" }, conversations: [], summaries: [] };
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

/**
 * The cursor history is read back from (GET /conversations/<id>/entries?before=): the chat's oldest entry here.
 * @param {Entry[]} entries
 */
export function historyCursor(entries) {
	return entries[0]?.id;
}

function appendEntry(state, entry) {
	if (!entry || state.entries.some((e) => e.id === entry.id)) return;
	state.entries.push(entry);
	state.entries.sort((a, b) => a.id - b.id);
	if (entry.kind === "pt.reaction") dropArrived(state);
}

/**
 * Show the user's message the moment it is sent, before the server places it: the round trip to the agent is long on a
 * phone, and a queued message (sent while a task runs) has no entry until the task's next step. `message` is the
 * submit as sent (it names its chat); `images` are the photos' data URLs. Each copy is settled by its submission, never
 * by its words (another device may send the same): it goes once the server places it, ends it unanswered or refuses it.
 * @param {State} state
 * @param {{ requestId: string, conversationId: number, text: string }} message
 * @param {string[]} [images]
 */
export function addSending(state, message, images = []) {
	if ((state.sending ?? []).some((s) => s.requestId === message.requestId)) return;
	state.sending = [...(state.sending ?? []), { requestId: message.requestId, conversationId: message.conversationId, text: message.text, images }];
}

function dropSending(state, requestId) {
	if (!(state.sending ?? []).some((s) => s.requestId === requestId)) return;
	state.sending = state.sending.filter((s) => s.requestId !== requestId);
}

/** Change one copy, by its requestId; the array is replaced only when it changes (the view compares it by identity). */
function patchSending(state, requestId, change) {
	const copy = (state.sending ?? []).find((s) => s.requestId === requestId);
	if (copy === undefined || Object.entries(change).every(([key, value]) => copy[key] === value)) return;
	state.sending = state.sending.map((s) => (s === copy ? { ...s, ...change } : s));
}

/**
 * An ack names a copy's submission and what it was when acked (src/clients.ts): never answered, it goes; placed, it
 * goes once its entry is shown (the ack may come before the events that carry it). A replayed submit the server already
 * had is answered with its existing submission and no events, so this is the only word of what became of it.
 * @param {State} state
 * @param {{ requestId: string, submissionId?: number, status?: string, entry?: number }} ack
 */
function ackSending(state, ack) {
	if (typeof ack.submissionId !== "number") return;
	if (ack.status === "unanswered") return dropSending(state, ack.requestId);
	patchSending(state, ack.requestId, { submission: ack.submissionId, ...(typeof ack.entry === "number" && { entry: ack.entry }) });
	settleSending(state);
}

function settleSending(state) {
	for (const copy of state.sending ?? []) {
		if (copy.conversationId === state.focusId && copy.entry !== undefined && state.entries.some((e) => e.id === copy.entry)) dropSending(state, copy.requestId);
	}
}

/**
 * A snapshot of the chat shown says what became of its copies while this page wasn't listening (offline, or another
 * chat shown): one whose submission is known and not in the queue was placed (its entry is in the snapshot) or ended.
 * One not yet acked is settled by its ack. (A snapshot taken just before a submit was admitted, whose ack overtakes it,
 * drops that copy too early; the message then shows when it is placed, as it did before copies.)
 * @param {State} state
 */
function checkSending(state) {
	settleSending(state);
	for (const copy of state.sending ?? []) {
		if (copy.conversationId === state.focusId && copy.submission !== undefined && !state.inbox.some((item) => item.id === copy.submission)) dropSending(state, copy.requestId);
	}
}

/**
 * @param {State} state
 * @param {(conversationId: number) => boolean} gone
 */
export function forgetSending(state, gone) {
	if (!(state.sending ?? []).some((s) => gone(s.conversationId))) return;
	state.sending = state.sending.filter((s) => !gone(s.conversationId));
}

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

export function dropReaction(state, key) {
	state.pendingReactions = (state.pendingReactions ?? []).filter((r) => r.key !== key);
}

function notice(state, level, text) {
	state.notices.push({ level, text, at: Date.now() });
	if (state.notices.length > 20) state.notices.shift();
}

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
 * A page of the chat's history (GET /conversations/<id>/entries) comes in before its oldest entry, for the chat it is
 * of only. `more`: whether the server holds older entries still; without, the chat is whole from its start here.
 * @param {State} state
 * @param {number} conversationId
 * @param {{ entries: Entry[], more: boolean }} page
 * @param {number} [before] the cursor it was asked from (historyCursor): a page that no longer joins is dropped
 */
export function readEarlier(state, conversationId, page, before) {
	if (state.focusId !== conversationId) return state;
	// Asked before an entry that is no longer the oldest here (a snapshot came meanwhile, after a reconnect): it would no
	// longer join, and could leave a gap behind it that nothing reads back. Dropped; the button asks again from here.
	if (before !== undefined && historyCursor(state.entries) !== before) return state;
	const first = historyCursor(state.entries) ?? Infinity;
	state.entries = [...page.entries.filter((e) => e.id < first), ...state.entries];
	state.earlier = page.more;
	if (!page.more) state.historyFrom = conversationId;
	return state;
}

/**
 * Apply one server message to `state` (mutating it) and return it.
 * @param {State} state
 * @param {any} message
 */
export function reduce(state, message) {
	// Before the focus check: a copy in a chat left since is checked by its submission when that chat is opened again.
	if (message.type === "ack" && message.requestId) ackSending(state, message);
	if ((message.type === "snapshot" || message.type === "events" || message.type === "ack") && !inFocus(state, message)) return state;
	if (message.type === "snapshot") {
		const s = message.snapshot;
		const next = emptyState();
		// Older entries read since (readEarlier) stay: the snapshot, sent again on every reconnect, has only its newest.
		const first = s.entries[0]?.id;
		// Only when what is held joins onto the snapshot (holds its first entry): else they would show with a gap between.
		const held = message.truncated > 0 ? state.entries.filter((e) => e.conversationId === message.conversationId) : [];
		const older = held.some((e) => e.id === first) ? held.filter((e) => e.id < first) : [];
		next.entries = [...older, ...s.entries];
		// Whether the server holds entries before the oldest here (the snapshot left them out, and none read reach the start).
		next.earlier = message.truncated > 0 && !(older.length > 0 && state.historyFrom === message.conversationId);
		next.historyFrom = older.length > 0 ? state.historyFrom : undefined;
		next.live = s.generation?.message ? clone(s.generation.message) : null;
		for (const slot of s.tools ?? []) {
			if (slot.status !== "done") next.tools.set(slot.callId, { callId: slot.callId, name: slot.name, output: slot.output ?? "", status: slot.status });
		}
		next.busy = s.run !== undefined;
		next.runFailure = s.run === undefined && s.runFailure ? clone(s.runFailure) : null;
		next.retrying = s.generation?.retry ? { attempt: s.generation.attempt, error: s.generation.retry.error } : null;
		next.compacting = (s.compactions ?? []).map((compaction) => compaction.taskId);
		next.inbox = [...(s.inbox ?? [])];
		next.agent = s.agent ?? {};
		next.usage = s.usage ?? next.usage;
		next.runners = message.runners ?? [];
		severalNow = severalMachines(next.runners);
		// The chat's machine (its `machine` frame) comes after its snapshot; one already here for it stays.
		next.machine = state.machineOf === message.conversationId ? state.machine : null;
		next.machineOf = state.machineOf === message.conversationId ? state.machineOf : undefined;
		next.choices = message.choices ?? state.choices;
		next.plugins = message.plugins ?? state.plugins ?? [];
		learnPluginLabels(next.plugins);
		next.notices = state.notices;
		next.approvals = state.approvals ?? [];
		next.tickers = state.tickers ?? [];
		next.task = state.task ?? null;
		next.tickerSkew = state.tickerSkew ?? 0;
		next.memorySpend = state.memorySpend ?? 0;
		next.pendingReactions = state.pendingReactions ?? [];
		next.sending = state.sending ?? [];
		next.focusId = state.focusId ?? MAIN_CONVERSATION;
		next.focus = state.focus ?? next.focus;
		next.conversations = state.conversations ?? [];
		next.summaries = state.summaries ?? [];
		Object.assign(state, next);
		dropArrived(state);
		checkSending(state);
		return state;
	}
	// The server now streams another conversation (after `open`, `/client?c=`, or a fallback to the main chat): its
	// snapshot follows, and only its frames are kept from here on. Reactions not yet confirmed were for the one before.
	if (message.type === "opened") {
		if (message.conversationId !== state.focusId) {
			state.pendingReactions = [];
			// The last chat's machine isn't this one's: its own frame follows the snapshot.
			state.machine = null;
			state.machineOf = undefined;
		}
		state.focusId = message.conversationId ?? MAIN_CONVERSATION;
		state.focus = { kind: message.kind ?? "main", title: message.title ?? "", ...(message.agentId === undefined ? {} : { agentId: message.agentId }), ...(message.project === undefined ? {} : { project: message.project }) };
		return state;
	}
	if (message.type === "conversations") {
		state.conversations = message.list ?? [];
		const shown = state.conversations.find((c) => c.id === state.focusId);
		if (shown) state.focus = { kind: "thread", title: shown.title, ...(shown.project === undefined ? {} : { project: shown.project }) };
		return state;
	}
	// A coding session renamed (here or on another device): its bar's name, if it is the chat shown.
	if (message.type === "renamed") {
		if (message.conversationId === state.focusId && typeof message.title === "string") state.focus = { ...state.focus, title: message.title };
		return state;
	}
	// Every conversation's row in the sidebar, Main's first, with the last thing said (docs/threads.md §4.2): kept live
	// while another is shown, since the socket streams only the one on screen.
	if (message.type === "summaries") {
		state.summaries = message.list ?? [];
		// Main's name as every label says it (mainLabel), from the row that carries it, as its face is.
		mainLabelNow = mainName(state.summaries);
		// An agent renamed (here or elsewhere): its chat's name follows, as a thread's does from `conversations`.
		const shown = state.focus?.kind === "agent" ? state.summaries.find((r) => r.id === state.focusId && r.agent) : undefined;
		if (shown) state.focus = { ...state.focus, title: shown.agent.name };
		return state;
	}
	// Where the chat shown runs its tools, and who relays its models (src/clients.ts ChatMachine): the server's word.
	if (message.type === "machine") {
		if (!inFocus(state, message)) return state;
		state.machine = message.machine ?? null;
		state.machineOf = message.conversationId;
		return state;
	}
	if (message.type === "runners") {
		state.runners = message.runners;
		severalNow = severalMachines(state.runners ?? []);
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
	// What became of each message between agents (src/agents/handoffs.ts): the cards' states.
	if (message.type === "handoffs") {
		state.handoffs = Array.isArray(message.list) ? message.list : [];
		return state;
	}
	// Live ticker cards (src/ticker/) of the chat shown; the skew turns the server's times into this device's clock.
	// Another chat's (in flight from before a switch) would pin its cards here.
	if (message.type === "tickers") {
		if (!inFocus(state, message)) return state;
		state.tickers = message.tickers ?? [];
		state.tickerSkew = typeof message.now === "number" ? Date.now() - message.now : 0;
		return state;
	}
	// The chat's task card (src/contracts/), or none.
	if (message.type === "task") {
		if (inFocus(state, message)) state.task = message.task ?? null;
		return state;
	}
	if (message.type === "error") {
		notice(state, "error", message.message);
		if (message.requestId) dropSending(state, message.requestId);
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
				state.runFailure = null;
				state.retrying = null;
				break;
			case "run_end":
				state.busy = false;
				state.live = null;
				state.retrying = null;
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
				state.retrying = { attempt: event.attempt, error: event.errorMessage };
				break;
			case "auto_retry_end":
				state.retrying = null;
				break;
			case "task_failed":
				// A failed compaction ends the run that waited for it, which says so itself (`submission`).
				// A failed run is said in the chat, on its own row.
				if (event.kind !== "pi.compaction" && event.kind !== "pi.generation") notice(state, "error", `${event.kind} failed: ${event.message}`);
				if (event.kind === "pi.generation") state.runFailure = { taskId: event.taskId, reason: "faulted", detail: event.message };
				break;
			case "submission":
				if (event.record?.status === "unanswered") {
					const inChat = event.record.type !== "write" && event.record.reason !== "stale";
					if (!inChat || HIDDEN_FAILURES.has(event.record.reason)) notice(state, "error", event.record.detail ?? `Not answered (${event.record.reason})`);
					if (inChat) {
						state.runFailure = {
							...(state.runFailure?.taskId !== undefined ? { taskId: state.runFailure.taskId } : {}),
							reason: event.record.reason,
							...(event.record.detail === undefined ? {} : { detail: event.record.detail }),
						};
					}
				}
				// Placed (its entry comes in the same batch, before this) or never answered: the app's copy goes. Queued, it
				// stays, its submission known (a snapshot checks it against the queue).
				if (event.record?.requestId && event.record.status !== "queued") dropSending(state, event.record.requestId);
				else if (event.record?.requestId) patchSending(state, event.record.requestId, { submission: event.record.id });
				break;
			case "compaction_start":
				state.compacting = [...(state.compacting ?? []), event.taskId];
				break;
			case "compaction_end":
				state.compacting = (state.compacting ?? []).filter((taskId) => taskId !== event.taskId);
				break;
		}
	}
	settleSending(state);
	return state;
}

export function userText(message) {
	if (typeof message?.content === "string") return message.content;
	return (message?.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("");
}

export function userImages(message) {
	if (!Array.isArray(message?.content)) return [];
	return message.content.filter((b) => b.type === "image" && typeof b.data === "string").map((b) => `data:${b.mimeType};base64,${b.data}`);
}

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

/** @param {State} state */
export function transcript(state) {
	/** @type {any[]} */
	const items = [];
	const toolItems = new Map();
	const answering = { key: undefined };
	// What the host wrote beside each agent's message to Main (src/agents/reports.ts), by the message's ref: its card's.
	const reports = new Map(state.entries.filter((entry) => entry.kind === "pt.agent-report" && typeof entry.data?.ref === "string").map((entry) => [entry.data.ref, entry.data]));
	const main = (state.focusId ?? MAIN_CONVERSATION) === MAIN_CONVERSATION;
	for (const entry of state.entries) {
		const message = entry.model?.[0];
		const sent = entry.kind === "pi.user" ? agentMessageFor(userText(message)) : undefined;
		if (sent !== undefined && main && sent.id !== "main") {
			// An agent's message to Main, its answer as often as not: a card with its tile, its words and its chips.
			items.push({ kind: "report", id: entry.id, ...reportOf(sent, reports.get(sent.ref)), ...(typeof message?.timestamp === "number" && { at: message.timestamp }) });
		} else if (sent !== undefined) {
			// A message from another agent or Main (src/agents/messages.ts): theirs, not the user's, as a card.
			items.push({ kind: "agent-message", id: entry.id, name: sent.name, agentId: sent.id, text: sent.text, ref: sent.ref, ...(typeof message?.timestamp === "number" && { at: message.timestamp }) });
		} else if (entry.kind === "pi.user" && briefRequestFor(userText(message)) !== undefined) {
			// pi-term asking Main for an agent's brief (src/agent-do.ts requestBrief): not the user's words, so a folded card.
			const text = userText(message);
			items.push({ kind: "brief", id: entry.id, title: briefRequestTitle(text), text: text.slice(text.indexOf("]") + 1).trim(), ...(typeof message?.timestamp === "number" && { at: message.timestamp }) });
		} else if (entry.kind === "pi.user" && notesRequestMatch(userText(message)) !== undefined) {
			// pi-term asking Main to update a project's notes (src/agent-do.ts): not the user's words, so a folded card.
			const text = userText(message);
			const matched = notesRequestMatch(text);
			items.push({ kind: "brief", id: entry.id, title: `Notes update asked for ${matched.name}`, text: matched.body, ...(typeof message?.timestamp === "number" && { at: message.timestamp }) });
		} else if (entry.kind === "pi.user" && userText(message).startsWith(TASK_CHECK_PREFIX)) {
			// PiTerm carrying a task on (src/contracts/): not the user's words, so a quiet line.
			items.push({ kind: "notice", id: entry.id, text: taskCheckLine(userText(message)) });
		} else if (entry.kind === "pi.user" && userText(message).startsWith(TICK_INPUT_PREFIX)) {
			// An agent's scheduled check (src/jobs/jobs.ts): pi-term's input, not the user's, so a divider with its time.
			items.push({ kind: "divider", id: entry.id, text: tickDivider(userText(message)), starts: true });
		} else if (entry.kind === "pi.user") {
			// The user's words, the tags under them as chips; one tagging this agent from another chat says where from.
			const tagged = mentionFor(userText(message));
			const { text, tags } = splitTags(tagged?.text ?? userText(message));
			items.push({ kind: "user", id: entry.id, text, images: userImages(message), ...(tags.length > 0 && { tags }), ...(tagged && { via: tagged.from }) });
		} else if (entry.kind === "pt.mention-answer" && typeof entry.data?.text === "string") {
			// An agent the user tagged here answered in its own chat (src/agents/mentions.ts): its words, shown as its.
			const sent = { name: String(entry.data.name ?? "Agent"), id: String(entry.data.agentId ?? ""), text: entry.data.text };
			const at = typeof entry.data.at === "number" ? entry.data.at : typeof message?.timestamp === "number" ? message.timestamp : undefined;
			if (main) items.push({ kind: "report", id: entry.id, ...reportOf(sent, { answers: true }), starts: false, ...(at !== undefined && { at }) });
			else items.push({ kind: "agent-message", id: entry.id, name: sent.name, agentId: sent.id, text: sent.text, answers: true, starts: false, ...(at !== undefined && { at }) });
		}
		else if (entry.kind === "pi.assistant" && message) pushAssistant(items, toolItems, message, entry.id, false, answering, state);
		else if (entry.kind === "pi.tool-result" && message) {
			const item = toolItems.get(message.toolCallId);
			if (item) Object.assign(item, { result: toolResultText(message), isError: message.isError, status: "done" });
			// Main's message to an agent: the agent it went to (src/agents/extension.ts), none when it wasn't sent. One sent
			// by id before results named it is that id's.
			if (item?.kind === "agent-ask" && typeof message.details?.agentId === "string") Object.assign(item, { agentId: message.details.agentId, name: String(message.details.agentName ?? "") });
			else if (item?.kind === "agent-ask" && !message.isError && message.details === undefined && typeof item.args.agentId === "string") item.agentId = item.args.agentId;
		} else if (entry.kind === "pi.reset") items.push({ kind: "divider", id: entry.id, text: "New context", starts: true });
		else if (entry.kind === "pi.compaction") items.push({ kind: "divider", id: entry.id, text: "Older context summarized" });
		else if (entry.kind === "pt.job-report") items.push({ kind: "job", id: entry.id, title: entry.data?.title ?? "Scheduled job", text: entry.data?.text ?? "", at: entry.data?.at });
		else if (entry.kind === "pt.ticker") items.push({ kind: "ticker", id: entry.id, title: entry.data?.title ?? "Ticker", text: entry.data?.text ?? "", at: entry.data?.at });
		else if (entry.kind === "pt.reminder") items.push({ kind: "job", id: entry.id, title: "Reminder", text: entry.data?.text ?? "", at: entry.data?.at });
		// A line pi-term wrote into an agent's chat (a stop, a skip, a pause: src/agents/caps.ts), shown as a quiet line.
		else if (entry.kind === "pt.agent-notice") items.push({ kind: "notice", id: entry.id, text: entry.data?.text ?? "" });
		// How the user answered Main's proposal for an agent (src/agent-do.ts tellMain): pi-term's line, as a notice.
		else if (entry.kind === "pt.agent-answer") items.push({ kind: "notice", id: entry.id, text: entry.data?.text ?? "" });
		else if (entry.kind === "pt.capture") items.push({ kind: "capture", id: entry.id, text: entry.data?.text ?? "", at: entry.data?.at });
		// GitHub's news is Today's (its Recent and Needs attention): Main's chat shows the conversation, not a feed. A
		// coding session's own (its CI, its reviews) stays in its chat.
		else if (entry.kind === "pt.github-event" && main) continue;
		else if (entry.kind === "pt.github-event")
			items.push({
				kind: "github",
				id: entry.id,
				title: entry.data?.title ?? "GitHub",
				text: entry.data?.text ?? "",
				url: entry.data?.url ?? "",
				at: entry.data?.at,
				...(typeof entry.data?.event === "string" && { event: entry.data.event }),
			});
		// A notice from an integration (src/plugins/types.ts): other people's words, folded like a GitHub card.
		else if (entry.kind === "pt.plugin-event")
			items.push({ kind: "plugin", id: entry.id, title: `${entry.data?.source ?? "Integration"}: ${entry.data?.title ?? ""}`, text: entry.data?.text ?? "", url: entry.data?.url ?? "", at: entry.data?.at });
	}
	if (state.live) pushAssistant(items, toolItems, state.live, "live", true, answering, state);
	if (
		!state.busy &&
		state.runFailure &&
		state.runFailure.reason !== "aborted" &&
		state.runFailure.reason !== "reset" &&
		state.runFailure.reason !== "stale" &&
		!(state.runFailure.reason === "model_error" && hasTrailingError(state))
	) {
		items.push({ kind: "error", id: `run-failure:${state.runFailure.taskId ?? state.runFailure.reason ?? "error"}`, ...explainFailure(state.runFailure.reason, state.runFailure.detail) });
	}
	markLatestError(state, items);
	// The model failed and is asked again by itself: said where its reply will be, until it answers or gives up.
	if (state.retrying && state.busy) items.push({ kind: "notice", id: "retrying", text: `${explainFailure("model_error", state.retrying.error).title}. Trying again (attempt ${state.retrying.attempt})…` });
	// What the user just sent and the server hasn't placed yet (addSending): last, as it will be once placed.
	for (const copy of state.sending ?? []) {
		if (copy.conversationId !== (state.focusId ?? MAIN_CONVERSATION)) continue;
		const { text, tags } = splitTags(copy.text);
		items.push({ kind: "user", id: `sending:${copy.requestId}`, text, images: copy.images, sending: true, ...(tags.length > 0 && { tags }) });
	}
	for (const tool of state.tools.values()) {
		const item = toolItems.get(tool.callId);
		if (item) Object.assign(item, { output: tool.output, status: tool.status });
	}
	followAgents(items, state.summaries ?? []);
	followHandoffs(items, state.handoffs ?? [], state.focusId ?? MAIN_CONVERSATION);
	attachReactions(items, reactions(state));
	return items;
}

/**
 * A report card's item: the agent's name, id and words, and what the host wrote beside them (none for a message from
 * before it did): whether it answers Main's request, its integrations' hosts, and its chips.
 * @param {{ name: string, id: string, text: string }} sent
 * @param {any} report
 */
function reportOf(sent, report) {
	const hosts = Array.isArray(report?.hosts) ? report.hosts.filter((host) => typeof host === "string") : [];
	const sources = (Array.isArray(report?.sources) ? report.sources : [])
		.filter((each) => typeof each?.title === "string" && typeof each.url === "string" && linkTo(each.url, hosts) !== undefined)
		.slice(0, 5)
		.map((each) => ({ source: String(each.source ?? ""), title: each.title, ...(typeof each.figure === "string" && { figure: each.figure }), url: linkTo(each.url, hosts) }));
	return { name: sent.name, agentId: sent.id, text: sent.text, answers: report?.answers === true, hosts, sources };
}

/**
 * Main's messages to agents and their reports, as the agent is now (the sidebar's row): named as it is called now, with
 * its tile and its chat (none once it is deleted). A message, once sent, is answered when a message from that agent
 * comes in after it, else working while its chat has a run going.
 * @param {any[]} items
 * @param {Summary[]} summaries
 */
function followAgents(items, summaries) {
	items.forEach((item, index) => {
		if ((item.kind !== "agent-ask" && item.kind !== "report" && item.kind !== "agent-message") || item.agentId === undefined) return;
		if (item.kind === "agent-message" && item.agentId === "main") {
			const row = summaries.find((each) => each.kind === "main");
			if (row) Object.assign(item, { name: mainName(summaries), chat: MAIN_CONVERSATION, tile: mainTile(summaries) });
			return;
		}
		const row = summaries.find((each) => each.agent?.id === item.agentId);
		if (row?.agent) Object.assign(item, { name: row.agent.name, chat: row.id, tile: { name: row.agent.name, avatar: row.agent.avatar, ...(row.agent.color && { color: row.agent.color }), ...(row.agent.face && { face: row.agent.face }) } });
		if (item.kind !== "agent-ask") return;
		item.answered = items.slice(index + 1).some((later) => (later.kind === "report" || later.kind === "agent-message") && later.agentId === item.agentId);
		item.working = !item.answered && row?.busy === true;
	});
}

/**
 * Each message between agents with what became of it (the `handoffs` frame, src/agents/handoffs.ts): Main's or an
 * agent's sending step by its tool call (a handoff's id is `<conversation>:<call>`), and a message that came in by the
 * ref its header shows.
 * @param {any[]} items
 * @param {{ id: string }[]} handoffs
 * @param {number} conversationId
 */
function followHandoffs(items, handoffs, conversationId) {
	if (handoffs.length === 0) return;
	const byId = new Map(handoffs.map((each) => [each.id, each]));
	for (const item of items) {
		const id = item.kind === "agent-ask" && item.callId ? `${conversationId}:${item.callId}` : item.kind === "agent-message" ? item.ref : undefined;
		const handoff = id === undefined ? undefined : byId.get(id);
		if (handoff) item.handoff = handoff;
	}
}

/**
 * A handoff as its card says it: its state in a word or two, whether that is a failure (`tone`), the reason under it
 * when there is one, and what the user can do. Delivered is not completed: "delivered" says only that it is in the
 * other chat. One that never reached the other chat says so.
 * @param {{ status?: string, wait?: string, reached?: boolean, reason?: string, result?: string, deadline?: number } | undefined} handoff
 * @param {number} [now]
 * @returns {{ label: string, tone?: "danger" | "waiting" | "done", detail: string, canCancel: boolean, canRetry: boolean } | undefined}
 */
export function handoffState(handoff, now = Date.now()) {
	if (!handoff?.status) return undefined;
	const reason = String(handoff.reason ?? "");
	const until = Number.isFinite(handoff.deadline) ? ` Kept until ${nearTime(handoff.deadline, now)}, then it expires.` : "";
	switch (handoff.status) {
		case "pending": {
			const label = handoff.wait === "limit" ? "waiting for its limit to reset" : handoff.wait === "paused" ? "waiting for it to be resumed" : handoff.wait === "mac" ? "waiting for the Mac" : "sending…";
			return { label, tone: "waiting", detail: handoff.wait ? `Not delivered yet: nothing is in its chat.${handoff.wait === "mac" ? "" : until}` : "", canCancel: Boolean(handoff.wait), canRetry: false };
		}
		case "accepted":
			return { label: "delivered", detail: "", canCancel: false, canRetry: false };
		case "working":
			return { label: "working…", detail: "", canCancel: false, canRetry: false };
		case "completed":
			return { label: "completed", tone: "done", detail: "", canCancel: false, canRetry: false };
		case "failed":
			return { label: "failed", tone: "danger", detail: reason, canCancel: false, canRetry: false };
		case "declined":
			return handoff.reached
				? { label: "declined · left in its chat", tone: "danger", detail: reason, canCancel: false, canRetry: false }
				: { label: "not delivered", tone: "danger", detail: reason, canCancel: false, canRetry: true };
		case "cancelled":
			return { label: "cancelled", tone: "danger", detail: "It was never delivered.", canCancel: false, canRetry: false };
		case "expired":
			return { label: "expired", tone: "danger", detail: reason || "It was never delivered.", canCancel: false, canRetry: false };
		default:
			return undefined;
	}
}

/**
 * Where a link in an agent's report may go: an HTTPS URL on its default port, with no user in it, to one of `hosts`
 * (its integrations' own); its href, or undefined.
 * @param {string} url
 * @param {readonly string[]} hosts
 */
export function linkTo(url, hosts) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		return undefined;
	}
	return parsed.protocol === "https:" && parsed.port === "" && parsed.username === "" && parsed.password === "" && hosts.includes(parsed.hostname) ? parsed.href : undefined;
}

/**
 * A report's words as the card shows them, plain text in pieces: a URL to one of `hosts` is a link (`href`), anything
 * else stays text, a URL to any other host included. A sentence's closing mark after a URL isn't part of it.
 * @param {string} text
 * @param {readonly string[]} hosts
 * @returns {({ text: string } | { text: string, href: string })[]}
 */
export function reportPieces(text, hosts) {
	const pieces = [];
	let from = 0;
	for (const match of String(text).matchAll(/https:\/\/[^\s<>"'`]+/g)) {
		const url = match[0].replace(/[.,;:!?)\]}*_]+$/, "");
		const href = linkTo(url, hosts);
		if (href === undefined) continue;
		if (match.index > from) pieces.push({ text: text.slice(from, match.index) });
		pieces.push({ text: url, href });
		from = match.index + url.length;
	}
	if (from < text.length) pieces.push({ text: text.slice(from) });
	return pieces;
}

/**
 * Whether Main's message to an agent wasn't sent: refused, or for an integration not set up. Not just one with no agent
 * named, which a result from before results named it has too.
 * @param {{ status?: string, isError?: boolean, result?: string, agentId?: string }} item
 */
export function askNotSent(item) {
	return item.status === "done" && (item.isError === true || (item.agentId === undefined && /nothing was sent/.test(item.result ?? "")));
}

/**
 * Why Main's message to an agent wasn't sent, as its opened step says it: for an integration not set up, that in the
 * user's words with its setup chip, not the tool's result (Main's instruction); for a refusal, the result as it is.
 * @param {{ args?: any, isError?: boolean, result?: string }} item
 * @returns {{ text: string, setup?: { id: string, label: string } }}
 */
export function askNotSentBody(item) {
	const integration = typeof item.args?.integration === "string" ? item.args.integration : undefined;
	if (item.isError !== true && integration !== undefined && /isn't set up/.test(item.result ?? "")) {
		const setup = setupChip(`#settings/connectors/${integration}`);
		return { text: `Nothing was sent: ${extensionLabel(integration)} isn't set up.`, ...(setup && { setup }) };
	}
	return { text: item.result ?? "" };
}

/**
 * The step of Main's message to an agent: "Asked Scout: Find posts about…" with its state, "Scout is working…" while it
 * works on it, or the words it wasn't sent with. `who` before it is sent: the agent by its id, or the integration's.
 * @param {{ args?: any, status?: string, isError?: boolean, result?: string, agentId?: string, name?: string, answered?: boolean, working?: boolean }} item
 * @param {Map<string, string>} [names]
 * @returns {{ line: string, state: string }}
 */
export function agentAskView(item, names) {
	const text = typeof item.args?.text === "string" ? item.args.text.trim() : "";
	const first = text.split("\n")[0];
	// Its first words, cut at a word's end.
	const cut = first.slice(0, 60);
	const words = first.length > 60 ? `${(cut.lastIndexOf(" ") > 40 ? cut.slice(0, cut.lastIndexOf(" ")) : cut).replace(/[\s,.;:]+$/, "")}…` : first;
	const integration = typeof item.args?.integration === "string" ? item.args.integration : undefined;
	const who = item.name || names?.get(item.args?.agentId) || (integration ? `the ${extensionLabel(integration)} agent` : String(item.args?.agentId ?? "an agent"));
	if (item.status !== "done") return { line: `Asking ${who}: ${words}`, state: "" };
	// What became of it, when the server says (the `handoffs` frame): the words of the result are a guess next to that.
	const handed = handoffState(item.handoff);
	// An answer that came back says more than "completed" does.
	if (handed && item.handoff.status !== "accepted" && !item.answered) return { line: item.handoff.status === "working" ? `${who} is working…` : `Asked ${who}: ${words}`, state: item.handoff.status === "working" ? "" : handed.label };
	if (askNotSent(item)) return { line: `Asked ${who}: ${words}`, state: "not sent" };
	if (item.working) return { line: `${who} is working…`, state: "" };
	if (item.answered) return { line: `Asked ${who}: ${words}`, state: "answered" };
	// Held for the Mac, or in its chat for its next turn while it is paused or over its limit (src/agent-do.ts sendMessage).
	const result = item.result ?? "";
	return { line: `Asked ${who}: ${words}`, state: /waits for the Mac/.test(result) ? "waiting for the Mac" : /couldn't take it now/.test(result) ? "waits for its next turn" : "" };
}

/**
 * Structured pieces for Main's message to an agent (Rows.tsx AgentAsk): the verb, recipient, collapsed first-line
 * preview, and state in words, matching agentAskView's delivery states while keeping the preview out of the header
 * once opened.
 * @param {{ args?: any, status?: string, isError?: boolean, result?: string, agentId?: string, name?: string, answered?: boolean, working?: boolean }} item
 * @param {Map<string, string>} [names]
 * @returns {{ verb: string, who: string, preview: string, state: string }}
 */
export function agentAskParts(item, names) {
	const text = typeof item.args?.text === "string" ? item.args.text.trim() : "";
	const preview = text.split("\n")[0];
	const integration = typeof item.args?.integration === "string" ? item.args.integration : undefined;
	const who = item.name || names?.get(item.args?.agentId) || (integration ? `the ${extensionLabel(integration)} agent` : String(item.args?.agentId ?? "an agent"));
	if (item.status !== "done") return { verb: "Asking", who, preview, state: "" };
	const handed = handoffState(item.handoff);
	if (handed && item.handoff.status !== "accepted" && !item.answered) return { verb: "Asked", who, preview, state: handed.label };
	if (askNotSent(item)) return { verb: "Asked", who, preview, state: "not sent" };
	if (item.working) return { verb: "Asked", who, preview, state: "working…" };
	if (item.answered) return { verb: "Asked", who, preview, state: "answered" };
	const result = item.result ?? "";
	return { verb: "Asked", who, preview, state: /waits for the Mac/.test(result) ? "waiting for the Mac" : /couldn't take it now/.test(result) ? "waits for its next turn" : "" };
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

/**
 * The agent a brief request to Main is for (src/agent-do.ts `requestBrief`: "[pi-term, not the user: the user asked for
 * a brief for their new agent <name> (<id>), …]"), or undefined for any other message.
 * @param {string} text
 */
export function briefRequestFor(text) {
	const match = /^\[pi-term, not the user: the user asked for (?:a fresh brief for their agent|a brief for their new agent) (.+) \(a[a-z0-9]+\), from /.exec(String(text ?? ""));
	return match?.[1];
}

/**
 * A message from another agent or Main (src/agents/messages.ts `messageHeader`: "[Message from agent <name> (<id>), not
 * from the user · ref <ref>]" and its words): who sent it, its ref, and the words without the header. Undefined for any
 * other text, and for a header cut short.
 * @param {string} text
 * @returns {{ name: string, id: string, ref: string, text: string } | undefined}
 */
export function agentMessageFor(text) {
	const match = /^\[Message from agent (.+) \((main|a[a-z0-9]+)\), not from the user · ref ([^\]\s]+)\]/.exec(String(text ?? ""));
	if (!match) return undefined;
	return { name: match[1], id: match[2], ref: match[3], text: String(text).slice(match[0].length).replace(/^\s+/, "") };
}

/**
 * The line under a message naming what it tagged with "@" (ui/composer/mentions.ts), for the model: an agent (which
 * gets the message in its own chat: src/agents/mentions.ts), a chat, a project, an artifact, a file or a sandbox size.
 * @param {import("./store/types.ts").Mention} mention
 */
export function tagLine(mention) {
	const name = JSON.stringify(mention.label);
	switch (mention.kind) {
		case "agent":
			// The agent's copy carries this line too (word for word, for a forget): it reads right in both chats.
			return `[Tagged agent ${name} (id ${mention.id}): it gets this message in its own chat and does its part there; its answer is shown in this chat too]`;
		case "chat":
			return `[Tagged chat ${name} (chat id ${mention.id})]`;
		case "project":
			return `[Tagged project ${name} (project id ${mention.id}${mention.repo ? `, GitHub ${mention.repo}` : ""})]`;
		case "artifact":
			return `[Tagged artifact ${name} (${mention.what}): ${mention.url}]`;
		case "file":
			return `[Tagged file ${name}: ${mention.path}${mention.machine ? ` on ${mention.machine}` : ""}]`;
		case "sandbox":
			return `[Tagged sandbox ${name}: the user picked the ${mention.size} size of the cloud machine for this message's work; PiTerm starts it at that size by itself with a run's first command; a run already on a machine stays there, and PiTerm says so]`;
	}
}

const TAG_LINE = /^\[Tagged (agent|chat|project|artifact|file|sandbox) ("(?:[^"\\]|\\.)*")[^\n]*\]$/;

/**
 * A user message's words and what it tagged: the tag lines at its end (`tagLine`) come off, as `{ kind, label }`.
 * @param {string} text
 * @returns {{ text: string, tags: { kind: string, label: string }[] }}
 */
export function splitTags(text) {
	const lines = String(text ?? "").split("\n");
	/** @type {{ kind: string, label: string }[]} */
	const tags = [];
	while (lines.length > 0) {
		const match = TAG_LINE.exec(lines[lines.length - 1] ?? "");
		if (!match) break;
		try {
			tags.unshift({ kind: match[1], label: String(JSON.parse(match[2])) });
		} catch {
			break;
		}
		lines.pop();
	}
	return { text: tags.length > 0 ? lines.join("\n").trimEnd() : String(text ?? ""), tags };
}

/** How a message tagging an agent starts in its chat: src/agents/mentions.ts `mentionHeader`, which this must match. */
const MENTION_HEADER_PREFIX = "[The user tagged you in their chat ";

/**
 * A message the user tagged this agent in from another chat (src/agents/mentions.ts `mentionHeader`): the chat it came
 * from and the words, or undefined for any other text.
 * @param {string} text
 */
export function mentionFor(text) {
	const match = /^\[The user tagged you in their chat (.+?), where your answer is shown too(?: \(photos sent with it stayed there\))? · ref ([^\]\s]+)\]/.exec(String(text ?? ""));
	if (!match) return undefined;
	return { from: match[1], text: String(text).slice(match[0].length).replace(/^\s+/, "") };
}

/** How PiTerm's words for a task start: src/contracts/contracts.ts TASK_CHECK_PREFIX, which this must match. */
const TASK_CHECK_PREFIX = "[pi-term, not the user: task check";

/**
 * The line for PiTerm carrying a task on: which automatic turn, or that it took the task up again.
 * @param {string} text
 */
export function taskCheckLine(text) {
	const match = /^\[pi-term, not the user: task check (\d+) of (\d+)\]/.exec(String(text ?? ""));
	return match ? `PiTerm carried the task on (${match[1]} of ${match[2]})` : "PiTerm took the task up again";
}

/** How a scheduled check's input starts: src/jobs/jobs.ts TICK_INPUT_PREFIX, which this must match. */
const TICK_INPUT_PREFIX = "[pi-term, not the user: scheduled check";

/**
 * A scheduled check's divider: "Scheduled check · 14:00", the time from its header ("…, 2026-10-22 14:00 (Zone)]",
 * the deployment's clock), or without one when the header has none.
 * @param {string} text
 */
export function tickDivider(text) {
	const match = /^\[pi-term, not the user: scheduled check, \d{4}-\d{2}-\d{2} (\d{1,2}):(\d{2})/.exec(String(text ?? ""));
	return match ? `Scheduled check · ${Number(match[1])}:${match[2]}` : "Scheduled check";
}

/** How every brief request starts (a sidebar preview cut short still does). */
const BRIEF_REQUEST_PREFIX = "[pi-term, not the user: the user asked for ";

/**
 * A brief request's card title and sidebar preview: a first brief or a refresh, for which agent ("an agent" when a
 * preview is cut before the name ends).
 * @param {string} text
 */
export function briefRequestTitle(text) {
	const name = briefRequestFor(text) ?? "an agent";
	return String(text).startsWith(`${BRIEF_REQUEST_PREFIX}a fresh brief`) ? `Brief refresh asked for ${name}` : `Brief asked for ${name}`;
}

/** How every project-notes update request starts (src/agent-do.ts). */
const NOTES_REQUEST_PREFIX = "[pi-term, not the user: the user asked, from its project page, for the notes on their project ";
const NOTES_REQUEST_RE = /^\[pi-term, not the user: the user asked, from its project page, for the notes on their project (.+?) to be brought up to date\]/;

/** Parse a project-notes update request into its project name and body (preserving brackets inside the project name). */
function notesRequestMatch(text) {
	const raw = String(text ?? "");
	const match = NOTES_REQUEST_RE.exec(raw);
	if (!match) return undefined;
	return { name: match[1], body: raw.slice(match[0].length).trim() };
}

/**
 * The project a notes-update request to Main is for (src/agent-do.ts: "[pi-term, not the user: the user asked, from its
 * project page, for the notes on their project <name> to be brought up to date]"), or undefined for any other message.
 * @param {string} text
 */
export function notesRequestFor(text) {
	return notesRequestMatch(text)?.name;
}

/**
 * A project-notes update request's card title and sidebar preview ("a project" when a preview is cut before the name ends).
 * @param {string} text
 */
export function notesRequestTitle(text) {
	return `Notes update asked for ${notesRequestFor(text) ?? "a project"}`;
}

/** Pull a tagged XML block (`<tag>\n...\n</tag>`) out of a system prompt, restoring its escaped closing tag. */
function extractPromptTag(raw, name) {
	const re = new RegExp(`<${name}>\\r?\\n?([\\s\\S]*?)\\r?\\n?<\\/${name}>`);
	const match = re.exec(raw);
	if (!match) return { value: undefined, rest: raw };
	const value = match[1].replaceAll(`</${name}_>`, `</${name}>`).trim();
	const rest = `${raw.slice(0, match.index)}\n${raw.slice(match.index + match[0].length)}`;
	return { value, rest };
}

function firstProseLine(value) {
	if (typeof value !== "string") return "";
	for (const line of value.split(/\r?\n/)) {
		const trimmed = line.replace(/\s+/g, " ").trim();
		if (trimmed) return trimmed;
	}
	return "";
}

/**
 * A `kind: "brief"` card (Rows.tsx BriefCard): the prompt's raw XML tags become a primary block and collapsible sections.
 * @param {string | undefined} title
 * @param {string} text
 * @param {string} [main]
 * @returns {{
 *   verb: string,
 *   subject: string,
 *   peek: string,
 *   primary?: { label: string, text: string },
 *   sections: { label: string, meta?: string, text: string, instructions?: boolean }[],
 *   fallback?: string,
 * }}
 */
export function briefRequestView(title, text, main = mainLabel()) {
	const fullTitle = String(title ?? "").trim();
	const titleMatch = /^(Brief refresh asked for|Brief asked for|Notes update asked for)\s+(.+)$/.exec(fullTitle);
	const verb = titleMatch ? titleMatch[1] : "";
	const subject = titleMatch ? titleMatch[2] : fullTitle;
	const raw = String(text ?? "").trim();
	/** @type {{ label: string, meta?: string, text: string, instructions?: boolean }[]} */
	const sections = [];

	// Case 1: Agent brief / brief refresh prompt (src/agent-do.ts requestBrief).
	const purposeHit = extractPromptTag(raw, "agent_purpose");
	if (purposeHit.value !== undefined) {
		const briefMetaMatch = /^Its brief now,\s*(which the user wrote,\s*)?from ([^:,]+),\s*to replace:/m.exec(purposeHit.rest);
		const briefHit = extractPromptTag(purposeHit.rest, "agent_brief");
		const notesHit = extractPromptTag(briefHit.rest, "agent_notes");
		if (briefHit.value) {
			const byUser = Boolean(briefMetaMatch?.[1]);
			const date = briefMetaMatch?.[2]?.trim();
			const meta = byUser && date ? `by you · ${date}` : date ? `from ${date}` : "";
			sections.push({ label: "Previous brief", ...(meta && { meta }), text: briefHit.value });
		}
		if (notesHit.value) {
			sections.push({ label: "Agent's notes", text: notesHit.value });
		}
		const instructions = notesHit.rest
			.replace(/^Write a brief for the agent[^\n]*\n?/m, "")
			.replace(/^Its brief now,[^\n]*\n?/m, "")
			.replace(/^Its own notes,[^\n]*\n?/m, "")
			.replace(/\n{3,}/g, "\n\n")
			.trim();
		if (instructions) {
			sections.push({ label: `Instructions sent to ${main}`, text: instructions, instructions: true });
		}
		return {
			verb,
			subject,
			peek: firstProseLine(purposeHit.value),
			primary: { label: "Agent purpose", text: purposeHit.value },
			sections,
		};
	}

	// Case 2: Project notes update prompt (src/agent-do.ts requestProjectNotes).
	const notesHit = extractPromptTag(raw, "project_notes");
	const sessionsHit = extractPromptTag(notesHit.rest, "project_sessions");
	const scopeMatch = /^(Bring your notes on the project [^\n]+? up to date\.)/.exec(sessionsHit.rest.trim());
	if (notesHit.value !== undefined || sessionsHit.value !== undefined || scopeMatch) {
		const notesMetaMatch = /^Its notes now,\s*(last edited by the user|written by the agent) on ([^.]+)\./m.exec(raw);
		if (notesHit.value) {
			const edited = notesMetaMatch?.[1] === "last edited by the user";
			const date = notesMetaMatch?.[2]?.trim();
			const meta = edited && date ? `edited by you · ${date}` : date ? `from ${date}` : "";
			sections.push({ label: "Current notes", ...(meta && { meta }), text: notesHit.value });
		}
		if (sessionsHit.value) {
			const count = sessionsHit.value.split(/\r?\n/).filter((line) => line.trim()).length;
			sections.push({ label: "Coding sessions", meta: count === 1 ? "1 session" : `${count} sessions`, text: sessionsHit.value });
		}
		const scopeText = scopeMatch ? scopeMatch[1] : "";
		const instructions = sessionsHit.rest
			.replace(/^Bring your notes on the project [^\n]+? up to date\.\s*/, "")
			.replace(/^Its notes now,[^\n]*\n?/m, "")
			.replace(/^It has no notes yet\.\n?/m, "")
			.replace(/^Its coding sessions,[^\n]*\n?/m, "")
			.replace(/\n{3,}/g, "\n\n")
			.trim();
		if (instructions) {
			sections.push({ label: `Instructions sent to ${main}`, text: instructions, instructions: true });
		}
		const primary = scopeText ? { label: "Scope", text: scopeText } : undefined;
		return {
			verb,
			subject,
			peek: firstProseLine(scopeText || notesHit.value || raw),
			...(primary && { primary }),
			sections,
		};
	}

	// Fallback for legacy or unexpected brief-kind entries.
	return {
		verb,
		subject,
		peek: firstProseLine(raw),
		sections: [],
		...(raw && { fallback: raw }),
	};
}

/**
 * @param {{ status?: string, result?: string, output?: string }} item
 * @param {string} [main]
 * @returns {{ markdown: string } | { text: string }}
 */
export function askBody(item, main = mainLabel()) {
	const output = item.result ?? item.output ?? "";
	if (output.trim()) return { markdown: output };
	return { text: item.status === "done" ? "(no answer)" : `${main}'s memory is looking…` };
}

/**
 * A coding session card (Main's `coding_session` start or continue): its title, the session it went to (the result's
 * first line is `Session <id> "<title>" (…)`, src/sessions/extension.ts), and its state words.
 * @param {{ args?: any, result?: string, status?: string, isError?: boolean }} item
 * @returns {{ title: string, sessionId?: number, state: string, detail: string, failed?: true }} `failed` also when the
 *   tool answered without an error but started nothing (ask the user whether to add the repo): `detail` is then why
 */
export function sessionCard(item) {
	const result = item.result ?? "";
	// The title is a JSON string, so one with quotes in it reads back whole.
	const named = /^Session (\d+) ("(?:[^"\\]|\\.)*") \(([^)]*)\)/.exec(result);
	let quoted;
	try {
		quoted = named ? String(JSON.parse(named[2])) : "";
	} catch {
		quoted = "";
	}
	const task = typeof item.args?.task === "string" ? item.args.task : typeof item.args?.message === "string" ? item.args.message : "";
	const title = quoted || item.args?.title || task.split("\n")[0].slice(0, 80) || "Coding session";
	const failed = item.status === "done" && (item.isError || !named);
	const state = item.status !== "done" ? "starting…" : failed ? (item.args?.action === "continue" ? "not sent" : "not started") : item.args?.action === "continue" ? "message sent" : /started:/.test(result) ? "started" : "continued";
	return { title, ...(named && !item.isError ? { sessionId: Number(named[1]) } : {}), state, detail: failed ? result : (named?.[3] ?? ""), ...(failed && { failed }) };
}

/**
 * Where a coding session's card says the work went, beside the PR's pill: without the PR the result named, as it stood
 * then ("· PR #7 open" would contradict a pill that says it is merged).
 * @param {string} detail sessionCard's
 */
export function withoutPr(detail) {
	return detail.replace(/, PR #\d+(?: (?:open|merged|closed))?$/, "");
}

/**
 * The pull request a coding session's card shows beside where the work went: none before the session opens one. Once it
 * is merged or closed the session is `settled`, and the card is drawn as done with.
 * @param {{ pr?: number, prState?: string } | undefined} session the card's session, as its project lists it
 * @returns {{ number: number, label: string, tone: "open" | "merged" | "done", settled: "merged" | "closed" | undefined } | undefined}
 */
export function sessionCardPr(session) {
	if (session?.pr === undefined) return undefined;
	const settled = session.prState === "merged" || session.prState === "closed" ? session.prState : undefined;
	const tone = settled === "merged" ? "merged" : settled === "closed" ? "done" : "open";
	return { number: session.pr, label: settled ? `PR #${session.pr} ${settled}` : `PR #${session.pr}`, tone, settled };
}

/**
 * Whether a click on a card in Main's chat that has an Open link (a coding session's, an agent's report) opens what the
 * link names: a plain left click anywhere on the card, as a tap on a phone, where the small "Open" word is a hard target
 * to hit. Not a click that is another control's (a link or button on the card, its own: `onControl`), one a handler already
 * took, one that asks for a new tab or window (the browser's), nor the end of a drag that selected words (`selecting`).
 * @param {{ button: number, defaultPrevented: boolean, metaKey: boolean, ctrlKey: boolean, shiftKey: boolean, altKey: boolean }} click
 * @param {boolean} onControl
 * @param {boolean} selecting
 */
export function tapOpensCard(click, onControl, selecting) {
	if (onControl || selecting || click.defaultPrevented) return false;
	return click.button === 0 && !click.metaKey && !click.ctrlKey && !click.shiftKey && !click.altKey;
}

/**
 * @param {{ status?: string, isError?: boolean, result?: string, output?: string }} item
 */
export function askState(item) {
	if (item.status !== "done") return "asking…";
	if (item.isError) return "no answer";
	const output = item.result ?? item.output ?? "";
	return output.trim() ? "answered" : "no answer";
}

/**
 * Who set an agent's brief and when, under its Brief heading ("From Main · Oct 18", "Edited by you · Oct 18"), or none
 * without one; and whether Main is writing one now (asked since the last one: `briefAskedAt`, src/agent-do.ts). A brief
 * from before the user could write one has no `briefBy` from an old server: only its date is said then.
 * @param {{ brief?: string, briefAt?: number, briefBy?: string, briefAskedAt?: number }} record
 * @returns {{ line?: string, asked: boolean }}
 */
export function agentBriefHead(record) {
	const day = (at) => new Date(at).toLocaleDateString([], { month: "short", day: "numeric" });
	const has = Boolean(record?.brief) && Number.isFinite(record?.briefAt);
	const by = record?.briefBy === "user" ? "Edited by you · " : record?.briefBy === "main" ? `From ${mainLabel()} · ` : "";
	return { ...(has ? { line: `${by}${day(record.briefAt)}` } : {}), asked: Number.isFinite(record?.briefAskedAt) };
}

/**
 * A long text field's count ("3,712 of 4,000 characters"), shown only near its limit (the last tenth) or over it.
 * @param {string | undefined} text
 * @param {number} limit
 * @returns {{ text: string, over: boolean } | undefined}
 */
export function textCount(text, limit) {
	const length = String(text ?? "").trim().length;
	if (length < limit * 0.9) return undefined;
	return { text: `${length.toLocaleString("en-US")} of ${limit.toLocaleString("en-US")} characters`, over: length > limit };
}

/** Notes this full of their limit are nearly full (src/agents/notes.ts NOTES_NEAR). */
export const AGENT_NOTES_NEAR = 0.85;

/**
 * What settings says of an agent's notes that are nearly full, or undefined while they aren't.
 * @param {string | undefined} notes
 */
export function agentNotesNearLine(notes) {
	const length = String(notes ?? "").trim().length;
	if (length < AGENT_LIMITS.notes * AGENT_NOTES_NEAR) return undefined;
	return `Nearly full: ${length.toLocaleString("en-US")} of ${AGENT_LIMITS.notes.toLocaleString("en-US")} characters. Tidy them to make room before the agent has to drop something.`;
}

const NOTES_BY = { agent: "Replaced by the agent", user: "Replaced by your edit", tidy: "Replaced by a tidy", restore: "Replaced by a restore" };

/**
 * A kept version of an agent's notes, as its history lists it: who replaced it and when, and its size.
 * @param {{ at: number, by: string, notes: string }} version
 * @param {number} [now]
 */
export function agentNotesVersionLine(version, now = Date.now()) {
	return `${NOTES_BY[version.by] ?? "Replaced"} · ${nearTime(version.at, now)} · ${version.notes.length.toLocaleString("en-US")} characters`;
}

/**
 * A tidy's preview in a line: how much shorter, and the links it put back.
 * @param {{ before: string, notes: string, restoredLinks?: readonly string[] }} tidy
 */
export function agentNotesTidyLine(tidy) {
	const links = tidy.restoredLinks?.length ?? 0;
	const size = `${tidy.before.length.toLocaleString("en-US")} → ${tidy.notes.length.toLocaleString("en-US")} characters`;
	return links === 0 ? `${size}. Every link is kept.` : `${size}. ${links === 1 ? "1 link the rewrite dropped was" : `${links} links the rewrite dropped were`} put back under Sources.`;
}

const DELIVERY_WORDS = { waiting: "Waiting", started: "Started a run", held: "Waiting for the Mac", skipped: "Skipped", expired: "Expired", failed: "Failed" };

/**
 * What became of an event for one agent (src/agents/events.ts), in a line: "Manager: Started a run",
 * "Growth: Waiting. Growth is paused, and an event can't resume it".
 * @param {{ agentName: string, status: string, reason?: string }} delivery
 */
export function eventDeliveryLine(delivery) {
	return `${delivery.agentName}: ${eventStatusLine(delivery)}`;
}

/** The same without the agent's name, for the agent's own page. */
export function eventStatusLine(delivery) {
	const words = DELIVERY_WORDS[delivery.status] ?? delivery.status;
	const reason = delivery.reason && !delivery.reason.startsWith(delivery.agentName) ? `${delivery.reason[0].toUpperCase()}${delivery.reason.slice(1)}` : delivery.reason;
	return reason ? `${words}. ${reason}.` : words;
}

/** A trigger on whatever its webhook sends (src/agents/events.ts). */
export const ANY_EVENT = "*";
const TRIGGER_TYPE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * What is wrong with an agent's triggers as typed, by field (`trigger-0-type`, `trigger-1-note`), before the server is
 * asked (src/agents/events.ts checkTriggers): none when they can be saved.
 * @param {readonly { source: string, type: string, note: string }[]} triggers
 * @param {readonly { id: string }[]} sources
 * @returns {Record<string, string>}
 */
export function triggerErrors(triggers, sources) {
	/** @type {Record<string, string>} */
	const errors = {};
	const seen = new Set();
	triggers.forEach(({ source, type, note }, index) => {
		const event = `${source}:${type}`;
		if (!sources.some((each) => each.id === source)) errors[`trigger-${index}-type`] = "What sent it is no longer there. Pick another, or remove this.";
		else if (type === "") errors[`trigger-${index}-type`] = "Pick an event.";
		else if (type !== ANY_EVENT && !TRIGGER_TYPE.test(type)) errors[`trigger-${index}-type`] = "Use lowercase letters, digits and . _ - (at most 64).";
		else if (seen.has(event)) errors[`trigger-${index}-type`] = "Another trigger is already on this event.";
		seen.add(event);
		if (note.trim() === "") errors[`trigger-${index}-note`] = "Say what it should do.";
	});
	return errors;
}

/**
 * An event as Settings lists it: its type and source, and what it was about.
 * @param {{ type: string, sourceName: string, subject?: string, text: string, deliveries: readonly unknown[] }} event
 */
export function eventTitle(event) {
	const about = (event.subject || event.text).replace(/\s+/g, " ").trim();
	return `${event.type} · ${event.sourceName}${about ? ` · ${about.length > 80 ? `${about.slice(0, 79)}…` : about}` : ""}`;
}

/** How a request to a webhook is signed, for the page that shows its secret once. */
export const EVENT_SIGNING_NOTE = 'POST JSON {"id", "type", "text", "subject"?, "url"?, "expiresInMinutes"?} with two headers: X-PiTerm-Timestamp (Unix seconds) and X-PiTerm-Signature: sha256= then the hex HMAC-SHA256, keyed with the secret, of the timestamp, a dot, and the body exactly as sent. The same id again is the same event.';

const HEALTH_LABELS = { paused: "Paused", on_demand: "On demand", blocked: "Blocked", partial: "Partial coverage", failing: "Failing", quiet: "Quiet", healthy: "Healthy" };
const HEALTH_TONES = { blocked: "danger", failing: "danger", partial: "warn", quiet: "warn", healthy: "ok" };

/**
 * An agent's week (GET /agents/<id>/health, src/agents/health.ts) as its settings show it: a label and tone for its
 * state, and the figures in words. Execution ("4 runs finished") is a line apart from coverage ("1 useful, 2 nothing
 * new, 1 said nothing"), so a week of runs that saw nothing doesn't read as a good one.
 * @param {any} health
 * @param {number} [now]
 * @returns {{ label: string, tone: string, text: string, rows: { label: string, value: string }[], blocked: string[], observed: string | undefined }}
 */
export function agentHealthView(health, now = Date.now()) {
	const { runs, results } = health;
	const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
	const ran = runs.completed + runs.failed === 0 ? "No runs on its own" : `${plural(runs.completed, "run", "runs")} finished${runs.failed > 0 ? `, ${runs.failed} failed` : ""}`;
	const said = [
		results.useful > 0 ? `${results.useful} useful` : "",
		results.nothingNew > 0 ? `${results.nothingNew} nothing new` : "",
		results.blocked > 0 ? `${results.blocked} blocked` : "",
		results.unsaid > 0 ? `${results.unsaid} it said nothing of` : "",
	].filter(Boolean);
	return {
		label: HEALTH_LABELS[health.state] ?? health.state,
		tone: HEALTH_TONES[health.state] ?? "muted",
		text: health.text,
		rows: [
			{ label: `Spend, ${health.days} days`, value: dollars(health.spendUsd) },
			{ label: "Ran", value: ran },
			{ label: "Came of it", value: said.length > 0 ? said.join(", ") : "Nothing reported" },
			{ label: "Last useful result", value: health.lastUseful ? `${nearTime(health.lastUseful.at, now)}${health.lastUseful.note ? `: ${health.lastUseful.note}` : ""}` : `None in ${health.days} days` },
			{ label: "Sources last checked", value: health.lastSourcesChecked ? nearTime(health.lastSourcesChecked, now) : `Not said in ${health.days} days` },
			...(health.approvalsWaiting > 0 ? [{ label: "Waiting on you", value: plural(health.approvalsWaiting, "approval", "approvals") }] : []),
		],
		blocked: health.dependencies.map((each) => `${each.text[0].toUpperCase()}${each.text.slice(1)}.`),
		observed: health.observation ? `Said ${nearTime(health.observation.at, now)}. Its next run's word replaces this, and it lapses after ${health.days} days.` : undefined,
	};
}

/** @param {string | undefined} brief */
export function agentTextFolds(brief) {
	const text = String(brief ?? "");
	return text.length > 360 || text.split("\n").length > 6;
}

/** A model's name as the picker shows it (`openai/gpt-6.1-sol` → "GPT-6.1 Sol"), else its id. */
export function modelLabel(state, value) {
	return state.choices.find((choice) => choice.value === value)?.label ?? value.slice(value.indexOf("/") + 1);
}

/** The Mac's runner if it is paired, connected or not (check `.online`); never another machine standing in for it. */
export function macRunner(state) {
	return state.runners.find((runner) => runner.runnerId === "mac");
}

/**
 * The user's own machines (every runner but the cloud machine), as the server lists them: the primary first.
 * @param {Runner[]} runners
 */
export function ownMachines(runners) {
	return runners.filter((runner) => runner.runnerId !== "cloud");
}

/**
 * Whether several machines of the user's are paired: only then do the words name machines (as the server's do), since
 * with one it is the Mac, as it always was.
 * @param {Runner[]} runners
 */
export function severalMachines(runners) {
	return ownMachines(runners).length > 1;
}

/**
 * A machine as the app names it: the name the user gave it, else "Mac" for the Mac and "Cloud" for the cloud machine
 * (the Machines list's names before machines had names), else its hostname, else its id.
 * @param {Runner[]} runners
 * @param {string} runnerId
 */
export function machineLabel(runners, runnerId) {
	const runner = runners.find((r) => r.runnerId === runnerId);
	if (runner?.name) return runner.name;
	if (runnerId === "mac") return "Mac";
	if (runnerId === "cloud") return "Cloud";
	return runner?.hostname || runnerId;
}

/**
 * Whether several machines of the user's were paired when the server last listed them: the words of a model's
 * options say "your machines" then, not "the Mac" (modelOptions and signInNote have no state of their own to ask).
 */
let severalNow = false;

/**
 * Where a relayed model's login is, in words: "the Mac" with one machine of the user's, else theirs, or "your machines".
 * `several`: whether several are paired, from the runners the caller reads, else as last listed.
 */
function loginsWhere(runnerId, runners, several = severalNow) {
	if (!several) return "the Mac";
	return runnerId ? machineLabel(runners ?? [], runnerId) : "your machines";
}

/** A provider as the user knows it: what a relayed one is signed in to with `pi` on the Mac, or whose key the server has. */
const PROVIDER_NAMES = { openai: "ChatGPT", "openai-codex": "ChatGPT", zai: "Z.ai", "openai-api": "OpenAI API", anthropic: "Claude", google: "Gemini", mistral: "Mistral", deepseek: "DeepSeek", "opencode-go": "OpenCode Go" };

export function signInBroken(choice) {
	return Boolean(choice?.viaMac && choice.signIn && choice.signIn.state !== "ok");
}

/**
 * The models the user has on, of the server's list: an agent's own when it has a list (`own`, its `pickerModels`, which
 * may name ones off in Settings), else all but those turned off in Settings → Models (`off`). When that leaves none (a
 * key taken away since), the next wider list, so there is always one to pick.
 * @template {{ value: string, off?: boolean }} C
 * @param {C[]} choices
 * @param {readonly string[] | null} [own]
 * @returns {C[]}
 */
export function modelsOn(choices, own) {
	const its = own ? choices.filter((choice) => own.includes(choice.value)) : [];
	if (its.length > 0) return its;
	const on = choices.filter((choice) => !choice.off);
	return on.length > 0 ? on : choices;
}

/**
 * The models a picker offers: those that are on (modelsOn) without the ones whose sign-in on the Mac is broken (until
 * the Mac says otherwise; one that has never said keeps them all), and the current model always, marked `expired` when
 * it is one of those, so no one's choice changes under them. A current model off the list (pt's /model takes any) is added.
 * @param {{ value: string, label: string, viaMac: boolean, off?: boolean, fallbacks?: string[], signIn?: { state: string, reason?: string } }[]} choices
 * @param {string} current `provider/modelId`, or "" for none
 * @param {readonly string[] | null} [own] an agent's own list, for a picker of that agent's
 * @returns {{ value: string, label: string, viaMac: boolean, fallbacks?: string[], signIn?: { state: string, reason?: string }, expired?: boolean }[]}
 */
export function pickerChoices(choices, current, own) {
	const on = new Set(modelsOn(choices, own));
	const shown = choices.flatMap((choice) => {
		if (choice.value === current) return [signInBroken(choice) ? { ...choice, expired: true } : choice];
		return on.has(choice) && !signInBroken(choice) ? [choice] : [];
	});
	if (current && !shown.some((choice) => choice.value === current)) {
		const provider = current.slice(0, current.indexOf("/"));
		const broken = choices.find((choice) => signInBroken(choice) && choice.value.startsWith(`${provider}/`));
		shown.push({ value: current, label: current.slice(current.indexOf("/") + 1), viaMac: false, ...(broken && { viaMac: true, signIn: broken.signIn, expired: true }) });
	}
	return shown;
}

/**
 * For a model whose provider's sign-in on the Mac is broken: why it can't run there, what brings it back, and what the
 * Mac said (fixed words from its check).
 * @param {{ state: string, reason?: string }} signIn
 * @param {string} provider
 * @param {boolean} [several] whether several machines of the user's are paired (answerPath's runners), else as last listed
 */
function signInNote(signIn, provider, several = severalNow) {
	const name = PROVIDER_NAMES[provider] ?? provider;
	const where = loginsWhere(undefined, undefined, several);
	const why = signIn.state === "signed-out" ? `you're signed out of ${name} in pi on ${where}` : `your ${name} sign-in on ${where} has expired`;
	return { why, until: `until you sign in to ${name} again on ${several ? "one of your machines" : "the Mac"} (run \`pi\` and log in)`, ...(signIn.reason && { reason: signIn.reason }), ...(several && { said: "Your machine" }) };
}

/**
 * The server's models as Settings → Models lists them, under their provider's name. Each with who is on it now (`users`:
 * Main and agents, from the sidebar's rows), who keep it when it is turned off, and `broken` when it is not offered for
 * now though on, since its sign-in on the Mac is broken: why, in words.
 * @param {{ value: string, label: string, viaMac: boolean, off?: boolean, signIn?: { state: string, reason?: string } }[]} choices
 * @param {Summary[]} summaries
 */
export function modelGroups(choices, summaries) {
	/** @type {{ name: string, models: { value: string, label: string, on: boolean, users: string[], broken?: string }[] }[]} */
	const groups = [];
	for (const choice of choices) {
		const provider = choice.value.slice(0, choice.value.indexOf("/"));
		const name = PROVIDER_NAMES[provider] ?? provider;
		const users = summaries.filter((row) => (row.kind === "main" || row.agent) && row.model && `${row.model.provider}/${row.model.modelId}` === choice.value).map((row) => row.agent?.name ?? mainLabel());
		const model = { value: choice.value, label: choice.label, on: !choice.off, users, ...(signInBroken(choice) && { broken: signInNote(choice.signIn, provider).why }) };
		const group = groups.find((each) => each.name === name);
		if (group) group.models.push(model);
		else groups.push({ name, models: [model] });
	}
	return groups;
}

/**
 * The options of a model select that isn't the top bar's (an agent's form): pickerChoices, each labelled and with a
 * title that says, for one whose sign-in is broken, what answers instead and how to bring it back.
 * @param {Parameters<typeof pickerChoices>[0]} choices
 * @param {string} current
 * @param {readonly string[] | null} [own] an agent's own list
 * @returns {{ value: string, label: string, title: string }[]}
 */
export function modelOptions(choices, current, own) {
	return pickerChoices(choices, current, own).map((choice) => {
		const standIns = choice.fallbacks?.length ? choice.fallbacks.join(", then ") : "another model";
		if (choice.expired) {
			const note = signInNote(choice.signIn, choice.value.slice(0, choice.value.indexOf("/")));
			return { value: choice.value, label: `${choice.label} · sign-in expired`, title: `${choice.value}: ${note.why}, so ${choice.fallbacks?.[0] ?? "a fallback"} answers ${note.until}` };
		}
		if (choice.viaMac) return { value: choice.value, label: `${choice.label} · ${viaWords()}`, title: `${choice.value}: ${loginTitle(undefined, undefined, standIns)}` };
		return { value: choice.value, label: choice.label, title: choice.value };
	});
}

/** A model's name where it is only read (an agent's settings), marked as the pickers mark it when its sign-in is broken. */
export function modelName(choices, value) {
	const choice = pickerChoices(choices, value).find((each) => each.value === value);
	if (!choice) return "";
	return choice.expired ? `${choice.label} · sign-in expired` : choice.label;
}

/**
 * Main's model as `provider/modelId`, from its row in the `summaries` frame ("" before the rows come). It is what a
 * session started without a model runs on (the server takes the main chat's), whichever chat is shown here: not
 * `state.agent`, the shown chat's. The server sends the rows again when Main's model is changed.
 * @param {Summary[]} summaries
 */
export function mainModel(summaries) {
	const model = /** @type {{ model?: { provider?: unknown, modelId?: unknown } } | undefined} */ (summaries.find((row) => row.kind === "main"))?.model;
	return typeof model?.provider === "string" && typeof model.modelId === "string" ? `${model.provider}/${model.modelId}` : "";
}

/**
 * The model a new coding session is asked to start on, from the project's pick: "" for none, so the POST leaves `model`
 * out and the server starts it on Main's model at Main's thinking level (a `model` sent alone drops the level). A pick
 * no longer offered (gone from the list, turned off in Settings, or its sign-in on the Mac broken) is dropped, and so is
 * one that is Main's model now: asking for it by name would only lose Main's thinking level.
 * @param {string | undefined} pick `provider/modelId`
 * @param {{ value: string, label: string, viaMac: boolean, signIn?: { state: string } }[]} choices
 * @param {string} main Main's model, `provider/modelId`, or "" while not known
 */
export function sessionModel(pick, choices, main) {
	if (!pick || pick === main) return "";
	return pickerChoices(choices, "").some((choice) => choice.value === pick) ? pick : "";
}

/**
 * The options of the card's model select: "" first, Main's model (what a session started without a pick runs on), named
 * when Main's row has said which; then the picker's other models (modelOptions), Main's left out as it is the first.
 * @param {{ value: string, label: string, viaMac: boolean, fallbacks?: string[], signIn?: { state: string, reason?: string } }[]} choices
 * @param {string} main Main's model, `provider/modelId`, or "" while not known
 * @param {string} name what Main is called (mainLabel)
 * @returns {{ value: string, label: string, title: string }[]}
 */
export function sessionModelOptions(choices, main, name) {
	const own = main ? modelOptions(choices, main).find((option) => option.value === main) : undefined;
	const first = own
		? { value: "", label: own.label, title: `${name}'s model (${main}), at ${name}'s thinking level` }
		: { value: "", label: `${name}'s model`, title: `The model ${name}'s chat is on, at its thinking level` };
	return [first, ...modelOptions(choices, "").filter((option) => option.value !== main)];
}

/**
 * The body of POST /projects/:id/sessions: the task, the requestId that makes a retry start one session, and the model
 * only when one was picked (sessionModel), and the photos going with the task, when there are any.
 * @param {string} task
 * @param {string} requestId
 * @param {string} model `provider/modelId`, or "" for Main's
 * @param {{ data: string, mimeType: string }[]} [photos]
 */
export function sessionStartBody(task, requestId, model, photos = []) {
	const images = photos.length > 0 ? { images: photos.map(({ data, mimeType }) => ({ data, mimeType })) } : {};
	if (!model) return { task, requestId, ...images };
	const at = model.indexOf("/");
	return { task, requestId, model: { provider: model.slice(0, at), modelId: model.slice(at + 1) }, ...images };
}

/**
 * The body of POST /projects/:id/chats (a project page's Ask): a session's start, its task being the question.
 * @param {Parameters<typeof sessionStartBody>} start
 */
export function askStartBody(...start) {
	const { task: text, ...rest } = sessionStartBody(...start);
	return { text, ...rest };
}

/** The most characters a session's task may have (the server's limit: src/agent-do.ts startSession). */
export const SESSION_TASK_MAX = 60_000;

/**
 * Why a New session's task can't be sent as it is, if it can't: longer than the server takes once the lines naming
 * its attached files are added (said before the POST, which would refuse it only after everything was uploaded).
 * @param {string} text the task as sent: what was typed, then a line for each attached file
 * @param {number} files how many files are attached
 */
export function sessionTaskTooLong(text, files) {
	const over = text.length - SESSION_TASK_MAX;
	if (over <= 0) return undefined;
	const limit = SESSION_TASK_MAX.toLocaleString("en-US");
	return files > 0 ? `the task is ${over.toLocaleString("en-US")} characters over the ${limit} it may have with its ${files === 1 ? "file" : "files"} named: shorten it, or attach fewer.` : `the task is ${over.toLocaleString("en-US")} characters over the ${limit} it may have.`;
}

/** A string's 53-bit hash (cyrb53), as text: every character counts, so two photos differ unless they are the same. */
function hashText(text) {
	let a = 0xdeadbeef;
	let b = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		a = Math.imul(a ^ code, 2654435761);
		b = Math.imul(b ^ code, 1597334677);
	}
	a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
	b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
	return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

/**
 * A New session's task as its request is keyed (sessionRequest): its text, and with photos each one's size and a hash
 * of the whole of it, so a retry with a photo added, removed or changed is a new request: the server gives a repeated
 * request the session it made, with the photos it had then. (An attached file is named in the text, by its id.)
 * @param {string} task
 * @param {{ data: string }[]} [photos]
 */
export function sessionTaskKey(task, photos = []) {
	return photos.length === 0 ? task : `${task}\u0000${photos.map((photo) => `${photo.data.length}:${hashText(photo.data)}`).join(",")}`;
}

/**
 * The request a New session sends: the one not yet confirmed again when its task and model are the same (the server
 * gives back the session it made for that requestId, ignoring what else is sent), else a new one.
 * @param {{ task: string, model: string, requestId: string } | undefined} pending
 * @param {string} task
 * @param {string} model the one it would run on: the pick, else Main's by name ("" only while Main's isn't known), so
 *   a retry after Main changed model is a new request, and one whose pick Main moved onto is the same
 * @param {() => string} newId
 */
export function sessionRequest(pending, task, model, newId) {
	return pending && pending.task === task && pending.model === model ? pending : { task, model, requestId: newId() };
}

/**
 * When the top bar's model select needs drawing again: everything its options and tooltips show, so a changed
 * failure reason (a 401 that becomes a 403) or stand-in redraws them instead of keeping the old words.
 * @param {ReturnType<typeof pickerChoices>} choices
 * @param {string} current
 * @param {ReturnType<typeof answerPath>} path
 * @param {Readonly<Record<string, string | null>>} [relay] the chat's relay machines (its `machine` frame)
 */
export function pickerSignature(choices, current, path, relay = undefined) {
	const options = choices.map((choice) => [choice.value, choice.label, Boolean(choice.viaMac), choice.fallbacks ?? [], Boolean(choice.expired), relay?.[choice.value] ?? null]);
	return JSON.stringify([options, current, path.kind, path.state, path.why, path.standIn, path.until, path.reason, path.via, severalNow]);
}

/**
 * The line above the composer while a broken sign-in on the Mac keeps the chosen model off it: the picker's tooltip
 * said it only on hover, which a phone has none of. "" for any other path.
 * @param {ReturnType<typeof answerPath>} path
 */
export function pathNote(path) {
	if (path.kind !== "fallback" || !path.until) return "";
	const why = `${path.why.charAt(0).toUpperCase()}${path.why.slice(1)}`;
	return `${why}, so ${path.standIn ?? "a fallback"} answers ${path.until}.${path.reason ? ` ${path.said ?? "The Mac"} said: ${path.reason}.` : ""}`;
}

/**
 * A relayed model's words in a picker: "via Mac" with one machine of the user's; with several, the machine that relays
 * it for this chat (the server's `relay`, from the chat's `machine` frame), else "via your machines".
 * @param {string | null} [runnerId]
 * @param {Runner[]} [runners]
 */
export function viaWords(runnerId = undefined, runners = undefined) {
	if (!(runners === undefined ? severalNow : severalMachines(runners))) return "via Mac";
	return `via ${runnerId ? machineLabel(runners ?? [], runnerId) : "your machines"}`;
}

/** A relayed model's tooltip: whose login answers it, and who stands in while that can't. */
export function loginTitle(runnerId, runners, standIns) {
	if (!(runners === undefined ? severalNow : severalMachines(runners))) return `your ChatGPT login on the Mac; while the Mac can't, ${standIns} answers`;
	return runnerId ? `your ChatGPT login on ${machineLabel(runners ?? [], runnerId)}; while it can't, ${standIns} answers` : `your ChatGPT login on your machines; while none can, ${standIns} answers`;
}

/**
 * Who will answer the next message: the chosen model itself (`direct`, or `mac` when it runs on a machine's login), or,
 * when no machine of the user's relays it now (asleep, not relaying that model, its sign-in broken), the first fallback
 * (`fallback`, with who stands in and why). Which machine relays it is the server's word for this chat (`machine.relay`,
 * src/agent-do.ts relayPaths: the relay order) when it has said; a server too old to say is predicted as before: any
 * machine of the user's that may relay and lists the model, else the Mac. `state` is a few words for the picker ("Mac
 * asleep"); `why` says it in a sentence, and `until`, for a broken sign-in, says what brings the model back (and
 * `reason`, what the machine said, `said` who said it). `machine` and `via` name the relaying machine, with several machines.
 * @returns {{ kind: "direct" | "mac" | "fallback", label: string, standIn?: string, why?: string, state?: string, until?: string, reason?: string, said?: string, via?: string, machine?: string }}
 */
export function answerPath(state) {
	const model = state.agent?.model;
	if (!model) return { kind: "direct", label: "default model" };
	const value = `${model.provider}/${model.modelId}`;
	const label = modelLabel(state, value);
	const runners = state.runners ?? [];
	const several = severalMachines(runners);
	const relay = state.machine?.relay;
	/** The server's answer for this chat: the machine that relays the model, null for none; undefined when it hasn't said. */
	const told = relay && Object.hasOwn(relay, value) ? relay[value] : undefined;
	const guess = runners.find((runner) => runner.runnerId !== "cloud" && !runner.restricted && runner.online && runner.models?.includes(value));
	const mac = (told ? runners.find((runner) => runner.runnerId === told) : undefined) ?? guess ?? macRunner(state);
	// Relayed: a picker choice via a machine, another model of a relayed provider (pt's /model takes any), or one a machine lists.
	const choice =
		state.choices.find((c) => c.value === value && c.viaMac) ??
		state.choices.find((c) => c.viaMac && c.value.startsWith(`${model.provider}/`)) ??
		(told || mac?.models?.includes(value) ? (state.choices.find((c) => c.viaMac) ?? { fallbacks: [] }) : undefined);
	if (choice === undefined) return { kind: "direct", label };
	// A Restricted machine never relays (the server's relay order passes over it), though it is awake and lists the model.
	const relaying = told !== undefined ? told : mac?.online && !mac.restricted && mac.models?.includes(value) ? mac.runnerId : null;
	if (relaying) return { kind: "mac", label, ...(several && { machine: relaying, via: machineLabel(runners, relaying) }) };
	// Waking the machine won't help: its login needs signing in again, so this wins over "asleep".
	if (signInBroken(choice)) return { kind: "fallback", label, standIn: choice.fallbacks?.[0], state: "sign-in expired", ...signInNote(choice.signIn, model.provider, several) };
	if (several) {
		// Only a Personal machine may relay: a Restricted one awake changes nothing.
		const personal = ownMachines(runners).filter((runner) => !runner.restricted);
		if (personal.some((runner) => runner.online)) return { kind: "fallback", label, standIn: choice.fallbacks?.[0], why: "none of your machines is relaying it (are their logins current?)", state: "not relayed" };
		// Every machine Restricted: none relays, awake or not, so waking one wouldn't help.
		if (personal.length === 0) return { kind: "fallback", label, standIn: choice.fallbacks?.[0], why: "your machines are all Restricted, and a Restricted machine doesn't relay", state: "not relayed" };
		if (personal.length === 1) {
			const name = machineLabel(runners, personal[0].runnerId);
			return { kind: "fallback", label, standIn: choice.fallbacks?.[0], why: `your ${name} is asleep`, state: `${name} asleep` };
		}
		return { kind: "fallback", label, standIn: choice.fallbacks?.[0], why: "your machines are asleep", state: "machines asleep" };
	}
	return mac?.online
		? { kind: "fallback", label, standIn: choice.fallbacks?.[0], why: "your Mac isn't relaying it (is its login current?)", state: "not on Mac" }
		: { kind: "fallback", label, standIn: choice.fallbacks?.[0], why: "your Mac is asleep", state: "Mac asleep" };
}

/**
 * The name of the machine that relayed an answer (its `relayedBy`), for a divider: only with several machines of the
 * user's, since with one it is the Mac, as it always was.
 * @param {ReturnType<typeof emptyState>} state
 * @param {string | undefined} runnerId
 */
export function relayName(state, runnerId) {
	if (!runnerId || !severalMachines(state.runners)) return undefined;
	return machineLabel(state.runners, runnerId);
}

/**
 * Why a fallback answered, from the reasons the relay gave (src/runner/relay-provider.ts): short, for a divider. The
 * structured reasons (`why`) when the answer has them, else the text of older answers.
 */
function fallbackWhy(reasons, why, state) {
	const reason = why?.[0];
	if (reason) {
		const name = relayName(state, reason.machine);
		const several = state.runners.filter((runner) => runner.runnerId !== "cloud").length > 1;
		if (reason.code === "no-relay") return several ? "none of your machines was relaying it" : "the Mac was asleep or not relaying it";
		if (reason.code === "asleep" || reason.code === "timeout") return `${name ?? "the Mac"} didn't answer (asleep?)`;
		if (reason.code === "failed" && reason.detail) {
			const detail = reason.detail.split(" (also tried")[0];
			return `it failed${name ? ` on ${name}` : ""}: ${detail.length > 80 ? `${detail.slice(0, 80)}…` : detail}`;
		}
	}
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
		// With several machines, the one that relayed it too: a change of machine is a change of who answers.
		const via = relayName(state, message.relayedBy);
		const key = `${fallback ? `${model}<${fallback.requested}` : model}${via ? `@${message.relayedBy}` : ""}`;
		if (key !== answering.key && (answering.key !== undefined || fallback)) {
			const label = modelLabel(state, model);
			const text = fallback ? `${label} answered for ${modelLabel(state, fallback.requested)}: ${fallbackWhy(fallback.reasons, fallback.why, state)}` : `Now answering: ${label}${via ? ` via ${via}` : ""}`;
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
		// An agent's question to Main's memory (src/agents/profile.ts): a disclosure of its own, outside tool bursts.
		else if (block.type === "toolCall" && block.name === "ask_main") {
			const item = { kind: "ask", id: key, callId: block.id, question: String(block.arguments?.question ?? ""), status: live ? "pending" : "running", output: "" };
			items.push(item);
			if (block.id) toolItems.set(block.id, item);
		}
		// Main's message to an agent (src/agents/extension.ts): a step of its own, "Asked Scout: …", not a burst of work.
		else if (block.type === "toolCall" && block.name === "agents" && block.arguments?.action === "message") {
			const item = { kind: "agent-ask", id: key, callId: block.id, args: block.arguments ?? {}, status: live ? "pending" : "running" };
			items.push(item);
			if (block.id) toolItems.set(block.id, item);
		}
		// Main's handing of coding work to a session (src/sessions/extension.ts): a card linking to it, not a burst of work.
		else if (block.type === "toolCall" && block.name === "coding_session" && block.arguments?.action !== "list") {
			const item = { kind: "session", id: key, callId: block.id, args: block.arguments ?? {}, status: live ? "pending" : "running", output: "" };
			items.push(item);
			if (block.id) toolItems.set(block.id, item);
		}
		else if (block.type === "toolCall") {
			const item = { kind: "tool", id: key, callId: block.id, name: block.name, args: block.arguments, status: live ? "pending" : "running", output: "" };
			items.push(item);
			if (block.id) toolItems.set(block.id, item);
		}
	});
	if (!live && message.stopReason === "length") items.push({ kind: "error", id: `${id}:limit`, title: "The reply was cut off", hint: "The model reached its output limit. Send a message to continue.", text: "" });
	if (message.stopReason === "error") items.push({ kind: "error", id: `${id}:error`, ...explainFailure("model_error", message.errorMessage) });
}

const RUN_ENTRY_KINDS = new Set(["pi.user", "pi.assistant", "pi.tool-result", "pi.reset", "pi.compaction"]);

/**
 * Whether the latest run-level entry in `state` is already an assistant error (skipping non-run entries like
 * `pt.job-report` and `pt.mention-answer`). Checked by entry kind rather than rendered row kind because `pi.user`
 * inputs can render as `agent-message`, `report` or `brief` (which start a run), whereas `pt.mention-answer` renders
 * as `agent-message` or `report` without starting one.
 * @param {State} state
 */
function hasTrailingError(state) {
	if (state.live) return state.live.stopReason === "error";
	for (let i = state.entries.length - 1; i >= 0; i--) {
		const entry = state.entries[i];
		if (!entry || !RUN_ENTRY_KINDS.has(entry.kind)) continue;
		return entry.kind === "pi.assistant" && entry.model?.[0]?.stopReason === "error";
	}
	return false;
}

/**
 * The chat ended on a failed reply: its row says so as a card, with Retry when the user's own message started the run
 * (src/agent-do.ts `retryRun` refuses any other) and the server still has the failure. Not while a message is on its way.
 * @param {State} state
 * @param {any[]} items
 */
function markLatestError(state, items) {
	if (!state.busy && !state.live && !state.runFailure) {
		// Cut off at the output limit: an answer all the same, so nothing to retry, but what to do is said.
		const last = items.findLastIndex((item) => String(item.id).endsWith(":limit"));
		if (last >= 0 && !items.slice(last).some(startsRun)) items[last] = { ...items[last], latest: true };
		return;
	}
	if (state.busy || state.live || (state.sending ?? []).some((copy) => copy.conversationId === (state.focusId ?? MAIN_CONVERSATION))) return;
	const at = items.findLastIndex((item) => item.kind === "error");
	// Failed for a reason not shown (stopped by the user): the last error is an older run's.
	if (at < 0 || HIDDEN_FAILURES.has(state.runFailure.reason)) return;
	const input = items.slice(0, at).findLast(startsRun);
	// A long run's message can be older than what is loaded: Retry then, and the server says if it can't be.
	const retry = (input === undefined ? state.earlier === true : input.kind === "user") && !NOT_THE_USERS.test(input?.text ?? "") && state.runFailure.reason !== "nothing_to_answer";
	items[at] = { ...items[at], latest: true, ...(retry && { retry: true }) };
}

const HIDDEN_FAILURES = new Set(["aborted", "reset", "stale"]);
/** Inputs PiTerm writes itself, shown as the user's rows (late answers to cards, Main's tasks, helpers' reports, events): not the user's message. */
const NOT_THE_USERS = /^\((The user (approved|denied|answered|asked in the app to move)|Passed on (by Main )?from the user's chat)|^\[(Background helper |Event ")/;
const RUN_INPUTS = new Set(["user", "agent-message", "report", "brief"]);
/** Whether a run can start at a row (a tagged agent's answer, or a divider for a model changed or context summarized, doesn't). */
const startsRun = (item) => item.starts ?? RUN_INPUTS.has(item.kind);

/**
 * What the provider's words mean, the first that fits: a title, and what the user can do. The words themselves stay in
 * the row's details.
 * @type {[RegExp, string, string][]}
 */
const FAILURES = [
	[/compaction failed/i, "Couldn't shorten this chat", "The chat has to be summarized before it can go on, and that failed. Retry, or start a new chat."],
	// Before the next two, whose words a rate limit's can hold ("Too many tokens, please wait", "check your billing details").
	[/rate.?limit|too many requests|usage limit|throttl|please wait before|retry in \d|\b429\b(?![\s\S]*insufficient_quota)/i, "The model's usage limit is reached", "Wait a little and retry, or pick another model."],
	[/(prompt|input) (is )?too long|context.{0,20}(length|window|limit|size)|too many tokens|token (count|limit).{0,30}exceed|exceeded model token limit|maximum (context|prompt length)/i, "This chat is too long for the model", "Pick a model with a larger context, or start a new chat."],
	[/request_too_large|payload too large|\b413\b/i, "The message is too large for the model", "Send fewer or smaller images or files."],
	[/credit balance|insufficient.{0,12}(credit|balance|quota|funds)|billing|payment required|\b402\b/i, "The provider account is out of credit", "Add credit with the provider, or pick another model."],
	[/quota/i, "The model's usage limit is reached", "Wait a little and retry, or pick another model."],
	[/overloaded|at capacity|\b529\b|\b503\b|service unavailable/i, "The model is overloaded", "The provider is busy. Retry in a minute, or pick another model."],
	[/no connected runner|asleep|waits for the mac/i, "The computer this model runs through is offline", "Wake it and retry, or pick a cloud model."],
	[/authentication|unauthorized|invalid.{0,10}api.?key|permission_error|not configured|\b401\b|\b403\b/i, "The provider refused the connection", "Check its key or sign-in in Settings, or pick another model."],
	[/empty reply|before writing an answer/i, "The model sent an empty reply", "Retry, or pick another model."],
	[/timed? ?out|network|connection|econn|socket|fetch failed|terminated|stream ended/i, "The connection to the model dropped", "Retry to go on from where it stopped."],
	[/internal server error|api_error|\b50[0-24]\b/i, "The provider had an error", "Retry in a minute, or pick another model."],
];

/**
 * A failed run in words for its row: what happened, what to do, and the error as it came.
 * @param {string | undefined} reason
 * @param {string | undefined} detail
 * @returns {{ title: string, hint: string, text: string }}
 */
export function explainFailure(reason, detail) {
	const text = (detail ?? "").trim();
	switch (reason) {
		case "restart_limit":
		case "interrupted":
			return { title: "The reply was interrupted", hint: "PiTerm restarted before the model finished. Retry to go on from where it stopped.", text };
		case "no_model":
			return { title: "The model isn't available", hint: "Pick another model, then retry.", text };
		case "turn_limit":
			return { title: "The task reached its step limit", hint: "Retry to let it go on.", text };
		case "nothing_to_answer":
			return { title: "There was nothing new to answer", hint: "Send a message to continue.", text };
		default:
			break;
	}
	// Several models tried (src/runner/relay-provider.ts): the one asked for failed first, and is what the user can act
	// on. It is the first "also tried", the words before that being the last fallback's.
	const [last = "", tried] = text.split(" (also tried: ");
	const none = /^No model could answer: ([\s\S]*)/.exec(text)?.[1];
	const each = tried !== undefined ? [...tried.split("; "), last] : none !== undefined ? none.split("; ") : [text];
	const known = each.map((words) => FAILURES.find(([pattern]) => pattern.test(words))).find(Boolean);
	return known ? { title: known[1], hint: known[2], text } : { title: "Couldn't reply", hint: "Retry, or send a message to continue.", text };
}

/**
 * One-line summary of a tool call's arguments. `names`: agents' names by id (the sidebar's rows), for message_agent's
 * receiver; one not among them keeps its id.
 * @param {string} name
 * @param {any} args
 * @param {Map<string, string>} [names]
 */
export function toolSummary(name, args, names) {
	if (!args || typeof args !== "object") return name;
	if (name === "bash" && typeof args.command === "string") return args.command;
	if (name === "message_agent" && typeof args.to === "string") {
		const to = args.to.trim().toLowerCase() === "main" ? mainLabel() : (names?.get(args.to.trim()) ?? args.to);
		return typeof args.text === "string" ? `to ${to}: ${args.text}` : `to ${to}`;
	}
	if (name === "zoom" && Number.isInteger(args.id)) return `${args.id}+${args.n}`;
	if (name === "date" && Number.isInteger(args.id)) return `message ${args.id}`;
	if (name === "ask_main" && typeof args.question === "string") return args.question;
	if (typeof args.path === "string") return args.path;
	const first = Object.values(args).find((v) => typeof v === "string");
	return typeof first === "string" ? first : name;
}

const plural = (n) => (n === 1 ? "" : "s");
/** An agents call setting an agent's brief, counted apart from the tool's other actions (toolGroupSummary). */
const BRIEF_CALL = "agents:set_brief";
const howOften = (n) => (n === 1 ? "once" : `${n} times`);
/** Each kind of call's phrase: done (past), and while the burst is still going (present). */
const TOOL_PHRASES = [
	[["bash"], (n) => `ran ${n} command${plural(n)}`, (n) => `running ${n} command${plural(n)}`],
	[["read"], (n) => `read ${n} file${plural(n)}`, (n) => `reading ${n} file${plural(n)}`],
	[["write", "edit"], (n) => `edited ${n} file${plural(n)}`, (n) => `editing ${n} file${plural(n)}`],
	[["grep", "find", "ls"], (n) => `searched files ${howOften(n)}`, (n) => `searching files ${howOften(n)}`],
	[["recall", "zoom"], (n) => `searched memory ${howOften(n)}`, (n) => `searching memory ${howOften(n)}`],
	[[BRIEF_CALL], (n) => (n === 1 ? "briefed an agent" : `briefed ${n} agents`), (n) => (n === 1 ? "briefing an agent" : `briefing ${n} agents`)],
	[["web_search"], (n) => `${n} web search${n === 1 ? "" : "es"}`, (n) => `${n} web search${n === 1 ? "" : "es"}`],
	[["web_fetch"], (n) => `read ${n} web page${plural(n)}`, (n) => `reading ${n} web page${plural(n)}`],
	[["helper"], (n) => `${n} helper${plural(n)}`, (n) => `${n} helper${plural(n)}`],
	[["ask_main"], (n) => `asked ${mainLabel()} ${howOften(n)}`, (n) => `asking ${mainLabel()} ${howOften(n)}`],
];

/**
 * "Ran 3 commands, read 2 files": a run of tool calls in a line, Amp style; "Running 3 commands…" while it goes on.
 * An agents call that sets a brief counts as briefing one, not as "used agents".
 */
export function toolGroupSummary(tools, live = false) {
	const counts = new Map();
	for (const tool of tools) {
		const name = tool.name === "agents" && tool.args?.action === "set_brief" ? BRIEF_CALL : tool.name;
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	const parts = [];
	for (const [names, past, present] of TOOL_PHRASES) {
		const n = names.reduce((sum, name) => sum + (counts.get(name) ?? 0), 0);
		if (n > 0) parts.push((live ? present : past)(n));
		for (const name of names) counts.delete(name);
	}
	const used = live ? "using" : "used";
	for (const [name, n] of counts) parts.push(n === 1 ? `${used} ${name}` : `${used} ${name} ${n} times`);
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
		group.active = group.tools.some((t) => t.status !== "done");
		group.summary = toolGroupSummary(group.tools, group.active);
		group.failed = group.tools.some((t) => t.status === "done" && t.isError);
	}
	return out;
}

/** In dollars, models and tools together. */
export function totalCost(usage) {
	let total = 0;
	for (const bucket of [usage?.models ?? {}, usage?.tools ?? {}]) for (const u of Object.values(bucket)) total += u?.cost?.total ?? 0;
	return total;
}

/**
 * What the footer shows: this chat's spend so far, by model and on memory's summaries, and how big the last request's
 * context was (its input plus cached tokens), which is what the next turn starts from, against the size it is compacted
 * at on the model that answered (`compactsAt`: src/conversations/compaction.ts).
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
	const lastModel = last?.provider && last?.model ? `${last.provider}/${last.model}` : undefined;
	// A fallback can answer in place of the selected model. Only its own window applies.
	const choice = lastModel ? state.choices?.find((each) => each.value === lastModel) : undefined;
	const main = (state.focusId ?? MAIN_CONVERSATION) === MAIN_CONVERSATION;
	// Memory's summaries are the main chat's: another chat (a thread, an agent's) doesn't carry their spend.
	const memory = main ? (state.memorySpend ?? 0) : 0;
	return {
		total: totalCost(state.usage) + memory,
		models,
		memory,
		context: u ? (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) : undefined,
		lastCost: u?.cost?.total,
		lastModel,
		contextWindow: choice?.contextWindow,
		compactsAt: choice?.compactsAt,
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

/**
 * What a URL's hash asks the web app to show (docs/threads.md §5): the main chat (no hash, or `#agent`), a thread
 * (`#c/<id>`), the temporary chat (`#temp`: its id is held in memory only), an added project's page (`#p/<id>`), one
 * of the views in the chat's place (`#files`), Settings (`#settings…`, settingsRoute) or an agent's page (`#a/<id>`,
 * `#a/<id>/edit`, `#a/new`) in the chat's place, or a page over it (`#diff?…`). Only the first three say which chat to
 * watch: a project, view or page keeps the chat as it was.
 * @param {string} hash `location.hash`, with or without its `#`
 * @param {{ views?: string[], pages?: string[] }} [known] the view and page names the app has
 * @returns {{ kind: "main", fallback?: true } | { kind: "thread", id: number } | { kind: "temp" } | { kind: "project", id: string } | { kind: "settings", section: string, plugin?: string, legacy?: true, fallback?: true } | { kind: "agent-page", id: string, edit: boolean } | { kind: "agent-page", new: true, from?: string } | { kind: "view", name: string } | { kind: "page", name: string, params: URLSearchParams } | { kind: "unknown", name: string }}
 */
export function parseRoute(hash, known = {}) {
	const [name, query = ""] = String(hash ?? "").replace(/^#/, "").split("?");
	if (name === "" || name === "agent" || name === "main") return { kind: "main" };
	if (name === "temp") return { kind: "temp" };
	const thread = /^c\/(\d{1,15})$/.exec(name);
	if (thread) {
		const id = Number(thread[1]);
		// Id 1 is the main chat itself.
		if (Number.isSafeInteger(id) && id > MAIN_CONVERSATION) return { kind: "thread", id };
		if (id === MAIN_CONVERSATION) return { kind: "main" };
	}
	// A coding session (docs/coding-sessions.md §6): a chat by id, as a thread's, but no experimental setting hides it.
	const session = /^s\/(\d{1,15})$/.exec(name);
	if (session) {
		const id = Number(session[1]);
		if (Number.isSafeInteger(id) && id > MAIN_CONVERSATION) return { kind: "session", id };
	}
	// A project's id has the server's shape (src/projects/projects.ts PROJECT_ID); whether it still exists is the app's to find.
	const project = /^p\/([A-Za-z0-9_-]{16})$/.exec(name);
	if (project) return { kind: "project", id: project[1] };
	// A project's link cut short or mangled: the main chat, and the URL says so.
	if (name.startsWith("p/")) return { kind: "main", fallback: true };
	// Settings, a page in the chat's place: its section, or a built-in connector's own page (settingsRoute).
	const settings = settingsRoute(name);
	if (settings) return { kind: "settings", ...settings };
	// An agent's page: its Profile tab (#a/<id>) or its Configure tab (#a/<id>/configure), or the New agent form
	// (#a/new), opened from Main's proposal card with the card's id (#a/new?from=<approval id>). #a/<id>/edit, from when
	// it had an edit of its own (old links, Back entries), is its Profile (`legacy`: the app puts #a/<id> in its place).
	const agent = /^a\/(new|[a-z0-9]{1,32})(\/edit|\/configure)?$/.exec(name);
	if (agent && agent[1] === "new" && !agent[2]) {
		const from = new URLSearchParams(query).get("from");
		return { kind: "agent-page", new: true, ...(from ? { from } : {}) };
	}
	// Main's own page (#a/main): "main" is reserved, as "new" is; an agent's id is "a" and four letters or digits
	// (src/agents/agents.ts newId), never either. It has one page, no tabs: #a/main/edit and #a/main/configure are it.
	if (agent && agent[1] === "main") return { kind: "agent-page", id: "main", main: true, tab: "profile", ...(agent[2] ? { legacy: true } : {}) };
	if (agent && agent[1] !== "new") return { kind: "agent-page", id: agent[1], tab: agent[2] === "/configure" ? "configure" : "profile", ...(agent[2] === "/edit" ? { legacy: true } : {}) };
	if ((known.views ?? []).includes(name)) return { kind: "view", name };
	if ((known.pages ?? []).includes(name)) return { kind: "page", name, params: new URLSearchParams(query) };
	return { kind: "unknown", name };
}

/** Settings' sections as its URL names them; the token is a section of its own on a phone only. */
export const SETTINGS_SECTIONS = ["general", "models", "skills", "connectors", "sandbox", "approvals", "token"];

/**
 * What a Settings URL names (its hash's name, without the `#` or a query): `settings` is General, `settings/<section>`
 * one of the others, `settings/connectors/<id>` a built-in connector's page (as Main's setup links name it), and
 * `settings/integrations/<id>` the same from before Integrations moved into Connectors (`legacy`: the app puts the
 * newer form in its place). A section it doesn't know is General (`fallback`, also put right in the URL). Undefined
 * for any other route.
 * @param {string} name
 * @returns {{ section: "general" | "models" | "skills" | "connectors" | "sandbox" | "approvals" | "token" | "integration", plugin?: string, legacy?: true, fallback?: true } | undefined}
 */
export function settingsRoute(name) {
	if (name === "settings") return { section: "general" };
	if (!name.startsWith("settings/")) return undefined;
	const plugin = setupTarget(`#${name}`);
	if (plugin !== undefined) return { section: "integration", plugin, ...(name.startsWith("settings/integrations/") ? { legacy: true } : {}) };
	const section = name.slice("settings/".length);
	if (section !== "general" && SETTINGS_SECTIONS.includes(section)) return { section: /** @type {"models" | "skills" | "connectors" | "sandbox" | "approvals" | "token"} */ (section) };
	return { section: "general", fallback: true };
}

/**
 * @param {string} section
 * @param {string} [plugin]
 */
export function settingsHash(section, plugin) {
	if (section === "integration" && plugin) return `#settings/connectors/${plugin}`;
	return section === "general" || !SETTINGS_SECTIONS.includes(section) ? "#settings" : `#settings/${section}`;
}

/**
 * @param {{ id?: string, tab?: "profile" | "configure", from?: string }} target
 */
export function agentPageHash({ id, tab = "profile", from } = {}) {
	if (id === undefined) return from ? `#a/new?from=${encodeURIComponent(from)}` : "#a/new";
	return `#a/${id}${tab === "configure" && id !== "main" ? "/configure" : ""}`;
}

/**
 * Whether going to `hash` leaves the page `at` names (pageIdentity's), so unsaved edits on it would be lost: anywhere
 * else does, except a page drawn over it (`pages`: a diff, a session's changes), which comes back to it on closing.
 * @param {string} at
 * @param {string} hash
 * @param {string[]} [pages]
 */
export function leavesPage(at, hash, pages = []) {
	const [name = ""] = String(hash ?? "").replace(/^#/, "").split("?");
	if (pages.includes(name)) return false;
	return pageIdentity(hash) !== at;
}

/**
 * Which page a hash is, for the unsaved-edits guard: the hash's name, with an agent page's form named by what it was
 * opened from (`a/new` from Main's card is that card's), and a chat by its hash as it is.
 * @param {string} hash
 */
export function pageIdentity(hash) {
	const [name = "", query = ""] = String(hash ?? "").replace(/^#/, "").split("?");
	if (name === "a/new") {
		const from = new URLSearchParams(query).get("from");
		return from ? `a/new?from=${from}` : "a/new";
	}
	// An agent's two tabs are one page: switching between them keeps what is typed.
	const agent = /^(a\/[a-z0-9]{1,32})\/(configure|edit)$/.exec(name);
	return agent ? agent[1] : name;
}

/** What each of the agent form's fields is, in the words "You changed …" says it with (unsavedWords). */
const FIELD_WORDS = {
	name: "its name",
	// Its tile, however it is made (a face, a letter and colour, an emoji): one change, said "its face".
	avatar: "its face",
	color: "its face",
	face: "its face",
	purpose: "what it's for",
	brief: "its brief",
	notes: "its notes",
	model: "its model",
	pickerModels: "its model list",
	thinkingLevel: "its reasoning",
	imageGen: "its image generation",
	extensions: "its tools",
	connectors: "its tools",
	skillMode: "its skills",
	skills: "its skills",
	runs: "when it runs",
	everyCount: "when it runs",
	everyUnit: "when it runs",
	dailyAt: "when it runs",
	days: "when it runs",
	watch: "when it runs",
	watchPlugin: "when it runs",
	dailyUsd: "its limits",
	noDailyLimit: "its limits",
	runsPerDay: "its limits",
	noRunLimit: "its limits",
	whenMacSleeps: "what it does when the Mac sleeps",
	sandboxSize: "its sandbox size",
	shareUserMd: "sharing your preferences",
	briefFromMain: "Main's brief",
	triggers: "what wakes it",
};

/**
 * What an agent's page would lose on leaving it, in words ("its name, its brief and its tools"), or undefined when
 * nothing: the fields as typed against those the page was opened (or last saved) with (`pristine`).
 * @param {Record<string, unknown> | undefined} fields
 * @param {Record<string, unknown> | undefined} pristine
 * @returns {string | undefined}
 */
export function unsavedWords(fields, pristine) {
	const words = unsavedList(fields, pristine);
	if (words.length === 0) return undefined;
	return words.length === 1 ? words[0] : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/**
 * What the Save dock says changed, in the guard's own words (unsavedWords) without their "its": "Unsaved: brief",
 * "Unsaved: name and brief", or past two of them just how many ("3 unsaved changes"); undefined when nothing changed.
 * @param {Record<string, unknown> | undefined} fields
 * @param {Record<string, unknown> | undefined} pristine
 */
export function changedLine(fields, pristine) {
	return changedWords(unsavedList(fields, pristine).map((word) => word.replace(/^its /, "")));
}

/**
 * The Save dock's state-first copy for what changed (any page's: changedLine is an agent page's): "Unsaved: brief",
 * "Unsaved: name and brief", "3 unsaved changes"; undefined for none.
 * @param {readonly string[]} words what changed, each as a person says it ("brief", "what it's for")
 */
export function changedWords(words) {
	if (words.length === 0) return undefined;
	if (words.length > 2) return `${words.length} unsaved changes`;
	return `Unsaved: ${words.join(" and ")}`;
}

/**
 * The fields an agent's page shows once its record is read again (a new brief, the agent's notes, another device's
 * save): each field left as it was opened takes the record's value, in both the fields and what they started from; one
 * typed over keeps what was typed and what it started from, so a save still says what it replaces (agentChanges).
 * @template {Record<string, unknown>} F
 * @param {F} fields
 * @param {F} pristine
 * @param {F} fresh the fields the record read again gives
 * @returns {{ fields: F, pristine: F }}
 */
export function rebaseFields(fields, pristine, fresh) {
	const next = { ...fields };
	const was = { ...pristine };
	for (const key of Object.keys(fresh)) {
		if (JSON.stringify(fields[key]) !== JSON.stringify(pristine[key])) continue;
		next[/** @type {keyof F} */ (key)] = fresh[key];
		was[/** @type {keyof F} */ (key)] = fresh[key];
	}
	return { fields: next, pristine: was };
}

/**
 * @param {Record<string, unknown> | undefined} fields
 * @param {Record<string, unknown> | undefined} pristine
 * @returns {string[]}
 */
function unsavedList(fields, pristine) {
	/** @type {string[]} */
	const words = [];
	if (fields && pristine) {
		for (const key of new Set([...Object.keys(fields), ...Object.keys(pristine)])) {
			if (JSON.stringify(fields[key]) === JSON.stringify(pristine[key])) continue;
			const word = key === "briefFromMain" ? `${mainLabel()}'s brief` : (FIELD_WORDS[/** @type {keyof typeof FIELD_WORDS} */ (key)] ?? "its settings");
			if (!words.includes(word)) words.push(word);
		}
	}
	return words;
}

export function chatHash(id) {
	return Number.isSafeInteger(id) && id > MAIN_CONVERSATION ? `#c/${id}` : "";
}

/** The hash that shows a coding session's chat: `#s/<id>`, which no experimental setting turns into the main chat. */
export function sessionHash(id) {
	return Number.isSafeInteger(id) && id > MAIN_CONVERSATION ? `#s/${id}` : "";
}

export function projectHash(id) {
	return `#p/${id}`;
}

/** A file's size: KB under a megabyte (at least 1 KB for any bytes at all; an empty folder is 0 KB), else MB. */
export function sizeLabel(bytes) {
	if (!bytes) return "0 KB";
	return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * @param {number} at
 * @param {number} [now]
 */
export function ago(at, now = Date.now()) {
	const minutes = Math.max(0, Math.round((now - at) / 60_000));
	if (minutes < 1) return "just now";
	return minutes < 60 ? `${minutes}m ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
}

export function machineWords(machine) {
	if (machine?.state === "ready") return "on the cloud machine";
	if (machine?.state === "syncing") return "syncing…";
	if (machine?.state === "failed") return `sync failed: ${machine.error ?? "unknown error"}`;
	return "not on the cloud machine yet";
}

/**
 * The line under a project page's name: its kind, where it lives (a GitHub project's repo at its clone's path), and
 * its copy on the cloud machine, or how an upload into it is going.
 * @param {{ kind: string, path: string, name?: string, repo?: string, machine?: { state: string, error?: string | null } }} project
 * @param {string} [uploading] "Uploading 2 of 5…", while files go up
 */
export function projectWhere(project, uploading) {
	const kind = project.kind === "github" ? "GitHub" : "Folder";
	const where = project.repo ? `${project.repo} at ${project.path}` : project.path;
	// A place that only says the name again (the title beside it says that already) is left out.
	return [kind, where === project.name ? "" : where, uploading ?? machineWords(project.machine)].filter(Boolean).join(" · ");
}

/**
 * The hash for the chat on screen: `#temp` for a temporary chat, made or on its way (never its id, so a reload doesn't
 * find it again and coming back from a view returns to it), else chatHash.
 * @param {State} state
 */
export function focusHash(state) {
	return state.focus?.kind === "temp" ? "#temp" : state.focus?.kind === "session" ? sessionHash(state.focusId) : chatHash(state.focusId);
}

/**
 * How going to chat `id` through the URL (goToChat) gets there from `hash`: the main chat's empty hash is pushed
 * (setting "" would leave a bare "#"), another chat's hash is set, and the hash already there is opened directly, as
 * setting it again fires no hashchange (a New chat begun on #c/7 leaves the URL on thread 7).
 * @param {number} id
 * @param {string} hash `location.hash`
 * @returns {"push" | "assign" | "route"}
 */
export function chatNavigation(id, hash) {
	const to = chatHash(id);
	if (to === "") return hash === "" ? "route" : "push";
	return hash === to ? "route" : "assign";
}

/** The chat a socket's URL names (`/client?c=<id>`): a thread, or else the main chat. */
export function urlFocus(focusId) {
	return Number.isSafeInteger(focusId) && focusId > MAIN_CONVERSATION ? focusId : MAIN_CONVERSATION;
}

/**
 * How long the server keeps a new chat's `open` requestId (the thread it made for it), so a replay makes no second one.
 * An hour under the server's 24 h mapping lifetime (src/, which the web app can't import), so clock drift between the
 * two never lets a replay reach a server that has forgotten it.
 */
export const NEW_CHAT_REPLAY_MS = 23 * 60 * 60_000;

/**
 * Whether an `open` not yet answered must be sent again on a new socket: for a new chat, unless it was sent so long ago
 * the server no longer knows its requestId (a tab asleep a day), so a replay could make a second thread; for a chat by id
 * or the main chat, unless the socket's URL already named it (it was picked before connect() built the URL, not during
 * the handshake).
 * @param {{ conversation: number | "main" | object } | undefined} pending
 * @param {number} inUrl the chat the socket's URL named (urlFocus)
 * @param {{ sentAt?: number, now?: number }} [at] when `pending` was first sent, and now
 */
export function resendOnOpen(pending, inUrl, at = {}) {
	if (!pending) return false;
	if (typeof pending.conversation === "object") return !(at.sentAt !== undefined && (at.now ?? Date.now()) - at.sentAt >= NEW_CHAT_REPLAY_MS);
	return (pending.conversation === "main" ? MAIN_CONVERSATION : pending.conversation) !== inUrl;
}

/**
 * Whether an `opened` frame is the one that counts: not one for an `open` since overtaken by another, and not one with
 * no requestId (the server announcing the chat the socket's URL named) while an `open` sent since is unanswered.
 * @param {{ requestId?: string }} message
 * @param {{ lastOpen?: string, pending?: unknown }} asked
 */
export function acceptOpened(message, asked) {
	if (message.requestId === undefined) return asked.pending === undefined;
	return message.requestId === asked.lastOpen;
}

/**
 * Whether the chat shown is already a new chat, so New chat makes no other: one being made, or a thread whose snapshot
 * came and has nothing in it (not one still loading, which may yet show a transcript or a run).
 * @param {State} state
 * @param {{ pendingChat: number, loaded: number | undefined, opening: boolean }} at
 */
export function isFreshChat(state, at) {
	// A temporary chat, made or on its way, is never a new chat to stay in: New chat leaves it.
	if (state.focus?.kind === "temp") return false;
	if (state.focusId === at.pendingChat) return true;
	if (state.focusId === MAIN_CONVERSATION || at.opening || at.loaded !== state.focusId) return false;
	return state.entries.length === 0 && !state.busy && state.focus.title === "";
}

/**
 * A new chat left before its `opened` came keeps its draft under `pendingChat`, tagged with that `open`'s requestId
 * (`request`). When that `opened` comes (late, so dropped) and names the thread made, the draft becomes that thread's,
 * so the next New chat starts empty. Returns whether it moved.
 * @param {Map<number, { request?: string }>} drafts
 * @param {{ requestId?: string, kind?: string, conversationId?: number }} message an `opened` frame
 * @param {number} pendingChat
 */
export function adoptPendingDraft(drafts, message, pendingChat) {
	const draft = drafts.get(pendingChat);
	if (!draft || message.requestId === undefined || draft.request !== message.requestId || message.kind !== "thread") return false;
	if (!Number.isSafeInteger(message.conversationId) || message.conversationId === pendingChat) return false;
	drafts.delete(pendingChat);
	delete draft.request;
	if (!drafts.has(message.conversationId)) drafts.set(message.conversationId, draft);
	return true;
}

/**
 * A note saved from chat `from`'s composer after another chat was shown: its text comes out of `from`'s kept draft (not
 * the composer, which is another chat's now). A draft left with nothing in it goes. Returns whether one changed.
 * @param {Map<number, { text: string, photos: unknown[], attachments: unknown[], busy?: boolean }>} drafts
 * @param {number} from
 * @param {string} text the note's text (trimmed)
 */
export function dropSavedNote(drafts, from, text) {
	const draft = drafts.get(from);
	if (!draft || draft.text.trim() !== text) return false;
	draft.text = "";
	if (draft.photos.length === 0 && draft.attachments.length === 0 && !draft.busy) drafts.delete(from);
	return true;
}

/**
 * @param {any[]} held
 * @returns {{ text: string, photos: { url: string, mimeType: string, data: string }[] }}
 */
export function heldToDraft(held) {
	const submits = held.filter((m) => m.type === "submit");
	return {
		text: submits.map((m) => m.text).filter(Boolean).join("\n\n"),
		photos: submits.flatMap((m) => (m.images ?? []).map((i) => ({ url: `data:${i.mimeType};base64,${i.data}`, mimeType: i.mimeType, data: i.data }))),
	};
}

/**
 * The sidebar's chats in groups, as ChatGPT lists them: pinned first, then by when each was last active (Today,
 * Yesterday, Previous 7 days, Previous 30 days, Older), newest first within each. Days are the device's own, from its
 * midnight. Empty groups are left out.
 * @template {{ id: number, updatedAt: number, pinned?: boolean }} C
 * @param {C[]} list
 * @param {number} [now]
 * @returns {{ label: string, chats: C[] }[]}
 */
export function groupChats(list, now = Date.now()) {
	const midnight = new Date(now);
	midnight.setHours(0, 0, 0, 0);
	const today = midnight.getTime();
	// Calendar days back, not 24-hour spans: yesterday's midnight with the date set back keeps a DST change right.
	const daysBack = (n) => {
		const day = new Date(today);
		day.setDate(day.getDate() - n);
		return day.getTime();
	};
	const bounds = [
		{ label: "Today", from: today },
		{ label: "Yesterday", from: daysBack(1) },
		{ label: "Previous 7 days", from: daysBack(7) },
		{ label: "Previous 30 days", from: daysBack(30) },
		{ label: "Older", from: -Infinity },
	];
	const newest = (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || b.id - a.id;
	const groups = [{ label: "Pinned", chats: list.filter((c) => c.pinned).sort(newest) }];
	const rest = list.filter((c) => !c.pinned).sort(newest);
	for (const { label } of bounds) groups.push({ label, chats: [] });
	for (const chat of rest) {
		const at = chat.updatedAt ?? 0;
		const index = bounds.findIndex((b) => at >= b.from);
		groups[1 + index].chats.push(chat);
	}
	return groups.filter((g) => g.chats.length > 0);
}

/**
 * Forget the conversation shown, before another's snapshot arrives: its transcript, live reply, tools, queue, spend,
 * ticker cards (each chat has its own; the server sends the next one's), and reactions not yet recorded. What isn't any
 * one conversation's (machines, models offered, approvals, the chat list, notices) stays, and so does the model until the snapshot says the next one's (the picker doesn't blank).
 * @param {State} state
 */
export function resetConversation(state) {
	state.entries = [];
	state.live = null;
	state.tools = new Map();
	state.busy = false;
	state.runFailure = null;
	state.inbox = [];
	state.usage = { models: {}, tools: {} };
	state.tickers = [];
	state.task = null;
	state.pendingReactions = [];
	return state;
}

export const THREADS_FLAG_KEY = "pi-term.flag.threads";

/**
 * Whether the thread UI is on for this device: off unless turned on, and off where storage can't be read (a private
 * window, blocked site data).
 * @param {{ getItem(key: string): string | null } | undefined} storage
 */
export function threadsFlag(storage) {
	try {
		return storage?.getItem(THREADS_FLAG_KEY) === "on";
	} catch {
		return false;
	}
}

/**
 * Whether the chat a socket now shows is one this device doesn't show, so the main chat takes its place: a thread
 * while the thread UI is off, but for one about a project (its page's Ask), which is listed with that project. `#c/<id>` is always opened, as it may be an agent's chat (its push, a link); only the
 * `opened` frame says which it was.
 * @param {{ kind?: string, project?: string }} message an `opened` frame
 * @param {boolean} threads whether the thread UI is on
 */
export function openedFallsBack(message, threads) {
	return !threads && message.kind === "thread" && message.project === undefined;
}

/**
 * Whether the URL, on a chat, is put back on the chat an `opened` names: another chat than the one it names (that one
 * was deleted), or the same coding session named as a thread. A session opened from another view (a project's page,
 * Files) has its view shown before its `opened` says it is a session, so the hash written then is `#c/<id>`.
 * @param {{ kind: string, id?: number }} route parseRoute's answer for the URL
 * @param {{ kind?: string, conversationId?: number }} message an `opened` frame
 */
export function urlFollowsOpened(route, message) {
	const named = route.kind === "main" ? MAIN_CONVERSATION : route.kind === "thread" || route.kind === "session" ? route.id : undefined;
	return named !== message.conversationId || (route.kind === "thread" && message.kind === "session");
}

/**
 * What a chat's bar holds, for style.css. A thread (with the thread UI on, or about a project) or a coding session gets a bare header. A
 * coding session's line says its pull request instead of the model once that PR is merged or closed: the work there is
 * done, so nothing more is started or sent from it.
 * @param {{ kind?: string, title?: string, agentId?: string, project?: string }} focus
 * @param {boolean} threads whether the thread UI is on
 * @param {{ pr?: number, prState?: string } | undefined} session the coding session shown, when one is
 * @returns {{ bare: boolean, model: boolean, status: string }}
 */
export function threadHeader(focus, threads, session) {
	const bare = (focus?.kind === "thread" && (threads || focus.project !== undefined)) || focus?.kind === "session";
	const settled = session?.pr !== undefined && (session.prState === "merged" || session.prState === "closed");
	const status = !settled ? "" : session.prState === "merged" ? `PR #${session.pr} merged` : `PR #${session.pr} closed`;
	return { bare, model: !settled, status };
}

/**
 * Whether the phone's top bar offers New chat (with Main, store/chat.ts newChat): only where the app has one, with the
 * thread UI on, on the chat. Not on an agent's chat (an agent has one chat) or a coding session (a new one starts from
 * its project).
 * @param {{ tab: string, threads: boolean, kind: string | undefined }} shown
 */
export function newChatInBar({ tab, threads, kind }) {
	return threads && tab === "agent" && kind !== "agent" && kind !== "session";
}

/**
 * How long ago, as a messenger's list says it: "now", "5m", "3h", then "Yesterday", a weekday within the week, and a
 * date beyond it. Days are the device's own, from its midnight.
 * @param {number | undefined} at
 * @param {number} [now]
 */
export function relativeTime(at, now = Date.now()) {
	if (!Number.isFinite(at) || at <= 0) return "";
	const seconds = Math.max(0, Math.round((now - at) / 1000));
	if (seconds < 60) return "now";
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	const midnight = new Date(now);
	midnight.setHours(0, 0, 0, 0);
	if (at >= midnight.getTime() || seconds < 6 * 3600) return `${Math.floor(seconds / 3600)}h`;
	const yesterday = new Date(midnight);
	yesterday.setDate(yesterday.getDate() - 1);
	if (at >= yesterday.getTime()) return "Yesterday";
	const weekAgo = new Date(midnight);
	weekAgo.setDate(weekAgo.getDate() - 6);
	const date = new Date(at);
	if (at >= weekAgo.getTime()) return date.toLocaleDateString(undefined, { weekday: "short" });
	return date.toLocaleDateString(undefined, date.getFullYear() === new Date(now).getFullYear() ? { month: "short", day: "numeric" } : { year: "numeric", month: "short", day: "numeric" });
}

function oneLine(text, max) {
	const flat = String(text ?? "").replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/**
 * The last thing said in a conversation, for its row in the sidebar: the agent's reply or the user's message (photos
 * alone say so), with when. A reply still streaming counts once it has words.
 * @param {Entry[]} entries
 * @param {any} [live]
 * @returns {{ text: string, at: number | undefined, from: "user" | "assistant" } | undefined}
 */
export function lastMessage(entries, live) {
	const words = (message) => (message?.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
	if (live) {
		// Stop once the normalized preview overflows. A cut through whitespace must not
		// prematurely add an ellipsis, so keep reading until a non-space proves overflow.
		let prefix = "";
		for (const block of live.content ?? []) {
			if (block.type !== "text") continue;
			const part = block.text ?? "";
			for (let i = 0; i < part.length; i += 256) {
				prefix = (prefix + part.slice(i, i + 256)).replace(/\s+/g, " ").trimStart();
				if (prefix.trimEnd().length > 140) return { text: oneLine(prefix, 140), at: live.timestamp, from: "assistant" };
			}
		}
		if (prefix.trimEnd()) return { text: prefix.trimEnd(), at: live.timestamp, from: "assistant" };
	}
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		const message = entry.model?.[0];
		if (entry.kind === "pi.assistant" && message && message.stopReason !== "error") {
			const text = words(message);
			if (text.trim()) return { text: oneLine(text, 140), at: message.timestamp, from: "assistant" };
		} else if (entry.kind === "pi.user" && message) {
			const text = userText(message);
			// PiTerm carrying a task on isn't what was last said.
			if (text.startsWith(TASK_CHECK_PREFIX)) continue;
			// As the server's summary has it (src/conversations/conversations.ts lastOf): the sender, and its words alone.
			const sent = agentMessageFor(text);
			if (sent) return { text: oneLine(sent.text, 140), at: message.timestamp, from: "user", agent: { id: sent.id, name: sent.name } };
			if (text.trim()) return { text: oneLine(text, 140), at: message.timestamp, from: "user" };
			if (userImages(message).length) return { text: "Photo", at: message.timestamp, from: "user" };
		}
	}
	return undefined;
}

/**
 * Replies to show as unread: the agent's messages with words that came after `seen` (the newest entry id the user had
 * on screen).
 * @param {Entry[]} entries
 * @param {number} seen
 */
export function unreadCount(entries, seen) {
	let count = 0;
	for (const entry of entries) {
		if (entry.id <= seen || entry.kind !== "pi.assistant") continue;
		const message = entry.model?.[0];
		if (message?.stopReason !== "error" && (message?.content ?? []).some((b) => b.type === "text" && b.text?.trim())) count += 1;
	}
	return count;
}

/**
 * A project's instructions saved: the Save ends the editing (its draft dropped) only when that is still the editing it
 * was tapped in (`session`, new each time Edit is tapped: Cancel then Edit while it saved starts another) and the text
 * there is still what was sent (typed on while it saved, on this page or after a visit to another, it is kept). The
 * text is the draft, or the instructions listed when there is none. Returns whether it ended.
 * @param {Map<string, number>} editing id → the editing's session
 * @param {Map<string, string>} drafts id → what is typed
 * @param {string} id
 * @param {number} session
 * @param {string} sent
 * @param {string} saved the instructions listed now
 */
export function endSavedEdit(editing, drafts, id, session, sent, saved) {
	if (editing.get(id) !== session || (drafts.get(id) ?? saved) !== sent) return false;
	drafts.delete(id);
	editing.delete(id);
	return true;
}

/**
 * One opening of a project's Recently deleted: what its last Restore failed with, and the Restores still going (their
 * buttons stay disabled when it is redrawn). New each time it opens, so a Restore from an earlier opening, or from
 * another project's, cannot speak in this one.
 * @param {string} id
 * @returns {{ id: string, error: string | undefined, restoring: Set<string> }}
 */
export function trashSession(id) {
	return { id, error: undefined, restoring: new Set() };
}

/**
 * A Restore done (`error` undefined) or failed, from the opening `from`. Said in the dialog only while that opening is
 * the one `shown` (undefined once closed); otherwise left alone (a failure still has its notice). Returns whether
 * it was `shown`'s.
 * @param {ReturnType<typeof trashSession> | undefined} shown
 * @param {ReturnType<typeof trashSession>} from
 * @param {string} key
 * @param {string} [error]
 */
export function settleRestore(shown, from, key, error) {
	from.restoring.delete(key);
	if (shown !== from) return false;
	from.error = error;
	return true;
}

/**
 * Whether the temporary chat on screen has had anything said in it: a message or reply, a run, a queued message, or one
 * sent before the chat was made (`held`). One with nothing in it ends without asking.
 * @param {State} state
 * @param {number} [held] messages waiting for the chat to be made
 */
export function tempHasMessages(state, held = 0) {
	if (held > 0 || state.busy || state.inbox.length > 0) return true;
	return state.entries.some((e) => e.kind === "pi.user" || e.kind === "pi.assistant");
}

/**
 * What leaving the temporary chat does: an empty one just ends; one with messages asks "End this temporary chat?". Keep
 * it as a chat is offered only where a kept chat would show (Settings → Experimental → Multiple chats per agent) and
 * once the server made it (one still on its way has no id to keep).
 * @param {{ messages: boolean, threads: boolean, made: boolean }} at
 * @returns {{ ask: false } | { ask: true, keep: boolean }}
 */
export function tempLeave(at) {
	if (!at.messages) return { ask: false };
	return { ask: true, keep: at.threads && at.made };
}

/**
 * Whether Keep it as a chat can be pressed now: only with the server there to answer. Kept offline, it would only be
 * queued, and a connection lost past the grace period ends the chat before the keep arrives (docs/threads.md §7).
 * @param {{ keep: boolean, connected: boolean }} at
 * @returns {{ enabled: boolean, reason?: string }}
 */
export function keepReady(at) {
	if (!at.keep) return { enabled: false };
	return at.connected ? { enabled: true } : { enabled: false, reason: "Reconnect to keep this chat" };
}

/**
 * The server's answer to a `keep` waiting for one (`{id, requestId}`): "kept" on its ack, "failed" on an error naming
 * it; undefined for any other frame. Only then is the temporary chat over on this page.
 * @param {{ id: number, requestId: string } | undefined} keeping
 * @returns {"kept" | "failed" | undefined}
 */
export function keepAnswer(keeping, message) {
	if (keeping === undefined || message.requestId !== keeping.requestId) return undefined;
	if (message.type === "ack") return "kept";
	if (message.type === "error") return "failed";
	return undefined;
}

/**
 * The toast for a keep the server refused (its error's `message`). Refused as not a temporary chat (kept or ended
 * meanwhile, on another device, say) it isn't one any more; otherwise (its words not indexed, say) it still is.
 */
export function keepFailedText(message) {
	const why = message ?? "the server refused";
	return /only a temporary chat/i.test(why) ? `Couldn't keep this chat: ${why}.` : `Couldn't keep this chat: ${why}. It's still temporary.`;
}

/**
 * "End and delete" asked of a temporary chat, by its id: its `{type: "end", conversationId, requestId, at}` is sent
 * (again on each new socket) until the server answers. Ending one twice keeps the first request.
 * @param {Map<number, { type: "end", conversationId: number, requestId: string, at?: number }>} ends
 * @param {number} [at] when it was asked (the oldest kept on this device go first, `storedEnds`)
 */
export function queueEnd(ends, conversationId, requestId, at) {
	if (!ends.has(conversationId)) ends.set(conversationId, { type: "end", conversationId, requestId, ...(at === undefined ? {} : { at }) });
	return ends.get(conversationId);
}

/** Errors meaning the chat is ended already: gone, or not a temporary chat (kept, or never one). */
const ENDED_ALREADY = /only a temporary chat|unknown conversation|gone|not found/i;

/**
 * Settle a pending end by the server's answer: its ack, or an error saying there is nothing left to end. Any other
 * error keeps it for the next socket. Returns the id of the chat whose end was settled (its error is no news to the
 * user), or undefined.
 * @param {Map<number, { type: "end", conversationId: number, requestId: string }>} ends
 * @returns {number | undefined}
 */
export function settleEnd(ends, message) {
	if (!message.requestId || (message.type !== "ack" && message.type !== "error")) return undefined;
	for (const [id, end] of ends) {
		if (end.requestId !== message.requestId) continue;
		if (message.type === "error" && !ENDED_ALREADY.test(message.message ?? "")) return undefined;
		ends.delete(id);
		return id;
	}
	return undefined;
}

/**
 * The ends kept on this device, one key each (`pendingEndKey`), so one asked offline survives a reload or a closed tab
 * and is sent by whichever tab connects next. One key each, not one list: two tabs offline each adding an end can't
 * write over the other's. Ids only, never what was said. None goes for its age: another device showing the chat keeps
 * it going for as long as it does, and once the chat is gone the server answers its end with an error that settles it.
 */
export const PENDING_END_PREFIX = "pi-term.pending-end.";
/** The single list an earlier build kept them in: read once into keys of their own, then removed. */
export const LEGACY_PENDING_ENDS_KEY = "pi-term.pending-ends";

export function pendingEndKey(conversationId) {
	return `${PENDING_END_PREFIX}${conversationId}`;
}

function parsePendingEnd(key, value) {
	if (typeof key !== "string" || !key.startsWith(PENDING_END_PREFIX)) return undefined;
	const id = key.slice(PENDING_END_PREFIX.length);
	const conversationId = Number(id);
	if (!Number.isSafeInteger(conversationId) || conversationId <= 0 || String(conversationId) !== id) return undefined;
	let end;
	try {
		end = JSON.parse(value ?? "null");
	} catch {
		return undefined;
	}
	if (!end || typeof end.requestId !== "string" || end.requestId === "" || !Number.isFinite(end.at)) return undefined;
	return { type: "end", conversationId, requestId: end.requestId, at: end.at };
}

function legacyEnds(json) {
	let parsed;
	try {
		parsed = JSON.parse(json ?? "null");
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	return parsed.flatMap((end) => {
		const kept = end && Number.isSafeInteger(end.conversationId) ? parsePendingEnd(pendingEndKey(end.conversationId), JSON.stringify(end)) : undefined;
		return kept === undefined ? [] : [kept];
	});
}

/** Keep an end on this device (`storage`, localStorage): one write of its own key, nothing read. */
export function storeEnd(storage, { conversationId, requestId, at }) {
	storage.setItem(pendingEndKey(conversationId), JSON.stringify({ requestId, at }));
}

export function forgetEnd(storage, conversationId) {
	storage.removeItem(pendingEndKey(conversationId));
}

/**
 * The ends kept on this device (`storage`, localStorage), oldest first: asked in a tab since reloaded or closed, or in
 * another. The earlier build's list becomes keys of their own (a chat's end already kept stays) and goes; anything
 * malformed goes too. None is dropped for age or number: each stays until the server answers it, which it does even
 * for a chat long gone.
 * @returns {{ type: "end", conversationId: number, requestId: string, at: number }[]}
 */
export function storedEnds(storage) {
	const legacy = storage.getItem(LEGACY_PENDING_ENDS_KEY);
	if (legacy !== null) {
		for (const end of legacyEnds(legacy)) if (storage.getItem(pendingEndKey(end.conversationId)) === null) storeEnd(storage, end);
		storage.removeItem(LEGACY_PENDING_ENDS_KEY);
	}
	// The keys first: removing one while going through them would skip the next.
	const keys = [];
	for (let i = 0; i < storage.length; i++) {
		const key = storage.key(i);
		if (key?.startsWith(PENDING_END_PREFIX)) keys.push(key);
	}
	const ends = [];
	for (const key of keys) {
		const end = parsePendingEnd(key, storage.getItem(key));
		if (end === undefined) storage.removeItem(key);
		else ends.push(end);
	}
	ends.sort((a, b) => a.at - b.at || a.conversationId - b.conversationId);
	return ends;
}

/**
 * What an accepted `opened` does to the composer's draft: nothing when it names the chat shown, or a new chat made for
 * it ("keep"); a thread gone carries it along ("carry"), as nothing opens that one again; a temporary chat over (ended
 * elsewhere, or past its grace period while offline) takes it with it ("discard"), so nothing private lands in Main's
 * composer; otherwise each chat has its own ("swap").
 * @param {{ focusId: number, focus: { kind: string } }} state
 * @param {number} pendingId the id a new chat on its way is shown under
 * @returns {"keep" | "swap" | "carry" | "discard"}
 */
export function draftOnOpened(state, message, pendingId) {
	const id = message.conversationId ?? MAIN_CONVERSATION;
	if (id === state.focusId) return "keep";
	if (state.focus.kind === "temp" && message.kind !== "temp") return "discard";
	if (state.focusId === pendingId && (message.kind === "thread" || message.kind === "temp")) return "keep";
	return state.focusId > MAIN_CONVERSATION ? "carry" : "swap";
}

/**
 * Whether going to `route` leaves the temporary chat: another chat does (Main, a thread); a view or page in the chat's
 * place (Files, Artifacts, Settings) doesn't, and coming back returns to it.
 * @param {ReturnType<typeof parseRoute>} route
 */
export function leavesTemp(route) {
	return route.kind === "main" || route.kind === "thread" || route.kind === "session";
}

/**
 * @typedef {{ seen: number, n: number, counted?: number }} Mark
 * `seen`: the newest entry id the user had on screen; `n`: replies counted since; `counted`: the last reply counted.
 */

/**
 * The replies not yet seen in each conversation, from the newest `summaries` frame (docs/threads.md §4.2). A row is
 * unread when its last message is the agent's and newer than the one the user saw; each such reply that comes adds
 * one. The conversation in sight (`inSight`: on screen, the tab visible) is read up to its last message, and so is one
 * met for the first time (what the page opens with counts as read). A message the user sent (here or on another
 * device) reads it too. Conversations no longer listed are dropped. Each row's server marker (`Summary.seen`, the
 * newest entry any device showed) counts too, an agent's absent one as nothing seen.
 * @param {Record<string, Mark>} marks
 * @param {Summary[]} list
 * @param {number | undefined} inSight
 * @returns {Record<string, Mark>}
 */
export function markUnread(marks, list, inSight) {
	/** @type {Record<string, Mark>} */
	const next = {};
	for (const row of list) {
		const last = row.last;
		const newest = last?.entryId ?? 0;
		// The server's seen marker: what any device showed is read here too, and a row met for the first time is unread
		// from it, not read in full. An agent's row without one was never shown on any device, so it counts from zero; a
		// thread's (made before markers) is still read in full when first met.
		const shared = Number.isSafeInteger(row.seen) ? row.seen : row.kind === "agent" ? 0 : undefined;
		let mark = marks[row.id];
		// A mark past the last message (one kept from a server marker before they were checked) would hide every reply
		// to come; at the last message it reads the same.
		if (mark !== undefined && mark.seen > newest) mark = { ...mark, seen: newest };
		// Past what was counted here, every counted reply was seen; short of it, only the last one is known to be unseen
		// (a row carries its last message alone), so the count drops to one rather than keeping replies seen elsewhere.
		if (shared !== undefined && (mark === undefined || shared > mark.seen)) {
			if (shared >= newest) mark = { seen: shared, n: 0 };
			else if (mark === undefined || mark.counted === undefined || mark.counted <= shared) mark = { seen: shared, n: 0 };
			else mark = { seen: shared, n: Math.min(mark.n, 1), counted: mark.counted };
		}
		// "Mark as unread" on any device (the server's reset): this device's mark comes down to it, once per reset.
		const reset = row.unreadMark;
		if (reset && mark?.resetAt !== reset.at && (mark === undefined || mark.seen > reset.seen)) mark = { seen: reset.seen, n: 1, counted: newest, resetAt: reset.at };
		if (row.id === inSight || mark === undefined) next[row.id] = { seen: Math.max(mark?.seen ?? 0, newest), n: 0 };
		else if (!last || last.entryId <= mark.seen) next[row.id] = mark;
		else if (last.from === "user") next[row.id] = { seen: newest, n: 0 };
		else next[row.id] = mark.counted === newest ? mark : { seen: mark.seen, n: mark.n + 1, counted: newest };
	}
	return next;
}

/**
 * The conversation the user has in sight, whose replies count as read: the chat tab shown with the page visible and
 * the transcript loaded, nothing covering it (a modal dialog, or the sidebar as a drawer over it on a narrow screen).
 * @param {{ tab: string | undefined, visible: boolean, loaded: number | undefined, focusId: number, dialog: boolean, drawer: boolean }} view
 * @returns {number | undefined}
 */
export function inSightOf({ tab, visible, loaded, focusId, dialog, drawer }) {
	if (tab !== "agent" || !visible || loaded !== focusId || dialog || drawer) return undefined;
	return focusId;
}

/**
 * The unread count of the chat on screen: none while it is in sight, and what its row would show while something covers
 * it (a dialog, the phone's drawer), so a reply that came meanwhile keeps its badge.
 * @param {number} id
 * @param {number | undefined} inSight inSightOf's
 * @param {Mark | undefined} mark
 * @param {Summary} row
 */
export function shownUnread(id, inSight, mark, row) {
	return inSight === id ? 0 : unreadOf(mark, row);
}

/**
 * How many unread replies a row shows: the count kept, at least one while its last message is an unseen reply (a mark
 * kept from before a reload has no count).
 * @param {Mark | undefined} mark
 * @param {Summary} row
 */
export function unreadOf(mark, row) {
	if (!mark || row.last?.from !== "assistant" || row.last.entryId <= mark.seen) return 0;
	return Math.max(1, mark.n);
}

/** Strip inline and leading block Markdown markers from a one-line sidebar preview while preserving code contents. */
function plainPreview(text) {
	const code = [];
	const held = String(text ?? "").replace(/`([^`]+)`/g, (_, inner) => {
		const index = code.push(inner) - 1;
		return `\u0000CODE${index}\u0000`;
	});
	const stripped = held
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/__([^_]+)__/g, "$1")
		.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1$2")
		.replace(/~~([^~]+)~~/g, "$1")
		.replace(/^\s*(?:#{1,6}\s+|>\s+)+/gm, "")
		.replace(/^\*{2,}|\*{2,}$/g, "")
		.replace(/\s+/g, " ")
		.trim();
	return stripped.replace(/\u0000CODE(\d+)\u0000/g, (_, index) => code[Number(index)] ?? "");
}

/** A row's preview line: the last thing said, "You: " before the user's own, "<name>: " before another agent's. */
export function previewText(last) {
	if (!last?.text) return "";
	if (last.agent?.name) return `${last.agent.name}: ${plainPreview(last.text)}`;
	// One the server summed up before it told messages apart: the header is still in its text.
	const sent = last.from === "user" ? agentMessageFor(last.text) : undefined;
	if (sent) return `${sent.name}: ${plainPreview(sent.text)}`;
	// pi-term asking Main for an agent's brief is in Main's chat as a user message, but isn't the user's words.
	if (last.from === "user" && last.text.startsWith(BRIEF_REQUEST_PREFIX)) return briefRequestTitle(last.text);
	// pi-term asking Main to update a project's notes isn't the user's words either.
	if (last.from === "user" && last.text.startsWith(NOTES_REQUEST_PREFIX)) return notesRequestTitle(last.text);
	// An agent's scheduled check is pi-term's input, not the user's.
	if (last.from === "user" && last.text.startsWith(TICK_INPUT_PREFIX)) return tickDivider(last.text);
	if (last.from === "user" && last.text.startsWith(TASK_CHECK_PREFIX)) return taskCheckLine(last.text);
	// A message the user tagged this agent in from another chat: their words, without the header (cut short or not).
	if (last.from === "user" && last.text.startsWith(MENTION_HEADER_PREFIX)) {
		const end = last.text.indexOf("]");
		return `You: ${end >= 0 ? plainPreview(last.text.slice(end + 1)) : "…"}`;
	}
	const clean = plainPreview(last.text);
	return last.from === "user" ? `You: ${clean}` : clean;
}

/**
 * Whether an approval was asked for by a chat: by the chat itself, by a helper working for its agent (the card names the
 * agent, or the agent's chat), or Main's proposed change to its agent (docs/threads.md §18.9).
 * @param {{ id?: unknown, conversationId?: unknown, agent?: { id?: unknown, conversationId?: unknown }, edit?: { agentId?: unknown } }} approval
 * @param {{ id: number, agentId?: string }} chat
 */
export function askedBy(approval, chat) {
	if (String(approval.conversationId) === String(chat.id) || approval.agent?.conversationId === chat.id) return true;
	return chat.agentId !== undefined && (approval.agent?.id === chat.agentId || approval.edit?.agentId === chat.agentId);
}

/**
 * Whether a chat's turn waits on the user: an approval it asked for (askedBy) that is still unanswered and not parked (a
 * parked one is one the agent stopped waiting on). The one rule the chat's live line, its tool rows and its sidebar row
 * read, so a turn that waits on the user is never also drawn as working.
 * @param {{ kind?: unknown, conversationId?: unknown, decision?: unknown, parkedAt?: unknown, agent?: { id?: unknown, conversationId?: unknown }, edit?: { agentId?: unknown } }} approval
 * @param {{ id: number, agentId?: string }} chat
 */
export function holdsChat(approval, chat) {
	// What Main proposes for an agent (kind "agent") holds nobody's task: propose_edit has already returned, and the agent
	// it is about goes on running, so its chat and row keep saying what it is doing.
	return approval.kind !== "agent" && approval.decision === undefined && !approval.parkedAt && askedBy(approval, chat);
}

/**
 * Which daily limit an agent has reached today, if any: "budget" (spend only), "runs" (autonomous runs only),
 * "both" (both limits), or undefined (neither). Recomputed from the agent's limits and today's totals so raising a
 * limit clears the state immediately; falls back to `today.overLimit` when a caller omits the limits.
 * @param {{ dailyUsd?: number | null, runsPerDay?: number | null, today?: { usd?: number, runs?: number, overLimit?: boolean } } | undefined} agent
 * @returns {"budget" | "runs" | "both" | undefined}
 */
export function agentOverLimit(agent) {
	if (!agent?.today) return undefined;
	const hasUsd = typeof agent.dailyUsd === "number";
	const hasRuns = typeof agent.runsPerDay === "number";
	if (hasUsd || hasRuns || agent.dailyUsd === null || agent.runsPerDay === null) {
		const usdOver = hasUsd && (agent.today.usd ?? 0) >= agent.dailyUsd;
		const runsOver = hasRuns && (agent.today.runs ?? 0) >= agent.runsPerDay;
		if (usdOver && runsOver) return "both";
		if (usdOver) return "budget";
		if (runsOver) return "runs";
		return undefined;
	}
	return agent.today.overLimit ? "both" : undefined;
}

/**
 * What a row's small glyph says, the one that matters most first: an approval waiting for the user (the only one they
 * can act on), paused, or over today's limit. None for an agent running as usual.
 * @param {Summary} row
 * @param {{ kind?: unknown, conversationId?: unknown, decision?: unknown, parkedAt?: unknown, agent?: { id?: unknown, conversationId?: unknown }, edit?: { agentId?: unknown } }[]} approvals the `approvals` frame's cards (holdsChat)
 * @returns {"approval" | "paused" | "over" | undefined}
 */
export function agentState(row, approvals = []) {
	if (approvals.some((a) => holdsChat(a, { id: row.id, agentId: row.agent?.id }))) return "approval";
	if (row.agent?.paused) return "paused";
	if (agentOverLimit(row.agent)) return "over";
	return undefined;
}

/**
 * The sidebar's agent rows under Main: each agent's summary with its state glyph, the most recently active first (its
 * last message, else when it was made), pinned ones before the rest.
 * @param {Summary[]} summaries
 * @param {any[]} [approvals]
 */
export function agentRows(summaries, approvals = []) {
	const active = (row) => row.last?.at ?? row.updatedAt ?? 0;
	return summaries
		.filter((row) => row.kind === "agent" && row.agent)
		.map((row) => ({ ...row, state: agentState(row, approvals) }))
		.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || active(b) - active(a) || b.id - a.id);
}

/** "$0.12": an agent's spend, always to the cent (the bar's line is read at a glance); some spend under half a cent is "<$0.01", not "$0.00". */
export function dollars(usd) {
	const value = Number.isFinite(usd) ? Math.max(0, usd) : 0;
	return value > 0 && value < 0.005 ? "<$0.01" : `$${value.toFixed(2)}`;
}

/**
 * The line under an agent's name in the bar, kept short for a phone: "Paused", else today's spend against its limit
 * ("$0.12 of $0.50"), or just the spend with none ("$0.12"). Its next check is in the header (agentNextLine).
 * @param {SummaryAgent | undefined} agent
 */
export function agentStatusLine(agent) {
	if (!agent) return "";
	if (agent.paused) return agent.pausedReason === "main" ? `Paused by ${mainLabel()}` : "Paused";
	const spent = dollars(agent.today?.usd ?? 0);
	return agent.dailyUsd === null || agent.dailyUsd === undefined ? spent : `${spent} of ${dollars(agent.dailyUsd)}`;
}

/**
 * A scheduled agent's next check, in the chat header: "Next check tomorrow 8:00", or "Checking now…" while
 * one runs; nothing when it has no schedule, is paused, or has no next time. While the chat has no transcript yet
 * (store/hooks.ts useChatWaiting: a skeleton, or a load that failed) the scheduled line waits for it; a run going says so.
 * @param {SummaryAgent | undefined} agent
 * @param {number} [now]
 * @param {boolean} [waiting] no transcript is drawn yet (store/hooks.ts useChatWaiting)
 */
export function agentNextLine(agent, now = Date.now(), waiting = false) {
	if (!agent?.schedule || agent.paused) return "";
	if (agent.checking) return "Checking now…";
	if (waiting) return "";
	return Number.isFinite(agent.nextAt) ? `Next check ${nearTime(agent.nextAt, now)}` : "";
}

/**
 * An agent's Profile's Today: spend and runs against its limits ("$0.12 of $0.50", "4 of 24"; "no limit" for none).
 * @returns {{ spent: string, runs: string }}
 */
export function agentToday(agent) {
	const usd = agent?.today?.usd ?? 0;
	const runs = agent?.today?.runs ?? 0;
	const spent = agent?.dailyUsd === null || agent?.dailyUsd === undefined ? `${dollars(usd)}, no limit` : `${dollars(usd)} of ${dollars(agent.dailyUsd)}`;
	const ran = agent?.runsPerDay === null || agent?.runsPerDay === undefined ? `${runs} run${runs === 1 ? "" : "s"}, no limit` : `${runs} of ${agent.runsPerDay}`;
	return { spent, runs: ran };
}

/** What counts toward an agent's daily runs, under the limit's field and the day's count. */
export const AGENT_RUNS_NOTE = "Scheduled checks, events and requests from Main or other agents count toward these. Your own messages don't count as runs.";

/**
 * Where today's autonomous runs went, by who asked ("1 scheduled check · 1 request from Main · 1 from another agent"),
 * what is left of the day's runs, and when the day starts again: the instant on this device's clock, with the time zone
 * whose midnight it is. Empty parts are left out; nothing at all before the server sends a breakdown.
 * @param {SummaryAgent | undefined} agent
 * @param {number} [now]
 * @returns {{ sources: string, left: string, reset: string }}
 */
export function agentRunsBreakdown(agent, now = Date.now()) {
	const today = agent?.today;
	const by = today?.bySource;
	const count = (key) => Math.max(0, Math.floor(Number(by?.[key]) || 0));
	const parts = [];
	const add = (n, one, many) => n > 0 && parts.push(`${n} ${n === 1 ? one : many}`);
	if (by) {
		add(count("scheduled"), "scheduled check", "scheduled checks");
		add(count("main"), `request from ${mainLabel()}`, `requests from ${mainLabel()}`);
		add(count("agent"), "from another agent", "from other agents");
		add(count("helper"), "helper report", "helper reports");
		add(count("other"), "other", "other");
	}
	const left = typeof today?.runsLeft === "number" ? (today.runsLeft === 0 ? "None left today" : `${today.runsLeft} left today`) : "";
	const reset = Number.isFinite(today?.resetAt) ? `Resets ${nearTime(today.resetAt, now)}${today.timeZone ? ` (midnight, ${today.timeZone})` : ""}` : "";
	return { sources: parts.join(" · "), left, reset };
}

/**
 * The connectors an agent's settings list, one row each: those connected (ticked when on its list), then names its
 * record still keeps whose connector is gone, which are marked `gone`, never shown as a healthy tick, and dropped when
 * the form is saved. Before the list of connectors has loaded (`available` undefined) nothing is called gone.
 * @param {string[] | undefined} available
 * @param {string[] | undefined} chosen
 * @returns {{ name: string, checked: boolean, gone: boolean }[]}
 */
export function agentConnectorRows(available, chosen) {
	const picked = chosen ?? [];
	const names = [...new Set([...(available ?? []), ...picked])];
	return names.map((name) => ({ name, checked: picked.includes(name), gone: available !== undefined && !available.includes(name) }));
}

/**
 * Removed connectors an agent's own words still name, as one line for its settings ("Its brief and notes mention
 * crm-read, which was removed. Review them."); "" for none.
 * @param {{ name: string, in: string[] }[] | undefined} mentions
 */
export function connectorMentionsNote(mentions) {
	if (!mentions?.length) return "";
	const list = (items) => items.join(", ").replace(/, ([^,]*)$/, " and $1");
	const where = list([...new Set(mentions.flatMap((each) => each.in))]);
	const several = mentions.length > 1;
	return `Its ${where} ${where.includes(" and ") || where === "notes" ? "mention" : "mentions"} ${list(mentions.map((each) => each.name))}, ${several ? "connectors that are" : "a connector that is"} no longer connected. Review ${where.includes(" and ") || where === "notes" ? "them" : "it"}.`;
}

/**
 * What agents moved from one connector to another would gain, lose and stop being asked about, as the lines the
 * removal dialog shows before it applies anything. Tools that run without asking are said so, since that is the access
 * that widens unseen.
 * @param {{ unknown?: boolean, lost?: { name: string }[], gained?: { name: string, ask: boolean }[], approval?: { name: string, askBefore: boolean, askAfter: boolean }[] } | undefined} access
 * @returns {{ text: string, warn?: boolean }[]}
 */
export function connectorAccessLines(access) {
	if (!access) return [];
	if (access.unknown) return [{ text: "The tools of one of them aren't listed yet, so they can't be compared. Refresh both first.", warn: true }];
	const names = (tools) => tools.map((tool) => tool.name).join(", ");
	const lines = [];
	const lost = access.lost ?? [];
	const gained = access.gained ?? [];
	const asks = gained.filter((tool) => tool.ask);
	const free = gained.filter((tool) => !tool.ask);
	const looser = (access.approval ?? []).filter((tool) => tool.askBefore && !tool.askAfter);
	const stricter = (access.approval ?? []).filter((tool) => !tool.askBefore && tool.askAfter);
	if (lost.length) lines.push({ text: `Loses: ${names(lost)}` });
	if (asks.length) lines.push({ text: `Gains, asking first: ${names(asks)}` });
	if (free.length) lines.push({ text: `Gains, without asking: ${names(free)}`, warn: true });
	if (looser.length) lines.push({ text: `No longer asks first: ${names(looser)}`, warn: true });
	if (stricter.length) lines.push({ text: `Now asks first: ${names(stricter)}` });
	return lines.length ? lines : [{ text: "Same tools, same approvals." }];
}

/**
 * What an agent's composer says while nothing is typed: over today's limit, its unattended work waits and only the
 * user's own messages start a run (docs/threads.md §18.3); paused, the same; else whom the message goes to.
 * @param {SummaryAgent | undefined} agent
 * @param {string} name
 */
export function agentComposerHint(agent, name) {
	const over = agentOverLimit(agent);
	if (over === "runs") {
		const runs = typeof agent?.runsPerDay === "number" ? ` (${agent.today?.runs ?? 0} of ${agent.runsPerDay})` : "";
		return `Daily run limit reached${runs} · runs only when you send`;
	}
	if (over === "budget") return "Over today's budget · runs only when you send";
	if (over) return "Over today's limit · runs only when you send";
	if (agent?.paused) return "Paused · runs only when you send";
	return `Message ${name}`;
}

/** The avatar tile's colours (the server's AGENT_COLORS), "" the plain ink tile. */
export const AGENT_COLORS = ["", "orange", "blue", "green", "purple", "red", "teal", "slate"];

/**
 * Each colour as the tile draws it now, by name: the faces' palette (a dark tile, the letter in its body colour), since
 * green means working, red failed and amber your turn. The stored names stay the server's, so agents saved before keep
 * their tile; what the picker calls them follows what it draws.
 */
export const AGENT_COLOR_NAMES = { "": "Plain", orange: "Pink", blue: "Blue", green: "Sky", purple: "Lilac", red: "Cream", teal: "Teal", slate: "Slate" };

/**
 * The faces an agent may wear instead of its letter tile (the server's AGENT_FACES), by id; ui/common/faces.ts draws
 * them. None ("") is the letter tile.
 */
export const AGENT_FACES = ["pip", "fox", "bolt", "puff", "drip", "boo", "moggy", "prof", "ember", "kero", "cub", "shroom"];

export function avatarText(agent) {
	const chosen = String(agent?.avatar ?? "").trim();
	if (chosen) return chosen;
	const first = [...String(agent?.name ?? "").trim()][0];
	return first ? first.toUpperCase() : "?";
}

/**
 * Main's tile, wherever Main shows (its sidebar row, its chat, its approval cards, the "@" list): the face it wears when
 * its row names one (`face` on the main row of the `summaries` frame, kept on the server for every device), else its M.
 * @param {Summary[]} summaries
 * @returns {{ name: string, avatar?: string, face?: string }}
 */
export function mainTile(summaries) {
	const row = summaries.find((each) => each.kind === "main");
	const face = row?.face;
	const avatar = row?.avatar;
	return { name: mainName(summaries), ...(typeof avatar === "string" && avatar !== "" && { avatar }), ...(typeof face === "string" && AGENT_FACES.includes(face) && { face }) };
}

/**
 * The text typed or picked as an emoji avatar, when it is exactly one emoji (a grapheme with an emoji picture, a flag
 * included), trimmed; else undefined. The server takes any one emoji or two letters (src/agents/agents.ts avatarOf).
 * @param {unknown} text
 * @returns {string | undefined}
 */
export function emojiAvatar(text) {
	const value = String(text ?? "").trim();
	if (!value) return undefined;
	const graphemes = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)];
	if (graphemes.length !== 1) return undefined;
	return /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(value) ? value : undefined;
}

/**
 * Which kind a tile is made of, the tab its picker opens on: a face it wears, an emoji, or its letters (none chosen:
 * its name's first letter).
 * @param {{ face?: string, avatar?: string } | undefined} tile
 * @returns {"faces" | "letter" | "emoji"}
 */
export function avatarKind(tile) {
	if (tile?.face && AGENT_FACES.includes(tile.face)) return "faces";
	return emojiAvatar(tile?.avatar) ? "emoji" : "letter";
}

/**
 * Main's name: the one the user gave it (PATCH /main, carried on its row as its face is), else "Main".
 * @param {readonly Summary[]} summaries
 * @returns {string}
 */
export function mainName(summaries) {
	const name = summaries.find((row) => row.kind === "main")?.name;
	return typeof name === "string" && name.trim() !== "" ? name : "Main";
}

let mainLabelNow = "Main";
/**
 * Main's name as every label says it, for the words built outside a component (a tool's summary, a status line, a
 * card): the one the summaries carried last (mainName), "Main" before they come. A component reads it with
 * useMainName (ui/agents/main.ts), which draws it again when it changes.
 */
export function mainLabel() {
	return mainLabelNow;
}

/** Reasoning levels in ascending order (pi-ai THINKING_LEVELS); "" stands for unset (Off or model default). */
export const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const ALL_THINKING_LEVELS = ["off", ...THINKING_LEVELS];

/** Display labels for reasoning levels. */
export const THINKING_LEVEL_LABELS = {
	"": "Default",
	off: "Off",
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Xhigh",
	max: "Max",
};

/** Short descriptions shown under the reasoning picker for each level. */
export const THINKING_LEVEL_HINTS = {
	"": "Uses the model's built-in reasoning default.",
	off: "Reasoning turned off for faster, cheaper replies.",
	minimal: "Lightest reasoning effort.",
	low: "Quick reasoning for routine tasks and scheduled checks.",
	medium: "Balanced depth and speed.",
	high: "Deeper reasoning for harder analysis or coding.",
	xhigh: "Extended reasoning for complex multi-step work.",
	max: "Maximum reasoning budget the model supports.",
};

/** Normalize a stored thinkingLevel: unset or "off" becomes "" (both omit reasoning in pi-durable). */
export function normalizeThinkingLevel(value) {
	if (value === undefined || value === null || value === "" || value === "off") return "";
	return String(value);
}

/**
 * Reasoning options for the picked model: Off (when the model can disable reasoning) or Default (when omitting it uses
 * the model's built-in default), followed by every level the model supports. Falls back to the common set before
 * choices arrive.
 * @param {State["choices"] | undefined} choices
 * @param {string} modelValue
 * @param {string} [current]
 * @returns {{ value: string, label: string, off?: boolean }[]}
 */
export function thinkingLevelOptions(choices, modelValue, current = "") {
	const norm = normalizeThinkingLevel(current);
	const choice = choices?.find((c) => c.value === modelValue);
	const supported = choice?.thinkingLevels;
	if (!Array.isArray(supported) || supported.length === 0) {
		const fallback = ["low", "medium", "high", "xhigh", "max"];
		if (norm && !fallback.includes(norm) && THINKING_LEVELS.includes(norm)) fallback.unshift(norm);
		return [{ value: "", label: "Default", off: false }, ...fallback.map((level) => ({ value: level, label: THINKING_LEVEL_LABELS[level] ?? level }))];
	}
	const canTurnOff = supported.includes("off");
	const levels = supported.filter((level) => level !== "off" && THINKING_LEVELS.includes(level));
	if (norm && !levels.includes(norm) && THINKING_LEVELS.includes(norm)) {
		levels.push(norm);
		levels.sort((a, b) => THINKING_LEVELS.indexOf(a) - THINKING_LEVELS.indexOf(b));
	}
	return [{ value: "", label: canTurnOff ? "Off" : "Default", off: canTurnOff }, ...levels.map((level) => ({ value: level, label: THINKING_LEVEL_LABELS[level] ?? level }))];
}

/**
 * When the model changes in settings, keep the current reasoning level if the new model supports it; otherwise clamp
 * to the nearest supported level (preferring the next lower level first, then higher, else unset).
 * @param {State["choices"] | undefined} choices
 * @param {string} modelValue
 * @param {string} current
 * @returns {{ level: string, clampedFrom?: string }}
 */
export function clampThinkingLevelForModel(choices, modelValue, current) {
	const norm = normalizeThinkingLevel(current);
	if (!norm) return { level: "" };
	const supported = choices?.find((c) => c.value === modelValue)?.thinkingLevels;
	if (!Array.isArray(supported) || supported.length === 0) return { level: norm };
	const levels = supported.filter((level) => level !== "off" && THINKING_LEVELS.includes(level));
	if (levels.includes(norm)) return { level: norm };
	if (levels.length === 0) return { level: "", clampedFrom: norm };
	const idx = THINKING_LEVELS.indexOf(norm);
	if (idx >= 0) {
		for (let i = idx - 1; i >= 0; i--) if (levels.includes(THINKING_LEVELS[i])) return { level: THINKING_LEVELS[i], clampedFrom: norm };
		for (let i = idx + 1; i < THINKING_LEVELS.length; i++) if (levels.includes(THINKING_LEVELS[i])) return { level: THINKING_LEVELS[i], clampedFrom: norm };
	}
	return { level: "", clampedFrom: norm };
}

/**
 * Short label and tone for Overview's "Setup at a glance" row.
 * @param {string | undefined} level
 * @param {State["choices"] | undefined} choices
 * @param {string} modelValue
 */
export function thinkingLevelSummary(level, choices, modelValue) {
	const norm = normalizeThinkingLevel(level);
	if (!norm) {
		const canTurnOff = choices?.find((c) => c.value === modelValue)?.thinkingLevels?.includes("off") === true;
		return { label: canTurnOff ? "Off" : "Default", active: false };
	}
	return { label: `${THINKING_LEVEL_LABELS[norm] ?? norm} reasoning`, active: true };
}

/**
 * The paid image model paired with a chat model value (`provider/modelId`), or undefined for providers without one.
 * @param {string | undefined} modelValue
 * @returns {{ id: "nano-banana" | "gpt-image", label: string, title: string, cost: string } | undefined}
 */
export function providerImageInfo(modelValue) {
	const at = String(modelValue ?? "").indexOf("/");
	const provider = at > 0 ? modelValue.slice(0, at) : "";
	if (provider === "google") return { id: "nano-banana", label: "Nano Banana 3", title: "Nano Banana 3 image generation", cost: "~$0.03/image" };
	if (provider === "openai-api" || provider === "openai") return { id: "gpt-image", label: "GPT Image", title: "GPT Image generation", cost: "~$0.05/image" };
	return undefined;
}

/** Main's settings as its page's fields: its name (empty for "Main"), its tile (face, or letters or emoji), its model and reasoning level (its chat's). */
export function mainFormFields(main) {
	return {
		name: main?.name && main.name !== "Main" ? main.name : "",
		avatar: main?.avatar ?? "",
		color: "",
		face: main?.face ?? "",
		model: main?.model ? `${main.model.provider}/${main.model.modelId}` : "",
		thinkingLevel: normalizeThinkingLevel(main?.thinkingLevel),
	};
}

/**
 * Main's edit as typed, checked as the server will (src/conversations/conversations.ts setMainName): PATCH /main's body
 * (`name`: null for "Main"; `face`: null for the letter) and the model and reasoning level for its chat, by what changed from `started`.
 * @returns {{ errors: Record<string, string>, body?: Record<string, unknown>, model?: { provider: string, modelId: string }, thinkingLevel?: string | null }}
 */
export function mainPayload(form, started) {
	/** @type {Record<string, string>} */
	const errors = {};
	const name = String(form.name ?? "").replace(/\s+/g, " ").trim();
	if (name.length > AGENT_LIMITS.name) errors.name = `At most ${AGENT_LIMITS.name} characters.`;
	if (form.face && !AGENT_FACES.includes(form.face)) errors.face = "Pick one of the faces.";
	const avatar = String(form.avatar ?? "").trim();
	if ([...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(avatar)].length > 2 || avatar.length > 16) errors.avatar = "One emoji or two letters.";
	const at = String(form.model ?? "").indexOf("/");
	if (form.model && (at <= 0 || at === form.model.length - 1)) errors.model = "Pick a model.";
	const rawThinking = String(form.thinkingLevel ?? "");
	if (rawThinking && !ALL_THINKING_LEVELS.includes(rawThinking)) errors.thinkingLevel = "Pick a reasoning level.";
	if (Object.keys(errors).length > 0) return { errors };
	/** @type {Record<string, unknown>} */
	const body = {};
	const was = (key) => String(started?.[key] ?? "");
	if (name !== was("name").replace(/\s+/g, " ").trim()) body.name = name === "" || name.toLowerCase() === "main" ? null : name;
	if ((form.face || "") !== was("face")) body.face = form.face || null;
	if (avatar !== was("avatar").trim()) body.avatar = avatar || null;
	const model = form.model && form.model !== was("model") ? { provider: form.model.slice(0, at), modelId: form.model.slice(at + 1) } : undefined;
	const level = normalizeThinkingLevel(form.thinkingLevel);
	const prevLevel = normalizeThinkingLevel(started?.thinkingLevel);
	const thinkingLevel = level !== prevLevel ? (level || null) : undefined;
	return { errors, body, ...(model ? { model } : {}), ...(thinkingLevel !== undefined ? { thinkingLevel } : {}) };
}

/** The tools the form offers, by extension (src/agents/agents.ts AGENT_EXTENSIONS), in the user's words (§18.3). */
export const EXTENSION_LABELS = {
	"coding-tools": "Files & shell",
	web: "Web",
	browser: "Browser",
	connectors: "Connectors",
	github: "GitHub",
	"claude-code": "Claude Code",
	images: "Images",
	files: "File sharing",
	artifacts: "Publish",
	apps: "Apps",
	helpers: "Helpers",
	advisor: "Advisor",
	"code-review": "Code review",
	reminders: "Reminders",
	ticker: "Live tickers",
};

/** Integrations' names by id (src/plugins/), as the last snapshot listed them: they have no entry above. */
const pluginLabels = new Map();

export function learnPluginLabels(plugins) {
	for (const plugin of plugins ?? []) if (typeof plugin?.id === "string" && typeof plugin.label === "string") pluginLabels.set(plugin.id, plugin.label);
}

export function extensionLabel(name) {
	return EXTENSION_LABELS[name] ?? pluginLabels.get(name) ?? name;
}

/**
 * Settings → Connectors' built-in group as GET /plugins left it (`integrations`, undefined until it answers; `failure`,
 * why the last one failed): an integration's page's line while there is no list, "Loading…" or why it couldn't load;
 * whether the group's intro shows, only over integrations there are; and whether the group shows at all.
 * @param {{ plugins: unknown[] } | undefined} integrations
 * @param {string | undefined} failure
 */
export function integrationsView(integrations, failure) {
	return {
		wait: failure === undefined ? "Loading…" : `Could not load the built-in connectors: ${failure}`,
		intro: failure === undefined && (integrations?.plugins.length ?? 0) > 0,
		// The Built in group: shown once the list names one, or to say why it couldn't load; a build with none has none.
		group: failure !== undefined || (integrations?.plugins.length ?? 0) > 0,
	};
}

/** Settings' Used by for an integration (src/agents/scouts.ts): Main itself, the default, or a scout. */
export const INTEGRATION_USES = [
	["main", "Main"],
	["shared", "Scout (shared)"],
	["own", "Its own agent"],
];

/**
 * The line under Used by: what Main does with it, or who gets Main's requests for it (`agent`, pi-term's agent for it
 * if there is one now, which it makes the first time Main asks).
 * @param {string} label
 * @param {{ use: string, agent: { name: string } | null }} usedBy
 */
export function integrationUseLine(label, { use, agent }) {
	const main = mainLabel();
	if (use === "main") return `${main} uses it directly. What it reads makes the rest of that turn ask before anything goes out.`;
	const named = agent?.name ?? (use === "own" ? `${label} scout` : "Scout");
	return agent ? `${main} hands its requests to ${named}.` : `PiTerm makes ${named} the first time ${main} asks.`;
}

/** @param {string} label */
export function integrationAddButton(label) {
	return { label: `Add ${label}`, icon: "M10 4.5v11M4.5 10h11" };
}

/**
 * The integration a link to its setup names, `#settings/connectors/<id>` exactly (as Main writes it, src/agents/extension.ts
 * `setupLink`), or `#settings/integrations/<id>` from before Integrations moved into Connectors; undefined for any
 * other link.
 * @param {unknown} href
 */
export function setupTarget(href) {
	return /^#settings\/(?:connectors|integrations)\/([a-z][a-z0-9]{0,15})$/.exec(String(href ?? ""))?.[1];
}

/**
 * A link to an integration's setup this build has, drawn as a chip: its id and "Set up <name>". Undefined for any other
 * link, one to an integration the snapshot didn't list included.
 * @param {unknown} href
 */
export function setupChip(href) {
	// Main writes only Connectors' form: an older link opens the page but stays a plain link.
	const id = String(href ?? "").startsWith("#settings/connectors/") ? setupTarget(href) : undefined;
	return id !== undefined && pluginLabels.has(id) ? { id, label: `Set up ${pluginLabels.get(id)}` } : undefined;
}

/** A `{provider, modelId}` as the picker names it ("Claude Sonnet 5.5"), else its id (modelLabel). */
function modelRefLabel(model, choices) {
	return model ? modelLabel({ choices }, `${model.provider}/${model.modelId}`) : "";
}

function limitText(field, value) {
	if (field === "dailyUsd") return value === null ? "No spend limit" : `${dollars(value)} a day`;
	return value === null ? "No run limit" : `${value} run${value === 1 ? "" : "s"} a day`;
}

/** A size of the cloud machine, as Settings → Sandbox and an agent's page name it. @param {string} id */
export function sandboxSizeLabel(id) {
	return { tiny: "Tiny", standard: "Standard", large: "Large" }[id] ?? id;
}

/** One setting of an agent in the words its card uses (Proposal.dc.html). */
function settingText(field, value, choices) {
	switch (field) {
		case "model":
			return modelRefLabel(value, choices);
		case "extensions":
			return value.length === 0 ? "None" : value.map(extensionLabel).join(", ");
		case "connectors":
			return value.length === 0 ? "None" : value.join(", ");
		case "dailyUsd":
		case "runsPerDay":
			return limitText(field, value);
		case "whenMacSleeps":
			return value === "wait" ? "Waits for the Mac" : "Uses the paid model";
		case "sandboxSize":
			return value ? sandboxSizeLabel(value) : "The one in Settings";
		case "shareUserMd":
			return value === false ? "Doesn't share your USER.md" : "Shares your USER.md";
		default:
			return String(value ?? "");
	}
}

const SETTING_LABELS = { purpose: "What it's for", model: "Model", extensions: "Tools", connectors: "Connectors", dailyUsd: "A day, at most", runsPerDay: "Runs a day", whenMacSleeps: "When the Mac sleeps", sandboxSize: "Sandbox size", shareUserMd: "Preferences" };

/**
 * The rows of Main's proposal of a new agent (an `approvals` card of kind "agent" with `agent`, docs/threads.md §18.2),
 * as the mockup has them (Proposal.dc.html): Model, Runs, Tools (chips: the extensions, then connectors), Limits and
 * Preferences. Runs is when it runs on its own, in the words settings uses (`scheduleWords`).
 * @param {any} agent the card's `agent`
 * @param {{ value: string, label: string }[]} [choices] the model picker's
 * @returns {{ label: string, text?: string, chips?: string[] }[]}
 */
export function agentProposalRows(agent, choices = []) {
	const limits = `${limitText("dailyUsd", agent.dailyUsd ?? null)} · ${limitText("runsPerDay", agent.runsPerDay ?? null)}`;
	const chips = [...(agent.extensions ?? []).map(extensionLabel), ...(agent.connectors ?? [])];
	return [
		// None given: the agent is made with the default model (src/agent-do.ts, model ?? defaultModel).
		{ label: "Model", text: modelRefLabel(agent.model, choices) || "The default model" },
		{ label: "Runs", text: scheduleWords(agent.schedule ?? null, agent.gate ?? null) },
		chips.length === 0 ? { label: "Tools", text: "None" } : { label: "Tools", chips },
		{ label: "Limits", text: agent.whenMacSleeps === "wait" ? `${limits} · waits for the Mac` : limits },
		...(agent.sandboxSize ? [{ label: "Sandbox size", text: sandboxSizeLabel(agent.sandboxSize) }] : []),
		{ label: "Preferences", text: settingText("shareUserMd", agent.shareUserMd, choices) },
	];
}

/**
 * The rows of Main's proposed edit of an agent (a card of kind "agent" with `edit`, §18.9): each setting it changes,
 * before and after, in the card's words. Only widening edits get a card; narrowing ones were applied already. A
 * changed schedule or gate is one Runs row: a side that doesn't name the schedule (only the gate changed) has the one
 * the agent has now (`current`, its record or summary), else the server's words for it (`scheduleText`).
 * @param {{ before: Record<string, any>, after: Record<string, any> }} edit
 * @param {{ value: string, label: string }[]} [choices]
 * @param {{ schedule?: any, gate?: any }} [current] the agent as it is now
 * @returns {{ label: string, before: string, after: string }[]}
 */
export function agentEditRows(edit, choices = [], current) {
	const after = edit.after ?? {};
	const before = edit.before ?? {};
	const rows = Object.keys(after)
		.filter((field) => field !== "schedule" && field !== "gate" && field !== "scheduleText")
		.map((field) => ({
			label: SETTING_LABELS[field] ?? field,
			before: settingText(field, before[field] ?? (field === "connectors" ? [] : null), choices),
			after: settingText(field, after[field], choices),
		}));
	if ("schedule" in after || "gate" in after) {
		const known = current !== undefined && "schedule" in current;
		const was = "schedule" in before ? before.schedule : known ? current.schedule : undefined;
		const wasGate = "gate" in before ? before.gate : (current?.gate ?? null);
		const side = (schedule, gate, text) => (schedule === undefined ? (text ?? "") : scheduleWords(schedule, gate));
		// Removing the schedule (null) removes the gate with it.
		const now = "schedule" in after ? after.schedule : was;
		const nowGate = after.schedule === null ? null : "gate" in after ? after.gate : wasGate;
		rows.push({ label: "Runs", before: side(was, wasGate, before.scheduleText), after: side(now, nowGate, after.scheduleText) });
	}
	return rows;
}

/**
 * How long until a proposal card's day is up (`expiresAt`), from now: a card drawn late in its day (the app opened
 * hours after Main proposed it) greys out when the server stops taking its answer, not a whole day later. A clock that
 * disagrees with the server's only moves that by its difference: early or late, the server's 404 settles it.
 * @param {{ expiresAt?: number }} approval
 * @param {number} now
 */
export function cardWait(approval, now) {
	return Math.max(0, (approval.expiresAt ?? now) - now);
}

/** The shortest interval with a watch (a gate) and without one, as src/jobs/schedule.ts checks them; and the longest. */
export const SCHEDULE_LIMITS = { gated: 15, ungated: 60, most: 7 * 24 * 60 };

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** The form's day chips, Sunday first (0 = Sunday, as the server counts them). */
export const DAY_LETTERS = ["S", "M", "T", "W", "T", "F", "S"];

/**
 * A schedule as the server stores and compares it: days sorted and none when all seven are on (absent is every day), so
 * the same schedule sent again reads as the same and doesn't make it due at once.
 * @param {any} schedule
 */
function normalSchedule(schedule) {
	if (!schedule) return null;
	if (schedule.every !== undefined) return { every: schedule.every };
	const days = schedule.days === undefined ? undefined : [...new Set(schedule.days)].sort((a, b) => a - b);
	return { daily: schedule.daily, ...(days === undefined || days.length === 7 ? {} : { days }) };
}

/** "8:00" from "08:00"; the minutes kept. */
function clockText(daily) {
	const match = /^(\d{1,2}):(\d{2})$/.exec(String(daily ?? ""));
	return match ? `${Number(match[1])}:${match[2]}` : String(daily ?? "");
}

/** Weekdays in words: "Mon–Fri" for a run of three or more, else "Mon, Wed". */
function daysText(days) {
	const sorted = [...new Set(days)].sort((a, b) => a - b);
	const parts = [];
	for (let i = 0; i < sorted.length; ) {
		let j = i;
		while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
		if (j - i >= 2) parts.push(`${DAY_NAMES[sorted[i]]}–${DAY_NAMES[sorted[j]]}`);
		else for (let k = i; k <= j; k++) parts.push(DAY_NAMES[sorted[k]]);
		i = j + 1;
	}
	return parts.join(", ");
}

/**
 * When an agent runs, in the words the form, settings and Main's cards share: "When you message it", "Every 2 hours",
 * "Every 30 minutes", "Every day at 8:00, Mon–Fri", and the watch after it (", when <url> changes").
 * @param {any} schedule `{every}` | `{daily, days?}` | null
 * @param {any} [gate] `{url}` | `{github}` | null
 */
export function scheduleWords(schedule, gate) {
	const normal = normalSchedule(schedule);
	if (!normal) return "When you message it";
	let when;
	if (normal.every !== undefined) {
		const hours = normal.every / 60;
		when = normal.every % 60 === 0 ? (hours === 1 ? "Every hour" : `Every ${hours} hours`) : `Every ${normal.every} minutes`;
	} else when = `Every day at ${clockText(normal.daily)}${normal.days ? `, ${daysText(normal.days)}` : ""}`;
	if (gate?.url) return `${when}, when ${gate.url} changes`;
	if (gate?.github) return `${when}, when GitHub ${gate.github} changes`;
	return when;
}

/**
 * A time near now as a schedule line says it, on the device's clock: "today 14:00" (just "7:58" once past),
 * "tomorrow 8:00", "yesterday 7:58", a weekday within the week either way, and a date beyond.
 * @param {number} at
 * @param {number} [now]
 */
export function nearTime(at, now = Date.now()) {
	const date = new Date(at);
	const clock = `${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`;
	const day = (t) => {
		const d = new Date(t);
		d.setHours(0, 0, 0, 0);
		return d.getTime();
	};
	const days = Math.round((day(at) - day(now)) / 86_400_000);
	// Later today says so ("next: today 14:00"); earlier today is just the time ("last: 7:58").
	if (days === 0) return at > now ? `today ${clock}` : clock;
	if (days === 1) return `tomorrow ${clock}`;
	if (days === -1) return `yesterday ${clock}`;
	if (Math.abs(days) < 7) return `${DAY_NAMES[date.getDay()]} ${clock}`;
	return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${clock}`;
}

/** How a scheduled check went, in a word: answered in its chat is "reported" (as the mockup has it). */
function outcomeText(last) {
	if (last.outcome === "answered" || last.outcome === "reported") return "reported";
	if (last.outcome === "quiet") return "nothing new";
	if (last.outcome === "skipped") return last.text ? `skipped (${last.text})` : "skipped";
	return "failed";
}

/**
 * Settings' "When it runs" row: the schedule in words, then when it is next due (or that a check is underway, or that
 * it is paused) and how the last check went, each when there is one.
 * @param {any} agent GET /agents/<id>, or a summary's `agent`
 * @param {number} [now]
 * @returns {{ text: string, next?: string, last?: string }}
 */
export function agentRunsLine(agent, now = Date.now()) {
	const text = scheduleWords(agent?.schedule ?? null, agent?.gate ?? null);
	/** @type {{ text: string, next?: string, last?: string }} */
	const line = { text };
	if (agent?.schedule) {
		if (agent.checking) line.next = "checking now";
		else if (agent.paused || agent.status === "paused") line.next = "paused";
		else if (Number.isFinite(agent.nextAt)) line.next = `next: ${nearTime(agent.nextAt, now)}`;
	}
	if (agent?.lastRun && Number.isFinite(agent.lastRun.at)) line.last = `last: ${nearTime(agent.lastRun.at, now)} · ${outcomeText(agent.lastRun)}`;
	return line;
}

/** The form's watch field as a gate: a path starting with "/" is GitHub's API, anything else a page. */
function gateOf(text) {
	const watch = String(text ?? "").trim();
	if (!watch) return null;
	return watch.startsWith("/") ? { github: watch } : { url: watch };
}

/**
 * The form's "When it runs" fields, checked as src/jobs/schedule.ts and gate.ts check them, as the body's `schedule`
 * and `gate`. "When you message it" sends `schedule: null` (and no watch, which only matters with a schedule).
 * @param {any} form
 * @param {Record<string, string>} errors filled by field: "schedule" or "gate"
 * @returns {{ schedule: any, gate: any }}
 */
function schedulePayload(form, errors) {
	if (form.runs !== "every" && form.runs !== "daily") return { schedule: null, gate: null };
	const gate = gateOf(form.watch) ?? form.watchPlugin ?? null;
	if (gate?.url !== undefined && !/^https?:\/\/[^\s/]+/i.test(gate.url)) errors.gate = "A page's address (https://…) or a GitHub API path (/repos/owner/repo/issues).";
	else if (gate?.github !== undefined && gate.github.startsWith("//")) errors.gate = "A GitHub API path starts with a single /.";
	if (form.runs === "every") {
		const typed = String(form.everyCount ?? "").trim();
		const count = /^\d+$/.test(typed) ? Number(typed) : Number.NaN;
		const every = form.everyUnit === "minutes" ? count : count * 60;
		const least = gate ? SCHEDULE_LIMITS.gated : SCHEDULE_LIMITS.ungated;
		if (!Number.isSafeInteger(every) || every <= 0) errors.schedule = "A whole number.";
		else if (every < least) errors.schedule = gate ? "At most every 15 minutes." : "At most every hour without a watch (every 15 minutes with one).";
		else if (every > SCHEDULE_LIMITS.most) errors.schedule = "At least once a week.";
		return { schedule: { every }, gate };
	}
	const daily = String(form.dailyAt ?? "").trim();
	if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(daily)) errors.schedule = "A time like 08:00.";
	const days = [...new Set(form.days ?? [])].filter((day) => Number.isInteger(day) && day >= 0 && day <= 6).sort((a, b) => a - b);
	if (days.length === 0) errors.schedule = "Pick at least one day.";
	return { schedule: { daily, ...(days.length === 7 ? {} : { days }) }, gate };
}

/**
 * A schedule and gate (a record's, or a card's `agent`) as the form's fields: how it runs, the interval in hours when
 * it is whole hours (else minutes), the time and days, and the watch as typed.
 * @param {any} schedule
 * @param {any} gate
 */
function scheduleFields(schedule, gate) {
	const every = schedule?.every;
	return {
		runs: schedule?.every !== undefined ? "every" : schedule?.daily !== undefined ? "daily" : "message",
		everyCount: every === undefined ? "2" : String(every % 60 === 0 ? every / 60 : every),
		everyUnit: every !== undefined && every % 60 !== 0 ? "minutes" : "hours",
		// An agent saved before times were kept as "HH:MM" may have "9:00": shown, and sent back, as "09:00".
		dailyAt: schedule?.daily === undefined ? "08:00" : String(schedule.daily).replace(/^(\d):/, "0$1:"),
		days: schedule?.daily !== undefined && schedule.days !== undefined ? [...schedule.days].sort((a, b) => a - b) : [0, 1, 2, 3, 4, 5, 6],
		watch: gate?.url ?? gate?.github ?? "",
		// An integration's watch (set through the API or Main), which the field can't show as text: kept as it is while
		// the field is left empty, so a save of other settings doesn't drop it.
		watchPlugin: gate?.plugin === undefined ? null : gate,
	};
}

/** The server's limits on what the form takes (src/agents/agents.ts), checked here first so a mistake shows by its field. */
export const AGENT_LIMITS = { name: 60, purpose: 2000, brief: 4000, notes: 8000, maxDailyUsd: 5, maxRuns: 200, dailyUsd: 0.5, runsPerDay: 24 };

/**
 * Whether a refused save was refused because the brief or the notes changed on the server since the edit began
 * (src/agents/agents.ts BRIEF_CHANGED, NOTES_CHANGED: Main wrote a brief, the agent its notes), so the edit shows
 * those rather than replacing them unseen.
 * @param {unknown} error
 */
export function agentTextConflict(error) {
	return /its (notes|brief) changed since you opened/.test(String(error?.message ?? error ?? ""));
}

/**
 * The New agent form, or the settings sheet, as typed: checked as the server will (src/agents/agents.ts checkAgent),
 * so each mistake shows by its field, and turned into POST /agents's (or PATCH's) body. A ticked "No limit" sends null;
 * the dollar field takes "$0.50" or "0.5". When it runs is `schedule` (null: only when messaged) and `gate` (the watch).
 * @param {{ name: string, avatar: string, color: string, face?: string, purpose: string, model: string, extensions: string[], connectors?: string[],
 *   shareUserMd: boolean, briefFromMain?: boolean, whenMacSleeps: string, sandboxSize?: string, dailyUsd: string, noDailyLimit: boolean, runsPerDay: string,
 *   noRunLimit: boolean, runs?: string, everyCount?: string, everyUnit?: string, dailyAt?: string, days?: number[], watch?: string, watchPlugin?: any }} form
 * `briefFromMain` is the New agent form's only ("Main writes it a short brief"): settings' fields have none, so a save
 * never sends it. `brief` (none for one of pi-term's scouts) and `notes` (an agent's edit only) are sent as typed,
 * trimmed; on the New agent form a brief only once one is typed, which Main then isn't asked for.
 * @returns {{ errors: Record<string, string>, body?: Record<string, unknown> }}
 */
export function agentPayload(form) {
	/** @type {Record<string, string>} */
	const errors = {};
	const name = String(form.name ?? "").replace(/\s+/g, " ").trim();
	if (!name) errors.name = "Give it a name.";
	else if (name.length > AGENT_LIMITS.name) errors.name = `At most ${AGENT_LIMITS.name} characters.`;
	else if (name.toLowerCase() === "main") errors.name = "Main is taken: it's the main chat.";
	const avatar = String(form.avatar ?? "").trim();
	if ([...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(avatar)].length > 2 || avatar.length > 16) errors.avatar = "One emoji or two letters.";
	const purpose = String(form.purpose ?? "").trim();
	if (!purpose) errors.purpose = "Say what it's for.";
	else if (purpose.length > AGENT_LIMITS.purpose) errors.purpose = `At most ${AGENT_LIMITS.purpose} characters.`;
	const at = String(form.model ?? "").indexOf("/");
	if (at <= 0 || at === form.model.length - 1) errors.model = "Pick a model.";
	const pickerModels = Array.isArray(form.pickerModels) ? [...new Set(form.pickerModels)] : null;
	if (pickerModels?.length === 0) errors.pickerModels = "Pick at least one, or use the list in Settings.";
	const rawThinking = String(form.thinkingLevel ?? "");
	if (rawThinking && !ALL_THINKING_LEVELS.includes(rawThinking)) errors.thinkingLevel = "Pick a reasoning level.";
	let dailyUsd = null;
	if (!form.noDailyLimit) {
		const typed = String(form.dailyUsd ?? "").trim().replace(/^\$/, "");
		dailyUsd = typed === "" ? Number.NaN : Number(typed);
		if (!Number.isFinite(dailyUsd) || dailyUsd < 0) errors.dailyUsd = "A number of dollars, like 0.50.";
		else if (dailyUsd > AGENT_LIMITS.maxDailyUsd) errors.dailyUsd = `At most $${AGENT_LIMITS.maxDailyUsd} a day, or tick No limit.`;
	}
	let runsPerDay = null;
	if (!form.noRunLimit) {
		const typed = String(form.runsPerDay ?? "").trim();
		runsPerDay = /^\d+$/.test(typed) ? Number(typed) : Number.NaN;
		if (!Number.isSafeInteger(runsPerDay)) errors.runsPerDay = "A whole number of runs.";
		else if (runsPerDay > AGENT_LIMITS.maxRuns) errors.runsPerDay = `At most ${AGENT_LIMITS.maxRuns} a day, or tick No limit.`;
	}
	if (!AGENT_COLORS.includes(form.color ?? "")) errors.avatar = "Pick one of the colours.";
	if (form.face && !AGENT_FACES.includes(form.face)) errors.face = "Pick one of the faces.";
	const brief = String(form.brief ?? "").trim();
	if (brief.length > AGENT_LIMITS.brief) errors.brief = `At most ${AGENT_LIMITS.brief.toLocaleString("en-US")} characters.`;
	const notes = String(form.notes ?? "").trim();
	if (notes.length > AGENT_LIMITS.notes) errors.notes = `At most ${AGENT_LIMITS.notes.toLocaleString("en-US")} characters.`;
	const { schedule, gate } = schedulePayload(form, errors);
	if (Object.keys(errors).length > 0) return { errors };
	const fresh = form.briefFromMain !== undefined;
	return {
		errors,
		body: {
			name,
			avatar,
			color: form.color ?? "",
			face: form.face || null,
			purpose,
			model: { provider: form.model.slice(0, at), modelId: form.model.slice(at + 1) },
			pickerModels,
			thinkingLevel: normalizeThinkingLevel(form.thinkingLevel) || null,
			imageGen: typeof form.imageGen === "boolean" ? form.imageGen : null,
			extensions: [...new Set(form.extensions ?? [])],
			// Only with Connectors chosen: without it they are kept as they were, for when it is chosen again.
			...(form.connectors === undefined || !(form.extensions ?? []).includes("connectors") ? {} : { connectors: [...new Set(form.connectors)] }),
			shareUserMd: Boolean(form.shareUserMd),
			skillMode: form.skillMode === "selected" || form.skillMode === "none" ? form.skillMode : "shared",
			...(form.skillMode === "selected" ? { skills: [...new Set(form.skills ?? [])] } : {}),
			whenMacSleeps: form.whenMacSleeps === "wait" ? "wait" : "fallback",
			sandboxSize: form.sandboxSize || null,
			dailyUsd,
			runsPerDay,
			schedule,
			gate,
			...(form.brief === undefined || (fresh && brief === "") ? {} : { brief }),
			...(form.notes === undefined ? {} : { notes }),
			...(fresh ? { briefFromMain: Boolean(form.briefFromMain) && brief === "" } : {}),
		},
	};
}

/**
 * The field a server refusal is about (POST or PATCH /agents' `error`, from checkAgent's wording), so it shows by that
 * field; "form" for one about none.
 * @param {string} message
 */
export function agentErrorField(message) {
	const text = String(message ?? "");
	// The schedule's first: "GitHub access is not set up, so gate.github …" isn't about the tools.
	if (/\bgate\.(url|github)\b|^gate must/.test(text)) return "gate";
	if (/\bbrief\b/.test(text)) return "brief";
	if (/^notes\b|\bits notes\b/.test(text)) return "notes";
	if (/^schedule\b|^days\b|a gate needs a schedule/.test(text)) return "schedule";
	if (/\bname\b|Main is taken|already an agent/i.test(text)) return "name";
	if (/purpose|what the agent is for/i.test(text)) return "purpose";
	if (/\bavatar\b|\bcolor\b/i.test(text)) return "avatar";
	if (/^face\b/.test(text)) return "face";
	if (/^pickerModels\b|\bmodel list\b/.test(text)) return "pickerModels";
	if (/\bmodel\b/i.test(text)) return "model";
	if (/thinking/i.test(text)) return "thinkingLevel";
	if (/imageGen/i.test(text)) return "imageGen";
	if (/dailyUsd/.test(text)) return "dailyUsd";
	if (/runsPerDay/.test(text)) return "runsPerDay";
	if (/extension|\btools?\b|isn't set up|connector/i.test(text)) return "extensions";
	if (/skill/i.test(text)) return "skillMode";
	if (/sandboxSize/.test(text)) return "sandboxSize";
	if (/whenMacSleeps/.test(text)) return "whenMacSleeps";
	return "form";
}

/**
 * A record (GET /agents/<id>) as the form's fields: its limits as typed, "No limit" ticked for none.
 * @param {any} record
 */
export function agentFormFields(record) {
	return {
		name: record?.name ?? "",
		avatar: record?.avatar ?? "",
		color: record?.color ?? "",
		face: record?.face ?? "",
		purpose: record?.purpose ?? "",
		// Its brief to write, unless it is pi-term's (one of its scouts: read-only); its notes, an agent's own only.
		...(record?.fixedBrief ? {} : { brief: record?.brief ?? "" }),
		...(record?.id === undefined ? {} : { notes: record.notes ?? "" }),
		model: record?.model ? `${record.model.provider}/${record.model.modelId}` : "",
		// The models its picker offers; null for the list in Settings.
		pickerModels: Array.isArray(record?.pickerModels) ? [...record.pickerModels] : null,
		thinkingLevel: normalizeThinkingLevel(record?.thinkingLevel),
		imageGen: typeof record?.imageGen === "boolean" ? record.imageGen : null,
		extensions: [...(record?.extensions ?? [])],
		connectors: [...(record?.connectors ?? [])],
		shareUserMd: record?.shareUserMd ?? true,
		skillMode: record?.skillMode === "selected" || record?.skillMode === "none" ? record.skillMode : "shared",
		skills: [...(record?.skills ?? [])],
		// A new agent's form only, unticked: Main is asked for a brief only when the user ticks it.
		...(record === undefined ? { briefFromMain: false } : {}),
		whenMacSleeps: record?.whenMacSleeps === "wait" ? "wait" : "fallback",
		sandboxSize: record?.sandboxSize ?? "",
		// A stored limit as it is ($0.125 stays so: rounded, a save would raise it); to the cent when it has no more.
		dailyUsd: record?.dailyUsd === null || record?.dailyUsd === undefined ? (record ? "" : AGENT_LIMITS.dailyUsd.toFixed(2)) : usdField(record.dailyUsd),
		noDailyLimit: record !== undefined && record?.dailyUsd === null,
		runsPerDay: record?.runsPerDay === null || record?.runsPerDay === undefined ? (record ? "" : String(AGENT_LIMITS.runsPerDay)) : String(record.runsPerDay),
		noRunLimit: record !== undefined && record?.runsPerDay === null,
		...scheduleFields(record?.schedule, record?.gate),
	};
}

/** A dollar limit as the form shows it: "0.50", or every digit it has ("0.125"). */
function usdField(usd) {
	return Number(usd.toFixed(2)) === usd ? usd.toFixed(2) : String(usd);
}

/**
 * What a save of an agent's page changes (PATCH /agents/<id>'s body): only the fields typed differently from what the
 * owner last saw (`started`, the page's pristine fields, turned into a body as these are; without it, the record), so
 * a save of a rename never puts back a model or limit changed since on another device, even once that newer record is
 * on the page (a field left out keeps the server's). Changing the tools also clears a stored `tools` allowlist (set outside the form, by
 * tool name): the chips are whole extensions, and an allowlist naming a removed one's tools would be refused. The
 * schedule and gate are sent only when they changed, so a save of anything else leaves its next check where it is.
 * The brief and the notes are compared with what the edit started from (`started`, the sheet's pristine fields), not
 * the record, which a new brief read meanwhile replaces: one left as it was is never sent (it would put back the old
 * text), and one changed goes with the text it started from (`briefBefore`, `notesBefore`), which the server refuses
 * if Main or the agent has written another since.
 * @param {any} record the agent as GET /agents/<id> gave it
 * @param {Record<string, unknown>} body agentPayload's body
 * @param {Record<string, unknown>} [started] the fields as the edit started
 * @returns {Record<string, unknown>}
 */
export function agentChanges(record, body, started) {
	/** @type {Record<string, unknown>} */
	const changes = {};
	const same = {
		model: (a, b) => a?.provider === b?.provider && a?.modelId === b?.modelId,
		pickerModels: (a, b) => Array.isArray(a) === Array.isArray(b) && new Set(a ?? []).size === new Set(b ?? []).size && (a ?? []).every((each) => (b ?? []).includes(each)),
		thinkingLevel: (a, b) => (a === "off" ? null : (a ?? null)) === (b === "off" ? null : (b ?? null)),
		extensions: (a, b) => new Set(a ?? []).size === new Set(b ?? []).size && (a ?? []).every((each) => (b ?? []).includes(each)),
		// None on the record, null in the body: the size in Settings.
		sandboxSize: (a, b) => (a ?? null) === (b ?? null),
		// None given is stored as none (undefined) and typed as [].
		connectors: (a, b) => new Set(a ?? []).size === new Set(b ?? []).size && (a ?? []).every((each) => (b ?? []).includes(each)),
		skills: (a, b) => new Set(a ?? []).size === new Set(b ?? []).size && (a ?? []).every((each) => (b ?? []).includes(each)),
		// As the server compares them: days in any order, and all seven the same as none given.
		schedule: (a, b) => JSON.stringify(normalSchedule(a)) === JSON.stringify(normalSchedule(b)),
		gate: (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null),
	};
	// What the owner last saw, as a body too: a field is sent only when what is typed differs from it, never because the
	// record moved under the page (another device's save: that is the record's, and saving must not put back the old).
	const seen = started ? agentPayload(started).body : undefined;
	for (const [key, value] of Object.entries(body)) {
		if (key === "brief" || key === "notes") {
			const before = String((started ?? record)?.[key] ?? "");
			if (value !== before.trim()) Object.assign(changes, { [key]: value, [`${key}Before`]: before });
			continue;
		}
		// A limit of none is null on both sides; a record from before colours has none ("", the plain tile).
		// No face is none on the record and null in the body: the letter tile either way.
		const was = seen
			? seen[key]
			: key === "face"
				? (record?.face ?? null)
				: key === "thinkingLevel"
					? (record?.thinkingLevel ?? null)
					: key === "imageGen"
						? (typeof record?.imageGen === "boolean" ? record.imageGen : null)
						: key === "skillMode"
							? (record?.skillMode ?? "shared")
							: key === "skills"
								? (record?.skills ?? [])
								: record?.[key] === undefined && (key === "color" || key === "avatar")
								? ""
								: record?.[key];
		if (!(same[key] ?? Object.is)(value, was)) changes[key] = value;
	}
	if (changes.extensions && Array.isArray(record?.tools)) changes.tools = null;
	// A model change across provider families clears imageGen on the server unless sent explicitly (so re-enabling after a switch stays).
	if (changes.model && typeof body.imageGen === "boolean") changes.imageGen = body.imageGen;
	return changes;
}

/**
 * A server refusal in the form's words (checkAgent's are an API's: lowercase, no stop), by the field it shows under.
 * @param {string} message
 */
export function agentErrorText(message) {
	const text = String(message ?? "").trim();
	if (/^there is already an agent named /i.test(text)) return "There's already an agent with that name.";
	if (/^Main is taken/i.test(text)) return "Main is taken: it's the main chat.";
	if (!text) return "Something went wrong.";
	const line = text[0].toUpperCase() + text.slice(1);
	return /[.!?]$/.test(line) ? line : `${line}.`;
}

/**
 * What a dedicated agent's approval card says (docs/threads.md §18.7, Main.dc.html and Phone.dc.html): the agent by
 * name (as it is called now, from the summaries) and what it wants to do, and its buttons: Allow once, "Always allow
 * for <name>" when the server offers a grant for this call (`approval.grant`), Change it when the card leads with words
 * the user may want changed (`approval.lead.change`, an integration's post), and Deny. A repository review (`ci`) has
 * no "always": allowing it already lasts until the workflows change. Undefined for Main's cards, which stay as they
 * were.
 * @param {any} approval a card from the `approvals` frame
 * @param {Summary[]} [summaries]
 * @returns {{ agent: { id: string, name: string, avatar?: string, color?: string, face?: string, conversationId?: number }, wants: string, buttons: { action: "once" | "always" | "change" | "deny", label: string, title?: string }[] } | undefined}
 */
export function approvalView(approval, summaries = []) {
	const asked = approval?.agent;
	if (!asked?.id || approval.kind === "schedule" || approval.kind === "agent" || approval.kind === "cloud-wake") return undefined;
	const live = summaries.find((row) => row.agent?.id === asked.id)?.agent;
	const agent = { ...asked, ...(live ? { name: live.name, avatar: live.avatar, color: live.color, face: live.face } : {}) };
	const what = String(approval.what ?? "");
	// "Push code" reads "wants to push code"; a word in capitals ("GitHub", "HTML") keeps them.
	const lower = what && !/^[A-Z]{2}/.test(what) ? what[0].toLowerCase() + what.slice(1) : what;
	const wants = approval.ci ? `push to ${approval.ci.repo}` : lower;
	const buttons = [{ action: "once", label: approval.ci ? "Allow pushes" : "Approve" }];
	if (approval.grant && !approval.ci) buttons.push({ action: "always", label: `Always allow for ${agent.name}`, title: `${approval.grant.label}: from now on without asking, for ${agent.name} only (revoke in its settings)` });
	if (approvalLead(approval)?.change) buttons.push({ action: "change", label: "Change it", title: `Deny this, and say what to change in ${agent.name}'s chat` });
	buttons.push({ action: "deny", label: "Deny" });
	return { agent, wants, buttons };
}

/**
 * What an integration's write card leads with (src/plugins/types.ts `CardLead`), as the card shows it, all plain text:
 * the words going out (their first line, quoted and cut, after the question while the card is folded), then what they
 * answer ("Replying to @alice:", their words, a link to them), the cost (`warn`: a post with a link, in amber), notes
 * (what checking cost), and what Change it puts in the composer of which chat (the agent's, or the one that asked).
 * Undefined for a card without one.
 * @param {any} approval a card from the `approvals` frame
 * @returns {{ text: string, peek: string, quote?: { label: string, text: string, url?: string }, cost?: { text: string, warn: boolean }, notes: string[], change?: { text: string, conversationId: number } } | undefined}
 */
export function approvalLead(approval) {
	const lead = approval?.lead;
	if (typeof lead?.text !== "string" || lead.text.trim() === "") return undefined;
	const first = (lead.text.split("\n").find((line) => line.trim()) ?? "").trim();
	const quote = lead.quote && typeof lead.quote.text === "string" ? lead.quote : undefined;
	const conversationId = approval.agent?.conversationId ?? Number(approval.conversationId);
	return {
		text: lead.text,
		peek: `“${first.length > 200 ? `${first.slice(0, 200)}…` : first}”`,
		...(quote ? { quote: { label: `Replying to ${quote.author}:`, text: quote.text, ...(/^https:\/\//.test(quote.url ?? "") ? { url: quote.url } : {}) } } : {}),
		...(typeof lead.cost === "string" && lead.cost ? { cost: { text: lead.cost, warn: lead.warn === true } } : {}),
		notes: Array.isArray(lead.notes) ? lead.notes.filter((note) => typeof note === "string" && note) : [],
		...(typeof lead.change === "string" && lead.change.trim() && Number.isFinite(conversationId) ? { change: { text: lead.change, conversationId } } : {}),
	};
}

/**
 * What a "cloud-wake" card says (src/agent-do.ts `askWake`): the cloud machine's start failed, and the agent asks to
 * try once more. When it failed and why, at the device's local time; where tools run meanwhile (the Mac's state as this
 * device sees it now, not as it was when asked); what a start costs; Wake it (approve) and Not now (deny).
 * @param {{ wake?: { at?: number, reason?: string } }} approval a card from the `approvals` frame
 * @param {boolean} macOnline whether the Mac is connected now (`macRunner(state)`)
 * @param {(at: number) => string} [time] the local time of day, e.g. "14:05"
 * @returns {{ title: string, lines: string[], buttons: { action: "once" | "deny", label: string }[] }}
 */
export function cloudWakeView(approval, macOnline, time = (at) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })) {
	const wake = approval?.wake ?? {};
	const reason = String(wake.reason ?? "").trim();
	const failed = typeof wake.at === "number" ? `It failed to start at ${time(wake.at)}` : "It failed to start";
	// A reason that ends a sentence itself ("…?", "….") gets no second stop; one ending in ")" still needs its own.
	const stop = /[.!?]$/.test(reason) ? "" : ".";
	return {
		title: "Wake the cloud machine again?",
		lines: [
			reason ? `${failed}: ${reason}${stop}` : `${failed}.`,
			macOnline ? "Tasks run on your Mac meanwhile." : "Your Mac is asleep, so tools can't run until it wakes or this works.",
			"A start bills about a minute of machine time.",
		],
		buttons: [
			{ action: "once", label: "Approve" },
			{ action: "deny", label: "Deny" },
		],
	};
}

/**
 * Why answering a "cloud-wake" card failed, for a toast (a 404 instead turns the card into "No longer waiting"): the
 * card still waits, and its buttons come back.
 * @param {number | undefined} status the response's HTTP status; undefined when the request never got an answer
 */
export function cloudWakeAnswerError(status) {
	return status === undefined ? "Couldn't reach PiTerm to answer the wake request. Try again." : `Couldn't answer the wake request (HTTP ${status}). Try again.`;
}

/**
 * Where an agent's standing grants are listed (GET) and one is revoked (DELETE, with its `kind`): under the agent's
 * own path, since the Worker reads `?agent=` as which Durable Object to ask.
 * @param {string} agentId
 * @param {string} [kind]
 */
export function agentGrantsPath(agentId, kind) {
	return `/agents/${encodeURIComponent(agentId)}/grants${kind === undefined ? "" : `?kind=${encodeURIComponent(kind)}`}`;
}

/**
 * What "Always allowed for this agent" says in place of its list: while it loads, when it has none, or when they
 * couldn't be read (never "Nothing yet." then: a grant may still be in force). Undefined once it lists some.
 * @param {unknown[] | undefined} grants
 * @param {boolean} [failed]
 */
export function agentGrantsNote(grants, failed = false) {
	if (failed) return "Couldn't load them. Close and open its settings to try again.";
	if (grants === undefined) return "Loading…";
	return grants.length === 0 ? "Nothing yet: it asks each time. Add something here, or choose Always allow when it asks." : undefined;
}

/**
 * A Tools chip pressed in the agent form: the extensions it leaves, and whether the form must be drawn again (Connectors
 * shows or hides the connectors to tick under the chips).
 * @param {string[]} extensions
 * @param {string} name
 */
export function agentToolToggle(extensions, name) {
	const on = extensions.includes(name);
	return { extensions: on ? extensions.filter((each) => each !== name) : [...extensions, name], redraw: name === "connectors" || SHELL_EXTENSIONS.includes(name) };
}

/** The tools that run commands on the user's machine, as the user (docs/threads.md §18.7, "What grants can't hold"). */
const SHELL_EXTENSIONS = ["coding-tools", "claude-code"];

/**
 * The form's warning under Tools when the agent may run commands: it runs them as the user, beside Main's, so it is
 * trusted as Main is (its grants keep its own actions apart, not what a command it leaves running can read).
 * @param {string[]} extensions
 */
export function agentShellNote(extensions) {
	if (!extensions.some((name) => SHELL_EXTENSIONS.includes(name))) return undefined;
	const main = mainLabel();
	return `With Files & shell or Claude Code it runs commands as you on your machine, beside ${main}, so it can read what ${main} can. Give them only to an agent you'd trust as you trust ${main}.`;
}

/**
 * Settings' "Always allowed for this agent" (Settings.dc.html): each grant by name, newest first.
 * @param {{ kind: string, label?: string, at?: number }[] | undefined} grants GET /agents/<id>/grants
 * @returns {{ kind: string, label: string }[]}
 */
export function agentGrantRows(grants) {
	return [...(grants ?? [])]
		.sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
		.map((grant) => ({ kind: grant.kind, label: grant.label || (grant.kind === "push" ? "Plain pushes" : grant.kind) }));
}

/**
 * A row's second line: "Paused" for a paused agent (as the mockups have it: what it last said can wait), else the last
 * thing said, else that nothing has been.
 * @param {Summary} row
 */
export function agentPreview(row) {
	if (row.agent?.paused) return "Paused";
	return previewText(row.last) || "No messages yet";
}

/**
 * The seen marker to send for the conversation in sight: its newest entry, once that is past the one sent last (one
 * frame per new entry, not per render). None for a temporary chat (in no list) or one still loading.
 * @param {State} state
 * @param {number | undefined} inSight
 * @param {Map<number, number>} sent the newest entry sent for each conversation
 * @returns {{ type: "seen", conversationId: number, entryId: number } | undefined}
 */
/**
 * A "Mark as unread" made on any device (a row's `unreadMark` not met before): what this device last said it showed of
 * that chat (`sent`) is forgotten, so showing it says so again and the server ends the reset, even at the same entry.
 * @param {{ id: number, unreadMark?: { at: number } }[]} summaries
 * @param {Map<number, number>} resets each chat's reset already met (its `at`)
 * @param {Map<number, number>} sent seenToSend's
 */
export function forgetSentOnReset(summaries, resets, sent) {
	for (const row of summaries) {
		if (!row.unreadMark || resets.get(row.id) === row.unreadMark.at) continue;
		resets.set(row.id, row.unreadMark.at);
		sent.delete(row.id);
	}
}

export function seenToSend(state, inSight, sent) {
	if (inSight === undefined || state.focus?.kind === "temp" || inSight !== state.focusId) return undefined;
	const newest = state.entries.at(-1)?.id;
	if (!Number.isSafeInteger(newest) || newest <= (sent.get(inSight) ?? 0)) return undefined;
	return { type: "seen", conversationId: inSight, entryId: newest };
}
