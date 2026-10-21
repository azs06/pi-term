import { describe, expect, it } from "vitest";
import {
	AGENTS_FLAG_KEY,
	agentChanges,
	agentComposerHint,
	agentErrorField,
	agentErrorText,
	agentFormFields,
	agentPayload,
	agentPreview,
	agentRows,
	agentsFlag,
	agentState,
	agentStatusLine,
	agentTodayLine,
	avatarText,
	chatRoute,
	emptyState,
	inSightOf,
	markUnread,
	nextAgentColor,
	openedFallsBack,
	parseRoute,
	reduce,
	seenToSend,
	THREADS_FLAG_KEY,
	threadsFlag,
	transcript,
	shownUnread,
	unreadOf,
	// @ts-expect-error plain JS module shared with the browser
} from "../../public/app/state.js";

// Dedicated agents in the web app (docs/threads.md §18.8, PR 7): the pure parts of the sidebar rows, the bar, the form,
// unread with the server's seen markers, and the flag that keeps all of it off by default.

const day = (usd: number, runs = 0, overLimit = false) => ({ usd, runs, overLimit });
const agent = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: `Agent ${id}`, avatar: "", color: "", paused: false, dailyUsd: 0.5, runsPerDay: 24, today: day(0), ...extra });
const row = (id: number, at: number | undefined, extra: Record<string, unknown> = {}) => ({
	id,
	kind: "agent",
	title: `Agent ${id}`,
	updatedAt: 1,
	pinned: false,
	busy: false,
	...(at === undefined ? {} : { last: { text: "hi", at, from: "assistant", entryId: at } }),
	agent: agent(`a${id}`),
	...extra,
});

describe("the Dedicated agents flag", () => {
	const storage = (items: Record<string, string>) => ({ getItem: (key: string) => items[key] ?? null });

	it("is on unless turned off (PR 10), and apart from the threads flag", () => {
		expect(agentsFlag(storage({}))).toBe(true);
		expect(agentsFlag(undefined)).toBe(true);
		// "on" from before it was the default stays on.
		expect(agentsFlag(storage({ [AGENTS_FLAG_KEY]: "on" }))).toBe(true);
		expect(agentsFlag(storage({ [AGENTS_FLAG_KEY]: "off" }))).toBe(false);
		expect(agentsFlag(storage({ [THREADS_FLAG_KEY]: "off" }))).toBe(true);
		expect(threadsFlag(storage({ [AGENTS_FLAG_KEY]: "on" }))).toBe(false);
		// Storage that throws (a private window, blocked site data) is on, as the default.
		expect(agentsFlag({ getItem: () => { throw new Error("blocked"); } })).toBe(true);
	});

	it("lets #c/<id> through only with agents or threads on, as before with both off", () => {
		const route = parseRoute("#c/12");
		expect(chatRoute(route, false)).toEqual({ kind: "main", fallback: true });
		expect(chatRoute(route, false, false)).toEqual({ kind: "main", fallback: true });
		expect(chatRoute(route, true, false)).toEqual({ kind: "thread", id: 12 });
		expect(chatRoute(route, false, true)).toEqual({ kind: "thread", id: 12 });
		expect(chatRoute(parseRoute("#files", { views: ["files"] }), false, true)).toEqual({ kind: "view", name: "files" });
	});

	it("sends a thread let through for an agent's link back to Main while the thread UI is off", () => {
		expect(openedFallsBack({ kind: "thread" }, { threads: false, agents: true })).toBe(true);
		expect(openedFallsBack({ kind: "agent" }, { threads: false, agents: true })).toBe(false);
		expect(openedFallsBack({ kind: "thread" }, { threads: true, agents: true })).toBe(false);
		// With agents off nothing changes: a thread the server shows (kept on another device) stays, as on main.
		expect(openedFallsBack({ kind: "thread" }, { threads: false, agents: false })).toBe(false);
		expect(openedFallsBack({ kind: "main" }, { threads: false, agents: true })).toBe(false);
	});

	it("never shows an agent's chat with the flag off (a push, or #c/<id> let through by the thread UI): Main instead", () => {
		expect(openedFallsBack({ kind: "agent" }, { threads: true, agents: false })).toBe(true);
		expect(openedFallsBack({ kind: "agent" }, { threads: false, agents: false })).toBe(true);
		expect(openedFallsBack({ kind: "agent" }, { threads: true, agents: true })).toBe(false);
		expect(openedFallsBack({ kind: "thread" }, { threads: true, agents: false })).toBe(false);
		expect(openedFallsBack({ kind: "temp" }, { threads: false, agents: false })).toBe(false);
	});
});

