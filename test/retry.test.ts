import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { LiveDoc } from "@earendil-works/pi-durable";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";

// The app's Retry (ClientHub `retry`, AgentDO `retryRun`): a failed run goes on from where it stopped.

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

const idle = (stub: DurableObjectStub) => inside(stub, (instance) => instance.harness.waitForIdle(BACKGROUND_CONTEXT));
async function say(stub: DurableObjectStub, requestId = crypto.randomUUID() as string) {
	await inside(stub, (instance) => instance.root.submit({ type: "input", content: "do it", requestId }, BACKGROUND_CONTEXT));
	await idle(stub);
}
/** Retry as the socket's message does; what it was refused with, if it was. */
const retry = (stub: DurableObjectStub) =>
	inside(stub, (instance) =>
		instance.clients.onRetry(instance.root).then(
			() => undefined,
			(error: Error) => error.message,
		),
	);
const kinds = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => {
		const page = await instance.root.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
		return (page.items as any[]).filter((entry) => /^pi\.(user|assistant|tool-result)$/.test(entry.kind)).map((entry) => (entry.model?.[0]?.stopReason === "error" ? "error" : entry.kind.slice(3)));
	});
const stubOf = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));

describe("retry", () => {
	it("goes on from the failure with no second message, keeping the tool work done", async () => {
		const stub = stubOf("retry-continues");
		faux.setResponses([list(), failed(), fauxAssistantMessage("Done.")]);
		await say(stub);
		expect(await kinds(stub)).toEqual(["user", "assistant", "tool-result", "error"]);
		expect(await retry(stub)).toBeUndefined();
		await idle(stub);
		expect(await kinds(stub)).toEqual(["user", "assistant", "tool-result", "error", "assistant"]);
		expect(await retry(stub)).toBe("There is no failed reply to retry.");
	});

	it("can be asked for again when the retry fails too, and starts one run for two presses", async () => {
		const stub = stubOf("retry-again");
		faux.setResponses([failed(), failed(), fauxAssistantMessage("Done.")]);
		await say(stub);
		expect(await retry(stub)).toBeUndefined();
		await idle(stub);
		const answers = await inside(stub, (instance) => Promise.all([0, 1].map(() => instance.clients.onRetry(instance.root).then(() => "ok", (error: Error) => error.message))));
		expect(answers.filter((answer) => answer === "ok")).toHaveLength(1);
		await idle(stub);
		expect(await kinds(stub)).toEqual(["user", "error", "error", "assistant"]);
	});

	it.each(["agent-msg:1", "agent-tick:7:1", "agent-event:x:y", "approval:9", "machine-move:user:1:cloud:5", "session-task:coding_session:c1"])("refuses a run %s started", async (requestId) => {
		const stub = stubOf(`retry-refused-${requestId}`);
		faux.setResponses([failed(), fauxAssistantMessage("Not asked for.")]);
		await say(stub, requestId);
		expect(await retry(stub)).toContain("Only a reply to your own message");
		expect(await kinds(stub)).toEqual(["user", "error"]);
	});

	it.each(["telegram:5", "session-task:3f2a", "ask:3f2a", "mention:3f2a:a1"])("takes a run %s started", async (requestId) => {
		const stub = stubOf(`retry-taken-${requestId}`);
		faux.setResponses([failed(), fauxAssistantMessage("Done.")]);
		await say(stub, requestId);
		expect(await retry(stub)).toBeUndefined();
		await idle(stub);
		expect(await kinds(stub)).toEqual(["user", "error", "assistant"]);
	});

	it("stays untrusted, with its hosts, when the failed run was, through a second retry; the next message is clean", async () => {
		const stub = stubOf("retry-untrusted");
		const seen: (readonly [boolean, readonly string[] | undefined])[] = [];
		const look = (instance: any) => async () => void seen.push([await instance.untrusted("1"), (await instance.untrustedRun(1))?.hosts]);
		await inside(stub, async (instance) => {
			const see = look(instance);
			faux.setResponses([
				async () => (await instance.readIn("1", ["blog.example"]), await see(), failed()),
				async () => (await see(), list()),
				async () => (await see(), failed()),
				async () => (await see(), list()),
				async () => (await see(), fauxAssistantMessage("Done.")),
				async () => (await see(), fauxAssistantMessage("Clean.")),
			] as never);
		});
		await say(stub);
		expect(await retry(stub)).toBeUndefined();
		await idle(stub);
		expect(await retry(stub)).toBeUndefined();
		await idle(stub);
		await say(stub);
		expect(seen.map(([untrusted]) => untrusted)).toEqual([true, true, true, true, true, false]);
		// By a tool's time its hosts are known too.
		expect([seen[2], seen[4]].map((at) => at?.[1])).toEqual([["blog.example"], ["blog.example"]]);
		expect(await inside(stub, async (instance) => [...instance.ctx.storage.kv.list({ prefix: "scout-told-input:" })].length + [...instance.ctx.storage.kv.list({ prefix: "untrusted-run:" })].length)).toBe(0);
	});

	it("takes along the sandbox size and the tag the message came with", async () => {
		const stub = stubOf("retry-tags");
		faux.setResponses([failed(), failed(), fauxAssistantMessage("Done.")]);
		const sizes: unknown[] = [];
		await inside(stub, async (instance) => {
			const submission = await instance.root.submit({ type: "input", content: "build it", requestId: "u1" }, BACKGROUND_CONTEXT);
			instance.ctx.storage.kv.put(`sandbox-tag:${submission.id}`, { size: "large", at: Date.now() });
			instance.ctx.storage.kv.put(`mention-input:${submission.id}`, { ref: "r1", at: Date.now() });
		});
		await idle(stub);
		for (let i = 0; i < 2; i++) {
			await inside(stub, async (instance) => {
				await instance.clients.onRetry(instance.root);
				const live = (await instance.harness.snapshot(LiveDoc, instance.root.id, BACKGROUND_CONTEXT)) as any;
				const inputs = (live.run ?? live.runFailure).inputs;
				sizes.push((await instance.runTag(instance.root.id))?.tag.size ?? instance.ctx.storage.kv.get(`sandbox-tag:${inputs[0]}`)?.size, instance.mentionInputs(inputs));
			});
			await idle(stub);
		}
		expect(sizes).toEqual(["large", ["r1"], "large", ["r1"]]);
	});

	it("answers Telegram when the message came from there, once", async () => {
		const stub = stubOf("retry-telegram");
		const sent: string[] = [];
		const checking = fauxAssistantMessage([{ type: "text", text: "Let me check." }, fauxToolCall("remind", { action: "list" })], { stopReason: "toolUse" });
		faux.setResponses([checking, failed(), failed(), fauxAssistantMessage("The answer.")]);
		await inside(stub, async (instance) => {
			instance.telegram = { chatId: "5", send: async (text: string) => void sent.push(text) };
			await instance.telegramUpdate({ update_id: 5, message: { message_id: 1, date: 1, chat: { id: 5, type: "private" }, from: { id: 5 }, text: "hello" } });
		});
		await idle(stub);
		for (let i = 0; i < 2; i++) {
			expect(await retry(stub)).toBeUndefined();
			await idle(stub);
		}
		await expect.poll(() => sent).toEqual(["Let me check.", "The answer."]);
		expect(await inside(stub, async (instance) => [...instance.ctx.storage.kv.list({ prefix: "telegram-reply:" })])).toEqual([]);
	});

	it("keeps a newer size tagged in a message that was waiting", async () => {
		const stub = stubOf("retry-newer-tag");
		let size: unknown;
		await inside(stub, async (instance) => {
			// Left waiting, as after a failed run whose queued messages were not run (`queuedAfterFailure`).
			instance.queuedAfterFailure = async () => {};
			const tag = async (content: string, picked: string) => {
				const submission = await instance.root.submit({ type: "input", content, requestId: `u-${picked}`, whenBusy: "followUp" }, BACKGROUND_CONTEXT);
				instance.ctx.storage.kv.put(`sandbox-tag:${submission.id}`, { size: picked, at: Date.now() });
			};
			faux.setResponses([
				async () => (await tag("and this", "tiny"), failed()),
				async () => ((size = (await instance.pickedSize(instance.root.id))?.size), fauxAssistantMessage("Done.")),
			] as never);
			await tag("build it", "large");
		});
		await idle(stub);
		expect(await retry(stub)).toBeUndefined();
		await idle(stub);
		expect(size).toBe("tiny");
	});

	it("isn't there for a run the user stopped", async () => {
		const stub = stubOf("retry-stopped");
		await inside(stub, async (instance) => {
			// Not waited for inside the answer it stops.
			faux.setResponses([async () => (void instance.root.abort(BACKGROUND_CONTEXT), await new Promise((resolve) => setTimeout(resolve, 100)), fauxAssistantMessage("Late."))] as never);
			await instance.root.submit({ type: "input", content: "do it", requestId: "u1" }, BACKGROUND_CONTEXT);
		});
		await idle(stub);
		expect(await inside(stub, async (instance) => ((await instance.harness.snapshot(LiveDoc, instance.root.id, BACKGROUND_CONTEXT)) as any).runFailure?.reason)).toBe("aborted");
		expect(await retry(stub)).toBe("There is no failed reply to retry.");
	});

	it("doesn't retry another run that failed while it was being checked", async () => {
		const stub = stubOf("retry-moved-on");
		faux.setResponses([failed(), failed(), fauxAssistantMessage("Never.")]);
		await say(stub);
		const refused = await inside(stub, async (instance) => {
			const real = instance.harness.submission.bind(instance.harness);
			let once = true;
			instance.harness.submission = async (...args: unknown[]) => {
				const found = await real(...args);
				if (once) {
					once = false;
					await instance.root.submit({ type: "input", content: "from an agent", requestId: "agent-msg:99" }, BACKGROUND_CONTEXT);
					await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
				}
				return found;
			};
			try {
				return await instance.clients.onRetry(instance.root).then(() => undefined, (error: Error) => error.message);
			} finally {
				instance.harness.submission = real;
			}
		});
		await idle(stub);
		expect(refused).toBe("This chat has moved on. Send a message to continue.");
		expect(await kinds(stub)).toEqual(["user", "error", "user", "error"]);
	});

	it("is refused, not started on nothing, when the chat is trimmed while it is being checked", async () => {
		const stub = stubOf("retry-trimmed");
		faux.setResponses([failed(), fauxAssistantMessage("Never.")]);
		await say(stub);
		const refused = await inside(stub, async (instance) => {
			const real = instance.harness.submission.bind(instance.harness);
			instance.harness.submission = async (...args: unknown[]) => {
				await instance.root.commit((tx: any) => tx.appendEntry(instance.root.id, { kind: "pt.memory-head", head: "self" }), BACKGROUND_CONTEXT);
				return real(...args);
			};
			try {
				return await instance.clients.onRetry(instance.root).then(() => undefined, (error: Error) => error.message);
			} finally {
				instance.harness.submission = real;
			}
		});
		await idle(stub);
		expect(refused).toBe("This reply can't be picked up again. Send a message to continue.");
		expect(await kinds(stub)).toEqual(["user", "error"]);
	});

	it("answers every chat whose tag the failed run had taken", async () => {
		const stub = stubOf("retry-two-tags");
		const refs = await inside(stub, async (instance) => {
			const tag = async (content: string, ref: string, whenBusy?: string) => {
				const submission = await instance.root.submit({ type: "input", content, requestId: `mention:${ref}`, ...(whenBusy && { whenBusy }) }, BACKGROUND_CONTEXT);
				instance.ctx.storage.kv.put(`mention-input:${submission.id}`, { ref, at: Date.now() });
			};
			faux.setResponses([async () => (await tag("two", "r2:main", "steer"), list()), failed(), failed(), fauxAssistantMessage("Done.")] as never);
			await tag("one", "r1:main");
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			const seen: string[][] = [];
			for (let i = 0; i < 2; i++) {
				await instance.clients.onRetry(instance.root);
				const live = (await instance.harness.snapshot(LiveDoc, instance.root.id, BACKGROUND_CONTEXT)) as any;
				seen.push(instance.mentionInputs((live.run ?? live.runFailure).inputs));
				await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			}
			return seen;
		});
		expect(refs).toEqual([["r1:main", "r2:main"], ["r1:main", "r2:main"]]);
	});
});
