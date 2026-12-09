import { describe, expect, it } from "vitest";
import {
	agentTextFolds,
	agentBriefHead,
	agentTextConflict,
	agentToday,
	askBody,
	askGist,
	askParts,
	briefRequestTitle,
	briefRequestView,
	dollars,
	lastMessage,
	MAIN_CONVERSATION,
	meter,
	notesRequestFor,
	notesRequestTitle,
	previewText,
	agentChanges,
	agentFormFields,
	textCount,
	agentPayload,
	askState,
	briefRequestFor,
	emptyState,
	groupTools,
	reduce,
	toolSummary,
	transcript,
	// @ts-expect-error plain JS module shared with the browser
} from "../../public/app/state.js";

// An agent's memory in the web app (docs/threads.md §18.4, PR 8): the form's brief from Main, settings' Brief and
// Notes, and ask_main's "Asked Main: …" card.

const record = { id: "a1", name: "Scout", avatar: "", color: "", purpose: "p", model: { provider: "faux", modelId: "chat" }, extensions: ["web"], shareUserMd: true, whenMacSleeps: "fallback", dailyUsd: 0.5, runsPerDay: 24, brief: "", notes: "" };

describe("the brief from Main on the form", () => {
	it("is unticked on a new agent's form, sent only as the user ticks it; settings' fields have none, so a save never sends it", () => {
		const fields = { ...agentFormFields(undefined), name: "Scout", purpose: "p", model: "faux/chat", extensions: ["web"] };
		// Main isn't asked for a brief unless the user says so.
		expect(fields.briefFromMain).toBe(false);
		expect(agentPayload(fields).body.briefFromMain).toBe(false);
		expect(agentPayload({ ...fields, briefFromMain: true }).body.briefFromMain).toBe(true);
		const edited = agentFormFields(record);
		expect("briefFromMain" in edited).toBe(false);
		const body = agentPayload({ ...edited, name: "Scout 2" }).body;
		expect(body).not.toHaveProperty("briefFromMain");
		expect(agentChanges(record, body)).toEqual({ name: "Scout 2" });
	});

	it("sends a brief typed on the New agent form, and then doesn't ask Main for one", () => {
		const fields = { ...agentFormFields(undefined), name: "Scout", purpose: "p", model: "faux/chat", extensions: ["web"] };
		expect(fields.brief).toBe("");
		expect(fields).not.toHaveProperty("notes");
		expect(agentPayload(fields).body).not.toHaveProperty("brief");
		expect(agentPayload({ ...fields, brief: "  Lisbon in May.  " }).body).toMatchObject({ brief: "Lisbon in May.", briefFromMain: false });
	});

	it("has Main's proposal's brief to edit, sent as it is (emptied, none)", () => {
		const fields = { ...agentFormFields({ name: "Scout", purpose: "p", model: { provider: "faux", modelId: "chat" }, extensions: ["web"], dailyUsd: 0.5, runsPerDay: 24, brief: "From Main." }) };
		expect(fields.brief).toBe("From Main.");
		expect(fields).not.toHaveProperty("notes");
		expect(fields).not.toHaveProperty("briefFromMain");
		expect(agentPayload(fields).body.brief).toBe("From Main.");
		expect(agentPayload({ ...fields, brief: "" }).body.brief).toBe("");
	});
});

