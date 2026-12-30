import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { mainModel, sessionCard, sessionCardPr, withoutPr, sessionModel, sessionModelOptions, sessionRequest, sessionStartBody, sessionTaskKey, sessionTaskTooLong, transcript } from "../../public/app/state.js";

describe("the coding session card", () => {
	it("names the session from the result's first line and links to it", () => {
		const done = { args: { action: "start", task: "Fix it\nmore" }, status: "done", result: 'Session 12 "Drawer swipe" (me/app · pi/drawer-swipe) started: it works on its own.' };
		expect(sessionCard(done)).toEqual({ title: "Drawer swipe", sessionId: 12, state: "started", detail: "me/app · pi/drawer-swipe" });
		expect(sessionCard({ ...done, result: 'Session 12 "Drawer swipe" (me/app · pi/drawer-swipe) was already on that work: the task went in there.' }).state).toBe("continued");
		expect(sessionCard({ args: { action: "continue", session: 12, message: "Also" }, status: "done", result: 'Session 12 "Drawer swipe" (me/app · pi/x): your message went in.' }).state).toBe("message sent");
	});

	it("shows the task's first line while it starts, and why one failed, with no link", () => {
		expect(sessionCard({ args: { action: "start", task: "Fix it\nmore" }, status: "running" })).toEqual({ title: "Fix it", state: "starting…", detail: "" });
		const failed = sessionCard({ args: { action: "start", task: "Fix it" }, status: "done", isError: true, result: 'No GitHub project "x".' });
		expect(failed).toEqual({ title: "Fix it", state: "not started", detail: 'No GitHub project "x".', failed: true });
		expect(sessionCard({ args: { action: "continue", session: 3, message: "Hi" }, status: "done", isError: true, result: "No live coding session 3." }).state).toBe("not sent");
	});

	it("reads a title with quotes in it whole", () => {
		const card = sessionCard({ args: { action: "start", task: "x" }, status: "done", result: `Session 4 ${JSON.stringify('Fix the "Open" button')} (me/app · pi/fix) started: it works on its own.` });
		expect(card).toMatchObject({ title: 'Fix the "Open" button', sessionId: 4, state: "started" });
	});

	it("is a card of its own in the transcript, but a list call stays a plain tool call", () => {
		const call = (id: string, args: unknown) => ({ id: Number(id.slice(1)), kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id, name: "coding_session", arguments: args }] }] });
		const state = { entries: [call("c1", { action: "start", task: "Fix" }), call("c2", { action: "list" })], live: undefined, tools: new Map() };
		const kinds = transcript(state as never).map((item: { kind: string }) => item.kind);
		expect(kinds).toContain("session");
		expect(kinds).toContain("tool");
	});
});

describe("a coding session's link", () => {
	it("is #s/<id>, which no experimental setting turns into the main chat", async () => {
		// @ts-expect-error plain JS module shared with the browser
		const { focusHash, leavesTemp, openedFallsBack, parseRoute, sessionHash } = await import("../../public/app/state.js");
		expect(sessionHash(12)).toBe("#s/12");
		expect(sessionHash(1)).toBe("");
		const route = parseRoute("#s/12");
		expect(route).toEqual({ kind: "session", id: 12 });
		// The thread UI off: a thread falls back to the main chat, a session doesn't.
		expect(openedFallsBack({ kind: "session" }, false)).toBe(false);
		expect(openedFallsBack({ kind: "thread" }, false)).toBe(true);
		expect(focusHash({ focusId: 12, focus: { kind: "session" } })).toBe("#s/12");
		expect(leavesTemp(route)).toBe(true);
	});

	it("is put back when the URL names the session as a thread (opened from a project's page or Files)", async () => {
		// @ts-expect-error plain JS module shared with the browser
		const { parseRoute, urlFollowsOpened } = await import("../../public/app/state.js");
		expect(urlFollowsOpened(parseRoute("#c/12"), { kind: "session", conversationId: 12 })).toBe(true);
		expect(urlFollowsOpened(parseRoute("#s/12"), { kind: "session", conversationId: 12 })).toBe(false);
		expect(urlFollowsOpened(parseRoute("#c/12"), { kind: "thread", conversationId: 12 })).toBe(false);
		expect(urlFollowsOpened(parseRoute("#c/12"), { kind: "agent", conversationId: 12 })).toBe(false);
		expect(urlFollowsOpened(parseRoute(""), { kind: "main", conversationId: 1 })).toBe(false);
		// Another chat than the URL's (it was deleted): the URL follows, as before.
		expect(urlFollowsOpened(parseRoute("#c/12"), { kind: "main", conversationId: 1 })).toBe(true);
	});
});

