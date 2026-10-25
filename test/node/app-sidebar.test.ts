import { beforeAll, beforeEach, expect, it } from "vitest";
import { app } from "../../public/app/store/app.ts";
import { commit, resetBridge } from "../../public/app/store/conversation.ts";
import type { Summary } from "../../public/app/store/types.ts";

// The tracker reads the page's visibility, open dialogs and the drawer's media query: a visible page, nothing open, a
// wide screen (no drawer covers the chat).
beforeAll(() => {
	const list = { matches: true, addEventListener() {}, removeEventListener() {} };
	Object.assign(globalThis, {
		document: { visibilityState: "visible", querySelector: () => null, addEventListener() {}, removeEventListener() {} },
		matchMedia: () => list,
	});
});

const { chatSummary, summaryInputs, trackUnread, holdUnread, heldUnread } = await import("../../public/app/ui/sidebar/unread.ts");

const row = (id: number, entryId: number, from: "user" | "assistant" = "assistant"): Summary => ({ id, kind: "thread", title: `t${id}`, updatedAt: entryId, pinned: false, busy: false, last: { text: "hi", at: entryId, from, entryId } });

beforeEach(() => {
	resetBridge({ schedule: (run) => run() });
	heldUnread.clear();
	app.setState((s) => ({ chats: { marks: {} }, session: { ...s.session, loadedFocus: undefined, connected: false }, ui: { ...s.ui, tab: "agent" } }));
});

const summaries = (list: Summary[]) => commit((s) => void (s.summaries = list), { sync: true });

it("counts nothing before the first summaries, and meets each row as read", () => {
	trackUnread();
	expect(app.getState().chats).toEqual({ marks: {} });
	summaries([row(1, 5), row(7, 3)]);
	trackUnread();
	expect(app.getState().chats.marks).toEqual({ 1: { seen: 5, n: 0 }, 7: { seen: 3, n: 0 } });
});

it("counts a reply to a chat not in sight, and keeps the marks' object while nothing changed", () => {
	summaries([row(1, 5), row(7, 3)]);
	trackUnread();
	summaries([row(1, 5), row(7, 4)]);
	trackUnread();
	const marks = app.getState().chats.marks;
	expect(marks[7]).toEqual({ seen: 3, n: 1, counted: 4 });
	trackUnread();
	expect(app.getState().chats.marks).toBe(marks);
	expect(chatSummary(7, summaryInputs(app.getState())).unread).toBe(1);
});

it("reads the chat in sight once its snapshot is shown, unless it was marked unread there", () => {
	summaries([row(1, 5)]);
	trackUnread();
	app.setState((s) => ({ session: { ...s.session, loadedFocus: 1 } }));
	summaries([row(1, 6)]);
	trackUnread();
	expect(app.getState().chats.inSight).toBe(1);
	expect(app.getState().chats.marks[1]).toEqual({ seen: 6, n: 0 });
	expect(holdUnread(1)).toBe(true);
	expect(holdUnread(1)).toBe(false);
	trackUnread();
	expect(app.getState().chats.inSight).toBeUndefined();
});

it("draws the chat shown from its own transcript: live words, busy, and no badge while in sight", () => {
	summaries([row(1, 5)]);
	app.setState((s) => ({ session: { ...s.session, loadedFocus: 1 } }));
	const inputs = { ...summaryInputs(app.getState()), last: { text: "streaming", at: undefined, from: "assistant" as const }, busy: true, inSight: 1 };
	const main = chatSummary(1, inputs);
	expect(main.last).toEqual({ text: "streaming", at: 5, from: "assistant" });
	expect(main.busy).toBe(true);
	expect(main.unread).toBe(0);
	// Another chat is the server's row as it is.
	expect(chatSummary(9, inputs, { id: 9, title: "new", kind: "thread" })).toMatchObject({ id: 9, title: "new", unread: 0 });
});
