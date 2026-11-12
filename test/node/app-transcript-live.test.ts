import { expect, it } from "vitest";
import { failureReason, toolState, waitingOnYou, workingLabel } from "../../public/app/ui/transcript/live.ts";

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
	expect(failureReason(harness)).toBe("No machine is available: the cloud machine failed to start at 2026-11-12T08:38:59.802Z (the Box binding has no container configured) and the computer is asleep.");
	expect(failureReason("ENOENT: no such file or directory, open 'nope/missing.md'")).toBe("ENOENT: no such file or directory, open 'nope/missing.md'");
	expect(failureReason("\n\n  Command exited with code 2\nmore")).toBe("Command exited with code 2");
	expect(failureReason("")).toBe("");
	expect(failureReason("<harness></harness>")).toBe("");
});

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
