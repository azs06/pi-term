import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { acceptOpened, adoptPendingDraft, ago, chatHash, chatNavigation, NEW_CHAT_REPLAY_MS, dropSavedNote, emptyState, endSavedEdit, groupChats, heldToDraft, isFreshChat, lastMessage, machineWords, newChatInBar, parseRoute, projectHash, projectWhere, relativeTime, resendOnOpen, resetConversation, settleRestore, sizeLabel, THREADS_FLAG_KEY, threadsFlag, threadHeader, trashSession, unreadCount, urlFocus } from "../../public/app/state.js";

const known = { views: ["agent", "files", "today", "artifacts", "memory", "usage"], pages: ["settings", "diff"] };

describe("parseRoute", () => {
	it("reads no hash, #agent and #c/1 as the main chat", () => {
		expect(parseRoute("", known)).toEqual({ kind: "main" });
		expect(parseRoute("#", known)).toEqual({ kind: "main" });
		expect(parseRoute("#agent", known)).toEqual({ kind: "main" });
		expect(parseRoute("#c/1", known)).toEqual({ kind: "main" });
	});

	it("reads #c/<id> as a thread", () => {
		expect(parseRoute("#c/12", known)).toEqual({ kind: "thread", id: 12 });
		expect(parseRoute("c/7", known)).toEqual({ kind: "thread", id: 7 });
	});

	it("keeps views and pages apart from chats, with a page's query", () => {
		expect(parseRoute("#files", known)).toEqual({ kind: "view", name: "files" });
		const diff = parseRoute("#diff?repo=a%2Fb&path=x.ts", known);
		expect(diff.kind).toBe("page");
		expect(diff.name).toBe("diff");
		expect(diff.params.get("repo")).toBe("a/b");
		expect(diff.params.get("path")).toBe("x.ts");
	});

	it("names anything else unknown", () => {
		for (const hash of ["#c/", "#c/abc", "#c/0", "#c/-3", "#c/12/x", "#nope", "#c/99999999999999999"]) expect(parseRoute(hash, known).kind).toBe("unknown");
	});
});

describe("project pages", () => {
	const id = "AbCdEfGh_-012345";

	it("reads #p/<id> as a project's page, with the server's id shape", () => {
		expect(parseRoute(`#p/${id}`, known)).toEqual({ kind: "project", id });
		expect(parseRoute(projectHash(id), known)).toEqual({ kind: "project", id });
		// A mangled project link is the main chat, and says so, so the app takes it out of the URL.
		for (const hash of ["#p/", "#p/short", `#p/${id}x`, `#p/${id}/x`, "#p/AbCdEfGh.-012345"]) {
			expect(parseRoute(hash, known)).toEqual({ kind: "main", fallback: true });
		}
		expect(parseRoute(`#P/${id}`, known).kind).toBe("unknown");
	});

	it("sizes a folder's files, an empty one at 0 KB", () => {
		expect(sizeLabel(0)).toBe("0 KB");
		expect(sizeLabel(undefined)).toBe("0 KB");
		expect(sizeLabel(10)).toBe("1 KB");
		expect(sizeLabel(12 * 1024)).toBe("12 KB");
		expect(sizeLabel(3.5 * 1024 * 1024)).toBe("3.5 MB");
	});

	it("says how long ago in a sentence, just now under a minute", () => {
		const now = 1_800_000_000_000;
		expect(ago(now, now)).toBe("just now");
		expect(ago(now - 25_000, now)).toBe("just now");
		expect(ago(now + 5_000, now)).toBe("just now");
		expect(ago(now - 5 * 60_000, now)).toBe("5m ago");
		expect(ago(now - 3 * 3_600_000, now)).toBe("3h ago");
		expect(ago(now - 3 * 86_400_000, now)).toBe("3d ago");
	});

	it("says where a project lives and how its copy on the cloud machine stands", () => {
		expect(projectWhere({ kind: "folder", path: "~/cloud/projects/notes", machine: { state: "absent" } })).toBe("Folder · ~/cloud/projects/notes · not on the cloud machine yet");
		expect(projectWhere({ kind: "github", repo: "azs06/pi-term", path: "~/cloud/azs06/pi-term", machine: { state: "ready" } })).toBe("GitHub · azs06/pi-term at ~/cloud/azs06/pi-term · on the cloud machine");
		expect(projectWhere({ kind: "folder", path: "~/p", machine: { state: "ready" } }, "Uploading 2 of 5…")).toBe("Folder · ~/p · Uploading 2 of 5…");
		// Where it lives only says its name again: left out, the title beside it says that.
		expect(projectWhere({ kind: "folder", name: "kyoto-trip", path: "kyoto-trip", machine: { state: "absent" } })).toBe("Folder · not on the cloud machine yet");
		expect(projectWhere({ kind: "folder", name: "kyoto-trip", path: "~/cloud/projects/kyoto-trip", machine: { state: "absent" } })).toBe("Folder · ~/cloud/projects/kyoto-trip · not on the cloud machine yet");
		expect(machineWords({ state: "failed", error: "disk full" })).toBe("sync failed: disk full");
		expect(machineWords({ state: "failed" })).toBe("sync failed: unknown error");
		expect(machineWords({ state: "syncing" })).toBe("syncing…");
		expect(machineWords(undefined)).toBe("not on the cloud machine yet");
	});
});

