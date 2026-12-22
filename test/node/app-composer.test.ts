import { beforeEach, expect, it, vi } from "vitest";
import { app, newDraft, patch } from "../../public/app/store/app.ts";
import { current, flush, resetBridge } from "../../public/app/store/conversation.ts";
import { protocol } from "../../public/app/store/protocol.ts";
import { addFiles, cancelAdding, clock, composerPlaceholder, hasSomething, submit, submitText } from "../../public/app/ui/composer/compose.ts";

beforeEach(() => {
	resetBridge({ schedule: () => {} });
	protocol.outbox.clear();
	patch("composer", { draft: newDraft() });
});

const file = { id: "f1", name: "notes.pdf", size: 2048 };

it("names each attached file after the typed text, for the agent's attachment tool", () => {
	expect(submitText("look", [file])).toBe('look\n[Attached file "notes.pdf" (2 KB), id f1: save it to the machine with the attachment tool to use it]');
	expect(submitText("", [file])).toBe('[Attached file "notes.pdf" (2 KB), id f1: save it to the machine with the attachment tool to use it]');
	expect(submitText("hi", [])).toBe("hi");
});

it("shows a recording's length as m:ss", () => {
	expect(clock(0)).toBe("0:00");
	expect(clock(65_400)).toBe("1:05");
	expect(clock(120_000)).toBe("2:00");
});

it("counts a photo or a file as something to send, but not blank text", () => {
	expect(hasSomething({ text: "  \n", photos: [], attachments: [] })).toBe(false);
	expect(hasSomething({ text: "x", photos: [], attachments: [] })).toBe(true);
	expect(hasSomething({ text: "", photos: [], attachments: [file] })).toBe(true);
	expect(hasSomething({ text: "", photos: [{ url: "data:,", mimeType: "image/jpeg", data: "" }], attachments: [] })).toBe(true);
});

it("sends the draft to the chat shown, empties it and pins the chat to the bottom", () => {
	const key = app.getState().composer.draft.key;
	patch("composer", { draft: { ...app.getState().composer.draft, text: "  hello  ", attachments: [file], photos: [{ url: "data:image/jpeg;base64,AA", mimeType: "image/jpeg", data: "AA" }] } });
	const stick = app.getState().ui.stick;
	submit(true);
	const [sent] = [...protocol.outbox.values()];
	expect(sent).toMatchObject({ type: "submit", steer: true, conversationId: 1, images: [{ data: "AA", mimeType: "image/jpeg" }] });
	expect(sent?.text).toBe(submitText("hello", [file]));
	// The same draft, emptied.
	expect(app.getState().composer.draft).toMatchObject({ key, text: "", photos: [], attachments: [] });
	expect(app.getState().ui.stick).toBe(stick + 1);
});

it("shows a sent message in the chat at once, before the server places it", () => {
	patch("composer", { draft: { ...app.getState().composer.draft, text: "top assists?", photos: [{ url: "data:image/jpeg;base64,AA", mimeType: "image/jpeg", data: "AA" }] } });
	submit(false);
	const [sent] = [...protocol.outbox.values()];
	expect(current().sending).toEqual([{ requestId: sent?.requestId, conversationId: 1, text: "top assists?", images: ["data:image/jpeg;base64,AA"] }]);
	flush();
	const { ids, items } = app.getState().conv;
	expect(items.get(ids.at(-1) as string)).toMatchObject({ kind: "user", text: "top assists?", images: ["data:image/jpeg;base64,AA"], sending: true });
});

it("sends nothing for an empty draft, and no images field without photos", () => {
	patch("composer", { draft: { ...app.getState().composer.draft, text: "   " } });
	submit(false);
	expect(protocol.outbox.size).toBe(0);
	patch("composer", { draft: { ...app.getState().composer.draft, text: "hi" } });
	submit(false);
	const [sent] = [...protocol.outbox.values()];
	expect(sent).not.toHaveProperty("images");
	expect(sent).toMatchObject({ steer: false, text: "hi" });
});