describe("a new coding session's model (the project page's Coding sessions card)", () => {
	const choices = [
		{ value: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol", viaMac: true, fallbacks: ["Claude Sonnet 5.5"] },
		{ value: "openai/gpt-6-luna", label: "GPT-6 Luna", viaMac: true, fallbacks: ["Claude Sonnet 5.5"], signIn: { state: "signed-out" } },
		{ value: "anthropic/claude-sonnet-5-5", label: "Claude Sonnet 5.5", viaMac: false },
		{ value: "anthropic/claude-opus-5-5", label: "Claude Opus 5.5", viaMac: false },
	];
	const main = "anthropic/claude-sonnet-5-5";

	it("reads Main's model from Main's row, not the chat shown", () => {
		const summaries = [
			{ id: 7, kind: "thread", model: { provider: "openai", modelId: "gpt-6.1-sol" } },
			{ id: 1, kind: "main", model: { provider: "anthropic", modelId: "claude-sonnet-5-5" } },
		];
		expect(mainModel(summaries)).toBe(main);
		expect(mainModel([])).toBe("");
		expect(mainModel([{ id: 1, kind: "main" }])).toBe("");
	});

	it("offers Main's model first, as the default, then the others without it", () => {
		const options = sessionModelOptions(choices, main, "Sol");
		expect(options.map((option: { value: string }) => option.value)).toEqual(["", "openai/gpt-6.1-sol", "anthropic/claude-opus-5-5"]);
		expect(options[0]).toEqual({ value: "", label: "Claude Sonnet 5.5", title: "Sol's model (anthropic/claude-sonnet-5-5), at Sol's thinking level" });
		expect(options[1].label).toBe("GPT-6.1 Sol · via Mac");
		// Main's row not come yet: the default is named as Main's, and every model is offered.
		const unknown = sessionModelOptions(choices, "", "Main");
		expect(unknown[0]).toMatchObject({ value: "", label: "Main's model" });
		expect(unknown).toHaveLength(4);
		// Main on a model off the list (pt's /model takes any): still named.
		expect(sessionModelOptions(choices, "deepseek/flash", "Main")[0].label).toBe("flash");
	});

	it("sends a pick only while it is offered and isn't Main's model", () => {
		expect(sessionModel(undefined, choices, main)).toBe("");
		expect(sessionModel("anthropic/claude-opus-5-5", choices, main)).toBe("anthropic/claude-opus-5-5");
		// Main's own, by name, would only lose Main's thinking level.
		expect(sessionModel(main, choices, main)).toBe("");
		// Gone from the list, its sign-in on the Mac broken, or the list not come yet.
		expect(sessionModel("openai/gpt-5", choices, main)).toBe("");
		expect(sessionModel("openai/gpt-6-luna", choices, main)).toBe("");
		expect(sessionModel("anthropic/claude-opus-5-5", [], main)).toBe("");
	});

	it("leaves the model out of the request unless one was picked, so the server's default keeps Main's thinking level", () => {
		expect(sessionStartBody("Fix it", "r1", "")).toEqual({ task: "Fix it", requestId: "r1" });
		expect(sessionStartBody("Fix it", "r1", "a/b", [], "sandbox")).toEqual({ task: "Fix it", requestId: "r1", model: { provider: "a", modelId: "b" }, where: "sandbox" });
		expect(sessionStartBody("", "r1", "openrouter/meta/llama-5")).toEqual({ task: "", requestId: "r1", model: { provider: "openrouter", modelId: "meta/llama-5" } });
	});

	it("sends the task's photos as the server takes them, and keys a retry on them too", () => {
		const photo = { url: "data:image/jpeg;base64,QUJD", mimeType: "image/jpeg", data: "QUJD" };
		expect(sessionStartBody("Fix it", "r1", "", [photo])).toEqual({ task: "Fix it", requestId: "r1", images: [{ data: "QUJD", mimeType: "image/jpeg" }] });
		expect(sessionStartBody("Fix it", "r1", "a/b", [photo])).toEqual({ task: "Fix it", requestId: "r1", model: { provider: "a", modelId: "b" }, images: [{ data: "QUJD", mimeType: "image/jpeg" }] });
		expect(sessionTaskKey("Fix it")).toBe("Fix it");
		expect(sessionTaskKey("Fix it", [photo])).toBe(sessionTaskKey("Fix it", [{ ...photo }]));
		expect(sessionTaskKey("Fix it", [photo])).not.toBe("Fix it");
		expect(sessionTaskKey("Fix it", [photo])).not.toBe(sessionTaskKey("Fix it", [{ ...photo, data: "QUJE" }]));
		expect(sessionTaskKey("Fix it", [photo])).not.toBe(sessionTaskKey("Fix it", [photo, photo]));
		// Two photos as long as each other that end alike are still two: the whole of each counts.
		const tail = "A".repeat(64);
		expect(sessionTaskKey("Fix it", [{ data: `QUJD${tail}` }])).not.toBe(sessionTaskKey("Fix it", [{ data: `QUJE${tail}` }]));
	});

	it("says a task is too long before it is sent, counting the lines that name its files", () => {
		expect(sessionTaskTooLong("a".repeat(60_000), 0)).toBeUndefined();
		expect(sessionTaskTooLong("a".repeat(60_001), 0)).toBe("the task is 1 characters over the 60,000 it may have.");
		expect(sessionTaskTooLong("a".repeat(60_121), 1)).toBe("the task is 121 characters over the 60,000 it may have with its file named: shorten it, or attach fewer.");
	});

	it("retries with the same requestId only for the same task on the same model", () => {
		let n = 0;
		const newId = () => `r${++n}`;
		const first = sessionRequest(undefined, "Fix it", "", newId);
		expect(first).toEqual({ task: "Fix it", model: "", requestId: "r1" });
		expect(sessionRequest(first, "Fix it", "", newId)).toBe(first);
		// The server would give back the session made on the first model for a repeated requestId.
		expect(sessionRequest(first, "Fix it", "anthropic/claude-opus-5-5", newId).requestId).toBe("r2");
		expect(sessionRequest(first, "Fix that", "", newId).requestId).toBe("r3");
	});
});

describe("a coding session card's pull request", () => {
	it("is none until the session opens one", () => {
		expect(sessionCardPr(undefined)).toBeUndefined();
		expect(sessionCardPr({})).toBeUndefined();
	});
	it("settles the card once merged or closed", () => {
		expect(sessionCardPr({ pr: 5, prState: "open" })).toEqual({ number: 5, label: "PR #5", tone: "open", settled: undefined });
		expect(sessionCardPr({ pr: 5 })?.settled).toBeUndefined();
		expect(sessionCardPr({ pr: 5, prState: "merged" })).toEqual({ number: 5, label: "PR #5 merged", tone: "merged", settled: "merged" });
		expect(sessionCardPr({ pr: 5, prState: "closed" })).toEqual({ number: 5, label: "PR #5 closed", tone: "done", settled: "closed" });
	});
});

describe("a coding session card's words", () => {
	it("drops the PR the result named, which the pill says as it is now", () => {
		expect(withoutPr("me/app · pi/x, PR #7 open")).toBe("me/app · pi/x");
		expect(withoutPr("me/app · pi/x, PR #7")).toBe("me/app · pi/x");
		expect(withoutPr("me/app · pi/x")).toBe("me/app · pi/x");
	});
	it("is failed when nothing started, with or without an error", () => {
		const asked = "me/x isn't one of the user's projects. Ask the user in one line whether to add it.";
		expect(sessionCard({ args: { action: "start", task: "Fix it" }, status: "done", result: asked })).toEqual({ title: "Fix it", state: "not started", detail: asked, failed: true });
	});
});