describe("chatNavigation", () => {
	it("opens the chat the URL already names directly: setting the same hash fires no hashchange", () => {
		// New chat begun on thread 7 leaves the URL there; thread 7's row must still open it.
		expect(chatNavigation(7, "#c/7")).toBe("route");
		expect(chatNavigation(1, "")).toBe("route");
	});

	it("sets another thread's hash, and pushes the main chat's empty one", () => {
		expect(chatNavigation(7, "#c/9")).toBe("assign");
		expect(chatNavigation(7, "")).toBe("assign");
		expect(chatNavigation(1, "#c/7")).toBe("push");
		expect(chatNavigation(1, "#files")).toBe("push");
	});
});

describe("chatHash", () => {
	it("is empty for the main chat and #c/<id> for a thread", () => {
		expect(chatHash(1)).toBe("");
		expect(chatHash(undefined)).toBe("");
		expect(chatHash(0)).toBe("");
		expect(chatHash(42)).toBe("#c/42");
	});
});

describe("groupChats", () => {
	// Noon on a Wednesday, local time.
	const now = new Date(2026, 9, 21, 12, 0, 0).getTime();
	const at = (daysAgo: number, hour = 9) => new Date(2026, 9, 21 - daysAgo, hour, 0, 0).getTime();

	it("puts pinned chats first, then Today, Yesterday, Previous 7 days, Previous 30 days and Older, newest first", () => {
		const list = [
			{ id: 2, updatedAt: at(0, 8), pinned: false },
			{ id: 3, updatedAt: at(0, 11), pinned: false },
			{ id: 4, updatedAt: at(1, 23), pinned: false },
			{ id: 5, updatedAt: at(3), pinned: false },
			{ id: 6, updatedAt: at(20), pinned: false },
			{ id: 7, updatedAt: at(90), pinned: false },
			{ id: 8, updatedAt: at(40), pinned: true },
			{ id: 9, updatedAt: at(0, 10), pinned: true },
		];
		expect(groupChats(list, now).map((g: { label: string; chats: { id: number }[] }) => [g.label, g.chats.map((c) => c.id)])).toEqual([
			["Pinned", [9, 8]],
			["Today", [3, 2]],
			["Yesterday", [4]],
			["Previous 7 days", [5]],
			["Previous 30 days", [6]],
			["Older", [7]],
		]);
	});

	it("counts days from the device's midnight, not 24 hours back", () => {
		const justAfterMidnight = new Date(2026, 9, 21, 0, 5).getTime();
		const lateLastNight = new Date(2026, 9, 20, 23, 55).getTime();
		expect(groupChats([{ id: 2, updatedAt: lateLastNight }], justAfterMidnight)[0].label).toBe("Yesterday");
		expect(groupChats([{ id: 2, updatedAt: justAfterMidnight }], justAfterMidnight)[0].label).toBe("Today");
	});

	it("leaves out empty groups, and an empty list has none", () => {
		expect(groupChats([], now)).toEqual([]);
		expect(groupChats([{ id: 2, updatedAt: at(0) }], now).map((g: { label: string }) => g.label)).toEqual(["Today"]);
	});

	it("does not reorder the list it was given", () => {
		const list = [
			{ id: 2, updatedAt: at(3) },
			{ id: 3, updatedAt: at(0) },
		];
		groupChats(list, now);
		expect(list.map((c) => c.id)).toEqual([2, 3]);
	});
});

