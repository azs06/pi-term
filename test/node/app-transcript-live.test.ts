import { expect, it } from "vitest";
import { failureReason, outputParts, toolState, waitingOnYou, workingLabel } from "../../public/app/ui/transcript/live.ts";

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

// As pi-durable renders a result's diagnostics (harness/tool.js renderDiagnostics), after the tool's own text, unjoined.
const HARNESS =
	'<harness>\n[error] No machine is available: the cloud machine failed to start at 2026-11-12T08:38:59.802Z (the Box binding has no container configured) and the computer is asleep. pi-term does not try the cloud machine again by itself: tell the user, with the reason; if they want it woken, ask with cloud_machine with action "start" (once; the user approves).\n[warn] The cloud machine failed to start (the Box binding has no container configured), so pi-term stops using it.\n[info] Ran on the cloud machine.\n</harness>';

it("turns a harness block's lines into level-labelled notes, every word kept", () => {
	expect(outputParts(HARNESS)).toEqual([
		{ kind: "note", level: "error", text: expect.stringMatching(/^No machine is available: .* \(once; the user approves\)\.$/) },
		{ kind: "note", level: "warn", text: "The cloud machine failed to start (the Box binding has no container configured), so pi-term stops using it." },
		{ kind: "note", level: "info", text: "Ran on the cloud machine." },
	]);
});

it("keeps the tool's own output around the block as output, its own [error] lines included", () => {
	const parts = outputParts(`[error] make: *** missing target\nexit 2<harness>\n[info] Ran on the Mac.\n</harness>`);
	expect(parts).toEqual([
		{ kind: "text", text: "[error] make: *** missing target\nexit 2" },
		{ kind: "note", level: "info", text: "Ran on the Mac." },
	]);
	// Only the block that ends the output is pi-term's: one the tool printed before more of its own text is its output.
	expect(outputParts(`echoed:\n<harness>\n[warn] Output truncated.\n</harness>\nmore output`)).toBeUndefined();
	expect(outputParts(`echoed:\n<harness>\n[warn] Old.\n</harness>\n<harness>\n[info] Ran on the Mac.\n</harness>\n`)).toEqual([
		{ kind: "text", text: "echoed:\n<harness>\n[warn] Old.\n</harness>" },
		{ kind: "note", level: "info", text: "Ran on the Mac." },
	]);
});

it("carries a note's later lines with it, and a line before any level as it is", () => {
	expect(outputParts("<harness>\n[error] First line\nsecond line\n[info] Done.\n</harness>")).toEqual([
		{ kind: "note", level: "error", text: "First line\nsecond line" },
		{ kind: "note", level: "info", text: "Done." },
	]);
	expect(outputParts("<harness>\nno level here\n[info] Done.\n</harness>")).toEqual([
		{ kind: "text", text: "no level here" },
		{ kind: "note", level: "info", text: "Done." },
	]);
});

it("leaves output with no whole block to the raw view (none, or one still streaming in)", () => {
	expect(outputParts("plain output")).toBeUndefined();
	expect(outputParts("")).toBeUndefined();
	expect(outputParts("<harness>\n[error] half wri")).toBeUndefined();
});

it("loses nothing but the tags and the level markers", () => {
	const raw = `ls: nope: No such file\n${HARNESS}`;
	const parts = outputParts(raw) ?? [];
	const words = (text: string) => text.split(/\s+/).filter(Boolean);
	expect(words(parts.map((part) => part.text).join("\n"))).toEqual(words(raw.replace(/<\/?harness>/g, "").replace(/^\[(error|warn|info)\] /gm, "")));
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