describe("agent rows", () => {
	it("lists only agents, the most recently active first, pinned ones before", () => {
		const main = { id: 1, kind: "main", title: "", updatedAt: 0, pinned: true, busy: false, last: { text: "x", at: 900, from: "user", entryId: 3 } };
		const thread = { id: 2, kind: "thread", title: "T", updatedAt: 0, pinned: false, busy: false };
		const rows = agentRows([main, thread, row(5, 100), row(6, 300), row(7, undefined, { updatedAt: 200 }), row(8, 50, { pinned: true })]);
		expect(rows.map((r: { id: number }) => r.id)).toEqual([8, 6, 7, 5]);
	});

	it("says whether each waits on an approval, is paused or is over today's limit, the one to act on first", () => {
		const approvals = [{ id: "x", conversationId: "5", what: "post" }, { id: "y", conversationId: "6", what: "post", decision: "approved" }, { id: "schedule:1", kind: "schedule", what: "s" }];
		expect(agentState(row(5, 1, { agent: agent("a5", { paused: true }) }), approvals)).toBe("approval");
		// An approval answered already, or a schedule card (no chat), is nothing to wait on.
		expect(agentState(row(6, 1), approvals)).toBeUndefined();
		expect(agentState(row(7, 1, { agent: agent("a7", { paused: true, today: day(0.6, 2, true) }) }), [])).toBe("paused");
		expect(agentState(row(8, 1, { agent: agent("a8", { today: day(0.6, 2, true) }) }), [])).toBe("over");
		expect(agentRows([row(5, 1)], approvals)[0].state).toBe("approval");
	});

	it("says Paused on a paused agent's row, else the last thing said", () => {
		expect(agentPreview(row(5, 10, { agent: agent("a5", { paused: true }) }))).toBe("Paused");
		expect(agentPreview(row(5, undefined, { agent: agent("a5", { paused: true }) }))).toBe("Paused");
		expect(agentPreview(row(5, 10))).toBe("hi");
		expect(agentPreview(row(5, undefined))).toBe("No messages yet");
	});

	it("gives a new agent a colour no other has, then round again", () => {
		expect(nextAgentColor([])).toBe("orange");
		expect(nextAgentColor(["orange", "", "blue"])).toBe("green");
		const all = ["orange", "blue", "green", "purple", "red", "teal", "slate"];
		expect(nextAgentColor(all)).toBe("orange");
		expect(nextAgentColor([...all, "orange"])).toBe("blue");
	});

	it("follows a rename in the chat's name (the window's title)", () => {
		const state = reduce(emptyState(), { type: "opened", conversationId: 9, kind: "agent", title: "Haiku helper", agentId: "a9" });
		reduce(state, { type: "summaries", list: [row(9, 1, { agent: agent("a9", { name: "Haiku buddy" }) })] });
		expect(state.focus).toEqual({ kind: "agent", title: "Haiku buddy", agentId: "a9" });
		// Another chat's row doesn't rename this one, and a thread's name stays the conversations frame's.
		reduce(state, { type: "summaries", list: [row(10, 1, { agent: agent("a10", { name: "Other" }) })] });
		expect(state.focus.title).toBe("Haiku buddy");
	});

	it("shows the avatar chosen, else the name's first letter", () => {
		expect(avatarText({ name: "reddit scout", avatar: "" })).toBe("R");
		expect(avatarText({ name: "Inbox", avatar: "🔭" })).toBe("🔭");
		expect(avatarText({ name: "", avatar: "" })).toBe("?");
	});
});

