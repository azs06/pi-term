import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { guardEmptyReply } from "../src/empty-reply.ts";
import type { HookApi } from "@earendil-works/pi-durable";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
const continuation = "Your last reply was empty. Continue the task, or answer the user.";
const requests: (readonly Message[])[] = [];
const prompted = () => requests.map((messages) => JSON.stringify(messages).includes(continuation));
let endOnly = false;
beforeEach(() => {
	endOnly = false;
	requests.length = 0;
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		const stream = models.streamSimple.bind(models);
		models.streamSimple = (model, request, options) => {
			requests.push(request.messages);
			if (!endOnly) return stream(model, request, options);
			const result = createAssistantMessageEventStream();
			void stream(model, request, options).result().then((reply) => result.end(reply));
			return result;
		};
		return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "faux", modelId: "chat" }, fallbacks: [] };
	});
});
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any) => Promise<T>) => Promise<T>;

/** Send a message in the main chat, wait for its run to end, and give how it ended and the model's messages in order. */
async function ask(name: string) {
	const stub = env.AGENT.get(env.AGENT.idFromName(name));
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "save it" }) })).json()) as { submissionId: string };
	const settled = (await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()) as { status: string; detail?: string };
	await inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
	const replies = await inside(stub, async (instance) => {
		const page = await instance.root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
		expect(JSON.stringify(page.items)).not.toContain(continuation);
		return (page.items as any[]).flatMap((entry) => entry.model ?? []).filter((message: any) => message.role === "assistant") as any[];
	});
	const said = replies.map((message) => ({ stop: message.stopReason as string, text: message.content.map((block: any) => block.text ?? "").join(""), error: message.errorMessage as string | undefined }));
	return { settled, said };
}

const list = () => fauxAssistantMessage([fauxToolCall("remind", { action: "list" })], { stopReason: "toolUse" });
const empty = () => fauxAssistantMessage([]);

describe("an empty reply after tool results", () => {
	it("is asked for again, not taken for the answer", async () => {
		faux.setResponses([list(), empty(), fauxAssistantMessage("Saved."), fauxAssistantMessage("not asked for")]);
		const { settled, said } = await ask("empty-reply-once");
		expect(settled.status).toBe("done");
		expect(said.map((each) => each.stop)).toEqual(["toolUse", "error", "stop"]);
		expect(said[1]!.error).toContain("empty reply");
		expect(said[2]!.text).toBe("Saved.");
		expect(prompted()).toEqual([false, false, true]);
		expect(requests[2]?.at(-1)).toMatchObject({ role: "user", content: continuation });
		expect(requests[2]?.at(-2)?.role).toBe("toolResult");
		expect(faux.getPendingResponseCount()).toBe(1);
	});

	it("lets the retry call the next tool and gives its result its own retry", async () => {
		faux.setResponses([list(), empty(), list(), empty(), fauxAssistantMessage("All done.")]);
		const { settled, said } = await ask("empty-two-rounds");
		expect(settled.status).toBe("done");
		expect(said.map((reply) => reply.stop)).toEqual(["toolUse", "error", "toolUse", "error", "stop"]);
		expect(said.at(-1)?.text).toBe("All done.");
		expect(prompted()).toEqual([false, false, true, false, true]);
	});

	it("counts thinking alone as empty", async () => {
		faux.setResponses([list(), fauxAssistantMessage([fauxThinking("hm"), fauxText(" \n")]), fauxAssistantMessage("Saved.")]);
		const { said } = await ask("empty-reply-thinking");
		expect(said.at(-1)!.text).toBe("Saved.");
	});

	it("ends the run with an error that says so when the second is empty too", async () => {
		faux.setResponses([list(), empty(), empty(), fauxAssistantMessage("not asked for")]);
		const { settled, said } = await ask("empty-reply-twice");
		expect(settled.status).toBe("unanswered");
		expect(said.map((each) => each.stop)).toEqual(["toolUse", "error", "error"]);
		expect(said[2]!.error).toContain("twice");
		expect(faux.getPendingResponseCount()).toBe(1);
	});

	it("still owes an answer after working and then reacting", async () => {
		faux.setResponses([list(), fauxAssistantMessage([fauxToolCall("react", { emoji: "👍" })], { stopReason: "toolUse" }), empty(), fauxAssistantMessage("No reminders.")]);
		const { settled, said } = await ask("empty-after-work-react");
		expect(settled.status).toBe("done");
		expect(said.at(-1)?.text).toBe("No reminders.");
		expect(prompted()).toEqual([false, false, false, true]);
	});

	it("is the answer after a reaction, which stands in for one", async () => {
		faux.setResponses([fauxAssistantMessage([fauxToolCall("react", { emoji: "👍" })], { stopReason: "toolUse" }), empty(), fauxAssistantMessage("not asked for")]);
		const { settled, said } = await ask("empty-reply-react");
		expect(settled.status).toBe("done");
		expect(said.map((each) => each.stop)).toEqual(["toolUse", "stop"]);
		expect(faux.getPendingResponseCount()).toBe(1);
	});
});

it("retries a direct empty answer before any tools", async () => {
	faux.setResponses([empty(), fauxAssistantMessage("Hello.")]);
	const { settled, said } = await ask("empty-first");
	expect(settled.status).toBe("done");
	expect(said.map((reply) => reply.stop)).toEqual(["error", "stop"]);
	expect(said.at(-1)?.text).toBe("Hello.");
	expect(requests[1]?.at(-1)).toMatchObject({ role: "user", content: continuation });
	expect(JSON.stringify(requests[1]?.find((message) => message.role === "user"))).toContain("save it");
	faux.setResponses([fauxAssistantMessage("Next.")]);
	await ask("empty-first");
	expect(prompted()).toEqual([false, true, false]);
});

