import { expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { emptyState, MAIN_CONVERSATION, reduce } from "../../public/app/state.js";

const snapshot = (conversationId: number | undefined, text: string) => ({
	type: "snapshot",
	...(conversationId === undefined ? {} : { conversationId }),
	snapshot: { type: "snapshot", entries: [{ id: 1, kind: "pi.user", model: [{ role: "user", content: text }] }], agent: { model: { provider: "p", modelId: text } } },
	truncated: 0,
	runners: [],
	choices: [],
});
const runStart = (conversationId: number | undefined) => ({ type: "events", ...(conversationId === undefined ? {} : { conversationId }), events: [{ type: "run_start" }] });

it("watches the main chat until told otherwise, and keeps that focus across snapshots", () => {
	const state = emptyState();
	expect(state.focusId).toBe(MAIN_CONVERSATION);
	reduce(state, snapshot(1, "main"));
	expect(state.focusId).toBe(MAIN_CONVERSATION);
	expect(state.agent.model.modelId).toBe("main");
});

it("drops snapshots and events about a conversation it isn't showing, and keeps frames that name none", () => {
	const state = reduce(emptyState(), snapshot(1, "main"));
	reduce(state, snapshot(7, "elsewhere"));
	reduce(state, runStart(7));
	expect(state.agent.model.modelId).toBe("main");
	expect(state.busy).toBe(false);

	// An older server names no conversation: everything it sends is the main chat's.
	reduce(state, runStart(undefined));
	expect(state.busy).toBe(true);
	reduce(state, snapshot(undefined, "older"));
	expect(state.agent.model.modelId).toBe("older");

	// Focused elsewhere, the main chat's frames are the ones dropped.
	state.focusId = 7;
	reduce(state, snapshot(1, "main again"));
	expect(state.agent.model.modelId).toBe("older");
	reduce(state, snapshot(7, "thread"));
	expect(state.agent.model.modelId).toBe("thread");
	expect(state.focusId).toBe(7);
});

it("still takes frames about everything, whatever it shows", () => {
	const state = { ...emptyState(), focusId: 7 };
	reduce(state, { type: "approvals", pending: [{ id: "a" }] });
	reduce(state, { type: "notice", message: "hello" });
	reduce(state, { type: "runners", runners: [{ runnerId: "mac", hostname: "m", online: true, models: [] }] });
	expect(state.approvals).toEqual([{ id: "a" }]);
	expect(state.notices.map((n: { text: string }) => n.text)).toEqual(["hello"]);
	expect(state.runners).toHaveLength(1);
});
