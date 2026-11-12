import { expect, it } from "vitest";
import { actionsFor, copyText, editedDraft, lastReplyId } from "../../public/app/ui/transcript/actions.ts";
import type { TranscriptItem } from "../../public/app/store/types.ts";

const user = (id: string, more: Record<string, unknown> = {}) => ({ kind: "user", id, text: "Book the ryokan", images: [], ...more }) as TranscriptItem;
const reply = (id: string, more: Record<string, unknown> = {}) => ({ kind: "assistant", id, text: "**Done.** Booked for _Friday_.", live: false, entry: 7, ...more }) as TranscriptItem;
const row = (id: string, kind: string) => ({ kind, id }) as unknown as TranscriptItem;

it("gives a settled reply Copy and React, and the user's own message Copy and Edit", () => {
	expect(actionsFor(reply("r"))).toEqual(["copy", "react"]);
	expect(actionsFor(user("u"))).toEqual(["copy", "edit"]);
});

it("gives a streaming reply, a reply's earlier text, and rows that aren't messages nothing", () => {
	expect(actionsFor(reply("r", { live: true, entry: undefined }))).toEqual([]);
	expect(actionsFor(reply("r", { entry: undefined }))).toEqual([]);
	for (const kind of ["tools", "tool", "thinking", "divider", "notice", "job", "error", "ask", "session"]) expect(actionsFor(row("x", kind))).toEqual([]);
});

it("doesn't offer Edit on a message tagged here from another chat", () => {
	expect(actionsFor(user("u", { via: "Trip planning" }))).toEqual(["copy"]);
});

it("copies a reply's Markdown source and the user's words as written", () => {
	expect(copyText(reply("r") as never)).toBe("**Done.** Booked for _Friday_.");
	expect(copyText(user("u", { text: "line one\nline two" }) as never)).toBe("line one\nline two");
});

it("finds the last reply only while it is the chat's last word", () => {
	const items = new Map<string, TranscriptItem>([
		["u1", user("u1")],
		["r1", reply("r1")],
		["t1", row("t1", "tools")],
		["n1", row("n1", "notice")],
	]);
	// Rows that aren't messages after it don't count.
	expect(lastReplyId(["u1", "r1", "t1", "n1"], items)).toBe("r1");
	// A message of the user's after it: no last reply until the next one comes.
	items.set("u2", user("u2"));
	expect(lastReplyId(["u1", "r1", "u2"], items)).toBeUndefined();
	// A reply still streaming has none.
	items.set("live:0", reply("live:0", { live: true, entry: undefined }));
	expect(lastReplyId(["u1", "r1", "u2", "live:0"], items)).toBeUndefined();
	expect(lastReplyId([], items)).toBeUndefined();
});

it("keeps words already typed when Edit puts a message in the composer", () => {
	expect(editedDraft("", "Book the ryokan")).toBe("Book the ryokan");
	expect(editedDraft("  \n", "Book the ryokan")).toBe("Book the ryokan");
	expect(editedDraft("Also: ", "Book the ryokan")).toBe("Also:\n\nBook the ryokan");
});
