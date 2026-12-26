import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { owedReply } from "../src/empty-reply.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
beforeEach(() => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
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
		expect(faux.getPendingResponseCount()).toBe(1);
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

	it("is the answer after a reaction, which stands in for one", async () => {
		faux.setResponses([fauxAssistantMessage([fauxToolCall("react", { emoji: "👍" })], { stopReason: "toolUse" }), empty(), fauxAssistantMessage("not asked for")]);
		const { settled, said } = await ask("empty-reply-react");
		expect(settled.status).toBe("done");
		expect(said.map((each) => each.stop)).toEqual(["toolUse", "stop"]);
		expect(faux.getPendingResponseCount()).toBe(1);
	});
});

describe("which replies are owed", () => {
	const call = (name: string, id: string) => fauxToolCall(name, {}, { id });
	const result = (name: string, id: string, isError = false): Message => ({ role: "toolResult", toolCallId: id, toolName: name, content: [], isError, timestamp: 0 });
	const user: Message = { role: "user", content: "go", timestamp: 0 };
	const system: Message = { role: "system", content: "", timestamp: 0 };

	it("is a reply to tool results, past the system's lines, and not to a message", () => {
		const asked = fauxAssistantMessage([call("mcp", "1"), call("react", "2")], { stopReason: "toolUse" });
		expect(owedReply([user, asked, result("mcp", "1"), result("react", "2"), system])).toBe(`${asked.timestamp}:2`);
		expect(owedReply([user])).toBeUndefined();
		expect(owedReply([user, asked, result("mcp", "1"), user])).toBeUndefined();
	});

	/** Rounds of one call each, as `[tool, what was said with it, whether it failed]`. */
	const after = (...rounds: [string, string?, boolean?][]) =>
		owedReply([user, ...rounds.flatMap(([name, text, isError], at) => [fauxAssistantMessage([...(text ? [fauxText(text)] : []), call(name, `${at}`)], { stopReason: "toolUse" }), result(name, `${at}`, isError)])]);

	it("lets housekeeping follow the answer without another word, unless it failed or nothing was said yet", () => {
		expect(after(["project_notes", "Done."])).toBeUndefined();
		expect(after(["agent_notes", "Here it is."], ["agent_notes"])).toBeUndefined();
		expect(after(["agent_notes", "Here it is."], ["agent_report"])).toBeUndefined();
		expect(after(["project_notes", "Done.", true])).toBeDefined();
		expect(after(["project_notes"])).toBeDefined();
		expect(after(["mcp", "Saving it."])).toBeDefined();
		// What was said with other work is no answer to it.
		expect(after(["mcp", "Saving it."], ["project_notes"])).toBeDefined();
	});

	it("takes a job's report or an agent's word on its run as the end, whatever else was called", () => {
		const both = fauxAssistantMessage([call("mcp", "1"), call("job_report", "2")], { stopReason: "toolUse" });
		expect(owedReply([user, both, result("mcp", "1"), result("job_report", "2")])).toBeUndefined();
		expect(after(["run_outcome"])).toBeUndefined();
		expect(after(["job_report", "", true])).toBeDefined();
	});

	it("leaves a reply cut off at the output limit as it is", async () => {
		faux.setResponses([list(), fauxAssistantMessage([fauxThinking("long")], { stopReason: "length" }), fauxAssistantMessage("not asked for")]);
		const { settled, said } = await ask("empty-reply-length");
		expect(settled.status).toBe("done");
		expect(said.map((each) => each.stop)).toEqual(["toolUse", "length"]);
	});
});
