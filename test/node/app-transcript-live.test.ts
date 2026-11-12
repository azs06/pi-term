import { expect, it } from "vitest";
import { waitingOnYou, workingLabel } from "../../public/app/ui/transcript/live.ts";

const card = (fields: Record<string, unknown>) => ({ id: "a1", what: "Send an email", at: 1, ...fields });

it("says the chat is working while nothing waits on the user", () => {
	expect(workingLabel([], 1)).toBe("Working");
	expect(waitingOnYou([], 1)).toBe(false);
});

it("says it waits for an approval this chat asked for", () => {
	expect(workingLabel([card({ conversationId: "1" })], 1)).toBe("Waiting for your approval");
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
	expect(workingLabel([card({ conversationId: "7" }), card({ id: "a2", conversationId: "1", parkedAt: 5 })], 1)).toBe("Working");
});
