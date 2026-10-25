import { describe, expect, it } from "vitest";
import {
	agentChanges,
	agentErrorField,
	agentFormFields,
	agentGrantRows,
	agentGrantsNote,
	agentGrantsPath,
	agentShellNote,
	agentToolToggle,
	agentPayload,
	agentRows,
	agentState,
	approvalLead,
	approvalView,
	// @ts-expect-error plain JS module shared with the browser
} from "../../public/app/state.js";

// An agent's approvals in the web app (docs/threads.md §18.7, PR 10; Main.dc.html, Phone.dc.html, Settings.dc.html):
// the card that names the agent with Allow once / Always allow for it / Deny, settings' "Always allowed for this
// agent", the row's glyph, and the connectors it may use.

const scoutRow = { id: 7, kind: "agent", title: "Reddit scout", agent: { id: "a1", name: "Reddit scout", avatar: "R", color: "orange" } };
const card = (more: Record<string, unknown> = {}) => ({ id: "t1", what: "Use slack: post_message", detail: '{"channel":"#ideas"}', conversationId: "7", at: 1, agent: { id: "a1", name: "Reddit scout", conversationId: 7 }, ...more });

describe("an agent's approval card", () => {
	it("names the agent and offers Allow once, Always allow for it, and Deny, in the mockups' order", () => {
		const view = approvalView(card({ grant: { key: "mcp:slack:post_message", label: "Use slack: post_message" } }), [scoutRow]);
		expect(view.agent).toMatchObject({ id: "a1", name: "Reddit scout", color: "orange" });
		expect(view.wants).toBe("use slack: post_message");
		expect(view.buttons.map((b: { label: string }) => b.label)).toEqual(["Allow once", "Always allow for Reddit scout", "Deny"]);
		expect(view.buttons[1]).toMatchObject({ action: "always", title: expect.stringContaining("for Reddit scout only") });
	});

	it("offers no Always when the server offers no grant for the call", () => {
		const view = approvalView(card({ what: "Click on a web page" }), [scoutRow]);
		expect(view.buttons.map((b: { action: string }) => b.action)).toEqual(["once", "deny"]);
		expect(view.wants).toBe("click on a web page");
	});

	it("reads the agent's name as it is now, and keeps a word in capitals", () => {
		const renamed = { ...scoutRow, agent: { ...scoutRow.agent, name: "Idea scout" } };
		const view = approvalView(card({ what: "HTML upload", grant: { key: "k", label: "l" } }), [renamed]);
		expect(view.agent.name).toBe("Idea scout");
		expect(view.wants).toBe("HTML upload");
		expect(view.buttons[1].label).toBe("Always allow for Idea scout");
	});

	it("asks a repository review in its own words, with no Always (it already lasts)", () => {
		const view = approvalView(card({ what: "Allow agent pushes to me/repo", ci: { repo: "me/repo" }, grant: { key: "push", label: "Plain pushes" } }), [scoutRow]);
		expect(view.wants).toBe("push to me/repo");
		expect(view.buttons.map((b: { label: string }) => b.label)).toEqual(["Allow pushes", "Deny"]);
	});

	it("leaves Main's cards and schedule proposals as they were", () => {
		expect(approvalView({ id: "m", what: "Push code", kind: "push", conversationId: "1" }, [scoutRow])).toBeUndefined();
		expect(approvalView({ id: "schedule:x", kind: "schedule", what: "Schedule", agent: { id: "a1", name: "x" } }, [])).toBeUndefined();
	});
});

describe("an integration's post card", () => {
	const lead = {
		text: "Thanks! The DO storage API landed in\nthe last release.",
		short: "reply to @alice",
		quote: { author: "@alice", text: "does pi-term support DOs?", url: "https://x.com/alice/status/11" },
		cost: "Costs $0.010",
		notes: ["Checking the post you reply to cost $0.005, also if you deny"],
		change: "Change the reply to @alice: ",
	};
	const post = (more: Record<string, unknown> = {}) => card({ what: "Reply on X as @soikat", detail: "text: Thanks!\nreply_to: 11", plugin: "x", lead, ...more });

	it("says what the agent wants as the post, and offers Allow once, Change it and Deny, never Always", () => {
		const view = approvalView(post(), [scoutRow]);
		expect(view.wants).toBe("reply on X as @soikat");
		expect(view.buttons.map((b: { label: string }) => b.label)).toEqual(["Allow once", "Change it", "Deny"]);
		expect(view.buttons[1]).toMatchObject({ action: "change", title: "Deny this, and say what to change in Reddit scout's chat" });
	});

	it("leads with the post (its first line after the question), then what it answers, its cost and notes; Change it goes to the agent's chat", () => {
		expect(approvalLead(post())).toEqual({
			text: lead.text,
			peek: "“Thanks! The DO storage API landed in”",
			quote: { label: "Replying to @alice:", text: "does pi-term support DOs?", url: "https://x.com/alice/status/11" },
			cost: { text: "Costs $0.010", warn: false },
			notes: ["Checking the post you reply to cost $0.005, also if you deny"],
			change: { text: "Change the reply to @alice: ", conversationId: 7 },
		});
		// A post with a link warns; a link that isn't HTTPS is not one to show.
		const linked = approvalLead(post({ lead: { ...lead, cost: "Has a link: this post costs $0.20", warn: true, quote: { ...lead.quote, url: "javascript:alert(1)" } } }));
		expect(linked.cost).toEqual({ text: "Has a link: this post costs $0.20", warn: true });
		expect(linked.quote).toEqual({ label: "Replying to @alice:", text: "does pi-term support DOs?" });
	});

	it("is a card like any other without a lead", () => {
		expect(approvalLead(card())).toBeUndefined();
		expect(approvalLead(post({ lead: { ...lead, text: " " } }))).toBeUndefined();
		const plain = approvalView(post({ lead: { ...lead, change: undefined } }), [scoutRow]);
		expect(plain.buttons.map((b: { action: string }) => b.action)).toEqual(["once", "deny"]);
	});
});