it("says what a message does while the task waits on the user's answer: it is read after it, it answers nothing", () => {
	const idle = { busy: false, waiting: false, temporary: false, main: true };
	expect(composerPlaceholder({ ...idle, busy: true, waiting: true })).toBe("Steer or queue for after your answer");
	expect(composerPlaceholder({ ...idle, busy: true })).toBe("Steer this task or queue a follow-up");
	// A card waiting for this chat but no task running (a helper's): a message is an ordinary one.
	expect(composerPlaceholder({ ...idle, waiting: true })).toBe("Message Main");
	expect(composerPlaceholder({ ...idle, main: false, agentTitle: "Inbox" })).toBe("Message Inbox");
	expect(composerPlaceholder({ ...idle, temporary: true })).toBe("Message Main (temporary)");
	expect(composerPlaceholder({ ...idle, main: false })).toBe("Ask anything");
});

it("counts a card the task waits on, not a proposed schedule, whose tool has already answered", async () => {
	const { taskWaitsOnYou } = await import("../../public/app/ui/transcript/live.ts");
	const email = { id: "e1", what: "Send an email", conversationId: "1", at: 1 } as never;
	const schedule = { id: "schedule:abc", kind: "schedule", code: "abc", conversationId: "1", at: 1 } as never;
	expect(taskWaitsOnYou([email], 1)).toBe(true);
	expect(taskWaitsOnYou([schedule], 1)).toBe(false);
	expect(taskWaitsOnYou([email], 2)).toBe(false);
});

it("counts files still being added and clears progress even after one upload fails", async () => {
	const pending: ((response: Response) => void)[] = [];
	vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => pending.push(resolve)));
	const draft = () => app.getState().composer.draft;
	try {
		const batch = addFiles([new File(["a"], "a.txt"), new File(["b"], "b.txt")]);
		expect(draft().busy).toBe(2);
		pending[0]!(Response.json(file));
		await vi.waitFor(() => expect(pending.length).toBe(2));
		expect(draft().busy).toBe(1);
		expect(draft().attachments).toEqual([file]);
		pending[1]!(Response.json({ error: "failed" }, { status: 500 }));
		await batch;
		expect(draft().busy).toBe(0);
		expect(draft().attachments).toEqual([file]);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("doesn't send while a file is still being added: it would miss the message", () => {
	patch("composer", { draft: { ...app.getState().composer.draft, text: "what's wrong here?", busy: 1 } });
	submit(false);
	expect(protocol.outbox.size).toBe(0);
	expect(app.getState().composer.draft.text).toBe("what's wrong here?");
});

it("keeps to four photos across two batches added at once, and ends with nothing pending", async () => {
	vi.stubGlobal("createImageBitmap", async () => ({ width: 10, height: 10 }));
	vi.stubGlobal("document", { createElement: () => ({ getContext: () => null, toDataURL: () => "data:image/jpeg;base64,AA" }) });
	try {
		const batch = () => addFiles([0, 1, 2].map((i) => new File(["x"], `${i}.png`, { type: "image/png" })));
		await Promise.all([batch(), batch()]);
		expect(app.getState().composer.draft.photos).toHaveLength(4);
		expect(app.getState().composer.draft.busy).toBe(0);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("gives up a stalled upload when asked, quietly, so the message can be sent", async () => {
	vi.stubGlobal("fetch", (_url: string, init: RequestInit) => new Promise((_ok, fail) => init.signal?.addEventListener("abort", () => fail(new DOMException("aborted", "AbortError")))));
	try {
		patch("composer", { draft: { ...app.getState().composer.draft, text: "without it, then" } });
		const batch = addFiles([new File(["a"], "a.pdf"), new File(["b"], "b.pdf")]);
		cancelAdding(app.getState().composer.draft.key);
		await batch;
		expect(app.getState().composer.draft).toMatchObject({ busy: 0, attachments: [] });
		submit(false);
		expect(protocol.outbox.size).toBe(1);
	} finally {
		vi.unstubAllGlobals();
	}
});