describe("resetConversation", () => {
	it("clears the shown conversation and keeps what is everyone's", () => {
		const state = emptyState();
		Object.assign(state, {
			entries: [{ id: 1, kind: "pi.user" }],
			live: { content: [] },
			busy: true,
			inbox: [{ id: 1, mode: "queue" }],
			agent: { model: { provider: "p", modelId: "m" } },
			usage: { models: { a: {} }, tools: {} },
			pendingReactions: [{ key: "k", entry: 1, emoji: "👍", on: true }],
			runners: [{ runnerId: "mac" }],
			choices: [{ value: "p/m" }],
			conversations: [{ id: 2 }],
			approvals: [{ id: "x" }],
			focusId: 2,
		});
		state.tools.set("c", {});
		resetConversation(state);
		expect(state.entries).toEqual([]);
		expect(state.live).toBeNull();
		expect(state.tools.size).toBe(0);
		expect(state.busy).toBe(false);
		expect(state.inbox).toEqual([]);
		expect(state.agent.model.modelId).toBe("m");
		expect(state.usage).toEqual({ models: {}, tools: {} });
		expect(state.pendingReactions).toEqual([]);
		expect(state.runners).toHaveLength(1);
		expect(state.choices).toHaveLength(1);
		expect(state.conversations).toHaveLength(1);
		expect(state.approvals).toHaveLength(1);
		expect(state.focusId).toBe(2);
	});
});

describe("opening a chat while the socket connects", () => {
	it("names a thread in the URL, else the main chat (a new chat being made is not one)", () => {
		expect(urlFocus(7)).toBe(7);
		expect(urlFocus(1)).toBe(1);
		expect(urlFocus(0)).toBe(1);
	});

	it("asks again for a chat picked after the URL was built, not for the one the URL names", () => {
		expect(resendOnOpen(undefined, 7)).toBe(false);
		expect(resendOnOpen({ conversation: 7 }, 7)).toBe(false);
		expect(resendOnOpen({ conversation: 9 }, 7)).toBe(true);
		expect(resendOnOpen({ conversation: 9 }, 1)).toBe(true);
		expect(resendOnOpen({ conversation: "main" }, 1)).toBe(false);
		expect(resendOnOpen({ conversation: "main" }, 7)).toBe(true);
		expect(resendOnOpen({ conversation: { new: "thread" } }, 1)).toBe(true);
	});

	it("doesn't replay a new chat's open once the server has forgotten its requestId (it would make a second thread)", () => {
		const fresh = { conversation: { new: "thread" } };
		expect(resendOnOpen(fresh, 1, { sentAt: 0, now: NEW_CHAT_REPLAY_MS - 1 })).toBe(true);
		expect(resendOnOpen(fresh, 1, { sentAt: 0, now: NEW_CHAT_REPLAY_MS })).toBe(false);
		// A chat by id has no request to forget: it is asked for again however old.
		expect(resendOnOpen({ conversation: 9 }, 7, { sentAt: 0, now: 2 * NEW_CHAT_REPLAY_MS })).toBe(true);
	});

	it("drops a New chat's late opened once another chat was picked (it doesn't pull the focus back)", () => {
		// New chat sent open "new"; thread 7 picked (open "seven") before its `opened` came.
		const late = { type: "opened", requestId: "new", kind: "thread", conversationId: 42 };
		expect(acceptOpened(late, { lastOpen: "seven", pending: { conversation: 7 } })).toBe(false);
		expect(acceptOpened(late, { lastOpen: "seven", pending: undefined })).toBe(false);
		// What was typed in the new chat follows the thread it made.
		const drafts = new Map([[0, { text: "hi", photos: [], attachments: [], request: "new" }]]);
		expect(adoptPendingDraft(drafts, late, 0)).toBe(true);
		expect(drafts.get(42)?.text).toBe("hi");
	});

	it("ignores the URL chat's announcement while a later open is unanswered, and opens since overtaken", () => {
		// Socket opened with ?c=7, thread 9 picked during the handshake: the server's `opened 7` comes first.
		expect(acceptOpened({}, { lastOpen: "b", pending: { conversation: 9 } })).toBe(false);
		// Nothing asked since: the server's announcement counts (a reconnect, or a deleted chat falling back to main).
		expect(acceptOpened({}, { lastOpen: "b", pending: undefined })).toBe(true);
		expect(acceptOpened({ requestId: "b" }, { lastOpen: "b", pending: { conversation: 9 } })).toBe(true);
		expect(acceptOpened({ requestId: "a" }, { lastOpen: "b", pending: { conversation: 9 } })).toBe(false);
	});
});

