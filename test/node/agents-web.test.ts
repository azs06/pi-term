import { describe, expect, it } from "vitest";
import {
	AGENT_RUNS_NOTE,
	agentChanges,
	agentComposerHint,
	agentErrorField,
	agentErrorText,
	agentFormFields,
	agentPayload,
	clampThinkingLevelForModel,
	thinkingLevelOptions,
	thinkingLevelSummary,
	agentNextLine,
	agentOverLimit,
	agentPreview,
	agentRows,
	agentRunsBreakdown,
	agentRunsLine,
	agentState,
	agentStatusLine,
	agentToday,
	avatarText,
	emptyState,
	inSightOf,
	markUnread,
	nearTime,
	previewText,
	scheduleWords,
	tickDivider,
	openedFallsBack,
	parseRoute,
	reduce,
	seenToSend,
	transcript,
	shownUnread,
	unreadOf,
	// @ts-expect-error plain JS module shared with the browser
} from "../../public/app/state.js";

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

describe("a chat's link, #c/<id>", () => {
	it("is opened as it is (it may be an agent's chat), whatever the thread UI", () => {
		expect(parseRoute("#c/12")).toEqual({ kind: "thread", id: 12 });
	});

	it("sends a thread it turns out to be back to Main while the thread UI is off, and never an agent's chat", () => {
		expect(openedFallsBack({ kind: "thread" }, false)).toBe(true);
		expect(openedFallsBack({ kind: "thread" }, true)).toBe(false);
		// A project's chat is listed with its project, whatever the setting.
		expect(openedFallsBack({ kind: "thread", project: "g" }, false)).toBe(false);
		for (const threads of [true, false]) {
			expect(openedFallsBack({ kind: "agent" }, threads)).toBe(false);
			expect(openedFallsBack({ kind: "main" }, threads)).toBe(false);
			expect(openedFallsBack({ kind: "temp" }, threads)).toBe(false);
		}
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
		expect(agentState(row(9, 1, { agent: agent("a9", { dailyUsd: 0.5, runsPerDay: 24, today: day(0.09, 2, true) }) }), [])).toBeUndefined();
		expect(agentState(row(10, 1, { agent: agent("a10", { dailyUsd: 0.5, runsPerDay: 24, today: day(0.09, 24, true) }) }), [])).toBe("over");
		expect(agentRows([row(5, 1)], approvals)[0].state).toBe("approval");
	});

	it("says Paused on a paused agent's row, else the last thing said", () => {
		expect(agentPreview(row(5, 10, { agent: agent("a5", { paused: true }) }))).toBe("Paused");
		expect(agentPreview(row(5, undefined, { agent: agent("a5", { paused: true }) }))).toBe("Paused");
		expect(agentPreview(row(5, 10))).toBe("hi");
		expect(agentPreview(row(5, undefined))).toBe("No messages yet");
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
		expect(agentStatusLine(agent("a", { today: day(0.123) }))).toBe("$0.12 of $0.50");
		expect(agentStatusLine(agent("a", { dailyUsd: null, today: day(0.12) }))).toBe("$0.12");
		expect(agentStatusLine(agent("a", { today: undefined }))).toBe("$0.00 of $0.50");
		expect(agentStatusLine(undefined)).toBe("");
	});

	it("puts runs beside spend in settings, each with or without a limit", () => {
		expect(agentToday(agent("a", { today: day(0.12, 4) }))).toEqual({ spent: "$0.12 of $0.50", runs: "4 of 24" });
		expect(agentToday(agent("a", { dailyUsd: null, runsPerDay: null, today: day(1.2, 1) }))).toEqual({ spent: "$1.20, no limit", runs: "1 run, no limit" });
	});

	it("says where today's runs went, what is left and when the day starts again", () => {
		const now = new Date(2026, 11, 21, 15, 0).getTime();
		const resetAt = new Date(2026, 11, 22, 0, 0).getTime();
		const today = { usd: 0.1, runs: 3, overLimit: true, bySource: { scheduled: 1, main: 1, agent: 1, helper: 0, other: 0 }, runsLeft: 0, resetAt, timeZone: "Asia/Dhaka" };
		expect(agentRunsBreakdown(agent("a", { runsPerDay: 3, today }), now)).toEqual({
			sources: "1 scheduled check · 1 request from Main · 1 from another agent",
			left: "None left today",
			reset: "Resets tomorrow 0:00 (midnight, Asia/Dhaka)",
		});
		expect(agentRunsBreakdown(agent("a", { runsPerDay: null, today: { ...today, bySource: { scheduled: 2, main: 0, agent: 2, helper: 1, other: 3 }, runsLeft: null } }), now)).toMatchObject({
			sources: "2 scheduled checks · 2 from other agents · 1 helper report · 3 other",
			left: "",
		});
		expect(agentRunsBreakdown(agent("a", { today: { ...today, runsLeft: 2 } }), now).left).toBe("2 left today");
		// A server that sends no breakdown yet: nothing is said.
		expect(agentRunsBreakdown(agent("a", { today: day(0.1, 1, false) }), now)).toEqual({ sources: "", left: "", reset: "" });
		expect(agentRunsBreakdown(undefined, now)).toEqual({ sources: "", left: "", reset: "" });
		expect(AGENT_RUNS_NOTE).toBe("Scheduled checks, events and requests from Main or other agents count toward these. Your own messages don't count as runs.");
	});

	it("tells the user which daily limit an agent reached, or paused, and clears once raised", () => {
		expect(agentOverLimit(agent("a", { today: day(0.6, 0, true) }))).toBe("budget");
		expect(agentOverLimit(agent("a", { today: day(0.09, 24, true) }))).toBe("runs");
		expect(agentOverLimit(agent("a", { today: day(0.6, 24, true) }))).toBe("both");
		expect(agentOverLimit(agent("a", { today: day(0.09, 1, true) }))).toBeUndefined();
		expect(agentOverLimit(agent("a", { dailyUsd: 0, runsPerDay: 24, today: day(0, 0, true) }))).toBe("budget");
		expect(agentOverLimit(agent("a", { dailyUsd: 0.5, runsPerDay: 0, today: day(0.09, 0, true) }))).toBe("runs");
		expect(agentOverLimit(agent("a", { dailyUsd: null, runsPerDay: null, today: day(10, 100, false) }))).toBeUndefined();
		expect(agentOverLimit({ today: { overLimit: true } })).toBe("both");

		expect(agentComposerHint(agent("a", { today: day(0.6, 0, true) }), "Scout")).toBe("Over today's budget · runs only when you send");
		expect(agentComposerHint(agent("a", { today: day(0.09, 24, true) }), "Scout")).toBe("Daily run limit reached (24 of 24) · runs only when you send");
		expect(agentComposerHint(agent("a", { dailyUsd: 0.5, runsPerDay: 0, today: day(0.09, 0, true) }), "Scout")).toBe("Daily run limit reached (0 of 0) · runs only when you send");
		expect(agentComposerHint(agent("a", { today: day(0.6, 24, true) }), "Scout")).toBe("Over today's limit · runs only when you send");
		expect(agentComposerHint(agent("a", { today: day(0.09, 1, true) }), "Scout")).toBe("Message Scout");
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
				face: null,
				purpose: "Watch r/SaaS",
				model: { provider: "faux", modelId: "chat" },
				pickerModels: null,
				thinkingLevel: null,
				imageGen: null,
				extensions: ["web", "reminders"],
				shareUserMd: true,
				skillMode: "shared",
				whenMacSleeps: "fallback",
				sandboxSize: null,
				place: "cloud",
				dailyUsd: 1.25,
				runsPerDay: 24,
				schedule: null,
				gate: null,
				briefFromMain: false,
			},
		});
		const none = agentPayload(filled({ dailyUsd: "", noDailyLimit: true, runsPerDay: "lots", noRunLimit: true, whenMacSleeps: "wait", shareUserMd: false }));
		expect(none.body).toMatchObject({ dailyUsd: null, runsPerDay: null, whenMacSleeps: "wait", shareUserMd: false });
		expect(agentPayload(filled({ noRunLimit: true })).body).toMatchObject({ dailyUsd: 0.5, runsPerDay: null });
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
		expect(agentErrorField("imageGen must be true or false")).toBe("imageGen");
		expect(agentErrorField("not started yet")).toBe("form");
	});

	it("says a server refusal in the form's words", () => {
		expect(agentErrorText("there is already an agent named reddit scout")).toBe("There's already an agent with that name.");
		expect(agentErrorText("Main is taken: it is the main chat")).toBe("Main is taken: it's the main chat.");
		expect(agentErrorText("model faux/gone is not available")).toBe("Model faux/gone is not available.");
		expect(agentErrorText("Already says so.")).toBe("Already says so.");
		expect(agentErrorText("")).toBe("Something went wrong.");
	});

	it("saves only what was changed in settings, so another device's edits since stay", () => {
		const record = { name: "Scout", avatar: "", color: "blue", purpose: "p", model: { provider: "faux", modelId: "chat" }, extensions: ["web", "reminders"], shareUserMd: true, whenMacSleeps: "fallback", dailyUsd: 0.125, runsPerDay: null };
		const body = (extra: Record<string, unknown> = {}) => agentPayload({ ...agentFormFields(record), ...extra }).body!;
		expect(agentChanges(record, body())).toEqual({});
		expect(agentChanges(record, body({ name: "Scout 2" }))).toEqual({ name: "Scout 2" });
		expect(agentChanges(record, body({ extensions: ["reminders", "web"] }))).toEqual({});
		expect(agentChanges(record, body({ model: "faux/other", dailyUsd: "0.2" }))).toEqual({ model: { provider: "faux", modelId: "other" }, dailyUsd: 0.2 });
		expect(agentChanges(record, body({ noRunLimit: false, runsPerDay: "3" }))).toEqual({ runsPerDay: 3 });

		// Always includes imageGen alongside model changes so re-enabling after a provider switch isn't dropped.
		const gem = { ...record, model: { provider: "google", modelId: "gemini-4-neon" }, extensions: ["images"], imageGen: true };
		const gemBody = agentPayload({ ...agentFormFields(gem), model: "openai-api/gpt-6.1-sol", imageGen: true }).body!;
		expect(agentChanges(gem, gemBody, agentFormFields(gem))).toEqual({ model: { provider: "openai-api", modelId: "gpt-6.1-sol" }, imageGen: true });
	});

	it("clears a stored tool allowlist when the tools change, so dropping one isn't refused", () => {
		const record = { name: "Scout", avatar: "", color: "", purpose: "p", model: { provider: "faux", modelId: "chat" }, extensions: ["web", "reminders"], tools: ["web_search"], shareUserMd: true, whenMacSleeps: "fallback", dailyUsd: 0.5, runsPerDay: 24 };
		const body = (extra: Record<string, unknown> = {}) => agentPayload({ ...agentFormFields(record), ...extra }).body!;
		expect(agentChanges(record, body({ extensions: ["reminders"] }))).toEqual({ extensions: ["reminders"], tools: null });
		expect(agentChanges(record, body({ name: "Other" }))).toEqual({ name: "Other" });
	});

	it("sends the models its picker offers, or null for the list in Settings, and only when they changed", () => {
		expect(agentFormFields(undefined).pickerModels).toBeNull();
		expect(agentPayload(filled({ pickerModels: ["faux/chat", "faux/other", "faux/chat"] })).body?.pickerModels).toEqual(["faux/chat", "faux/other"]);
		const none = agentPayload(filled({ pickerModels: [] }));
		expect(none.body).toBeUndefined();
		expect(none.errors).toEqual({ pickerModels: "Pick at least one, or use the list in Settings." });
		const plain = { name: "Scout", avatar: "", color: "", purpose: "p", model: { provider: "faux", modelId: "chat" }, extensions: ["web"], shareUserMd: true, whenMacSleeps: "fallback", dailyUsd: 0.5, runsPerDay: 24 };
		const own = { ...plain, pickerModels: ["faux/chat", "faux/other"] };
		const body = (record: Record<string, unknown>, extra: Record<string, unknown> = {}) => agentPayload({ ...agentFormFields(record), ...extra }).body!;
		expect(agentChanges(plain, body(plain))).toEqual({});
		expect(agentChanges(plain, body(plain, { pickerModels: ["faux/chat"] }))).toEqual({ pickerModels: ["faux/chat"] });
		expect(agentChanges(own, body(own))).toEqual({});
		// The same ones in another order are no change; one fewer, one swapped or none of its own is.
		expect(agentChanges(own, body(own, { pickerModels: ["faux/other", "faux/chat"] }))).toEqual({});
		expect(agentChanges(own, body(own, { pickerModels: ["faux/chat"] }))).toEqual({ pickerModels: ["faux/chat"] });
		expect(agentChanges(own, body(own, { pickerModels: ["faux/chat", "faux/third"] }))).toEqual({ pickerModels: ["faux/chat", "faux/third"] });
		expect(agentChanges(own, body(own, { pickerModels: null }))).toEqual({ pickerModels: null });
		// The server's refusals of it land on it, not on Model.
		expect(agentErrorField("its model list has one that isn't available: faux/gone")).toBe("pickerModels");
		expect(agentErrorField("its model list needs at least one model (null uses the list in Settings)")).toBe("pickerModels");
		expect(agentErrorField("pickerModels must be a list of names")).toBe("pickerModels");
	});

	it("sends the face picked, or null for the letter, and only when it changed", () => {
		expect(agentFormFields(undefined).face).toBe("");
		expect(agentPayload(filled({ face: "fox" })).body?.face).toBe("fox");
		expect(agentPayload(filled({ face: "" })).body?.face).toBeNull();
		expect(agentPayload(filled({ face: "dragon" })).errors.face).toBe("Pick one of the faces.");
		expect(agentErrorField("face must be one of pip, fox, bolt")).toBe("face");
		const plain = { name: "Scout", avatar: "", color: "", purpose: "p", model: { provider: "faux", modelId: "chat" }, extensions: ["web"], shareUserMd: true, whenMacSleeps: "fallback", dailyUsd: 0.5, runsPerDay: 24 };
		const body = (record: Record<string, unknown>, extra: Record<string, unknown> = {}) => agentPayload({ ...agentFormFields(record), ...extra }).body!;
		expect(agentChanges(plain, body(plain))).toEqual({});
		expect(agentChanges(plain, body(plain, { face: "moggy" }))).toEqual({ face: "moggy" });
		const fox = { ...plain, face: "fox" };
		expect(agentFormFields(fox).face).toBe("fox");
		expect(agentChanges(fox, body(fox))).toEqual({});
		expect(agentChanges(fox, body(fox, { face: "" }))).toEqual({ face: null });
		expect(agentChanges(fox, body(fox, { face: "boo" }))).toEqual({ face: "boo" });
	});

	it("handles reasoning level in form fields, payloads, diffs, clamping and model options", () => {
		const choices = [
			{ value: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", thinkingLevels: ["low", "medium", "high", "xhigh", "max"], viaMac: false },
			{ value: "anthropic/claude-haiku-5-5", label: "Claude Haiku 5.5", thinkingLevels: ["low", "medium", "high"], viaMac: false },
			{ value: "deepseek/deepseek-flash", label: "DeepSeek V4.1 Flash", thinkingLevels: ["off", "low", "high", "max"], viaMac: false },
			{ value: "faux/plain", label: "Plain", thinkingLevels: ["off"], viaMac: false },
		];
		expect(thinkingLevelOptions(choices, "anthropic/claude-sonnet-5-5").map((o: { label: string }) => o.label)).toEqual(["Default", "Low", "Medium", "High", "Xhigh", "Max"]);
		expect(thinkingLevelOptions(choices, "deepseek/deepseek-flash").map((o: { label: string }) => o.label)).toEqual(["Off", "Low", "High", "Max"]);
		expect(thinkingLevelOptions(choices, "faux/plain").map((o: { label: string }) => o.label)).toEqual(["Off"]);

		expect(clampThinkingLevelForModel(choices, "anthropic/claude-haiku-5-5", "xhigh")).toEqual({ level: "high", clampedFrom: "xhigh" });
		expect(clampThinkingLevelForModel(choices, "deepseek/deepseek-flash", "medium")).toEqual({ level: "low", clampedFrom: "medium" });
		expect(clampThinkingLevelForModel(choices, "anthropic/claude-sonnet-5-5", "high")).toEqual({ level: "high" });
		expect(clampThinkingLevelForModel(choices, "faux/plain", "high")).toEqual({ level: "", clampedFrom: "high" });
		expect(clampThinkingLevelForModel(choices, "anthropic/claude-haiku-5-5", "")).toEqual({ level: "" });

		expect(thinkingLevelSummary("", choices, "anthropic/claude-sonnet-5-5")).toEqual({ label: "Default", active: false });
		expect(thinkingLevelSummary("", choices, "deepseek/deepseek-flash")).toEqual({ label: "Off", active: false });
		expect(thinkingLevelSummary("high", choices, "anthropic/claude-sonnet-5-5")).toEqual({ label: "High reasoning", active: true });

		expect(agentFormFields(undefined).thinkingLevel).toBe("");
		expect(agentFormFields({ thinkingLevel: "off" }).thinkingLevel).toBe("");
		expect(agentFormFields({ thinkingLevel: "high" }).thinkingLevel).toBe("high");
		expect(agentPayload(filled({ thinkingLevel: "high" })).body?.thinkingLevel).toBe("high");
		expect(agentPayload(filled({ thinkingLevel: "turbo" })).errors.thinkingLevel).toBe("Pick a reasoning level.");
		expect(agentErrorField("unknown thinking level")).toBe("thinkingLevel");

		const base = { name: "Scout", avatar: "", color: "", purpose: "p", model: { provider: "faux", modelId: "chat" }, extensions: ["web"], shareUserMd: true, whenMacSleeps: "fallback", dailyUsd: 0.5, runsPerDay: 24 };
		const body = (record: Record<string, unknown>, extra: Record<string, unknown> = {}) => agentPayload({ ...agentFormFields(record), ...extra }).body!;
		expect(agentChanges(base, body(base))).toEqual({});
		expect(agentChanges(base, body(base, { thinkingLevel: "high" }))).toEqual({ thinkingLevel: "high" });
		expect(agentChanges({ ...base, thinkingLevel: "off" }, body({ ...base, thinkingLevel: "off" }))).toEqual({});
		expect(agentChanges({ ...base, thinkingLevel: "high" }, body({ ...base, thinkingLevel: "high" }, { thinkingLevel: "" }))).toEqual({ thinkingLevel: null });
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
		let marks = markUnread({}, [summary(5, 12, "assistant", 9)], undefined);
		expect(unreadOf(marks[5], summary(5, 12))).toBe(1);
		// Another device showed it: read here too.
		marks = markUnread(marks, [summary(5, 12, "assistant", 12)], undefined);
		expect(unreadOf(marks[5], summary(5, 12))).toBe(0);
		// A new reply after that counts again.
		marks = markUnread(marks, [summary(5, 15, "assistant", 12)], undefined);
		expect(unreadOf(marks[5], summary(5, 15))).toBe(1);
	});

	it("counts an agent's reply as unread on a fresh device when no device has shown it", () => {
		// No marker: nothing seen anywhere, so the reply is unread, not read in full.
		let marks = markUnread({}, [summary(6, 12)], undefined);
		expect(unreadOf(marks[6], summary(6, 12))).toBe(1);
		marks = markUnread({}, [summary(6, 12)], 6);
		expect(unreadOf(marks[6], summary(6, 12))).toBe(0);
		marks = markUnread({}, [summary(6, 12, "user")], undefined);
		expect(marks[6]).toEqual({ seen: 12, n: 0 });
		// A thread without a marker (made before them) is still read in full when first met.
		marks = markUnread({}, [{ ...summary(7, 12), kind: "thread" }], undefined);
		expect(unreadOf(marks[7], summary(7, 12))).toBe(0);
	});

	it("lowers a mark kept past the last message, so the next reply counts", () => {
		// A mark taken from a marker stored before the server checked them.
		let marks = markUnread({ 5: { seen: Number.MAX_SAFE_INTEGER, n: 0 } }, [summary(5, 12, "assistant", 12)], undefined);
		expect(marks[5]).toEqual({ seen: 12, n: 0 });
		marks = markUnread(marks, [summary(5, 15, "assistant", 12)], undefined);
		expect(unreadOf(marks[5], summary(5, 15))).toBe(1);
	});

	it("drops replies another device read from the count, keeping the one still unseen", () => {
		// Replies 11 and 14 counted here; another device reads through 11: only 14 is unread.
		let marks = markUnread({}, [summary(3, 9, "assistant", 9)], undefined);
		marks = markUnread(marks, [summary(3, 11, "assistant", 9)], undefined);
		marks = markUnread(marks, [summary(3, 14, "assistant", 9)], undefined);
		marks = markUnread(marks, [summary(3, 14, "assistant", 11)], undefined);
		expect(unreadOf(marks[3], summary(3, 14))).toBe(1);
		marks = markUnread(marks, [summary(3, 16, "assistant", 11)], undefined);
		expect(unreadOf(marks[3], summary(3, 16))).toBe(2);
		marks = markUnread(marks, [summary(3, 16, "assistant", 16)], undefined);
		expect(unreadOf(marks[3], summary(3, 16))).toBe(0);
	});

	it("counts the chat as in sight only when nothing covers it", () => {
		const view = { tab: "agent", visible: true, loaded: 9, focusId: 9, dialog: false, drawer: false };
		expect(inSightOf(view)).toBe(9);
		// A modal dialog over it (an agent's settings, say), or the sidebar as a drawer on a phone: not in sight.
		expect(inSightOf({ ...view, dialog: true })).toBeUndefined();
		expect(inSightOf({ ...view, drawer: true })).toBeUndefined();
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

describe("when an agent runs (PR 12)", () => {
	const record = { name: "Scout", avatar: "", color: "", purpose: "p", model: { provider: "faux", modelId: "chat" }, extensions: ["web"], shareUserMd: true, whenMacSleeps: "fallback", dailyUsd: 0.5, runsPerDay: 24 };
	const filled = (extra: Record<string, unknown> = {}) => ({ ...agentFormFields(undefined), name: "Scout", purpose: "p", model: "faux/chat", ...extra });

	it("starts on When you message it, every 2 hours or daily at 08:00 every day a tap away, and sends schedule null", () => {
		expect(agentFormFields(undefined)).toMatchObject({ runs: "message", everyCount: "2", everyUnit: "hours", dailyAt: "08:00", days: [0, 1, 2, 3, 4, 5, 6], watch: "" });
		// A watch typed and then left with no schedule isn't sent: it only matters with one.
		expect(agentPayload(filled({ watch: "https://example.com" })).body).toMatchObject({ schedule: null, gate: null });
	});

	it("keeps an integration's watch it can't show as text through a save, until a page or path replaces it", () => {
		const watched = { ...record, extensions: ["web", "hn"], schedule: { every: 15 }, gate: { plugin: "hn", watch: "search_new", params: { query: "pi-term" } } };
		const fields = agentFormFields(watched);
		expect(fields).toMatchObject({ runs: "every", everyCount: "15", everyUnit: "minutes", watch: "" });
		expect(agentPayload(fields).body).toMatchObject({ schedule: { every: 15 }, gate: watched.gate });
		expect(agentPayload({ ...fields, watch: "https://x.dev" }).body?.gate).toEqual({ url: "https://x.dev" });
		expect(agentPayload({ ...fields, runs: "message" }).body).toMatchObject({ schedule: null, gate: null });
	});

	it("refuses what the server would, under When it runs or the watch", () => {
		expect(agentPayload(filled({ runs: "every", everyCount: "30", everyUnit: "minutes" })).errors).toEqual({ schedule: expect.stringMatching(/every hour without a watch/) });
		expect(agentPayload(filled({ runs: "every", everyCount: "10", everyUnit: "minutes", watch: "https://x.dev" })).errors.schedule).toMatch(/15 minutes/);
		expect(agentPayload(filled({ runs: "every", everyCount: "15", everyUnit: "minutes", watch: "https://x.dev" })).errors).toEqual({});
		expect(agentPayload(filled({ runs: "every", everyCount: "1.5" })).errors.schedule).toBeDefined();
		expect(agentPayload(filled({ runs: "every", everyCount: "169" })).errors.schedule).toMatch(/week/);
		expect(agentPayload(filled({ runs: "daily", dailyAt: "25:00" })).errors.schedule).toMatch(/08:00/);
		expect(agentPayload(filled({ runs: "daily", days: [] })).errors.schedule).toMatch(/day/);
		expect(agentPayload(filled({ runs: "daily", watch: "example.com" })).errors.gate).toBeDefined();
		expect(agentPayload(filled({ runs: "daily", watch: "//repos" })).errors.gate).toBeDefined();
	});

	it("shows the server's schedule refusals by their field", () => {
		expect(agentErrorField("schedule.every (minutes) must be a whole number of at least 60 for a schedule without a gate")).toBe("schedule");
		expect(agentErrorField("schedule.daily must be a 24-hour time like \"09:00\"")).toBe("schedule");
		expect(agentErrorField("days must name at least one weekday")).toBe("schedule");
		expect(agentErrorField("a gate needs a schedule (when it runs)")).toBe("schedule");
		expect(agentErrorField("gate.url must be an http(s) URL")).toBe("gate");
		expect(agentErrorField("GitHub access is not set up, so gate.github can't be used")).toBe("gate");
	});

	it("fills settings from each kind of schedule, and a save left as it is changes nothing", () => {
		for (const [schedule, gate] of [
			[null, null],
			[{ every: 120 }, null],
			[{ every: 30 }, { url: "https://x.dev" }],
			[{ every: 15 }, { github: "/repos/o/r/pulls" }],
			[{ daily: "08:00" }, null],
			[{ daily: "08:00", days: [5, 1, 2, 3, 4] }, null],
		] as const) {
			const stored = { ...record, schedule, gate };
			expect(agentChanges(stored, agentPayload(agentFormFields(stored)).body!)).toEqual({});
		}
		expect(agentFormFields({ ...record, schedule: { every: 30 }, gate: { url: "https://x.dev" } })).toMatchObject({ runs: "every", everyCount: "30", everyUnit: "minutes", watch: "https://x.dev" });
		expect(agentFormFields({ ...record, schedule: { daily: "09:15", days: [1, 3] }, gate: null })).toMatchObject({ runs: "daily", dailyAt: "09:15", days: [1, 3] });
		expect(agentChanges({ ...record, schedule: { daily: "08:00", days: [0, 1, 2, 3, 4, 5, 6] }, gate: null }, agentPayload(filled({ runs: "daily" })).body!)).not.toHaveProperty("schedule");
		// A time stored unpadded ("9:00", which the server once kept as sent) is shown, and saved, as "09:00".
		const unpadded = { ...record, schedule: { daily: "9:00" }, gate: null };
		expect(agentFormFields(unpadded)).toMatchObject({ dailyAt: "09:00" });
		expect(agentPayload(agentFormFields(unpadded))).toMatchObject({ errors: {}, body: { schedule: { daily: "09:00" } } });
	});

	it("PATCHes the schedule only when it changed, and a watch alone by itself", () => {
		const stored = { ...record, schedule: { every: 120 }, gate: { url: "https://x.dev" } };
		const body = (extra: Record<string, unknown>) => agentPayload({ ...agentFormFields(stored), ...extra }).body!;
		expect(agentChanges(stored, body({ name: "Scout 2" }))).toEqual({ name: "Scout 2" });
		expect(agentChanges(stored, body({ watch: "/repos/o/r" }))).toEqual({ gate: { github: "/repos/o/r" } });
		expect(agentChanges(stored, body({ everyCount: "3" }))).toEqual({ schedule: { every: 180 } });
		expect(agentChanges(stored, body({ runs: "message" }))).toEqual({ schedule: null, gate: null });
	});

	it("says when it runs in words", () => {
		expect(scheduleWords(null)).toBe("When you message it");
		expect(scheduleWords({ every: 60 })).toBe("Every hour");
		expect(scheduleWords({ every: 120 }, { url: "https://x.dev" })).toBe("Every 2 hours, when https://x.dev changes");
		expect(scheduleWords({ every: 30 }, { github: "/repos/o/r" })).toBe("Every 30 minutes, when GitHub /repos/o/r changes");
		expect(scheduleWords({ daily: "08:00" })).toBe("Every day at 8:00");
		expect(scheduleWords({ daily: "08:00", days: [5, 4, 3, 2, 1] })).toBe("Every day at 8:00, Mon–Fri");
		expect(scheduleWords({ daily: "18:30", days: [0, 6] })).toBe("Every day at 18:30, Sun, Sat");
		expect(scheduleWords({ daily: "08:00", days: [0, 1, 2, 3, 4, 5, 6] })).toBe("Every day at 8:00");
	});

	it("says settings' next and last check, and the chat's next one", () => {
		const now = new Date(2026, 9, 22, 12, 0).getTime();
		const tomorrow = new Date(2026, 9, 23, 8, 0).getTime();
		const earlier = new Date(2026, 9, 22, 7, 58).getTime();
		expect(nearTime(tomorrow, now)).toBe("tomorrow 8:00");
		expect(nearTime(earlier, now)).toBe("7:58");
		expect(nearTime(new Date(2026, 9, 22, 14, 0).getTime(), now)).toBe("today 14:00");
		const scheduled = { ...agent("a1"), schedule: { daily: "08:00", days: [1, 2, 3, 4, 5] }, gate: null, nextAt: tomorrow, checking: false, lastRun: { at: earlier, outcome: "answered", cost: 0.01 } };
		expect(agentRunsLine(scheduled, now)).toEqual({ text: "Every day at 8:00, Mon–Fri", next: "next: tomorrow 8:00", last: "last: 7:58 · reported" });
		expect(agentRunsLine({ ...scheduled, checking: true, lastRun: { at: earlier, outcome: "skipped", cost: 0, text: "the Mac stayed asleep" } }, now)).toEqual({ text: "Every day at 8:00, Mon–Fri", next: "checking now", last: "last: 7:58 · skipped (the Mac stayed asleep)" });
		expect(agentRunsLine({ ...scheduled, paused: true }, now).next).toBe("paused");
		expect(agentRunsLine(agent("a2"), now)).toEqual({ text: "When you message it" });
		expect(agentStatusLine(scheduled)).toBe("$0.00 of $0.50");
		expect(agentNextLine(scheduled, now)).toBe("Next check tomorrow 8:00");
		expect(agentNextLine({ ...scheduled, checking: true }, now)).toBe("Checking now…");
		expect(agentNextLine({ ...scheduled, paused: true }, now)).toBe("");
		expect(agentNextLine({ ...scheduled, nextAt: undefined }, now)).toBe("");
		expect(agentNextLine(agent("a2"), now)).toBe("");
		expect(agentNextLine(undefined, now)).toBe("");
		// With no transcript drawn yet the scheduled line waits for it (it would sit under the skeleton or the failed
		// box); "Checking now…" is a run going, not a schedule, and shows either way.
		expect(agentNextLine(scheduled, now, true)).toBe("");
		expect(agentNextLine({ ...scheduled, nextAt: undefined }, now, true)).toBe("");
		expect(agentNextLine({ ...scheduled, checking: true }, now, true)).toBe("Checking now…");
		expect(agentNextLine({ ...scheduled, paused: true }, now, true)).toBe("");
		expect(agentNextLine(undefined, now, true)).toBe("");
	});

	it("shows a scheduled check's input as a divider with its time, and its preview as pi-term's", () => {
		const text = "[pi-term, not the user: scheduled check, 2026-10-22 14:00 (Asia/Dhaka)]\nThis is your scheduled check: …";
		expect(tickDivider(text)).toBe("Scheduled check · 14:00");
		const state = { ...emptyState(), entries: [{ id: 3, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text }] }] }] };
		expect(transcript(state)).toEqual([{ kind: "divider", id: 3, text: "Scheduled check · 14:00", starts: true }]);
		expect(previewText({ text, from: "user", at: 1 })).toBe("Scheduled check · 14:00");
	});
});

