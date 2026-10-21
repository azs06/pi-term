import { describe, expect, it } from "vitest";
import {
	agentBriefFolds,
	agentBriefHead,
	agentNotesConflict,
	agentTodayLine,
	askBody,
	briefRequestTitle,
	dollars,
	lastMessage,
	MAIN_CONVERSATION,
	meter,
	previewText,
	agentChanges,
	agentFormFields,
	agentNotesPayload,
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
	it("is ticked on a new agent's form and sent; settings' fields have none, so a save never sends it", () => {
		const fields = { ...agentFormFields(undefined), name: "Scout", purpose: "p", model: "faux/chat", extensions: ["web"] };
		expect(fields.briefFromMain).toBe(true);
		expect(agentPayload(fields).body.briefFromMain).toBe(true);
		expect(agentPayload({ ...fields, briefFromMain: false }).body.briefFromMain).toBe(false);
		const edited = agentFormFields(record);
		expect("briefFromMain" in edited).toBe(false);
		const body = agentPayload({ ...edited, name: "Scout 2" }).body;
		expect(body).not.toHaveProperty("briefFromMain");
		expect(agentChanges(record, body)).toEqual({ name: "Scout 2" });
	});
});

describe("settings' Brief and Notes", () => {
	it("dates the brief, says when Main is asked, and says there is none", () => {
		const at = Date.UTC(2026, 9, 18, 12);
		expect(agentBriefHead({ ...record, brief: "Ruled out crypto.", briefAt: at })).toEqual({ title: `Brief from Main · ${new Date(at).toLocaleDateString([], { month: "short", day: "numeric" })}`, asked: false });
		expect(agentBriefHead({ ...record, brief: "", briefAskedAt: at })).toEqual({ title: "Brief from Main", asked: true });
		expect(agentBriefHead(record)).toEqual({ title: "Brief from Main", asked: false });
	});

	it("checks the notes as the server does: trimmed, at most 8,000 characters, with the notes the edit started from", () => {
		expect(agentNotesPayload("  Skip crypto.  ", "Old.")).toEqual({ body: { notes: "Skip crypto.", notesBefore: "Old." } });
		expect(agentNotesPayload("x".repeat(8000), "")).toEqual({ body: { notes: "x".repeat(8000), notesBefore: "" } });
		expect(agentNotesPayload("x".repeat(8001), "").error).toMatch(/At most 8,000 characters/);
		expect(agentNotesPayload("", "Old.")).toEqual({ body: { notes: "", notesBefore: "Old." } });
	});

	it("knows a save refused because the agent wrote new notes meanwhile (src/agents/agents.ts NOTES_CHANGED)", () => {
		expect(agentNotesConflict(new Error("its notes changed since you opened them"))).toBe(true);
		expect(agentNotesConflict(new Error("notes can be at most 8000 characters"))).toBe(false);
	});

	it("folds a long brief, not a short one", () => {
		expect(agentBriefFolds("Lisbon in May.")).toBe(false);
		expect(agentBriefFolds("x".repeat(1500))).toBe(true);
		expect(agentBriefFolds(Array.from({ length: 8 }, (_, i) => `- ${i}`).join("\n"))).toBe(true);
		expect(agentBriefFolds(undefined)).toBe(false);
	});

	it("shows some spend under a cent as under a cent, not $0.00", () => {
		expect(dollars(0.0025)).toBe("<$0.01");
		expect(dollars(0)).toBe("$0.00");
		expect(dollars(0.012)).toBe("$0.01");
		expect(agentTodayLine({ ...record, today: { usd: 0.0025, runs: 0 } })).toBe("<$0.01 of $0.50 · 0 of 24 runs");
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
		expect(askBody({ status: "done" })).toEqual({ text: "(no answer)" });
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
