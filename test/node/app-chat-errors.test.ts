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
		["No API key for provider: deepseek", "The provider refused the connection"],
		["Provider is not configured: deepseek", "The provider refused the connection"],
		["Compaction failed: 529 Overloaded", "Couldn't shorten this chat"],
		["OpenAI is unavailable: no connected runner relays it (the Mac may be asleep)", "The computer this model runs through is offline"],
		["fetch failed", "The connection to the model dropped"],
		["something new", "Couldn't reply"],
		["input length and `max_tokens` exceed context limit: 190000 + 32000 > 200000", "This chat is too long for the model"],
		["The input token count (1200000) exceeds the maximum number of tokens allowed", "This chat is too long for the model"],
		["This model's maximum prompt length is 131072", "This chat is too long for the model"],
		["exceeded model token limit: 262144", "This chat is too long for the model"],
		["429 You exceeded your current quota, please check your plan and billing details. Please retry in 36s", "The model's usage limit is reached"],
		['429 {"code":"insufficient_quota","message":"You exceeded your current quota, please check your plan and billing details"}', "The provider account is out of credit"],
		['429 {\n  "error": {\n    "code": "insufficient_quota"\n  }\n}', "The provider account is out of credit"],
		["Too many tokens, please wait before trying again", "The model's usage limit is reached"],
		["Provider is not configured: deepseek (also tried: openai/x: no connected runner relays it (the Mac may be asleep))", "The computer this model runs through is offline"],
		["No model could answer: anthropic/x: 529 Overloaded; deepseek/y: 401 unauthorized", "The model is overloaded"],
		["529 Overloaded (also tried: openai/x: something new)", "The model is overloaded"],
	])("says what %s means, keeping its words", (detail, title) => {
		expect(explainFailure("model_error", detail)).toMatchObject({ title, text: detail });
	});

	it("doesn't blame the key for a refusal that may be the account's (a 403 with a good key)", () => {
		for (const detail of ["403 permission_error: this model is not available on your plan", "Provider is not configured: deepseek"]) {
			expect(explainFailure("model_error", detail).hint).toBe("Its key or sign-in may be missing or wrong, or the account can't use this model. Pick another model.");
		}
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

	it("keeps a line for a run the messages queued behind it went on from, once", () => {
		const left = (id: number, reason: string, detail?: string) => ({ id, kind: "pt.run-failure", conversationId: 1, data: { reason, detail } });
		const s = state([user(1), left(2, "turn_limit", "200 turns"), user(3), errored(4, "fetch failed"), left(5, "model_error", "fetch failed"), user(6), reply(7)]);
		expect(errors(s).map((item: any) => [item.title, item.latest])).toEqual([
			["The task reached its step limit", undefined],
			["The connection to the model dropped", undefined],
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
		for (const text of ['(The user approved "Push" in the app, after you had stopped waiting: x)', "(Passed on by Main from the user's chat.) Fix it", '[Background helper "x" finished] ok', '[Event "push" from GitHub (1), received now. Not from the user]']) {
			const [item] = errors(state([user(1, text), errored(2, "x")], { runFailure: failure }));
			expect([item.latest, item.retry]).toEqual([true, undefined]);
		}
	});

	it("keeps Retry past a divider inside the run, and when the run's message isn't loaded; a new context ends it", () => {
		const compaction = { id: 2, kind: "pi.compaction", conversationId: 1 };
		const reset = { id: 2, kind: "pi.reset", conversationId: 1 };
		const other = { ...reply(2), model: [{ ...reply(2).model[0], provider: "a", model: "x" }] };
		const changed = { ...errored(3, "x"), model: [{ ...errored(3, "x").model[0], provider: "b", model: "y" }] };
		expect(errors(state([user(1), compaction, errored(3, "x")], { runFailure: failure }))[0].retry).toBe(true);
		expect(errors(state([user(1), other, changed], { runFailure: failure }))[0].retry).toBe(true);
		expect(errors(state([errored(3, "x")], { runFailure: failure, earlier: true }))[0].retry).toBe(true);
		expect(errors(state([errored(3, "x")], { runFailure: failure }))[0].retry).toBeUndefined();
		expect(errors(state([user(1), reset, errored(3, "x")], { runFailure: failure }))[0].retry).toBeUndefined();
		expect(errors(state([user(1, "(The user asked in the app to move this chat to cloud. Call use_machine)"), errored(3, "x")], { runFailure: failure }))[0].retry).toBeUndefined();
	});

	it.each([1, 7])("keeps Retry and the cut-off hint past a tagged agent's answer (chat %i)", (conversationId) => {
		const answer = { id: 2, kind: "pt.mention-answer", conversationId, data: { ref: "r:a1", agentId: "a1", name: "Scout", text: "Here.", at: 1 } };
		const at = (entries: any[], extra = {}) => errors({ ...state(entries.map((entry) => ({ ...entry, conversationId })), extra), focusId: conversationId });
		expect(at([user(1), answer, errored(3, "x")], { runFailure: failure })[0].retry).toBe(true);
		const cut = { ...reply(2), model: [{ ...reply(2).model[0], stopReason: "length" }] };
		expect(at([user(1), cut, { ...answer, id: 3 }])[0].latest).toBe(true);
	});

	it("says what to do after a reply cut off at the output limit, until the user goes on", () => {
		const cut = { ...reply(2), model: [{ ...reply(2).model[0], stopReason: "length" }] };
		expect(errors(state([user(1), cut]))).toMatchObject([{ title: "The reply was cut off", latest: true }]);
		expect(errors(state([user(1), cut]))[0].retry).toBeUndefined();
		expect(errors(state([user(1), cut, user(3), reply(4)]))[0].latest).toBeUndefined();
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