describe("isFreshChat", () => {
	const at = (loaded: number | undefined, opening = false) => ({ pendingChat: 0, loaded, opening });
	const thread = (id: number) => ({ ...emptyState(), focusId: id, focus: { kind: "thread", title: "" } });

	it("counts a new chat being made, and a loaded empty untitled thread", () => {
		expect(isFreshChat({ ...emptyState(), focusId: 0 }, at(undefined, true))).toBe(true);
		expect(isFreshChat(thread(4), at(4))).toBe(true);
	});

	it("doesn't count a thread whose snapshot hasn't come (it may yet show a transcript or a run)", () => {
		expect(isFreshChat(thread(4), at(undefined, true))).toBe(false);
		expect(isFreshChat(thread(4), at(3))).toBe(false);
		expect(isFreshChat(thread(4), at(4, true))).toBe(false);
	});

	it("doesn't count the main chat, or a thread with messages, a run, or a title", () => {
		expect(isFreshChat({ ...emptyState(), focusId: 1 }, at(1))).toBe(false);
		expect(isFreshChat({ ...thread(4), entries: [{ id: 1 }] }, at(4))).toBe(false);
		expect(isFreshChat({ ...thread(4), busy: true }, at(4))).toBe(false);
		expect(isFreshChat({ ...thread(4), focus: { kind: "thread", title: "Trip" } }, at(4))).toBe(false);
	});
});

describe("heldToDraft", () => {
	it("puts back the texts and photos of messages sent to a new chat that wasn't made", () => {
		const held = [
			{ type: "submit", text: "first", requestId: "a" },
			{ type: "configure", model: {} },
			{ type: "submit", text: "", images: [{ data: "QUJD", mimeType: "image/jpeg" }], requestId: "b" },
			{ type: "submit", text: "second", requestId: "c" },
		];
		const draft = heldToDraft(held);
		expect(draft.text).toBe("first\n\nsecond");
		expect(draft.photos).toEqual([{ url: "data:image/jpeg;base64,QUJD", mimeType: "image/jpeg", data: "QUJD" }]);
	});

	it("gives nothing for nothing held", () => {
		expect(heldToDraft([])).toEqual({ text: "", photos: [] });
	});
});

describe("adoptPendingDraft", () => {
	const draft = (text: string, request?: string) => ({ text, photos: [], attachments: [], ...(request && { request }) });

	it("moves a new chat's draft to the thread its late `opened` names, so the next new chat starts empty", () => {
		const drafts = new Map([[0, draft("half a thought", "o1")]]);
		expect(adoptPendingDraft(drafts, { type: "opened", requestId: "o1", kind: "thread", conversationId: 67 }, 0)).toBe(true);
		expect(drafts.has(0)).toBe(false);
		expect(drafts.get(67)).toEqual(draft("half a thought"));
	});

	it("leaves it for another open's answer, a chat not made, or a draft kept for New chat", () => {
		const drafts = new Map([[0, draft("mine", "o2")]]);
		expect(adoptPendingDraft(drafts, { requestId: "o1", kind: "thread", conversationId: 67 }, 0)).toBe(false);
		expect(adoptPendingDraft(drafts, { requestId: "o2", kind: "main", conversationId: 1 }, 0)).toBe(false);
		expect(adoptPendingDraft(drafts, { kind: "thread", conversationId: 67 }, 0)).toBe(false);
		expect(drafts.get(0)?.text).toBe("mine");
		const returned = new Map([[0, draft("returned")]]);
		expect(adoptPendingDraft(returned, { requestId: "o1", kind: "thread", conversationId: 67 }, 0)).toBe(false);
	});

	it("keeps a draft the thread has already, dropping the pending one", () => {
		const drafts = new Map([
			[0, draft("pending", "o1")],
			[67, draft("typed in the thread")],
		]);
		expect(adoptPendingDraft(drafts, { requestId: "o1", kind: "thread", conversationId: 67 }, 0)).toBe(true);
		expect(drafts.has(0)).toBe(false);
		expect(drafts.get(67)?.text).toBe("typed in the thread");
	});
});