describe("an agent's bar and composer", () => {
	it("says Paused, or the day's spend against its limit, or that it has none", () => {
		expect(agentStatusLine(agent("a", { paused: true, today: day(0.12) }))).toBe("Paused");
		expect(agentStatusLine(agent("a", { today: day(0.123) }))).toBe("$0.12 of $0.50 today");
		expect(agentStatusLine(agent("a", { dailyUsd: null, today: day(0.12) }))).toBe("$0.12 today · no limit");
		expect(agentStatusLine(agent("a", { today: undefined }))).toBe("$0.00 of $0.50 today");
		expect(agentStatusLine(undefined)).toBe("");
	});

	it("puts runs beside spend in settings, each with or without a limit", () => {
		expect(agentTodayLine(agent("a", { today: day(0.12, 4) }))).toBe("$0.12 of $0.50 · 4 of 24 runs");
		expect(agentTodayLine(agent("a", { dailyUsd: null, runsPerDay: null, today: day(1.2, 1) }))).toBe("$1.20 · no limit · 1 run · no limit");
	});

	it("tells the user an agent over its limit, or paused, runs only when they send", () => {
		expect(agentComposerHint(agent("a", { today: day(0.6, 0, true) }), "Scout")).toBe("Over today's limit · runs only when you send");
		expect(agentComposerHint(agent("a", { paused: true }), "Scout")).toBe("Paused · runs only when you send");
		expect(agentComposerHint(agent("a"), "Scout")).toBe("Message Scout");
	});

	it("keeps the agent an `opened` names, and shows its notices as quiet lines", () => {
		const state = reduce(emptyState(), { type: "opened", conversationId: 9, kind: "agent", title: "Scout", agentId: "a9" });
		expect(state.focus).toEqual({ kind: "agent", title: "Scout", agentId: "a9" });
		expect(reduce(emptyState(), { type: "opened", conversationId: 2, kind: "thread", title: "T" }).focus).toEqual({ kind: "thread", title: "T" });
		reduce(state, {
			type: "snapshot",
			conversationId: 9,
			snapshot: { entries: [{ id: 4, kind: "pt.agent-notice", data: { text: "Stopped: Scout reached its $0.50 daily limit." }, model: [{ role: "user", content: "[pi-term, not the user: …]" }] }] },
		});
		expect(transcript(state)).toEqual([{ kind: "notice", id: 4, text: "Stopped: Scout reached its $0.50 daily limit." }]);
	});
});

