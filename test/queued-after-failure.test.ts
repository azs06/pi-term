import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";

// A run that ends without an answer while messages wait behind it (AgentDO `queuedAfterFailure`).

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });
beforeEach(() => {
	faux.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "faux", modelId: "chat" }, fallbacks: [] };
	});
});
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any) => Promise<T>) => Promise<T>;
const failed = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "invalid_request_error: no" });
const list = () => fauxAssistantMessage([fauxToolCall("remind", { action: "list" })], { stopReason: "toolUse" });
const stubOf = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const idle = (stub: DurableObjectStub) => inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
const state = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => {
		const live = (await instance.harness.snapshot(LiveDoc, instance.root.id, BACKGROUND_CONTEXT)) as any;
		const inbox = (await instance.harness.snapshot(InboxDoc, instance.root.id, BACKGROUND_CONTEXT)) as any;
		return { busy: live?.run !== undefined, failure: live?.runFailure?.reason as string | undefined, queued: (inbox?.items ?? []).length as number };
	});
/** Settled: nothing runs, and nothing waits that is about to. */
const settled = async (stub: DurableObjectStub) => {
	await idle(stub);
	await new Promise((resolve) => setTimeout(resolve, 300));
	await idle(stub);
	return state(stub);
};
const rows = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => {
		const page = await instance.root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
		return (page.items as any[])
			.filter((entry) => /^pi\.(user|assistant)$|^pt\.run-failure$/.test(entry.kind))
			.map((entry) => (entry.kind === "pt.run-failure" ? `failed:${entry.data.reason}` : entry.model?.[0]?.stopReason === "error" ? "error" : entry.kind === "pi.user" ? `user:${entry.model[0].content}` : entry.model[0].stopReason === "toolUse" ? "tools" : `answer:${entry.model[0].content[0].text}`));
	});
const send = (instance: any, content: string, requestId: string) => instance.root.submit({ type: "input", content, requestId, whenBusy: "followUp" }, BACKGROUND_CONTEXT);
const retry = (stub: DurableObjectStub) => inside(stub, (instance) => instance.clients.onRetry(instance.root).then(() => undefined, (error: Error) => error.message));

describe("messages queued behind a failed run", () => {
	it("are answered after a run that reached its step limit", async () => {
		const stub = stubOf("queued-step-limit");
		let seen = "";
		await inside(stub, async (instance) => {
			await instance.root.configure({ maxTurns: 2 }, BACKGROUND_CONTEXT);
			faux.setResponses([async () => (await send(instance, "and this", "u2"), list()), list(), async (context: any) => ((seen = JSON.stringify(context.messages)), fauxAssistantMessage("This too."))] as never);
			await send(instance, "do it", "u1");
		});
		expect(await settled(stub)).toEqual({ busy: false, failure: undefined, queued: 0 });
		expect(await rows(stub)).toEqual(["user:do it", "tools", "tools", "failed:turn_limit", "user:and this", "answer:This too."]);
		// The failure's row adds nothing to what the model reads (Main's own view of the turns before, and the message).
		for (const words of ["do it", "and this"]) expect(seen).toContain(words);
		expect(seen).not.toContain("turn_limit");
	});

	it("are each tried once when the model fails every time, and the last failure can be retried", async () => {
		const stub = stubOf("queued-model-down");
		await inside(stub, async (instance) => {
			faux.setResponses([async () => (await send(instance, "two", "u2"), await send(instance, "three", "u3"), failed()), failed(), failed(), fauxAssistantMessage("Back.")] as never);
			await send(instance, "one", "u1");
		});
		expect(await settled(stub)).toEqual({ busy: false, failure: "model_error", queued: 0 });
		expect(await rows(stub)).toEqual(["user:one", "error", "failed:model_error", "user:two", "error", "failed:model_error", "user:three", "error"]);
		expect(await retry(stub)).toBeUndefined();
		expect((await settled(stub)).failure).toBeUndefined();
	});

	it("a helper's report that waited runs by itself, so a retry never takes it along", async () => {
		const stub = stubOf("queued-report");
		await inside(stub, async (instance) => {
			faux.setResponses([async () => (await send(instance, '[Background helper "x" finished. Its answer, for you to act on or pass to the user:]\n42', "background-report:h1"), failed()), fauxAssistantMessage("It found 42.")] as never);
			await send(instance, "do it", "u1");
		});
		expect(await settled(stub)).toEqual({ busy: false, failure: undefined, queued: 0 });
		expect((await rows(stub)).at(-1)).toBe("answer:It found 42.");
	});
	it("wait after a run the user stopped", async () => {
		const stub = stubOf("queued-stopped");
		await inside(stub, async (instance) => {
			const kept = () => instance.root.submit({ type: "input", content: "from an agent", requestId: "agent-msg:1", whenBusy: "followUp", onAbort: "keep" }, BACKGROUND_CONTEXT);
			// Not waited for inside the answer it stops.
			faux.setResponses([async () => (await kept(), void instance.root.abort(BACKGROUND_CONTEXT), await new Promise((resolve) => setTimeout(resolve, 100)), fauxAssistantMessage("Late."))] as never);
			await send(instance, "do it", "u1");
		});
		expect(await settled(stub)).toEqual({ busy: false, failure: "aborted", queued: 1 });
	});

	it("are answered in an agent's chat, and wait while the agent is paused", async () => {
		const stub = stubOf("queued-agent");
		const made = await stub.fetch("https://agent/agents", { method: "POST", body: JSON.stringify({ name: "Scout", avatar: "🔭", purpose: "Find ideas", model: { provider: "faux", modelId: "chat" }, extensions: [] }) });
		const { id, conversationId } = (await made.json()) as { id: string; conversationId: number };
		const queued = () =>
			inside(stub, async (instance) => {
				await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
				await new Promise((resolve) => setTimeout(resolve, 300));
				await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
				return ((await instance.harness.snapshot(InboxDoc, conversationId, BACKGROUND_CONTEXT)) as any)?.items.length ?? 0;
			});
		const ask = (pause: boolean) =>
			inside(stub, async (instance) => {
				const chat = await instance.harness.conversation(conversationId, BACKGROUND_CONTEXT);
				const say = (content: string) => chat.submit({ type: "input", content, requestId: crypto.randomUUID(), whenBusy: "followUp" }, BACKGROUND_CONTEXT);
				faux.setResponses([async () => (await say("and this"), pause && instance.agents.setPause(id, "paused", "user"), failed()), fauxAssistantMessage("This too.")] as never);
				await say("do it");
				await instance.submitted(conversationId);
			});
		await ask(false);
		expect(await queued()).toBe(0);
		await ask(true);
		expect(await queued()).toBe(1);
	});
});
