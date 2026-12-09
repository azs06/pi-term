import { describe, expect, it } from "vitest";
import { agentState, holdsChat } from "../../public/app/state.js";
import type { Approval } from "../../public/app/store/types.ts";
import { agentRunState, emptyTitle, faceExpression, failureReason, groupLabel, mainRun, mainWaiting, notesToggle, openCard, outputParts, ranOnLabel, RUN_FACE, RUN_TONE, RUN_WORDS, runState, shellCursor, shortTime, shownParts, summaryParts, thinkingFolds, TOOL_STATE_WORDS, toolState, traceSummary, turnTraces, waitingOnYou, withoutRanOn } from "../../public/app/ui/transcript/live.ts";

it("tells a call's states apart: starting, running, waiting on the user, done, failed", () => {
	expect(toolState("pending", false, false)).toBe("starting");
	expect(toolState("running", false, false)).toBe("running");
	expect(toolState("running", false, true)).toBe("waiting");
	expect(toolState("pending", false, true)).toBe("waiting");
	expect(toolState("done", false, true)).toBe("done");
	expect(toolState("done", true, false)).toBe("failed");
});

it("takes a failure's reason from the first line of its result, tags and level off, to its first sentence", () => {
	const harness =
		"<harness>\n[error] No machine is available: the cloud machine failed to start at 2026-11-12T08:38:59.802Z (the Box binding has no container configured) and the computer is asleep. pi-term does not try the cloud machine again by itself: tell the user.\n[info] Ran on the cloud machine.\n</harness>";
	const clock = (at: number) => `[${new Date(at).toISOString().slice(11, 16)}]`;
	expect(failureReason(harness, clock)).toBe("No machine is available: the cloud machine failed to start at [08:38] (the Box binding has no container configured) and the computer is asleep.");
	expect(failureReason("ENOENT: no such file or directory, open 'nope/missing.md'")).toBe("ENOENT: no such file or directory, open 'nope/missing.md'");
	expect(failureReason("\n\n  Command exited with code 2\nmore")).toBe("Command exited with code 2");
	expect(failureReason("")).toBe("");
	expect(failureReason("<harness></harness>")).toBe("");
});

it("says an ISO time in a failure's reason as a clock time, and leaves other numbers as written", () => {
	const clock = (at: number) => `at:${at}`;
	expect(failureReason("Timed out at 2026-11-12T08:38:59+06:00.", clock)).toBe(`Timed out at at:${Date.parse("2026-11-12T08:38:59+06:00")}.`);
	expect(failureReason("Started 2026-11-12T08:38Z, gave up.", clock)).toBe(`Started at:${Date.parse("2026-11-12T08:38Z")}, gave up.`);
	// A date with no time, and a time with no zone, aren't a moment: kept.
	expect(failureReason("No log for 2026-11-12 or 2026-11-12T08:38:59.", clock)).toBe("No log for 2026-11-12 or 2026-11-12T08:38:59.");
});

it("says a time today as a clock time, and on another day with its date", () => {
	const now = new Date(2026, 10, 12, 18, 0).getTime();
	const today = shortTime(new Date(2026, 10, 12, 14, 38).getTime(), now);
	expect(today).toMatch(/14:38|2:38/);
	expect(today).not.toMatch(/Nov/);
	expect(shortTime(new Date(2026, 10, 11, 14, 38).getTime(), now)).toMatch(/^11 Nov|^Nov 11/);
});

it("shows a failed call's own output opened, its notes to the model only behind Show notes, as labelled notes", () => {
	const parts = outputParts(`make: *** No rule to make target 'dist'.\nStop.\n${HARNESS}`) ?? [];
	expect(shownParts(parts, true)).toEqual([{ kind: "text", text: "make: *** No rule to make target 'dist'.\nStop." }]);
	// All notes: nothing to show under the line that already says why.
	expect(shownParts(outputParts(HARNESS) ?? [], true)).toEqual([]);
	// A call that didn't fail keeps every part, its notes read as notes.
	expect(shownParts(parts, false)).toEqual(parts);
	// Asked for, a failed call's notes come as notes too: every part, no harness tags or level markers anywhere.
	const all = shownParts(parts, true, true);
	expect(all).toEqual(parts);
	expect(all.some((part) => part.kind === "note")).toBe(true);
	expect(JSON.stringify(all)).not.toMatch(/<\/?harness>|\[(error|warn|info)\]/);
});