it("leaves an ordinary provider retry unchanged", async () => {
	faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Provider returned an error: overloaded" }), fauxAssistantMessage("OK")]);
	const { settled } = await ask("ordinary-error");
	expect(settled.status).toBe("done");
	expect(prompted()).toEqual([false, false]);
});

it("recovers a stream finished with end(message) alone without replaying the tool", async () => {
	endOnly = true;
	faux.setResponses([list(), empty(), fauxAssistantMessage("Recovered.")]);
	const { settled, said } = await ask("empty-end-only");
	expect(settled.status).toBe("done");
	expect(said.map((reply) => reply.stop)).toEqual(["toolUse", "error", "stop"]);
	expect(said.at(-1)?.text).toBe("Recovered.");
});

it("keeps the retry limit when the Durable Object restarts during backoff", async () => {
	const fresh = () => env.AGENT.get(env.AGENT.idFromName("empty-restart"));
	const stub = fresh();
	faux.setResponses([list(), empty(), empty(), fauxAssistantMessage("not asked for")]);
	const { submissionId } = await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "save it" }) })).json<{ submissionId: string }>();
	const stops = () => inside(fresh(), async (instance) => {
		const page = await instance.root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
		return page.items.flatMap((entry: { model?: Message[] }) => entry.model?.map((m) => m.role === "assistant" ? m.stopReason : m.role) ?? []);
	});
	await expect.poll(stops, { interval: 20 }).toContain("error");
	// A graceful eviction waits for the retry. Force a restart while the first error is committed.
	await expect(runInDurableObject(stub, (_instance, state) => state.abort("restart during backoff"))).rejects.toThrow();
	expect(faux.getPendingResponseCount()).toBe(2);
	const outcome = await (await fresh().fetch(`https://agent/wait?submission=${submissionId}`)).json<{ status: string }>();
	expect(outcome.status).toBe("unanswered");
	expect(faux.getPendingResponseCount()).toBe(1);
	expect(requests[2]?.at(-1)).toMatchObject({ role: "user", content: continuation });
	expect((await stops()).filter((stop: string) => stop === "toolResult")).toHaveLength(1);
}, 20_000);

describe("which replies are owed", () => {
	const owedReply = async (messages: Message[]) => {
		const api = { entries: async () => ({ items: messages.toReversed().map((message) => ({ model: [message] })) }) } as unknown as HookApi;
		const reply = empty();
		await guardEmptyReply(reply, api, BACKGROUND_CONTEXT, () => true);
		return reply.stopReason === "error";
	};
	const call = (name: string, id: string) => fauxToolCall(name, {}, { id });
	const result = (name: string, id: string, isError = false): Message => ({ role: "toolResult", toolCallId: id, toolName: name, content: [], isError, timestamp: 0 });
	const user: Message = { role: "user", content: "go", timestamp: 0 };
	const system: Message = { role: "system", content: "", timestamp: 0 };

	it("recognizes tool results, direct messages and steers past system lines", async () => {
		const asked = fauxAssistantMessage([call("mcp", "1"), call("react", "2")], { stopReason: "toolUse" });
		expect(await owedReply([user, asked, result("mcp", "1"), result("react", "2"), system])).toBe(true);
		expect(await owedReply([user])).toBe(true);
		expect(await owedReply([user, asked, result("mcp", "1"), user])).toBe(true);
	});

	/** Rounds of one call each, as `[tool, what was said with it, whether it failed]`. */
	const after = (...rounds: [string, string?, boolean?][]) =>
		owedReply([user, ...rounds.flatMap(([name, text, isError], at) => [fauxAssistantMessage([...(text ? [fauxText(text)] : []), call(name, `${at}`)], { stopReason: "toolUse" }), result(name, `${at}`, isError)])]);

	it("lets housekeeping follow the answer without another word, unless it failed or nothing was said yet", async () => {
		expect(await after(["project_notes", "Done."])).toBe(false);
		expect(await after(["agent_notes", "Here it is."], ["agent_notes"])).toBe(false);
		expect(await after(["agent_notes", "Here it is."], ["agent_report"])).toBe(false);
		expect(await after(["project_notes", "Done.", true])).toBe(true);
		expect(await after(["project_notes"])).toBe(true);
		expect(await after(["mcp", "Saving it."])).toBe(true);
		// What was said with other work is no answer to it.
		expect(await after(["mcp", "Saving it."], ["project_notes"])).toBe(true);
	});

	it("takes a job's report or an agent's word on its run as the end, whatever else was called", async () => {
		const both = fauxAssistantMessage([call("mcp", "1"), call("job_report", "2")], { stopReason: "toolUse" });
		expect(await owedReply([user, both, result("mcp", "1"), result("job_report", "2")])).toBe(false);
		expect(await after(["run_outcome"])).toBe(false);
		expect(await after(["job_report", "", true])).toBe(true);
	});

	it("reports a blank output-limit stop without retrying", async () => {
		faux.setResponses([list(), fauxAssistantMessage([fauxThinking("long")], { stopReason: "length" }), fauxAssistantMessage("not asked for")]);
		const { settled, said } = await ask("empty-reply-length");
		expect(settled.status).toBe("unanswered");
		expect(said.at(-1)?.error).toContain("output limit");
		expect(faux.getPendingResponseCount()).toBe(1);
	});
});