describe("Mark as unread from another device", () => {
	// @ts-expect-error plain JS module shared with the browser
	const load = () => import("../../public/app/state.js");
	const row = (extra = {}) => ({ id: 7, kind: "agent", agent: { id: "a" }, last: { entryId: 9, from: "assistant", text: "Found three", at: 1 }, seen: 8, ...extra });

	it("lowers a mark that had read further, once per reset, and keeps it unread", async () => {
		const { markUnread } = await load();
		const read = { 7: { seen: 9, n: 0 } };
		// Without a reset, a server marker below this device's is ignored: what was read here stays read.
		expect(markUnread(read, [row()], undefined)[7]).toEqual({ seen: 9, n: 0 });
		const reset = { at: 100, seen: 8 };
		const after = markUnread(read, [row({ unreadMark: reset })], undefined);
		expect(after[7]).toMatchObject({ seen: 8, n: 1, resetAt: 100 });
		expect(markUnread(after, [row({ unreadMark: reset })], undefined)[7]).toEqual(after[7]);
		expect(markUnread(after, [row({ unreadMark: reset })], 7)[7]).toEqual({ seen: 9, n: 0 });
	});
});

describe("a device that showed the chat before it was marked unread elsewhere", () => {
	it("says it showed it again, at the same entry, so the reset ends everywhere", async () => {
		// @ts-expect-error plain JS module shared with the browser
		const { forgetSentOnReset, seenToSend } = await import("../../public/app/state.js");
		const sent = new Map([[7, 9]]);
		const resets = new Map();
		const state = { focusId: 7, focus: { kind: "agent" }, entries: [{ id: 9 }] };
		expect(seenToSend(state, 7, sent)).toBeUndefined(); // already said
		forgetSentOnReset([{ id: 7, unreadMark: { at: 100, seen: 8 } }], resets, sent);
		expect(seenToSend(state, 7, sent)).toEqual({ type: "seen", conversationId: 7, entryId: 9 });
		sent.set(7, 9);
		forgetSentOnReset([{ id: 7, unreadMark: { at: 100, seen: 8 } }], resets, sent); // the same reset: met already
		expect(sent.get(7)).toBe(9);
	});
});
