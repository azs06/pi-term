import { describe, expect, it } from "vitest";
import type { Approval, Summary } from "../../public/app/store/types.ts";
import { approvalActions, askerName, type CardAction, cardActions, cardChat, cloudWakeActions, docksCards, parseCommandDetail, proposalActions, shownCards, waitLine } from "../../public/app/ui/transcript/approvalActions.ts";

// Every approval card draws its buttons from these lists and acts on each by its `action` (ApprovalCards.tsx). The one
// look unified the cards' header and layout; these pin that each kept its own choices, words and meanings.

const scout: Summary = { id: 9, kind: "agent", title: "Scout", updatedAt: 1, pinned: false, busy: false, agent: { id: "a1", name: "Scout", avatar: "", paused: false, dailyUsd: null, runsPerDay: null } };
const card = (fields: Record<string, unknown>) => ({ id: "c1", what: "Run a shell command on the cloud machine", detail: "date", conversationId: "1", at: 1, ...fields }) as Approval;
/** A card's choices as [action, label, primary]. */
const shape = (actions: CardAction[]) => actions.map((each) => [each.action, each.label, each.primary]);

describe("each card keeps its own choices", () => {
	it("Main's plain request: Deny, then Approve", () => {
		expect(shape(approvalActions(card({}), []))).toEqual([
			["deny", "Deny", false],
			["once", "Approve", true],
		]);
	});

	it("a plain push: Deny, Always (every plain push from now on), then Approve (this once)", () => {
		const actions = approvalActions(card({ kind: "push", what: "Push code", detail: "git push" }), []);
		expect(shape(actions)).toEqual([
			["deny", "Deny", false],
			["always", "Always", false],
			["once", "Approve", true],
		]);
		expect(actions.find((each) => each.action === "always")?.title).toBe("Allow plain pushes from now on, without asking (revoke in Settings)");
	});

	it("an agent's request with a grant: Deny, Always allow for it, then Approve, two choices never merged", () => {
		const actions = approvalActions(card({ conversationId: "9", what: "Comment on GitHub", agent: { id: "a1", name: "Scout", conversationId: 9 }, grant: { label: "Comments on GitHub" } }), [scout]);
		expect(shape(actions)).toEqual([
			["deny", "Deny", false],
			["always", "Always allow for Scout", false],
			["once", "Approve", true],
		]);
		expect(actions.find((each) => each.action === "always")?.title).toBe("Comments on GitHub: from now on without asking, for Scout only (revoke in its settings)");
	});

	it("an agent's request with no grant offered: Deny, then Approve", () => {
		expect(shape(approvalActions(card({ conversationId: "9", agent: { id: "a1", name: "Scout", conversationId: 9 } }), [scout]))).toEqual([
			["deny", "Deny", false],
			["once", "Approve", true],
		]);
	});

	it("an integration's post: Deny, Change it (deny, and say what to change), then Approve", () => {
		const lead = { text: "Agreed", change: "Change the reply to @alice: " };
		const actions = approvalActions(card({ what: "Reply on X", detail: "POST /2/tweets", lead }), []);
		expect(shape(actions)).toEqual([
			["deny", "Deny", false],
			["change", "Change it", false],
			["once", "Approve", true],
		]);
		expect(actions.find((each) => each.action === "change")?.title).toBe("Deny this, and say what to change");
	});

	it("an agent's post: its Change it names the agent's chat", () => {
		const lead = { text: "Agreed", change: "Change the reply: " };
		const actions = approvalActions(card({ conversationId: "9", what: "Reply on X", lead, agent: { id: "a1", name: "Scout", conversationId: 9 } }), [scout]);
		expect(shape(actions)).toEqual([
			["deny", "Deny", false],
			["change", "Change it", false],
			["once", "Approve", true],
		]);
		expect(actions.find((each) => each.action === "change")?.title).toBe("Deny this, and say what to change in Scout's chat");
	});

	it("a repository's CI review: Deny, then Allow pushes", () => {
		expect(shape(approvalActions(card({ id: "ci-repo:1", ci: { repo: "o/r" } }), []))).toEqual([
			["deny", "Deny", false],
			["once", "Allow pushes", true],
		]);
	});

	it("a schedule's proposal: Deny (drops it), then Approve", () => {
		expect(shape(approvalActions(card({ kind: "schedule", code: "abc", what: "Schedule a brief?" }), []))).toEqual([
			["deny", "Deny", false],
			["once", "Approve", true],
		]);
	});

	it("waking the cloud machine: Deny (not now), then Approve (wake it)", () => {
		const wake = card({ kind: "cloud-wake", wake: { at: 1, reason: "no container" } });
		expect(shape(cloudWakeActions(wake, false))).toEqual([
			["deny", "Deny", false],
			["once", "Approve", true],
		]);
		expect(shape(cloudWakeActions(wake, true))).toEqual(shape(cloudWakeActions(wake, false)));
	});

	it("Main's proposed agent: Deny, Edit (the form, whose Create approves), then Approve", () => {
		expect(shape(proposalActions(card({ kind: "agent", code: "x", agent: { name: "Scout" } })))).toEqual([
			["reject", "Deny", false],
			["edit", "Edit", false],
			["approve", "Approve", true],
		]);
	});

	it("Main's proposed change to an agent: Deny, then Approve (no form to edit)", () => {
		expect(shape(proposalActions(card({ kind: "agent", code: "y", edit: { agentId: "a1", before: {}, after: {} } })))).toEqual([
			["reject", "Deny", false],
			["approve", "Approve", true],
		]);
	});

	it("a parked card keeps its choices: approving it picks the task up again", () => {
		expect(shape(approvalActions(card({ parkedAt: 5 }), []))).toEqual(shape(approvalActions(card({}), [])));
		expect(shape(approvalActions(card({ kind: "push", what: "Push code", parkedAt: 5 }), []))).toEqual(shape(approvalActions(card({ kind: "push", what: "Push code" }), [])));
	});
});