describe("the agent's row", () => {
	it("shows the approval glyph for a card from its chat or from a helper working for it, not another agent's", () => {
		expect(agentState(scoutRow, [card()])).toBe("approval");
		expect(agentState(scoutRow, [card({ conversationId: "99" })])).toBe("approval");
		expect(agentState(scoutRow, [card({ conversationId: "99", agent: { id: "a2", name: "Other" } })])).toBeUndefined();
		expect(agentRows([scoutRow], [card({ conversationId: "99" })])[0].state).toBe("approval");
	});
});

describe("settings' Always allowed for this agent", () => {
	it("lists each grant by its name, newest first, a plain push named even without a label", () => {
		expect(agentGrantRows([{ kind: "push", at: 1 }, { kind: "mcp:slack:post_message", label: "Use slack: post_message", at: 2 }])).toEqual([
			{ kind: "mcp:slack:post_message", label: "Use slack: post_message" },
			{ kind: "push", label: "Plain pushes" },
		]);
		expect(agentGrantRows(undefined)).toEqual([]);
	});
});

describe("where settings reads and revokes an agent's grants", () => {
	it("asks under the agent's own path, never with ?agent= (the Worker's choice of Durable Object)", () => {
		expect(agentGrantsPath("a 1")).toBe("/agents/a%201/grants");
		expect(agentGrantsPath("a1", "mcp:slack:post_message")).toBe("/agents/a1/grants?kind=mcp%3Aslack%3Apost_message");
		expect(new URL(agentGrantsPath("a1", "push"), "https://x").searchParams.has("agent")).toBe(false);
	});

	it("says when they couldn't be read, rather than Nothing yet", () => {
		expect(agentGrantsNote(undefined, true)).toContain("Couldn't load them");
		expect(agentGrantsNote(undefined)).toBe("Loading…");
		expect(agentGrantsNote([])).toBe("Nothing yet.");
		expect(agentGrantsNote([{ kind: "push" }])).toBeUndefined();
	});
});

describe("an agent given the shell", () => {
	it("warns that it runs commands as the user, beside Main, and draws the form again when the chip turns it on or off", () => {
		expect(agentShellNote(["web", "connectors"])).toBeUndefined();
		expect(agentShellNote(["coding-tools"])).toMatch(/as you on your machine.*trust as you trust Main/);
		expect(agentShellNote(["claude-code"])).toMatch(/as you on your machine/);
		expect(agentToolToggle(["web"], "coding-tools")).toEqual({ extensions: ["web", "coding-tools"], redraw: true });
		expect(agentToolToggle(["claude-code"], "claude-code")).toEqual({ extensions: [], redraw: true });
	});
});

describe("the connectors an agent may use", () => {
	it("draws the form again when Connectors is pressed, so its connectors to tick show at once", () => {
		expect(agentToolToggle(["web"], "connectors")).toEqual({ extensions: ["web", "connectors"], redraw: true });
		expect(agentToolToggle(["web", "connectors"], "connectors")).toEqual({ extensions: ["web"], redraw: true });
		expect(agentToolToggle(["connectors"], "web")).toEqual({ extensions: ["connectors", "web"], redraw: false });
	});

	const filled = (extra: Record<string, unknown> = {}) => ({ ...agentFormFields(undefined), name: "Inbox", purpose: "Mail", model: "faux/chat", ...extra });

	it("starts with none, and sends the ones ticked only with Connectors chosen", () => {
		expect(agentFormFields(undefined).connectors).toEqual([]);
		expect(agentFormFields({ connectors: ["gmail"], extensions: ["connectors"] }).connectors).toEqual(["gmail"]);
		expect(agentPayload(filled({ extensions: ["connectors"], connectors: ["gmail", "gmail"] })).body.connectors).toEqual(["gmail"]);
		expect(agentPayload(filled({ extensions: ["web"], connectors: ["gmail"] })).body).not.toHaveProperty("connectors");
	});

	it("saves a change of connectors, and nothing when they are the same in any order or none either way", () => {
		const record = { name: "Inbox", extensions: ["connectors"], connectors: ["gmail", "slack"] };
		expect(agentChanges(record, { connectors: ["slack", "gmail"] })).toEqual({});
		expect(agentChanges(record, { connectors: ["gmail"] })).toEqual({ connectors: ["gmail"] });
		expect(agentChanges({ ...record, connectors: undefined }, { connectors: [] })).toEqual({});
	});

	it("shows a refused connector by the tools", () => {
		expect(agentErrorField("unknown connector gmail")).toBe("extensions");
	});
});