describe("settings' Brief and Notes", () => {
	it("says who set the brief and when (only the date from a server that doesn't say who), and when Main is asked", () => {
		const at = Date.UTC(2026, 9, 18, 12);
		const day = new Date(at).toLocaleDateString([], { month: "short", day: "numeric" });
		expect(agentBriefHead({ ...record, brief: "Ruled out crypto.", briefAt: at, briefBy: "main" })).toEqual({ line: `From Main · ${day}`, asked: false });
		expect(agentBriefHead({ ...record, brief: "Ruled out crypto.", briefAt: at, briefBy: "user" })).toEqual({ line: `Edited by you · ${day}`, asked: false });
		expect(agentBriefHead({ ...record, brief: "Ruled out crypto.", briefAt: at })).toEqual({ line: day, asked: false });
		expect(agentBriefHead({ ...record, brief: "", briefAskedAt: at })).toEqual({ asked: true });
		expect(agentBriefHead(record)).toEqual({ asked: false });
	});

	it("edits the brief and notes in the one form: checked as the server does, trimmed, sent only when changed from where the edit started", () => {
		const stored = { ...record, brief: "Old brief.", notes: "Old notes.\n" };
		const fields = agentFormFields(stored);
		expect(fields).toMatchObject({ brief: "Old brief.", notes: "Old notes.\n" });
		// Untouched (the stored notes untrimmed): nothing sent.
		expect(agentChanges(stored, agentPayload(fields).body, fields)).toEqual({});
		const typed = { ...fields, brief: " New brief. ", notes: "New notes." };
		expect(agentChanges(stored, agentPayload(typed).body, fields)).toEqual({ brief: "New brief.", briefBefore: "Old brief.", notes: "New notes.", notesBefore: "Old notes.\n" });
		// Main set a new brief while the edit was open (the record read again): an untouched brief isn't sent back over it.
		expect(agentChanges({ ...stored, brief: "Main's newer." }, agentPayload(fields).body, fields)).toEqual({});
		expect(agentPayload({ ...fields, brief: "x".repeat(4001) }).errors.brief).toBe("At most 4,000 characters.");
		expect(agentPayload({ ...fields, notes: "x".repeat(8001) }).errors.notes).toBe("At most 8,000 characters.");
		expect(agentPayload({ ...fields, brief: "x".repeat(4000) }).body.brief).toHaveLength(4000);
	});

	it("has no brief to write for one of pi-term's scouts", () => {
		const fields = agentFormFields({ ...record, brief: "", fixedBrief: "pi-term's." });
		expect(fields).not.toHaveProperty("brief");
		expect(agentPayload(fields).body).not.toHaveProperty("brief");
	});

	it("counts a long text only near its limit or over it", () => {
		expect(textCount("x".repeat(3599), 4000)).toBeUndefined();
		expect(textCount("x".repeat(3600), 4000)).toEqual({ text: "3,600 of 4,000 characters", over: false });
		expect(textCount("x".repeat(4001), 4000)).toEqual({ text: "4,001 of 4,000 characters", over: true });
	});

	it("knows a save refused because the brief or notes changed meanwhile (src/agents/agents.ts BRIEF_CHANGED, NOTES_CHANGED)", () => {
		expect(agentTextConflict(new Error("its notes changed since you opened them"))).toBe(true);
		expect(agentTextConflict(new Error("its brief changed since you opened it"))).toBe(true);
		expect(agentTextConflict(new Error("notes can be at most 8000 characters"))).toBe(false);
	});

	it("folds a long brief, not a short one", () => {
		expect(agentTextFolds("Lisbon in May.")).toBe(false);
		expect(agentTextFolds("x".repeat(1500))).toBe(true);
		expect(agentTextFolds(Array.from({ length: 8 }, (_, i) => `- ${i}`).join("\n"))).toBe(true);
		expect(agentTextFolds(undefined)).toBe(false);
	});

	it("shows some spend under a cent as under a cent, not $0.00", () => {
		expect(dollars(0.0025)).toBe("<$0.01");
		expect(dollars(0)).toBe("$0.00");
		expect(dollars(0.012)).toBe("$0.01");
		expect(agentToday({ ...record, today: { usd: 0.0025, runs: 0 } })).toEqual({ spent: "<$0.01 of $0.50", runs: "0 of 24" });
	});
});

/** The chat on screen (an agent's), with these entries. */
const snapshot = (entries: unknown[]) => {
	const state = reduce(emptyState(), { type: "opened", conversationId: 9, kind: "agent", title: "Scout", agentId: "a1" });
	reduce(state, { type: "snapshot", conversationId: 9, snapshot: { entries } });
	return state;
};