describe("dropSavedNote", () => {
	it("takes the saved text out of the draft of the chat it was typed in, and drops a draft left empty", () => {
		const drafts = new Map([[3, { text: " note text ", photos: [], attachments: [] }]]);
		expect(dropSavedNote(drafts, 3, "note text")).toBe(true);
		expect(drafts.has(3)).toBe(false);
	});

	it("keeps a draft's photos, and leaves a draft changed since alone", () => {
		const drafts = new Map([
			[3, { text: "note text", photos: [{}], attachments: [] }],
			[4, { text: "something else now", photos: [], attachments: [] }],
		]);
		expect(dropSavedNote(drafts, 3, "note text")).toBe(true);
		expect(drafts.get(3)).toEqual({ text: "", photos: [{}], attachments: [] });
		expect(dropSavedNote(drafts, 4, "note text")).toBe(false);
		expect(drafts.get(4)?.text).toBe("something else now");
		expect(dropSavedNote(drafts, 5, "note text")).toBe(false);
	});

	it("keeps an emptied draft that is still uploading", () => {
		const drafts = new Map([[3, { text: "note text", photos: [], attachments: [], busy: true }]]);
		expect(dropSavedNote(drafts, 3, "note text")).toBe(true);
		expect(drafts.get(3)).toEqual({ text: "", photos: [], attachments: [], busy: true });
	});
});

describe("threadsFlag", () => {
	const store = (value: string | null) => ({ getItem: (key: string) => (key === THREADS_FLAG_KEY ? value : null) });

	it("is off by default, and on only when turned on", () => {
		expect(threadsFlag(store(null))).toBe(false);
		expect(threadsFlag(store("off"))).toBe(false);
		expect(threadsFlag(store("on"))).toBe(true);
	});

	it("is off where storage is missing or throws (a private window, blocked site data)", () => {
		expect(threadsFlag(undefined)).toBe(false);
		expect(
			threadsFlag({
				getItem: () => {
					throw new Error("SecurityError");
				},
			}),
		).toBe(false);
	});
});

describe("newChatInBar", () => {
	it("offers New chat on the chat only with the thread UI on", () => {
		expect(newChatInBar({ tab: "agent", threads: true, kind: "main" })).toBe(true);
		expect(newChatInBar({ tab: "agent", threads: true, kind: "thread" })).toBe(true);
		expect(newChatInBar({ tab: "agent", threads: false, kind: "main" })).toBe(false);
		expect(newChatInBar({ tab: "today", threads: true, kind: "main" })).toBe(false);
	});

	it("leaves a temporary chat for a new one, but not an agent's chat or a coding session", () => {
		expect(newChatInBar({ tab: "agent", threads: true, kind: "temp" })).toBe(true);
		expect(newChatInBar({ tab: "agent", threads: true, kind: "agent" })).toBe(false);
		expect(newChatInBar({ tab: "agent", threads: true, kind: "session" })).toBe(false);
	});
});

describe("threadHeader", () => {
	it("is bare on a thread with the thread UI on, and not on the main chat or with it off", () => {
		expect(threadHeader({ kind: "thread", title: "One" }, true, undefined)).toEqual({ bare: true, model: true, status: "" });
		expect(threadHeader({ kind: "main", title: "" }, true, undefined)).toEqual({ bare: false, model: true, status: "" });
		expect(threadHeader({ kind: "thread", title: "One" }, false, undefined)).toEqual({ bare: false, model: true, status: "" });
	});

	it("is bare on a coding session whatever the thread UI says", () => {
		expect(threadHeader({ kind: "session" }, false, undefined)).toEqual({ bare: true, model: true, status: "" });
		expect(threadHeader({ kind: "agent" }, true, undefined)).toEqual({ bare: false, model: true, status: "" });
	});

	it("says a coding session's PR instead of the model once it is merged or closed", () => {
		expect(threadHeader({ kind: "session" }, true, { pr: 182, prState: "merged" })).toEqual({ bare: true, model: false, status: "PR #182 merged" });
		expect(threadHeader({ kind: "session" }, true, { pr: 182, prState: "closed" })).toEqual({ bare: true, model: false, status: "PR #182 closed" });
	});

	it("keeps the model while the PR is open, or the session has none", () => {
		expect(threadHeader({ kind: "session" }, true, { pr: 182, prState: "open" })).toEqual({ bare: true, model: true, status: "" });
		expect(threadHeader({ kind: "session" }, true, { branch: "pi/x" })).toEqual({ bare: true, model: true, status: "" });
	});
});