it("labels where a call ran from pi-term's note, by the machine's name with several, and lists the rest as notes", () => {
	const block = (where: string) => `ok\n<harness>\n[warn] This chat's tools now run elsewhere.\n[info] Ran on ${where}.\n</harness>`;
	expect(ranOnLabel(outputParts(block('the user\'s machine "Work laptop"')))).toBe("Ran on Work laptop");
	expect(ranOnLabel(outputParts(block("the user's computer")))).toBe("Ran on your computer");
	expect(ranOnLabel(outputParts(block("the cloud machine")))).toBe("Ran on the cloud machine");
	expect(ranOnLabel(outputParts("ok"))).toBeUndefined();
	expect(withoutRanOn(outputParts(block("the cloud machine"))!)).toEqual([
		{ kind: "text", text: "ok" },
		{ kind: "note", level: "warn", text: "This chat's tools now run elsewhere." },
	]);
});

it("offers Show notes only on a failed call with notes, and Hide notes once they show", () => {
	const parts = outputParts(`make: *** No rule to make target 'dist'.\n${HARNESS}`);
	expect(notesToggle(parts, true, false)).toBe("Show notes");
	expect(notesToggle(parts, true, true)).toBe("Hide notes");
	// A call that didn't fail already shows its notes; output with no harness block has none to show.
	expect(notesToggle(parts, false, false)).toBeUndefined();
	expect(notesToggle(undefined, true, false)).toBeUndefined();
	expect(notesToggle(outputParts("x\n<harness>\nplain line\n</harness>"), true, false)).toBeUndefined();
});

it("cuts a burst's summary into its words and the failed count, which alone takes the danger colour", () => {
	expect(summaryParts("Ran 1 command, read 1 file, used remind · 2 failed", 2)).toEqual({ words: "Ran 1 command, read 1 file, used remind", state: "2 failed" });
	expect(summaryParts("Ran 1 command", 0)).toEqual({ words: "Ran 1 command", state: "" });
	// A count that doesn't match the summary's (a call still settling): the line as it is, nothing coloured.
	expect(summaryParts("Ran 1 command · 1 failed", 2)).toEqual({ words: "Ran 1 command · 1 failed", state: "" });
});

// As pi-durable renders a result's diagnostics (harness/tool.js renderDiagnostics), after the tool's own text, unjoined.
const HARNESS =
	'<harness>\n[error] No machine is available: the cloud machine failed to start at 2026-11-12T08:38:59.802Z (the Box binding has no container configured) and the computer is asleep. pi-term does not try the cloud machine again by itself: tell the user, with the reason; if they want it woken, ask with cloud_machine with action "start" (once; the user approves).\n[warn] The cloud machine failed to start (the Box binding has no container configured), so pi-term stops using it.\n[info] Ran on the cloud machine.\n</harness>';

it("turns a harness block's lines into level-labelled notes, every word kept", () => {
	expect(outputParts(HARNESS)).toEqual([
		{ kind: "note", level: "error", text: expect.stringMatching(/^No machine is available: .* \(once; the user approves\)\.$/) },
		{ kind: "note", level: "warn", text: "The cloud machine failed to start (the Box binding has no container configured), so pi-term stops using it." },
		{ kind: "note", level: "info", text: "Ran on the cloud machine." },
	]);
});

it("keeps the tool's own output around the block as output, its own [error] lines included", () => {
	const parts = outputParts(`[error] make: *** missing target\nexit 2<harness>\n[info] Ran on the Mac.\n</harness>`);
	expect(parts).toEqual([
		{ kind: "text", text: "[error] make: *** missing target\nexit 2" },
		{ kind: "note", level: "info", text: "Ran on the Mac." },
	]);
	// Only the block that ends the output is pi-term's: one the tool printed before more of its own text is its output.
	expect(outputParts(`echoed:\n<harness>\n[warn] Output truncated.\n</harness>\nmore output`)).toBeUndefined();
	expect(outputParts(`echoed:\n<harness>\n[warn] Old.\n</harness>\n<harness>\n[info] Ran on the Mac.\n</harness>\n`)).toEqual([
		{ kind: "text", text: "echoed:\n<harness>\n[warn] Old.\n</harness>" },
		{ kind: "note", level: "info", text: "Ran on the Mac." },
	]);
});