describe("ask_main in an agent's chat", () => {
	const call = { id: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: "t1", name: "ask_main", arguments: { question: "Which did the user rule out?" } }] }] };

	it("is one card of its own, 'Asked Main: …', answered once its result comes", () => {
		const asking = transcript(snapshot([call]));
		expect(asking).toEqual([expect.objectContaining({ kind: "ask", question: "Which did the user rule out?", status: "running" })]);
		expect(askState(asking[0])).toBe("asking…");
		const result = { id: 3, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "t1", toolName: "ask_main", content: [{ type: "text", text: "Crypto, in May." }], isError: false }] };
		const [answered] = transcript(snapshot([call, result]));
		expect(answered).toMatchObject({ kind: "ask", status: "done", result: "Crypto, in May." });
		expect(askState(answered)).toBe("answered");
		const failed = { ...result, model: [{ ...result.model[0], isError: true, content: [{ type: "text", text: "Main's memory didn't answer in time (120 s)." }] }] };
		expect(askState(transcript(snapshot([call, failed]))[0])).toBe("no answer");
		// Not folded into a burst of other tool calls.
		const bash = { id: 4, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: "t2", name: "bash", arguments: { command: "ls" } }] }] };
		expect(groupTools(transcript(snapshot([call, result, bash]))).map((item: { kind: string }) => item.kind)).toEqual(["ask", "tools"]);
		expect(toolSummary("ask_main", { question: "Which?" })).toBe("Which?");
	});

	it("renders the answer as Markdown, like a reply", () => {
		expect(askBody({ status: "done", result: "- **Dates:** none given." })).toEqual({ markdown: "- **Dates:** none given." });
		expect(askBody({ status: "running", output: "" })).toEqual({ text: "Main's memory is looking…" });
		expect(askBody({ status: "running", output: "" }, "Atlas")).toEqual({ text: "Atlas's memory is looking…" });
		expect(askBody({ status: "done" })).toEqual({ text: "(no answer)" });
		expect(askState({ status: "done" })).toBe("no answer");
	});

	it("extracts a clean prose gist and structured askParts for each state", () => {
		expect(askGist("My memory has almost nothing on the Lisbon trip beyond its purpose. I found two messages.")).toBe("My memory has almost nothing on the Lisbon trip beyond its purpose.");
		expect(askGist("## Lisbon\n\nNothing is recorded on **dates** or [hotels](https://example.com). Ask the user.")).toBe("Nothing is recorded on dates or hotels.");
		expect(askGist("- **Dates:** none given.\n- **Budget:** none given.")).toBe("Dates: none given.");
		expect(askGist("```txt\nignored\n```\nVersion 1.2 has no notes yet. Next line.")).toBe("Version 1.2 has no notes yet.");
		expect(askGist("   ")).toBe("");

		expect(askParts({ status: "running", question: "What do you know?\nMore detail" })).toEqual({
			verb: "Asking",
			target: "Main's memory",
			state: "asking…",
			preview: "What do you know?",
			previewKind: "question",
			answerVerb: "",
		});
		expect(askParts({ status: "done", question: "What do you know?", result: "My memory has nothing. Ask them." })).toEqual({
			verb: "Asked",
			target: "Main's memory",
			state: "answered",
			preview: "My memory has nothing.",
			previewKind: "answer",
			answerVerb: "answered",
		});
		expect(askParts({ status: "done", isError: true, question: "What?", result: "Timed out after 120 s.\nDetails" }, "Atlas")).toEqual({
			verb: "Asked",
			target: "Atlas's memory",
			state: "no answer",
			preview: "Timed out after 120 s.",
			previewKind: "error",
			answerVerb: "couldn't answer",
		});
		expect(askParts({ status: "done", question: "What?", result: "   " })).toEqual({
			verb: "Asked",
			target: "Main's memory",
			state: "no answer",
			preview: "",
			previewKind: "empty",
			answerVerb: "had no answer",
		});
	});
});