describe("relativeTime", () => {
	// Noon on a Wednesday, local time.
	const now = new Date(2026, 9, 21, 12, 0, 0).getTime();

	it("says now, minutes and hours within today", () => {
		expect(relativeTime(now - 20_000, now)).toBe("now");
		expect(relativeTime(now - 5 * 60_000, now)).toBe("5m");
		expect(relativeTime(now - 59 * 60_000, now)).toBe("59m");
		expect(relativeTime(now - 3 * 3600_000, now)).toBe("3h");
		expect(relativeTime(new Date(2026, 9, 21, 0, 5).getTime(), now)).toBe("11h");
	});

	it("says Yesterday from the device's midnight, then a weekday, then a date", () => {
		expect(relativeTime(new Date(2026, 9, 20, 9, 0).getTime(), now)).toBe("Yesterday");
		const weekday = new Date(2026, 9, 17, 9, 0);
		expect(relativeTime(weekday.getTime(), now)).toBe(weekday.toLocaleDateString(undefined, { weekday: "short" }));
		const older = new Date(2026, 8, 2, 9, 0);
		expect(relativeTime(older.getTime(), now)).toBe(older.toLocaleDateString(undefined, { month: "short", day: "numeric" }));
		const lastYear = new Date(2025, 8, 2, 9, 0);
		expect(relativeTime(lastYear.getTime(), now)).toContain("2025");
	});

	it("keeps hours for a late-night message just after midnight", () => {
		const justAfter = new Date(2026, 9, 21, 0, 30).getTime();
		expect(relativeTime(new Date(2026, 9, 20, 23, 0).getTime(), justAfter)).toBe("1h");
	});

	it("says nothing without a time", () => {
		expect(relativeTime(undefined, now)).toBe("");
		expect(relativeTime(0, now)).toBe("");
		expect(relativeTime(Number.NaN, now)).toBe("");
	});
});

describe("lastMessage", () => {
	const user = (id: number, content: unknown, timestamp = id) => ({ id, kind: "pi.user", model: [{ role: "user", content, timestamp }] });
	const assistant = (id: number, text: string, extra: Record<string, unknown> = {}) => ({
		id,
		kind: "pi.assistant",
		model: [{ role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text }], timestamp: id, ...extra }],
	});

	it("is the agent's last reply, on one line, with its time", () => {
		const entries = [user(1, "Plan four days in Lisbon"), assistant(2, "Here is a four-day plan:\n\nAlfama and the castle")];
		expect(lastMessage(entries)).toEqual({ text: "Here is a four-day plan: Alfama and the castle", at: 2, from: "assistant" });
	});

	it("is the user's message when it came last, and says Photo for photos alone", () => {
		expect(lastMessage([assistant(1, "Hi"), user(2, "Remind me on Friday")])).toEqual({ text: "Remind me on Friday", at: 2, from: "user" });
		expect(lastMessage([user(3, [{ type: "image", data: "QUJD", mimeType: "image/png" }])])).toEqual({ text: "Photo", at: 3, from: "user" });
	});

	it("skips tool calls with no words, errors and other entries", () => {
		const entries = [
			assistant(1, "The answer"),
			{ id: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: "c", name: "bash" }], timestamp: 2 }] },
			{ id: 3, kind: "pi.tool-result", model: [{ role: "toolResult", content: [] }] },
			assistant(4, "Sorry", { stopReason: "error" }),
			{ id: 5, kind: "pt.reaction", data: {} },
		];
		expect(lastMessage(entries)?.text).toBe("The answer");
	});

	it("takes a streaming reply once it has words, and cuts long ones", () => {
		const live = { role: "assistant", content: [{ type: "text", text: "x".repeat(400) }], timestamp: 9 };
		const found = lastMessage([user(1, "go")], live);
		expect(found?.from).toBe("assistant");
		expect(found?.text.length).toBe(140);
		expect(found?.text.endsWith("…")).toBe(true);
		expect(lastMessage([user(1, "go")], { role: "assistant", content: [{ type: "text", text: "  " }] })?.text).toBe("go");
	});

	it("is nothing for an empty chat", () => {
		expect(lastMessage([])).toBeUndefined();
	});
});