describe("every card", () => {
	const all: Approval[] = [
		card({}),
		card({ kind: "push", what: "Push code" }),
		card({ conversationId: "9", agent: { id: "a1", name: "Scout", conversationId: 9 }, grant: { label: "Comments" } }),
		card({ what: "Reply on X", lead: { text: "Agreed", change: "Change: " } }),
		card({ ci: { repo: "o/r" } }),
		card({ kind: "schedule", code: "abc" }),
		card({ kind: "cloud-wake", wake: { at: 1 } }),
		card({ kind: "agent", code: "x", agent: { name: "Scout" } }),
		card({ kind: "agent", code: "y", edit: { agentId: "a1", before: {}, after: {} } }),
	];

	it("has exactly one primary (the amber button), last, and it is never Always", () => {
		for (const approval of all) {
			const actions = cardActions(approval, [scout], false);
			expect(actions.filter((each) => each.primary)).toHaveLength(1);
			expect(actions.at(-1)?.primary).toBe(true);
			expect(actions.find((each) => each.primary)?.action).not.toBe("always");
		}
	});

	it("starts with its way out", () => {
		for (const approval of all) expect(["deny", "reject"]).toContain(cardActions(approval, [scout], false)[0]?.action);
	});
});

it("names who asked, for a card's header in another chat, and says Main only for Main's chat", () => {
	const thread: Summary = { id: 5, kind: "thread", title: "Bank follow-up", updatedAt: 1, pinned: false, busy: false };
	expect(askerName(card({ conversationId: "1" }), [])).toBe("Main");
	expect(askerName(card({ conversationId: "9" }), [scout])).toBe("Scout");
	expect(askerName(card({ conversationId: "31", agent: { id: "a1", name: "Scout", conversationId: 9 } }), [])).toBe("Scout");
	expect(askerName(card({ kind: "cloud-wake", conversationId: "5" }), [thread])).toBe("Bank follow-up");
	expect(askerName(card({ conversationId: "77", conversationTitle: "Old chat" }), [])).toBe("Old chat");
	expect(askerName(card({ conversationId: "77" }), [])).toBe("Another chat");
	// A proposed agent is Main's to ask, not the agent's that doesn't exist yet.
	expect(askerName(card({ kind: "agent", conversationId: "1", agent: { name: "Scout" } }), [])).toBe("Main");
	// The server's proposal cards carry no chat id: they are Main's all the same, never "Another chat".
	expect(askerName({ id: "agent:abc", kind: "agent", agent: { name: "Scout" } } as never, [])).toBe("Main");
	expect(askerName({ id: "agent:def", kind: "agent", edit: { agentId: "a1" } } as never, [scout])).toBe("Main");
});