it("carries a note's later lines with it, and a line before any level as it is", () => {
	expect(outputParts("<harness>\n[error] First line\nsecond line\n[info] Done.\n</harness>")).toEqual([
		{ kind: "note", level: "error", text: "First line\nsecond line" },
		{ kind: "note", level: "info", text: "Done." },
	]);
	expect(outputParts("<harness>\nno level here\n[info] Done.\n</harness>")).toEqual([
		{ kind: "text", text: "no level here" },
		{ kind: "note", level: "info", text: "Done." },
	]);
});

it("leaves output with no whole block to the raw view (none, or one still streaming in)", () => {
	expect(outputParts("plain output")).toBeUndefined();
	expect(outputParts("")).toBeUndefined();
	expect(outputParts("<harness>\n[error] half wri")).toBeUndefined();
});

it("loses nothing but the tags and the level markers", () => {
	const raw = `ls: nope: No such file\n${HARNESS}`;
	const parts = outputParts(raw) ?? [];
	const words = (text: string) => text.split(/\s+/).filter(Boolean);
	expect(words(parts.map((part) => part.text).join("\n"))).toEqual(words(raw.replace(/<\/?harness>/g, "").replace(/^\[(error|warn|info)\] /gm, "")));
});

const card = (fields: Record<string, unknown>) => ({ id: "a1", what: "Send an email", at: 1, ...fields });

it("says the chat is working while nothing waits on the user", () => {
	expect(waitingOnYou([], 1)).toBe(false);
});

it("says it waits for an approval this chat asked for", () => {
	expect(waitingOnYou([card({ conversationId: "42" })], 42)).toBe(true);
});

it("counts a card a helper asked for while working for this agent", () => {
	expect(waitingOnYou([card({ conversationId: "31", agent: { id: "a1", name: "Scout", conversationId: 7 } })], 7)).toBe(true);
	expect(waitingOnYou([card({ conversationId: "31", agent: { id: "a1", name: "Scout", conversationId: 7 } })], 1)).toBe(false);
});

it("doesn't count another chat's card, a parked one, or one already answered", () => {
	expect(waitingOnYou([card({ conversationId: "7" })], 1)).toBe(false);
	expect(waitingOnYou([card({ conversationId: "1", parkedAt: 5 })], 1)).toBe(false);
	expect(waitingOnYou([card({ conversationId: "1", decision: "approved" })], 1)).toBe(false);
});

it("counts a card asked for by the agent shown only in that agent's chat, and never what Main proposes", () => {
	expect(waitingOnYou([card({ conversationId: "31", agent: { id: "a1", name: "Scout" } })], 9, "a1")).toBe(true);
	// Main's proposed change to the agent holds no task: the tool that proposed it has returned, and the agent runs on.
	expect(waitingOnYou([card({ conversationId: "1", kind: "agent", edit: { agentId: "a1" } })], 9, "a1")).toBe(false);
	expect(waitingOnYou([card({ conversationId: "31", agent: { id: "a1", name: "Scout" } })], 9, "a2")).toBe(false);
	// A proposed new agent holds no chat either, Main's included.
	expect(waitingOnYou([card({ conversationId: "1", kind: "agent", agent: { name: "Scout" } })], 9)).toBe(false);
	expect(waitingOnYou([card({ conversationId: "1", kind: "agent", agent: { name: "Scout" } })], 1)).toBe(false);
});

it("ends a call's line in the block cursor only while a shell command runs", () => {
	expect(shellCursor("bash", "running")).toBe(true);
	// Not before it starts, while it waits on you, once it is done or failed.
	for (const state of ["starting", "waiting", "done", "failed"] as const) expect(shellCursor("bash", state)).toBe(false);
	// No other tool, running or not.
	for (const name of ["read", "write", "edit", "gmail", "remind", undefined]) expect(shellCursor(name, "running")).toBe(false);
});

it("says each call's state in words after its name", () => {
	expect(TOOL_STATE_WORDS).toEqual({ starting: "starting", running: "running", waiting: "waiting for you", done: "done", failed: "failed" });
});

