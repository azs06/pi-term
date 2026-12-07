import { describe, expect, it } from "vitest";
import { stylesheet } from "../../scripts/css-guard.ts";
import {
	agentMessageFor,
	emptyState,
	lastMessage,
	previewText,
	toolSummary,
	transcript,
	// @ts-expect-error plain JS module shared with the browser
} from "../../public/app/state.js";

// Messages between agents in the web app (docs/threads.md §18.5, PR 11): a "from <name>" bubble in Main's chat and an
// agent's, never the user's bubble with a raw header, and "<name>: …" on the sidebar row.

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

	it("shows as a 'from <name>' item in an agent's chat, and an agent's in Main's as its card, with no reactions; the user's words stay theirs", () => {
		const entries = [user(1, "check the inbox"), user(2, `${header("Inbox manager", "a7k2q")}\n\nTwo founders emailed about revenue digests.`), user(3, `${header("Main", "main")}\n\nAnything new?`)];
		const items = transcript({ ...emptyState(), focusId: 9, focus: { kind: "agent", title: "Writer" }, entries });
		expect(items.map((item: any) => item.kind)).toEqual(["user", "agent-message", "agent-message"]);
		expect(items[1]).toEqual({ kind: "agent-message", id: 2, name: "Inbox manager", agentId: "a7k2q", text: "Two founders emailed about revenue digests." });
		expect(items[2].name).toBe("Main");
		expect(items[1].reactions).toBeUndefined();
		// In Main's chat an agent's message is a card (test/node/report-card.test.ts); Main's own never comes in there.
		const main = transcript({ ...emptyState(), entries });
		expect(main.map((item: any) => item.kind)).toEqual(["user", "report", "agent-message"]);
		expect(main[1]).toMatchObject({ name: "Inbox manager", agentId: "a7k2q", text: "Two founders emailed about revenue digests.", answers: false, sources: [] });
		expect(main[1].reactions).toBeUndefined();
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

	// The CSS as Main.dc.html and Phone.dc.html have it (the token colours are the app's: --surface and --rule, as the
	// approval card's, so the bubble follows the dark theme).
	const css = stylesheet().text;
	const rule = (selector: string, from = 0) => {
		const at = css.indexOf(`${selector} {`, from);
		expect(at).toBeGreaterThanOrEqual(0);
		return css.slice(at, css.indexOf("}", at));
	};

	it("spaces the bubble from the reply above as the user's is, and caps it at 520px", () => {
		expect(rule(".item.agent-message")).toContain("padding-top: var(--space-4)");
		expect(rule(".item.agent-message .body")).toContain("max-width: min(100%, var(--size-520))");
	});

	it("fills the column on a phone, as Phone.dc.html has it", () => {
		const phone = css.indexOf("@media (max-width: 640px) {\n\t.item.agent-message {");
		expect(phone).toBeGreaterThanOrEqual(0);
		expect(rule(".item.agent-message", phone)).toContain("align-items: stretch");
		expect(rule(".item.agent-message .body", phone)).toContain("max-width: none");
		// And it wins: no rule of the same weight after it sets the bubble's width again.
		const after = css.slice(phone);
		const later = [...after.matchAll(/(?:^|\n)\.item\.agent-message \.body \{([^}]*)\}/g)].filter((m) => /max-width/.test(m[1]!));
		expect(later).toEqual([]);
	});
});
