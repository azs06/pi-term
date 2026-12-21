import { describe, expect, it } from "vitest";
import { stylesheet } from "../../scripts/css-guard.ts";
import {
	agentMessageFor,
	emptyState,
	handoffState,
	lastMessage,
	previewText,
	reduce,
	toolSummary,
	transcript,
	// @ts-expect-error plain JS module shared with the browser
} from "../../public/app/state.js";

const header = (name: string, id: string) => `[Message from agent ${name} (${id}), not from the user · ref 12:toolu_1]`;
const user = (id: number, text: string) => ({ id, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text }], timestamp: 1_000 + id }] });

describe("a message from another agent", () => {
	it("is read back from its header, and nothing else is", () => {
		expect(agentMessageFor(`${header("Inbox manager", "a7k2q")}\n\nTwo founders emailed.`)).toEqual({ name: "Inbox manager", id: "a7k2q", ref: "12:toolu_1", text: "Two founders emailed." });
		expect(agentMessageFor(`${header("Main", "main")}\n\nLook at r/startups.`)).toEqual({ name: "Main", id: "main", ref: "12:toolu_1", text: "Look at r/startups." });
		expect(agentMessageFor("[Message from agent Inbox manager (a7k2q), not from the us")).toBeUndefined();
		expect(agentMessageFor("hello [Message from agent X (a1), not from the user · ref 1]")).toBeUndefined();
		expect(agentMessageFor(undefined)).toBeUndefined();
	});

	it("shows as a card in an agent's chat, carrying timestamp and sender metadata, and an agent's in Main's as its card, with no reactions; the user's words stay theirs", () => {
		const entries = [user(1, "check the inbox"), user(2, `${header("Inbox manager", "a7k2q")}\n\nTwo founders emailed about revenue digests.`), user(3, `${header("Main", "main")}\n\nAnything new?`)];
		const items = transcript({ ...emptyState(), focusId: 9, focus: { kind: "agent", title: "Writer" }, entries });
		expect(items.map((item: any) => item.kind)).toEqual(["user", "agent-message", "agent-message"]);
		expect(items[1]).toEqual({ kind: "agent-message", id: 2, name: "Inbox manager", agentId: "a7k2q", text: "Two founders emailed about revenue digests.", ref: "12:toolu_1", at: 1_002 });
		expect(items[2]).toEqual({ kind: "agent-message", id: 3, name: "Main", agentId: "main", text: "Anything new?", ref: "12:toolu_1", at: 1_003 });
		expect(items[1].reactions).toBeUndefined();
		// With summaries, messages from Main and other agents follow their live name, tile and chat.
		const withSummaries = transcript({
			...emptyState(),
			focusId: 9,
			focus: { kind: "agent", title: "Writer" },
			entries,
			summaries: [
				{ id: 1, kind: "main", title: "", name: "Chief", face: "pip", updatedAt: 1, pinned: false, busy: false },
				{ id: 7, kind: "agent", title: "Inbox", updatedAt: 1, pinned: false, busy: false, agent: { id: "a7k2q", name: "Inbox", avatar: "📬", color: "blue", paused: false } },
			],
		});
		expect(withSummaries[1]).toMatchObject({ name: "Inbox", chat: 7, tile: { name: "Inbox", avatar: "📬", color: "blue" } });
		expect(withSummaries[2]).toMatchObject({ name: "Chief", chat: 1, tile: { name: "Chief", face: "pip" } });
		// In Main's chat an agent's message is a card (test/node/report-card.test.ts); Main's own never comes in there.
		const main = transcript({ ...emptyState(), entries });
		expect(main.map((item: any) => item.kind)).toEqual(["user", "report", "agent-message"]);
		expect(main[1]).toMatchObject({ name: "Inbox manager", agentId: "a7k2q", text: "Two founders emailed about revenue digests.", answers: false, sources: [] });
		expect(main[1].reactions).toBeUndefined();
	});

	it("carries what became of it (the handoffs frame) by its ref, and says each state in the card's words", () => {
		const entries = [user(2, `${header("Main", "main")}\n\nDraft the launch post.`)];
		const handoff = { id: "12:toolu_1", from: { id: "main", name: "Main" }, to: { id: "a1", name: "Growth" }, status: "working", reached: true, createdAt: 1, updatedAt: 2, deadline: 3 };
		let state = reduce({ ...emptyState(), focusId: 9, focus: { kind: "agent", title: "Growth" }, entries }, { type: "handoffs", list: [handoff] });
		expect(transcript(state)[0].handoff).toEqual(handoff);
		state = reduce(state, { type: "handoffs", list: [] });
		expect(transcript(state)[0].handoff).toBeUndefined();
		expect(reduce(state, { type: "handoffs" }).handoffs).toEqual([]);

		const now = new Date(2026, 11, 22, 9, 0).getTime();
		const deadline = new Date(2026, 11, 23, 9, 0).getTime();
		expect(handoffState(undefined)).toBeUndefined();
		expect(handoffState({ status: "pending", wait: "limit", reached: false, deadline }, now)).toEqual({ label: "waiting for its limit to reset", tone: "waiting", detail: "Not delivered yet: nothing is in its chat. Kept until tomorrow 9:00, then it expires.", canCancel: true, canRetry: false });
		expect(handoffState({ status: "pending", wait: "paused", reached: false, deadline }, now)).toMatchObject({ label: "waiting for it to be resumed", canCancel: true });
		expect(handoffState({ status: "pending", wait: "mac", reached: false, deadline }, now)).toMatchObject({ label: "waiting for the Mac", detail: "Not delivered yet: nothing is in its chat.", canCancel: true });
		expect(handoffState({ status: "pending", reached: false }, now)).toMatchObject({ label: "sending…", canCancel: false });
		// Delivered is not completed.
		expect(handoffState({ status: "accepted", reached: true })).toMatchObject({ label: "delivered", canCancel: false, canRetry: false });
		expect(handoffState({ status: "working", reached: true })).toMatchObject({ label: "working…" });
		expect(handoffState({ status: "completed", reached: true })).toMatchObject({ label: "completed", tone: "done" });
		expect(handoffState({ status: "failed", reached: true, reason: "Its run was stopped before it answered." })).toMatchObject({ label: "failed", tone: "danger", detail: "Its run was stopped before it answered." });
		// Declined: whether it reached the recipient, and only one that didn't can be tried again.
		expect(handoffState({ status: "declined", reached: false, reason: "Growth is paused." })).toEqual({ label: "not delivered", tone: "danger", detail: "Growth is paused.", canCancel: false, canRetry: true });
		expect(handoffState({ status: "declined", reached: true, reason: "Near its limit." })).toMatchObject({ label: "declined · left in its chat", canRetry: false });
		expect(handoffState({ status: "cancelled", reached: false })).toMatchObject({ label: "cancelled", detail: "It was never delivered.", canRetry: false, canCancel: false });
		expect(handoffState({ status: "expired", reached: false })).toMatchObject({ label: "expired", canRetry: false, canCancel: false });
	});

	it("previews as '<name>: …' on the row, from the server's summary, one from before it parsed the header, or the transcript on screen", () => {
		expect(previewText({ text: "Two founders emailed.", from: "user", agent: { id: "a7k2q", name: "Inbox manager" } })).toBe("Inbox manager: Two founders emailed.");
		expect(previewText({ text: `${header("Inbox manager", "a7k2q")} Two founders emailed.`, from: "user" })).toBe("Inbox manager: Two founders emailed.");
		expect(previewText({ text: "hi", from: "user" })).toBe("You: hi");
		const last = lastMessage([user(1, "hi"), user(2, `${header("Alpha", "a1b2c")}\n\nping`)], undefined);
		expect(last).toEqual({ text: "ping", at: 1_002, from: "user", agent: { id: "a1b2c", name: "Alpha" } });
		expect(previewText(last)).toBe("Alpha: ping");
	});
});