describe("a chat's run, said once in the chat and once on its sidebar row", () => {
	it("waits on you before anything else: a turn held for an answer is never also working", () => {
		expect(runState({ waiting: true, busy: true })).toBe("waiting");
		expect(runState({ waiting: true, busy: true, paused: true, over: true, failed: true })).toBe("waiting");
		expect(RUN_TONE[runState({ waiting: true, busy: true }) ?? "working"]).toBe("turn");
	});

	it("is working while busy and nothing waits, green and in words", () => {
		expect(runState({ waiting: false, busy: true })).toBe("working");
		expect(runState({ waiting: false, busy: true, paused: true })).toBe("working");
		expect([RUN_TONE.working, RUN_WORDS.working]).toEqual(["working", "Working"]);
	});

	it("says an agent is paused, over today's limit or its last run failed, in that order, when it isn't running", () => {
		expect(runState({ waiting: false, busy: false, paused: true, over: true, failed: true })).toBe("paused");
		expect(runState({ waiting: false, busy: false, over: true, failed: true })).toBe("over");
		expect(runState({ waiting: false, busy: false, failed: true })).toBe("failed");
		// Paused is the pause bars; over today's limit the half-filled one (stopped), told apart by shape.
		expect([RUN_TONE.paused, RUN_TONE.over, RUN_TONE.failed]).toEqual(["idle", "stopped", "failed"]);
	});

	it("has nothing to say for an idle chat", () => {
		expect(runState({ waiting: false, busy: false })).toBeUndefined();
	});

	it("puts every state in words beside its dot", () => {
		expect(RUN_WORDS).toEqual({ waiting: "Waiting for your approval", working: "Working", paused: "Paused", over: "Over today's limit", failed: "Last run failed" });
	});
});

it("doesn't hold an agent's running task on Main's proposal to change it", () => {
	const proposal = { id: "agent:abc", kind: "agent", edit: { agentId: "a1" } };
	expect(holdsChat(proposal, { id: 9, agentId: "a1" })).toBe(false);
	expect(waitingOnYou([proposal as never], 9, "a1")).toBe(false);
});

it("reads one rule for the chat and its sidebar row: a parked or answered card holds neither", () => {
	const row = { id: 9, kind: "agent" as const, title: "Scout", updatedAt: 1, pinned: false, busy: true, agent: { id: "a1", name: "Scout", avatar: "", paused: false, dailyUsd: null, runsPerDay: null } };
	for (const approval of [card({ conversationId: "9" }), card({ conversationId: "9", parkedAt: 5 }), card({ conversationId: "9", decision: "approved" }), card({ conversationId: "31", agent: { id: "a1", name: "Scout", conversationId: 9 } })] as Approval[]) {
		const chat = waitingOnYou([approval], 9, "a1");
		expect(holdsChat(approval, { id: 9, agentId: "a1" })).toBe(chat);
		expect(agentState(row, [approval]) === "approval").toBe(chat);
	}
});

it("names a burst by its count while its calls go, and by its summary once they're done", () => {
	expect(groupLabel("Running 1 command, reading 1 file", true, 2)).toBe("2 tool calls");
	expect(groupLabel("Running 1 command", true, 1)).toBe("1 tool call");
	expect(groupLabel("Ran 1 command, read 1 file · 2 failed", false, 2)).toBe("Ran 1 command, read 1 file · 2 failed");
});

it("draws a finished turn's thinking as one fold that holds all of it, the turn still going as it comes", () => {
	const rows = [
		{ id: "u1", kind: "user" },
		{ id: "t1", kind: "thinking" },
		{ id: "g1", kind: "tools" },
		{ id: "t2", kind: "thinking" },
		{ id: "a1", kind: "assistant" },
		{ id: "u2", kind: "user" },
		{ id: "t3", kind: "thinking" },
		{ id: "g2", kind: "tools" },
		{ id: "t4", kind: "thinking" },
	];
	const settled = thinkingFolds(rows, false);
	expect(settled.merged).toEqual(
		new Map([
			["t1", ["t1", "t2"]],
			["t3", ["t3", "t4"]],
		]),
	);
	expect(settled.hidden).toEqual(new Set(["t2", "t4"]));
	// While the last turn runs, its folds stay where they came; earlier turns are folded as one.
	const running = thinkingFolds(rows, true);
	expect(running.merged).toEqual(new Map([["t1", ["t1", "t2"]]]));
	expect(running.hidden).toEqual(new Set(["t2"]));
	// A turn with one fold, or a live one, is left alone.
	expect(
		thinkingFolds(
			[
				{ id: "t1", kind: "thinking" },
				{ id: "t2", kind: "thinking", live: true },
			],
			false,
		).merged.size,
	).toBe(0);
});

