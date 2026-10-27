import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { sessionCard, transcript } from "../../public/app/state.js";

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
		expect(failed).toEqual({ title: "Fix it", state: "not started", detail: 'No GitHub project "x".' });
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
		// Already right: left as it is.
		expect(urlFollowsOpened(parseRoute("#s/12"), { kind: "session", conversationId: 12 })).toBe(false);
		expect(urlFollowsOpened(parseRoute("#c/12"), { kind: "thread", conversationId: 12 })).toBe(false);
		expect(urlFollowsOpened(parseRoute("#c/12"), { kind: "agent", conversationId: 12 })).toBe(false);
		expect(urlFollowsOpened(parseRoute(""), { kind: "main", conversationId: 1 })).toBe(false);
		// Another chat than the URL's (it was deleted): the URL follows, as before.
		expect(urlFollowsOpened(parseRoute("#c/12"), { kind: "main", conversationId: 1 })).toBe(true);
	});
});