describe("Main's brief request", () => {
	const request = "[pi-term, not the user: the user asked for a brief for their new agent Reddit scout (a7k2q), from the New agent form]\n\nWrite a brief for the agent Reddit scout (id a7k2q).";

	it("shows in Main's chat as pi-term's folded card, not as the user's words", () => {
		expect(briefRequestFor(request)).toBe("Reddit scout");
		expect(briefRequestFor("[pi-term, not the user: the user asked for a fresh brief for their agent Inbox (a1b2c), from its settings]")).toBe("Inbox");
		expect(briefRequestFor("Write me a brief for the new agent")).toBeUndefined();
		const items = transcript(snapshot([{ id: 1, kind: "pi.user", model: [{ role: "user", content: request }] }]));
		expect(items).toEqual([{ kind: "brief", id: 1, title: "Brief asked for Reddit scout", text: "Write a brief for the agent Reddit scout (id a7k2q)." }]);
		expect(briefRequestTitle("[pi-term, not the user: the user asked for a fresh brief for their agent Inbox (a1b2c), from its settings]")).toBe("Brief refresh asked for Inbox");
	});

	it("isn't 'You: …' in Main's sidebar row, from the server's summary or the transcript on screen, even cut short", () => {
		const server = { text: request.replace(/\s+/g, " ").slice(0, 139) + "…", at: 1, from: "user", entryId: 1 };
		expect(previewText(server)).toBe("Brief asked for Reddit scout");
		const cut = { ...server, text: "[pi-term, not the user: the user asked for a fresh brief for their agent A very long name that goes on and on and…" };
		expect(previewText(cut)).toBe("Brief refresh asked for an agent");
		const shown = lastMessage([{ id: 1, kind: "pi.user", model: [{ role: "user", content: request, timestamp: 1 }] }], null);
		expect(previewText(shown)).toBe("Brief asked for Reddit scout");
		expect(previewText({ text: "Plan Lisbon", at: 1, from: "user" })).toBe("You: Plan Lisbon");
	});

	it("parses brief refresh, project notes update, and legacy prompts into structured rail sections", () => {
		const refreshBody = [
			"Write a brief for the agent Trip helper (id agmcj). It is for, in the user's words:",
			"<agent_purpose>",
			"Help me plan my Lisbon trip in May: places, bookings, and day plans.",
			"</agent_purpose>",
			"",
			"Search your memory (recall, zoom) for what it needs.",
			"",
			"Its brief now, from 2026-10-20, to replace:",
			"<agent_brief>",
			"No travel preferences recorded yet.",
			"</agent_brief>",
			"",
			"Its own notes, which the agent wrote itself:",
			"<agent_notes>",
			"Asked user for May dates.",
			"</agent_notes>",
		].join("\n");
		const brief = briefRequestView("Brief refresh asked for Trip helper", refreshBody, "Main");
		expect(brief).toEqual({
			verb: "Brief refresh asked for",
			subject: "Trip helper",
			peek: "Help me plan my Lisbon trip in May: places, bookings, and day plans.",
			primary: { label: "Agent purpose", text: "Help me plan my Lisbon trip in May: places, bookings, and day plans." },
			sections: [
				{ label: "Previous brief", meta: "from 2026-10-20", text: "No travel preferences recorded yet." },
				{ label: "Agent's notes", text: "Asked user for May dates." },
				{ label: "Instructions sent to Main", text: "Search your memory (recall, zoom) for what it needs.", instructions: true },
			],
		});

		const notesBody = [
			"Bring your notes on the project pi-term (the GitHub repo azs06/pi-term, id p1) up to date. Find what changed.",
			"",
			"Its notes now, last edited by the user on 2026-10-19. They can be wrong:",
			"<project_notes>",
			"Design system in progress.",
			"</project_notes>",
			"",
			"Its coding sessions, the most recently active first:",
			"<project_sessions>",
			"- Session 1: branch main",
			"- Session 2: branch polish",
			"</project_sessions>",
		].join("\n");
		const notes = briefRequestView("Notes update asked for pi-term", notesBody, "Atlas");
		expect(notes).toEqual({
			verb: "Notes update asked for",
			subject: "pi-term",
			peek: "Bring your notes on the project pi-term (the GitHub repo azs06/pi-term, id p1) up to date.",
			primary: { label: "Scope", text: "Bring your notes on the project pi-term (the GitHub repo azs06/pi-term, id p1) up to date." },
			sections: [
				{ label: "Current notes", meta: "edited by you · 2026-10-19", text: "Design system in progress." },
				{ label: "Coding sessions", meta: "2 sessions", text: "- Session 1: branch main\n- Session 2: branch polish" },
				{ label: "Instructions sent to Atlas", text: "Find what changed.", instructions: true },
			],
		});

		expect(briefRequestView("Brief asked for Scout", "Plain legacy text without tags.")).toEqual({
			verb: "Brief asked for",
			subject: "Scout",
			peek: "Plain legacy text without tags.",
			sections: [],
			fallback: "Plain legacy text without tags.",
		});
	});
});

