import { describe, expect, it } from "vitest";
import { emptyState, explainFailure, reduce, transcript } from "../../public/app/state.js";

const user = (id: number, text = "do it") => ({ id, kind: "pi.user", conversationId: 1, model: [{ role: "user", content: text }] });
const errored = (id: number, errorMessage: string) => ({ id, kind: "pi.assistant", conversationId: 1, model: [{ role: "assistant", content: [], stopReason: "error", errorMessage }] });
const reply = (id: number) => ({ id, kind: "pi.assistant", conversationId: 1, model: [{ role: "assistant", content: [{ type: "text", text: "Done." }], stopReason: "stop" }] });
const failure = { taskId: 4, reason: "model_error", detail: "529 overloaded_error: Overloaded" };
const state = (entries: unknown[], more: object = {}) => ({ ...emptyState(), focusId: 1, entries, ...more }) as any;
const errors = (s: any) => transcript(s).filter((item: any) => item.kind === "error");

describe("explainFailure", () => {
	it.each([
		["529 overloaded_error: Overloaded", "The model is overloaded"],
		['{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}', "The model's usage limit is reached"],
		["400 Your credit balance is too low to access the API", "The provider account is out of credit"],
		["prompt is too long: 213000 tokens > 200000 maximum", "This chat is too long for the model"],
		["401 authentication_error: invalid x-api-key", "The provider refused the connection"],
		["Compaction failed: 529 Overloaded", "Couldn't shorten this chat"],
		["OpenAI is unavailable: no connected runner relays it (the Mac may be asleep)", "The computer this model runs through is offline"],
		["fetch failed", "The connection to the model dropped"],
		["something new", "Couldn't reply"],
	])("says what %s means, keeping its words", (detail, title) => {
		expect(explainFailure("model_error", detail)).toMatchObject({ title, text: detail });
	});
});

describe("the failure a chat ended on", () => {
	it("stands as a card with Retry, once, and an older one doesn't", () => {
		const s = state([user(1), errored(2, "fetch failed"), user(3), errored(4, failure.detail)], { runFailure: failure });
		expect(errors(s).map((item: any) => [item.title, item.latest, item.retry])).toEqual([
			["The connection to the model dropped", undefined, undefined],
			["The model is overloaded", true, true],
		]);
	});

	it("loses the card while a run goes, and once one answered", () => {
		expect(errors(state([user(1), errored(2, "x")], { runFailure: null, busy: true }))[0].latest).toBeUndefined();
		expect(errors(state([user(1), errored(2, "x"), reply(3)]))[0].latest).toBeUndefined();
	});

	it("marks no older error when the user stopped the last run", () => {
		expect(errors(state([user(1), errored(2, "x"), user(3)], { runFailure: { reason: "aborted" } }))[0].latest).toBeUndefined();
	});

	it("offers no Retry for a run the user's words didn't start", () => {
		for (const text of ['(The user approved "Push" in the app, after you had stopped waiting: x)', "(Passed on by Main from the user's chat.) Fix it"]) {
			const [item] = errors(state([user(1, text), errored(2, "x")], { runFailure: failure }));
			expect([item.latest, item.retry]).toEqual([true, undefined]);
		}
	});

	it("is said in the chat, not as a toast too; other failures still are", () => {
		let s = state([user(1)], { busy: true });
		const events = (list: unknown[]) => (s = reduce(s, { type: "events", conversationId: 1, events: list } as any));
		events([{ type: "auto_retry_start", attempt: 2, at: 0, errorMessage: "529 Overloaded" }]);
		expect(transcript(s).at(-1)).toMatchObject({ id: "retrying", text: "The model is overloaded. Trying again (attempt 2)…" });
		events([{ type: "auto_retry_end", attempt: 2 }]);
		expect(transcript(s).some((item: any) => item.id === "retrying")).toBe(false);
		events([{ type: "submission", record: { status: "unanswered", type: "continue", reason: "interrupted" } }, { type: "run_end", inputs: [] }]);
		expect(errors(s)).toMatchObject([{ title: "The reply was interrupted", latest: true, retry: true }]);
		expect(s.notices).toEqual([]);
		events([{ type: "submission", record: { status: "unanswered", type: "write", reason: "x", detail: "not written" } }]);
		expect(s.notices).toMatchObject([{ level: "error", text: "not written" }]);
	});
});