describe("the New agent form", () => {
	const filled = (extra: Record<string, unknown> = {}) => ({ ...agentFormFields(undefined), name: "  Reddit   scout ", purpose: "Watch r/SaaS", model: "faux/chat", extensions: ["web", "web", "reminders"], ...extra });

	it("starts from the server's defaults: $0.50 and 24 runs a day, the paid model, USER.md shared", () => {
		expect(agentFormFields(undefined)).toMatchObject({ dailyUsd: "0.50", noDailyLimit: false, runsPerDay: "24", noRunLimit: false, whenMacSleeps: "fallback", shareUserMd: true, color: "" });
	});

	it("builds POST /agents's body, a ticked No limit as null", () => {
		expect(agentPayload(filled({ dailyUsd: "$1.25", color: "orange", avatar: "R" }))).toEqual({
			errors: {},
			body: {
				name: "Reddit scout",
				avatar: "R",
				color: "orange",
				purpose: "Watch r/SaaS",
				model: { provider: "faux", modelId: "chat" },
				extensions: ["web", "reminders"],
				shareUserMd: true,
				whenMacSleeps: "fallback",
				dailyUsd: 1.25,
				runsPerDay: 24,
				briefFromMain: true,
			},
		});
		const none = agentPayload(filled({ dailyUsd: "", noDailyLimit: true, runsPerDay: "lots", noRunLimit: true, whenMacSleeps: "wait", shareUserMd: false }));
		expect(none.body).toMatchObject({ dailyUsd: null, runsPerDay: null, whenMacSleeps: "wait", shareUserMd: false });
		// One limit can be none and the other not.
		expect(agentPayload(filled({ noRunLimit: true })).body).toMatchObject({ dailyUsd: 0.5, runsPerDay: null });
		// A model whose id has a slash keeps it.
		expect(agentPayload(filled({ model: "openrouter/meta/llama" })).body?.model).toEqual({ provider: "openrouter", modelId: "meta/llama" });
	});

	it("refuses what the server would, by field", () => {
		const { errors, body } = agentPayload(filled({ name: " ", purpose: "", model: "", dailyUsd: "6", runsPerDay: "2.5", avatar: "abc" }));
		expect(body).toBeUndefined();
		expect(Object.keys(errors).sort()).toEqual(["avatar", "dailyUsd", "model", "name", "purpose", "runsPerDay"]);
		expect(agentPayload(filled({ name: "main" })).errors.name).toMatch(/Main is taken/);
		expect(agentPayload(filled({ name: "x".repeat(61) })).errors.name).toMatch(/60/);
		expect(agentPayload(filled({ runsPerDay: "201" })).errors.runsPerDay).toMatch(/200/);
		expect(agentPayload(filled({ dailyUsd: "-1" })).errors.dailyUsd).toBeDefined();
		expect(agentPayload(filled({ color: "pink" })).errors.avatar).toBeDefined();
		// The ceilings are for a limit: none is above them.
		expect(agentPayload(filled({ dailyUsd: "50", noDailyLimit: true })).errors).toEqual({});
	});

	it("shows a server refusal by the field it is about", () => {
		expect(agentErrorField("there is already an agent named Scout")).toBe("name");
		expect(agentErrorField("Main is taken: it is the main chat")).toBe("name");
		expect(agentErrorField("say what the agent is for (purpose)")).toBe("purpose");
		expect(agentErrorField("model faux/gone is not available")).toBe("model");
		expect(agentErrorField("browser isn't set up on this deployment")).toBe("extensions");
		expect(agentErrorField("unknown extension email")).toBe("extensions");
		expect(agentErrorField("dailyUsd can be at most 5")).toBe("dailyUsd");
		expect(agentErrorField("runsPerDay must be a whole number")).toBe("runsPerDay");
		expect(agentErrorField("avatar must be one emoji or two letters")).toBe("avatar");
		expect(agentErrorField("color must be one of orange, blue")).toBe("avatar");
		expect(agentErrorField("not started yet")).toBe("form");
	});

	it("says a server refusal in the form's words", () => {
		expect(agentErrorText("there is already an agent named reddit scout")).toBe("There's already an agent with that name.");
		expect(agentErrorText("Main is taken: it is the main chat")).toBe("Main is taken: it's the main chat.");
		expect(agentErrorText("model faux/gone is not available")).toBe("Model faux/gone is not available.");
		expect(agentErrorText("Already says so.")).toBe("Already says so.");
		expect(agentErrorText("")).toBe("Something went wrong.");
	});

	it("keeps a stored limit's precision, so a save doesn't raise it", () => {
		const record = { name: "Scout", avatar: "", color: "", purpose: "p", model: { provider: "faux", modelId: "chat" }, extensions: ["web"], shareUserMd: true, whenMacSleeps: "fallback", dailyUsd: 0.125, runsPerDay: 24 };
		expect(agentFormFields(record).dailyUsd).toBe("0.125");
		expect(agentFormFields({ ...record, dailyUsd: 0.5 }).dailyUsd).toBe("0.50");
		expect(agentPayload(agentFormFields(record)).body?.dailyUsd).toBe(0.125);
	});

	it("saves only what was changed in settings, so another device's edits since stay", () => {
		const record = { name: "Scout", avatar: "", color: "blue", purpose: "p", model: { provider: "faux", modelId: "chat" }, extensions: ["web", "reminders"], shareUserMd: true, whenMacSleeps: "fallback", dailyUsd: 0.125, runsPerDay: null };
		const body = (extra: Record<string, unknown> = {}) => agentPayload({ ...agentFormFields(record), ...extra }).body!;
		expect(agentChanges(record, body())).toEqual({});
		expect(agentChanges(record, body({ name: "Scout 2" }))).toEqual({ name: "Scout 2" });
		// The same tools in another order are no change; another model or limit is.
		expect(agentChanges(record, body({ extensions: ["reminders", "web"] }))).toEqual({});
		expect(agentChanges(record, body({ model: "faux/other", dailyUsd: "0.2" }))).toEqual({ model: { provider: "faux", modelId: "other" }, dailyUsd: 0.2 });
		expect(agentChanges(record, body({ noRunLimit: false, runsPerDay: "3" }))).toEqual({ runsPerDay: 3 });
	});

	it("clears a stored tool allowlist when the tools change, so dropping one isn't refused", () => {
		const record = { name: "Scout", avatar: "", color: "", purpose: "p", model: { provider: "faux", modelId: "chat" }, extensions: ["web", "reminders"], tools: ["web_search"], shareUserMd: true, whenMacSleeps: "fallback", dailyUsd: 0.5, runsPerDay: 24 };
		const body = (extra: Record<string, unknown> = {}) => agentPayload({ ...agentFormFields(record), ...extra }).body!;
		expect(agentChanges(record, body({ extensions: ["reminders"] }))).toEqual({ extensions: ["reminders"], tools: null });
		// Left as it is, the allowlist stays.
		expect(agentChanges(record, body({ name: "Other" }))).toEqual({ name: "Other" });
	});

	it("fills settings from a record, a limit of none as No limit ticked", () => {
		const record = { name: "Scout", avatar: "S", color: "blue", purpose: "p", model: { provider: "faux", modelId: "chat" }, extensions: ["web"], shareUserMd: false, whenMacSleeps: "wait", dailyUsd: null, runsPerDay: 10 };
		const fields = agentFormFields(record);
		expect(fields).toMatchObject({ name: "Scout", color: "blue", model: "faux/chat", dailyUsd: "", noDailyLimit: true, runsPerDay: "10", noRunLimit: false, whenMacSleeps: "wait", shareUserMd: false });
		expect(agentPayload(fields).body).toMatchObject({ dailyUsd: null, runsPerDay: 10, color: "blue" });
	});
});