describe("off the chat, a waiting card docks as one bar", () => {
	it("docks on every page that is not a chat, and stays whole in the chat", () => {
		expect(docksCards("agent")).toBe(false);
		for (const tab of ["settings", "agent-page", "today", "usage", "memory", "project", "files", "artifacts"]) expect(docksCards(tab)).toBe(true);
	});

	it("leaves the proposal out on its own New agent form, and nowhere else", () => {
		const cards = [card({ id: "p1", kind: "agent", agent: { name: "Forecast" } }), card({ id: "g1" })];
		const ids = (route: Parameters<typeof shownCards>[1]) => shownCards(cards, route).map((each) => each.id);
		expect(ids({ kind: "agent-page", new: true, from: "p1" })).toEqual(["g1"]);
		// Another card's form, the plain form, an agent's own page, the chat, Settings: every card shows.
		expect(ids({ kind: "agent-page", new: true, from: "zz" })).toEqual(["p1", "g1"]);
		expect(ids({ kind: "agent-page", new: true })).toEqual(["p1", "g1"]);
		expect(ids({ kind: "agent-page", id: "p1", edit: false } as never)).toEqual(["p1", "g1"]);
		expect(ids({ kind: "main" })).toEqual(["p1", "g1"]);
		expect(ids({ kind: "settings" })).toEqual(["p1", "g1"]);
	});

	it("says who waits for what in the card header's words", () => {
		const inbox = card({ id: "g1", what: "Send an email", conversationId: "54", agent: { id: "a2", name: "Inbox", conversationId: 54 } });
		expect(waitLine(inbox, [])).toEqual({ turn: true, words: "Inbox is waiting for your approval to send an email" });
		expect(waitLine(inbox, [], 1).words).toBe("Inbox is waiting for your approval to send an email, and 1 more");
		expect(waitLine(card({ what: "Send an email" }), []).words).toBe("Main is waiting for your approval to send an email");
		// A card that asks a question reads as what it asks (src/agent-do.ts releaseCloud).
		expect(waitLine(card({ what: "Move this chat to your Mac?" }), []).words).toBe("Main is waiting for your approval to move this chat to your Mac");
		expect(waitLine(card({ kind: "agent", agent: { name: "Forecast" } }), []).words).toBe("Main is waiting for your approval to make a new agent, Forecast");
		expect(waitLine(card({ kind: "agent", edit: { agentId: "a1", name: "Scout" } }), [scout]).words).toBe("Main is waiting for your approval to change Scout's settings");
		expect(waitLine(card({ kind: "cloud-wake" }), []).words).toBe("Main is waiting for your approval to wake the cloud machine again");
		expect(waitLine(card({ what: "GitHub push", ci: { repo: "me/app" } }), []).words).toBe("Main is waiting for your approval to push to me/app");
		// A card its agent stopped waiting on holds no turn.
		expect(waitLine({ ...inbox, parkedAt: 5 }, [])).toEqual({ turn: false, words: "Inbox stopped waiting" });
	});

	it("takes Review to the chat that holds the card", () => {
		expect(cardChat(card({ conversationId: "1" }))).toBe(1);
		expect(cardChat(card({ conversationId: "31", agent: { id: "a1", name: "Scout", conversationId: 9 } }))).toBe(9);
		expect(cardChat(card({ conversationId: "12" }))).toBe(12);
		// A proposal names the agent proposed, not who asks: Main's chat. One with no chat id at all: Main's too.
		expect(cardChat({ id: "agent:abc", kind: "agent", agent: { name: "Scout", conversationId: 9 } } as never)).toBe(1);
		expect(cardChat({ id: "w1", kind: "cloud-wake" } as never)).toBe(1);
	});
});

describe("parseCommandDetail", () => {
	it("splits a push command with git diff stats and bulleted file paths", () => {
		const detail = [
			"git push -u origin fix/checkout-tax",
			"",
			"2 files changed, 18 insertions(+), 2 deletions(−)",
			"• src/checkout/tax.ts",
			"• src/checkout/tax.test.ts",
		].join("\n");
		expect(parseCommandDetail(detail, "push", "Push branch fix/checkout-tax to kilnandclay-demo/shop")).toEqual({
			command: "git push -u origin fix/checkout-tax",
			shell: true,
			diff: {
				filesChanged: 2,
				insertions: 18,
				deletions: 2,
				files: ["src/checkout/tax.ts", "src/checkout/tax.test.ts"],
			},
		});
	});

	it("handles singular stats with only insertions or ASCII minus deletions", () => {
		expect(parseCommandDetail("git push\n\n1 file changed, 4 insertions(+)\n- a.ts", "push")).toEqual({
			command: "git push",
			shell: true,
			diff: { filesChanged: 1, insertions: 4, files: ["a.ts"] },
		});
		expect(parseCommandDetail("git push\n\n1 file changed, 3 deletions(-)", "push")).toEqual({
			command: "git push",
			shell: true,
			diff: { filesChanged: 1, deletions: 3, files: [] },
		});
	});

	it("falls back verbatim when trailing lines are not a pure diff summary", () => {
		const detail = "git push -u origin main\n\n2 files changed, 1 insertion(+)\nnot a bullet line";
		expect(parseCommandDetail(detail, "push", "Push code")).toEqual({
			command: detail,
			shell: true,
		});
	});

	it("marks shell commands with shell=true and JSON connector payloads with shell=false", () => {
		expect(parseCommandDetail("wrangler deploy", undefined, "Run a shell command")).toEqual({
			command: "wrangler deploy",
			shell: true,
		});
		expect(parseCommandDetail('{"channel":"#ideas"}', undefined, "Use slack: post_message")).toEqual({
			command: '{"channel":"#ideas"}',
			shell: false,
		});
	});
});