describe("review fixes", () => {
	it("names the receiver on message_agent's tool line, not its id", () => {
		const names = new Map([["a5pvj", "Writer"]]);
		expect(toolSummary("message_agent", { to: "a5pvj", text: "second test finished" }, names)).toBe("to Writer: second test finished");
		expect(toolSummary("message_agent", { to: "main", text: "hi" }, names)).toBe("to Main: hi");
		// One deleted since (or not in the sidebar yet) keeps the id it was sent to.
		expect(toolSummary("message_agent", { to: "a9zzz", text: "hi" }, names)).toBe("to a9zzz: hi");
		expect(toolSummary("message_agent", { to: "a5pvj", text: "hi" })).toBe("to a5pvj: hi");
	});

	const css = stylesheet().text;
	const rule = (selector: string, from = 0) => {
		const at = css.indexOf(`${selector} {`, from);
		expect(at).toBeGreaterThanOrEqual(0);
		return css.slice(at, css.indexOf("}", at));
	};

	it("spaces agent-message and report cards from the reply above and spans the full chat column", () => {
		expect(rule(".item:is(.agent-message, .report)")).toContain("padding-top: var(--space-4)");
		expect(rule(".report-card")).toContain("max-width: 100%");
		expect(css).not.toContain(".item.agent-message .body");
		expect(css).not.toContain(".item.agent-message .from-label");
	});
});
