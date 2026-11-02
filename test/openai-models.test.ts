import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { compactorFrom, createAgentDeps, MODEL_CHOICES } from "../src/agent-do.ts";
import { callFrom } from "../src/usage/ledger.ts";

const workerDeps = (env: object) => createAgentDeps(env as Parameters<typeof createAgentDeps>[0]);

afterEach(() => vi.unstubAllGlobals());

/** A Responses API stream that answers `text`, as api.openai.com sends it. */
function responsesStream(text: string): Response {
	const item = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
	const response = { id: "resp_1", object: "response", status: "completed", model: "gpt-6-luna", output: [item], usage: { input_tokens: 1000, output_tokens: 20, total_tokens: 1020, input_tokens_details: { cached_tokens: 0 } } };
	const events = [
		{ type: "response.created", response: { ...response, status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
		{ type: "response.content_part.added", output_index: 0, content_index: 0, item_id: "msg_1", part: { type: "output_text", text: "", annotations: [] } },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_1", delta: text },
		{ type: "response.output_text.done", output_index: 0, content_index: 0, item_id: "msg_1", text },
		{ type: "response.content_part.done", output_index: 0, content_index: 0, item_id: "msg_1", part: item.content[0] },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response },
	];
	const body = events.map((event, n) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: n })}\n\n`).join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

it("serves OpenAI's API models only with OPENAI_API_KEY, apart from the Mac's `openai`", () => {
	expect(workerDeps({}).models.getModel("openai-api", "gpt-6-luna")).toBeUndefined();
	const { models } = workerDeps({ OPENAI_API_KEY: "sk-test" });
	const luna = models.getModel("openai-api", "gpt-6-luna");
	expect(luna).toMatchObject({ provider: "openai-api", api: "openai-responses", baseUrl: "https://api.openai.com/v1", input: ["text", "image"] });
	// Every model is stamped with the new id: a reply carries its model's provider, and `openai` would count as the Mac's.
	for (const id of ["gpt-6.1-sol", "gpt-6-luna", "gpt-5.6-luna", "o3"]) expect(models.getModel("openai-api", id)?.provider, id).toBe("openai-api");
	// The relayed `openai` provider is the Durable Object's to add, not this registry's.
	expect(models.getModel("openai", "gpt-6-luna")).toBeUndefined();
	for (const choice of MODEL_CHOICES.filter((each) => each.provider === "openai-api")) expect(models.getModel(choice.provider, choice.modelId), choice.modelId).toBeDefined();
});

it("streams a reply with the key, stamped `openai-api`, which Usage bills", async () => {
	const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => responsesStream("Hello from the API."));
	vi.stubGlobal("fetch", fetcher);
	const { models } = workerDeps({ OPENAI_API_KEY: "sk-test" });
	const model = models.getModel("openai-api", "gpt-6-luna")!;
	const reply = (await models.streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: 1 }] }).result()) as AssistantMessage;
	expect(reply.errorMessage).toBeUndefined();
	expect(reply).toMatchObject({ provider: "openai-api", model: "gpt-6-luna", stopReason: "stop", content: [{ type: "text", text: "Hello from the API." }] });
	const [url, init] = fetcher.mock.calls[0];
	expect(String(url)).toBe("https://api.openai.com/v1/responses");
	expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-test");
	// Billed at the API price, not counted as the Mac's free login.
	const call = callFrom(reply, "chat", 0, (provider) => provider === "openai" || provider === "openai-codex");
	expect(call).toMatchObject({ model: "openai-api/gpt-6-luna", input: 1000, output: 20 });
	expect(call?.cost).toBeCloseTo((1000 * 0.1 + 20 * 0.5) / 1e6, 10);
	expect(call?.listCost).toBeUndefined();
});

it("takes an `openai-api` model as the compactor once the key is set", () => {
	const wanted = { COMPACTOR_MODEL: "openai-api/gpt-6-luna" };
	expect(compactorFrom(wanted, workerDeps({ OPENAI_API_KEY: "sk-test" }).models).compactor).toEqual({ provider: "openai-api", modelId: "gpt-6-luna" });
	vi.spyOn(console, "error").mockImplementation(() => {});
	expect(compactorFrom(wanted, workerDeps({}).models).compactor).toEqual({ provider: "deepseek", modelId: "deepseek-flash" });
});
