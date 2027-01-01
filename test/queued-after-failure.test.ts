import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, it } from "vitest";
import { queueTiming, setAgentDepsFactory } from "../src/agent-do.ts";
import { WAITS_FOR_MAC } from "../src/runner/relay-provider.ts";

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
const REPORT = '[Background helper "x" finished. Its answer, for you to act on or pass to the user:]\n42';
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

	it("wait when only a helper's report does, and Retry takes it along", async () => {
		const stub = stubOf("queued-report");
		await inside(stub, async (instance) => {
			faux.setResponses([async () => (await send(instance, REPORT, "background-report:h1"), failed()), fauxAssistantMessage("It found 42.")] as never);
			await send(instance, "do it", "u1");
		});
		expect(await settled(stub)).toEqual({ busy: false, failure: "model_error", queued: 1 });
		expect(await retry(stub)).toBeUndefined();
		expect(await settled(stub)).toEqual({ busy: false, failure: undefined, queued: 0 });
		expect((await rows(stub)).slice(-2)).toEqual([`user:${REPORT}`, "answer:It found 42."]);
	});

	it("run with a report that waits before them, each in its own run", async () => {
		const stub = stubOf("queued-report-and-user");
		await inside(stub, async (instance) => {
			faux.setResponses([async () => (await send(instance, REPORT, "background-report:h1"), await send(instance, "and this", "u2"), failed()), fauxAssistantMessage("It found 42."), fauxAssistantMessage("This too.")] as never);
			await send(instance, "do it", "u1");
		});
		expect(await settled(stub)).toEqual({ busy: false, failure: undefined, queued: 0 });
		expect((await rows(stub)).slice(2)).toEqual(["failed:model_error", `user:${REPORT}`, "answer:It found 42.", "user:and this", "answer:This too."]);
	});

	it("wait after a failure the next run would meet again", async () => {
		const stub = stubOf("queued-waits-for-mac");
		await inside(stub, async (instance) => {
			faux.setResponses([async () => (await send(instance, "and this", "u2"), fauxAssistantMessage([], { stopReason: "error", errorMessage: `x is unavailable, and ${WAITS_FOR_MAC}` }))] as never);
			await send(instance, "do it", "u1");
		});
		expect(await settled(stub)).toEqual({ busy: false, failure: "model_error", queued: 1 });
	});

	it("are found after a restart that came before they ran, but not behind an old failure", { timeout: 60_000 }, async () => {
		for (const old of [false, true]) {
			const name = `queued-restart-${old}`;
			await inside(stubOf(name), async (instance) => {
				instance.queuedAfterFailure = async () => {};
				faux.setResponses([async () => (await send(instance, "and this", "u2"), failed())] as never);
				await send(instance, "do it", "u1");
				await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			});
			expect(await state(stubOf(name))).toEqual({ busy: false, failure: "model_error", queued: 1 });
			await abortAllDurableObjects();
			faux.setResponses([fauxAssistantMessage("This too.")]);
			queueTiming.missedMs = old ? -1 : 600_000;
			try {
				expect(await settled(stubOf(name))).toEqual(old ? { busy: false, failure: "model_error", queued: 1 } : { busy: false, failure: undefined, queued: 0 });
			} finally {
				queueTiming.missedMs = 600_000;
			}
		}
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

	it("run in an agent's chat as a new message of the user's would, and never start a held agent's own work", { timeout: 60_000 }, async () => {
		const stub = stubOf("queued-agent");
		const made = await stub.fetch("https://agent/agents", { method: "POST", body: JSON.stringify({ name: "Scout", avatar: "🔭", purpose: "Find ideas", model: { provider: "faux", modelId: "chat" }, extensions: [], dailyUsd: 0.5, runsPerDay: 1 }) });
		const { id, conversationId } = (await made.json()) as { id: string; conversationId: number };
		const queued = () =>
			inside(stub, async (instance) => {
				for (let i = 0; i < 2; i++) {
					await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
					await new Promise((resolve) => setTimeout(resolve, 300));
				}
				await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
				return ((await instance.harness.snapshot(InboxDoc, conversationId, BACKGROUND_CONTEXT)) as any)?.items.length ?? 0;
			});
		/** A run that fails with messages queued behind it (by request id), after `during`; then the queue is emptied. */
		const ask = async (behind: string[], during: (instance: any) => unknown = () => {}) => {
			await inside(stub, async (instance) => {
				const chat = await instance.harness.conversation(conversationId, BACKGROUND_CONTEXT);
				const say = (content: string, requestId: string) => chat.submit({ type: "input", content, requestId, whenBusy: "followUp" }, BACKGROUND_CONTEXT);
				faux.setResponses([
					async () => {
						for (const requestId of behind) await say("and this", requestId);
						await during(instance);
						return failed();
					},
					...behind.map(() => fauxAssistantMessage("This too.")),
				] as never);
				await say("do it", crypto.randomUUID());
				await instance.submitted(conversationId);
			});
			const left = await queued();
			await inside(stub, async (instance) => {
				for (const item of ((await instance.harness.snapshot(InboxDoc, conversationId, BACKGROUND_CONTEXT)) as any)?.items ?? []) await instance.harness.abortSubmission(item.id, BACKGROUND_CONTEXT);
			});
			return left;
		};
		const spend = (instance: any) => instance.usage.record({ at: Date.now(), source: "agent", model: "faux/chat", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 1, agentId: id, conversationId, id: crypto.randomUUID() });
		expect(await ask([crypto.randomUUID()])).toBe(0);
		// Over its limits, which don't hold the user (a limit on runs never does; one on spend only when they chose so).
		expect(await ask([crypto.randomUUID()], spend)).toBe(0);
		// The agent's own work is not started for it, first in the queue or alone.
		expect(await ask(["agent-msg:1", crypto.randomUUID()])).toBe(2);
		expect(await ask(["agent-msg:2"])).toBe(1);
		await inside(stub, async (instance) => instance.agents.setPause(id, "paused", "user"));
		expect(await ask([crypto.randomUUID()])).toBe(0);
		await inside(stub, async (instance) => instance.agentCaps.setHoldsUser(id, true));
		expect(await ask([crypto.randomUUID()])).toBe(1);
	});
});