describe("unreadCount", () => {
	const reply = (id: number, text: string, stopReason?: string) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "text", text }], stopReason }] });

	it("counts the agent's replies with words after the one last seen", () => {
		const entries = [reply(1, "old"), { id: 2, kind: "pi.user", model: [] }, reply(3, "new"), reply(4, ""), reply(5, "failed", "error"), reply(6, "newer")];
		expect(unreadCount(entries, 1)).toBe(2);
		expect(unreadCount(entries, 6)).toBe(0);
	});
});

describe("a project's instructions saved", () => {
	it("ends the editing it was tapped in when the text is still what was sent", () => {
		const editing = new Map([["a", 1]]);
		const drafts = new Map([["a", "newer"]]);
		expect(endSavedEdit(editing, drafts, "a", 1, "newer", "old")).toBe(true);
		expect(editing.has("a")).toBe(false);
		expect(drafts.has("a")).toBe(false);
		// No draft: the text is the instructions listed (already the saved ones).
		const listed = new Map([["a", 2]]);
		expect(endSavedEdit(listed, new Map(), "a", 2, "same", "same")).toBe(true);
	});

	it("keeps a newer draft typed while it saved, after a visit to another project too", () => {
		// Saved "one", went to B and back (the textarea drawn again, from the draft), typed "one two" before the PUT came back.
		const editing = new Map([["a", 1]]);
		const drafts = new Map([["a", "one two"]]);
		expect(endSavedEdit(editing, drafts, "a", 1, "one", "old")).toBe(false);
		expect(editing.get("a")).toBe(1);
		expect(drafts.get("a")).toBe("one two");
		// Typed back to what was listed before: no draft, and that is not what was sent either.
		expect(endSavedEdit(editing, new Map(), "a", 1, "one", "old")).toBe(false);
		expect(editing.get("a")).toBe(1);
		// Typed back to "old" while "one" saved, and a refresh listed "one" first: the editor's text (kept as the draft
		// even when it matches the list) is what counts, so the editing stays.
		expect(endSavedEdit(editing, new Map([["a", "old"]]), "a", 1, "one", "one")).toBe(false);
		expect(editing.get("a")).toBe(1);
	});

	it("leaves an editing started after it alone (Cancel then Edit while it saved)", () => {
		const editing = new Map([["a", 2]]);
		const drafts = new Map([["a", "one"]]);
		expect(endSavedEdit(editing, drafts, "a", 1, "one", "old")).toBe(false);
		expect(editing.get("a")).toBe(2);
		expect(drafts.get("a")).toBe("one");
		// Cancelled and not edited again: nothing to end.
		expect(endSavedEdit(new Map(), new Map(), "a", 1, "one", "one")).toBe(false);
	});
});

describe("Recently deleted's Restores", () => {
	it("says a failure in the opening it came from, while that is the one shown", () => {
		const shown = trashSession("a");
		shown.restoring.add("k");
		expect(settleRestore(shown, shown, "k", "Could not restore x")).toBe(true);
		expect(shown.error).toBe("Could not restore x");
		expect(shown.restoring.size).toBe(0);
		shown.restoring.add("k");
		expect(settleRestore(shown, shown, "k")).toBe(true);
		expect(shown.error).toBeUndefined();
	});

	it("leaves another project's opening, a later one, and a closed dialog alone", () => {
		// Restore in A, dialog closed, B's Recently deleted opened: A's failure must not reach it.
		const a = trashSession("a");
		a.restoring.add("k");
		const b = trashSession("b");
		expect(settleRestore(b, a, "k", "Could not restore x")).toBe(false);
		expect(b.error).toBeUndefined();
		expect(a.error).toBeUndefined();
		expect(a.restoring.size).toBe(0);
		// A opened again: a new opening, not the old one's.
		const again = trashSession("a");
		a.restoring.add("k");
		expect(settleRestore(again, a, "k", "Could not restore x")).toBe(false);
		expect(again.error).toBeUndefined();
		// Closed: nothing shown.
		a.restoring.add("k");
		expect(settleRestore(undefined, a, "k", "Could not restore x")).toBe(false);
		expect(a.error).toBeUndefined();
	});
});