describe("Main's project-notes request and preview markdown hygiene", () => {
	const request =
		"[pi-term, not the user: the user asked, from its project page, for the notes on their project pi-term to be brought up to date]\n\nBring your notes on the project pi-term up to date.\n<project_sessions>\n- Session 1\n</project_sessions>";

	it("folds project-notes requests into a card instead of showing them as a user bubble", () => {
		expect(notesRequestFor(request)).toBe("pi-term");
		expect(notesRequestFor("Update the project notes")).toBeUndefined();
		expect(notesRequestTitle(request)).toBe("Notes update asked for pi-term");
		const items = transcript(snapshot([{ id: 1, kind: "pi.user", model: [{ role: "user", content: request }] }]));
		expect(items).toEqual([{ kind: "brief", id: 1, title: "Notes update asked for pi-term", text: expect.stringContaining("<project_sessions>") }]);
		expect(previewText({ text: request, at: 1, from: "user" })).toBe("Notes update asked for pi-term");
		expect(previewText({ text: "[pi-term, not the user: the user asked, from its project page, for the notes on their project Very long…", at: 1, from: "user" })).toBe("Notes update asked for a project");
		// A closing bracket inside the project name doesn't leak the header tail into the card body.
		const bracketed = "[pi-term, not the user: the user asked, from its project page, for the notes on their project Client [EU] to be brought up to date]\n\nBring your notes up to date.";
		expect(transcript(snapshot([{ id: 2, kind: "pi.user", model: [{ role: "user", content: bracketed }] }]))).toEqual([
			{ kind: "brief", id: 2, title: "Notes update asked for Client [EU]", text: "Bring your notes up to date." },
		]);
	});

	it("strips inline and leading block Markdown from sidebar previews while preserving code identifiers", () => {
		expect(previewText({ text: "**No new listings today** (6 sources)", at: 1, from: "assistant" })).toBe("No new listings today (6 sources)");
		expect(previewText({ text: "**No new listings toda…", at: 1, from: "assistant" })).toBe("No new listings toda…");
		expect(previewText({ text: "## Summary\nChecked `firecrawl_search` and [WWR](https://weworkremotely.com)", at: 1, from: "assistant" })).toBe("Summary Checked firecrawl_search and WWR");
		expect(previewText({ text: "Use `__init__` and `a**b**c` with **bold** and __strong__", at: 1, from: "assistant" })).toBe("Use __init__ and a**b**c with bold and strong");
	});
});

describe("the composer's meter", () => {
	it("adds memory's spend to the main chat's only, not an agent's or a thread's", () => {
		const usage = { models: { "faux/chat": { cost: { total: 0.01 }, input: 10, output: 1 } }, tools: {} };
		expect(meter({ ...emptyState(), usage, memorySpend: 0.02, focusId: MAIN_CONVERSATION }).total).toBeCloseTo(0.03);
		const agentChat = meter({ ...emptyState(), usage: { models: {}, tools: {} }, memorySpend: 0.02, focusId: 9 });
		expect(agentChat.total).toBe(0);
		expect(agentChat.memory).toBe(0);
	});
});