it("merges contiguous settled thinking and tool bursts per finished turn while keeping live/active turns unmerged", () => {
	const rows = [
		{ id: "u1", kind: "user" },
		{ id: "t1", kind: "thinking" },
		{ id: "g1", kind: "tools" },
		{ id: "g2", kind: "tools" },
		{ id: "g3", kind: "tools" },
		{ id: "a1", kind: "assistant" },
		{ id: "u2", kind: "user" },
		{ id: "t2", kind: "thinking" },
		{ id: "g4", kind: "tools" },
		{ id: "a2", kind: "assistant" },
	];
	const settled = turnTraces(rows, false);
	expect(settled.merged).toEqual(
		new Map([
			["t1", ["t1", "g1", "g2", "g3"]],
			["t2", ["t2", "g4"]],
		]),
	);
	expect(settled.hidden).toEqual(new Set(["g1", "g2", "g3", "g4"]));
	// While the last turn runs, earlier turns stay merged and the running turn stays unmerged.
	const running = turnTraces(rows, true);
	expect(running.merged).toEqual(new Map([["t1", ["t1", "g1", "g2", "g3"]]]));
	expect(running.hidden).toEqual(new Set(["g1", "g2", "g3"]));
	// Active tool bursts break runs so running/waiting calls never hide.
	const withActive = turnTraces(
		[
			{ id: "u1", kind: "user" },
			{ id: "t1", kind: "thinking" },
			{ id: "g1", kind: "tools", active: true },
			{ id: "g2", kind: "tools" },
		],
		false,
	);
	expect(withActive.merged.size).toBe(0);
	// Mid-turn assistant messages split runs so causality stays intact.
	const split = turnTraces(
		[
			{ id: "u1", kind: "user" },
			{ id: "t1", kind: "thinking" },
			{ id: "g1", kind: "tools" },
			{ id: "a1", kind: "assistant" },
			{ id: "g2", kind: "tools" },
			{ id: "a2", kind: "assistant" },
		],
		false,
	);
	expect(split.merged).toEqual(new Map([["t1", ["t1", "g1"]]]));
	expect(split.hidden).toEqual(new Set(["g1"]));
	// A run whose row currently holds keyboard focus stays unmerged across the busy->idle transition.
	const focused = turnTraces(rows, false, new Set(["g4"]));
	expect(focused.merged).toEqual(new Map([["t1", ["t1", "g1", "g2", "g3"]]]));
	expect(focused.hidden).toEqual(new Set(["g1", "g2", "g3"]));
});

it("summarizes merged turn traces and isolates failed counts for danger styling", () => {
	expect(traceSummary(true, [])).toEqual({ words: "Thinking", state: "" });
	expect(
		traceSummary(true, [
			{ name: "codemode", status: "done" },
			{ name: "recall", status: "done" },
			{ name: "codemode", status: "done" },
			{ name: "project_notes", status: "done" },
		]),
	).toEqual({ words: "Thought · searched memory once, used codemode 2 times, used project_notes", state: "" });
	expect(
		traceSummary(true, [
			{ name: "bash", status: "done", isError: true },
			{ name: "read", status: "done" },
		]),
	).toEqual({ words: "Thought · ran 1 command, read 1 file", state: "1 failed" });
	expect(
		traceSummary(false, [
			{ name: "helper", status: "done" },
			{ name: "helper", status: "done" },
		]),
	).toEqual({ words: "2 helpers", state: "" });
});

it("opens the card the user picked while it waits, else the first", () => {
	expect(openCard(["a", "b"], undefined)).toBe("a");
	expect(openCard(["a", "b"], "b")).toBe("b");
	expect(openCard(["a"], "b")).toBe("a");
	expect(openCard([], undefined)).toBeUndefined();
});