describe("unread with the server's seen markers", () => {
	const summary = (id: number, entryId: number, from = "assistant", seen?: number) => ({ id, kind: "agent", title: "", updatedAt: 0, pinned: false, busy: false, last: { text: "x", at: 1, from, entryId }, ...(seen === undefined ? {} : { seen }) });

	it("counts a reply past the marker as unread when first met, and what another device showed as read", () => {
		// Met for the first time with a marker behind its last reply: unread.
		let marks = markUnread({}, [summary(5, 12, "assistant", 9)], undefined, { seen: true });
		expect(unreadOf(marks[5], summary(5, 12))).toBe(1);
		// Another device showed it: read here too.
		marks = markUnread(marks, [summary(5, 12, "assistant", 12)], undefined, { seen: true });
		expect(unreadOf(marks[5], summary(5, 12))).toBe(0);
		// A new reply after that counts again.
		marks = markUnread(marks, [summary(5, 15, "assistant", 12)], undefined, { seen: true });
		expect(unreadOf(marks[5], summary(5, 15))).toBe(1);
	});

	it("counts an agent's reply as unread on a fresh device when no device has shown it", () => {
		// No marker: nothing seen anywhere, so the reply is unread, not read in full.
		let marks = markUnread({}, [summary(6, 12)], undefined, { seen: true });
		expect(unreadOf(marks[6], summary(6, 12))).toBe(1);
		// In sight, it's read.
		marks = markUnread({}, [summary(6, 12)], 6, { seen: true });
		expect(unreadOf(marks[6], summary(6, 12))).toBe(0);
		// The user's own last message reads it.
		marks = markUnread({}, [summary(6, 12, "user")], undefined, { seen: true });
		expect(marks[6]).toEqual({ seen: 12, n: 0 });
		// A thread without a marker (made before them) is still read in full when first met.
		marks = markUnread({}, [{ ...summary(7, 12), kind: "thread" }], undefined, { seen: true });
		expect(unreadOf(marks[7], summary(7, 12))).toBe(0);
	});

	it("leaves the device's own count alone with the flag off, markers or not", () => {
		const thread = (...args: Parameters<typeof summary>) => ({ ...summary(...args), kind: "thread" });
		let marks = markUnread({}, [thread(1, 9)], undefined);
		marks = markUnread(marks, [thread(1, 12, "assistant", 12)], undefined);
		expect(unreadOf(marks[1], thread(1, 12))).toBe(1);
		marks = markUnread({}, [thread(1, 12, "assistant", 3)], undefined, { seen: false });
		expect(unreadOf(marks[1], thread(1, 12))).toBe(0);
	});

	it("tracks no agent row with the flag off, so turning it on counts from the server's marker", () => {
		// Hidden, an agent's row met for the first time isn't read in full here, and a mark made before is dropped.
		expect(markUnread({}, [summary(5, 12, "assistant", 9)], undefined)).toEqual({});
		expect(markUnread({ 5: { seen: 12, n: 0 } }, [summary(5, 12, "assistant", 9)], undefined, { seen: false })).toEqual({});
		// Turned on: the reply no device showed is unread.
		const marks = markUnread({}, [summary(5, 12, "assistant", 9)], undefined, { seen: true });
		expect(unreadOf(marks[5], summary(5, 12))).toBe(1);
	});

	it("lowers a mark kept past the last message, so the next reply counts", () => {
		// A mark taken from a marker stored before the server checked them.
		let marks = markUnread({ 5: { seen: Number.MAX_SAFE_INTEGER, n: 0 } }, [summary(5, 12, "assistant", 12)], undefined, { seen: true });
		expect(marks[5]).toEqual({ seen: 12, n: 0 });
		marks = markUnread(marks, [summary(5, 15, "assistant", 12)], undefined, { seen: true });
		expect(unreadOf(marks[5], summary(5, 15))).toBe(1);
	});

	it("keeps the threads' counting with a marker behind: each new reply adds one", () => {
		let marks = markUnread({}, [summary(3, 9, "assistant", 9)], undefined, { seen: true });
		marks = markUnread(marks, [summary(3, 11, "assistant", 9)], undefined, { seen: true });
		marks = markUnread(marks, [summary(3, 14, "assistant", 9)], undefined, { seen: true });
		expect(unreadOf(marks[3], summary(3, 14))).toBe(2);
	});

	it("drops replies another device read from the count, keeping the one still unseen", () => {
		// Replies 11 and 14 counted here; another device reads through 11: only 14 is unread.
		let marks = markUnread({}, [summary(3, 9, "assistant", 9)], undefined, { seen: true });
		marks = markUnread(marks, [summary(3, 11, "assistant", 9)], undefined, { seen: true });
		marks = markUnread(marks, [summary(3, 14, "assistant", 9)], undefined, { seen: true });
		marks = markUnread(marks, [summary(3, 14, "assistant", 11)], undefined, { seen: true });
		expect(unreadOf(marks[3], summary(3, 14))).toBe(1);
		// A later reply counts on from there.
		marks = markUnread(marks, [summary(3, 16, "assistant", 11)], undefined, { seen: true });
		expect(unreadOf(marks[3], summary(3, 16))).toBe(2);
		// Read through all of them elsewhere: none.
		marks = markUnread(marks, [summary(3, 16, "assistant", 16)], undefined, { seen: true });
		expect(unreadOf(marks[3], summary(3, 16))).toBe(0);
	});

	it("counts the chat as in sight only when nothing covers it", () => {
		const view = { tab: "agent", visible: true, loaded: 9, focusId: 9, dialog: false, drawer: false };
		expect(inSightOf(view)).toBe(9);
		// A modal dialog over it (an agent's settings, say), or the sidebar as a drawer on a phone: not in sight.
		expect(inSightOf({ ...view, dialog: true })).toBeUndefined();
		expect(inSightOf({ ...view, drawer: true })).toBeUndefined();
		// Another tab, the page hidden, or the transcript still loading.
		expect(inSightOf({ ...view, tab: "files" })).toBeUndefined();
		expect(inSightOf({ ...view, visible: false })).toBeUndefined();
		expect(inSightOf({ ...view, loaded: 4 })).toBeUndefined();
	});

	it("keeps the badge of the chat on screen while something covers it", () => {
		// A reply (entry 16) came while the drawer covered chat 9: it still counts, and none once the chat is in sight.
		const row = summary(9, 16, "assistant", 16);
		const mark = { seen: 12, n: 1 };
		expect(shownUnread(9, undefined, mark, row)).toBe(1);
		expect(shownUnread(9, 9, mark, row)).toBe(0);
	});

	it("says what was shown once per new entry, never for a temporary chat or another chat", () => {
		const state = emptyState();
		state.focusId = 9;
		state.focus = { kind: "agent", title: "Scout" };
		state.entries = [{ id: 3, kind: "pi.user" }, { id: 4, kind: "pi.assistant" }];
		const sent = new Map();
		expect(seenToSend(state, 9, sent)).toEqual({ type: "seen", conversationId: 9, entryId: 4 });
		sent.set(9, 4);
		expect(seenToSend(state, 9, sent)).toBeUndefined();
		state.entries.push({ id: 6, kind: "pi.assistant" });
		expect(seenToSend(state, 9, sent)).toEqual({ type: "seen", conversationId: 9, entryId: 6 });
		expect(seenToSend(state, undefined, sent)).toBeUndefined();
		expect(seenToSend(state, 7, sent)).toBeUndefined();
		state.focus = { kind: "temp", title: "" };
		expect(seenToSend(state, 9, new Map())).toBeUndefined();
		expect(seenToSend({ ...emptyState(), focusId: 9 }, 9, new Map())).toBeUndefined();
	});
});