describe("an agent's face follows its state, as its dot and words do", () => {
	it("looks aside while working, at you while waiting on you, sheepish when failed, shuts its eyes when it can't run, else smiles", () => {
		expect(faceExpression(runState({ waiting: false, busy: true }))).toBe("working");
		expect(faceExpression(runState({ waiting: true, busy: true }))).toBe("turn");
		expect(faceExpression(runState({ waiting: false, busy: false, paused: true }))).toBe("asleep");
		expect(faceExpression(runState({ waiting: false, busy: false, over: true }))).toBe("asleep");
		expect(faceExpression(runState({ waiting: false, busy: false, failed: true }))).toBe("failed");
		// A stale failure never overrides an active run, an approval wait, paused, or over-limit.
		expect(faceExpression(runState({ waiting: false, busy: true, failed: true }))).toBe("working");
		expect(faceExpression(runState({ waiting: true, busy: false, failed: true }))).toBe("turn");
		expect(faceExpression(runState({ waiting: false, busy: false, paused: true, failed: true }))).toBe("asleep");
		expect(faceExpression(runState({ waiting: false, busy: false, over: true, failed: true }))).toBe("asleep");
		expect(faceExpression(undefined)).toBe("ready");
		// Every state has one, and the two rings' states (paused, stopped) are the asleep ones.
		for (const state of Object.keys(RUN_WORDS) as (keyof typeof RUN_WORDS)[]) expect(RUN_FACE[state] === "asleep").toBe(RUN_TONE[state] === "idle" || RUN_TONE[state] === "stopped");
	});

	it("reads an agent's state as its sidebar row does, waiting on you first", () => {
		const scout = { paused: false, today: { overLimit: false }, lastRun: null };
		expect(agentRunState(scout, false, false)).toBeUndefined();
		expect(agentRunState(scout, false, true)).toBe("working");
		expect(agentRunState({ ...scout, paused: true }, true, true)).toBe("waiting");
		expect(agentRunState({ ...scout, paused: true }, false, false)).toBe("paused");
		expect(agentRunState({ ...scout, today: { overLimit: true } }, false, false)).toBe("over");
		expect(agentRunState({ ...scout, lastRun: { outcome: "failed" } }, false, false)).toBe("failed");
		expect(agentRunState(undefined, false, false)).toBeUndefined();
	});
});

describe("Main waits on you while its proposal does (display only)", () => {
	const proposal = { id: "agent:p1", kind: "agent", code: "p1", agent: { name: "Forecast" }, at: 1 } as Approval;
	const mainBusy = [{ id: 1, busy: true }];
	it("says Main is waiting, not working, while a proposal of an agent waits, mid-run too", () => {
		expect(mainWaiting([proposal])).toBe(true);
		expect(mainRun(mainBusy, [proposal])).toBe("waiting");
		expect(mainRun([{ id: 1, busy: false }], [proposal])).toBe("waiting");
		// A proposed edit of an agent too.
		expect(mainRun(mainBusy, [{ id: "agent:e", kind: "agent", edit: { agentId: "a1" }, at: 1 } as Approval])).toBe("waiting");
	});
	it("goes back to working once the proposal is answered or parked, and other chats' cards don't count", () => {
		expect(mainRun(mainBusy, [{ ...proposal, decision: "approve" }])).toBe("working");
		expect(mainRun(mainBusy, [{ ...proposal, parkedAt: 5 }])).toBe("working");
		expect(mainRun(mainBusy, [{ id: "x", what: "Send an email", conversationId: "9", at: 1 } as Approval])).toBe("working");
		expect(mainRun(mainBusy, [])).toBe("working");
	});
	it("leaves the proposal holding no task: holdsChat is unchanged, so sending isn't blocked", () => {
		expect(holdsChat(proposal, { id: 1 })).toBe(false);
	});
});

it("heads an empty chat with who a message goes to, never Your turn", () => {
	expect(emptyTitle("main", undefined)).toBe("Message Main");
	expect(emptyTitle("thread", "Bank follow-up")).toBe("Message Main");
	expect(emptyTitle("agent", "Reader")).toBe("Message Reader");
	expect(emptyTitle("temp", undefined)).toBe("Message Main, not saved");
	for (const kind of ["main", "thread", "agent", "temp"] as const) expect(emptyTitle(kind, "Reader")).not.toMatch(/turn/i);
});
