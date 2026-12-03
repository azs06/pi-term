import { watchEvents } from "../src/conversations/events.ts";
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { LiveDoc, UsageDoc } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { PURGE_PENDING_KEY, snippetOf } from "../src/conversations/conversations.ts";
import { cleanTitle, compactionThreshold } from "../src/conversations/watchers.ts";

// Threads, server side (docs/threads.md): the index, the routes, and what a thread's runs' ends do.

/**
 * "small": a window that holds a thread's tools and prompt with "hi" below the compaction threshold (70% of it; the faux
 * provider counts a first request twice, as input and cache write: ~12.8k), and not a long note too (its ~6k tokens, also
 * counted twice). At 18k with a ~3k note the two requests were nearly the same size, and ~100 tokens more of tools'
 * descriptions compacted after "hi".
 */
const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }, { id: "other" }, { id: "small", contextWindow: 20_000 }], tokensPerSecond: 200 });
/** The job model, which names chats; its own provider, so its answers never mix with the chat's. */
const titler = fauxProvider({ provider: "titler", models: [{ id: "haiku" }] });

beforeEach(() => {
	faux.setResponses([]);
	titler.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(titler.provider);
		return { models, model: { provider: "faux", modelId: "chat" }, jobModel: { provider: "titler", modelId: "haiku" } };
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

/** Wait for every run to end, and for what the threads' runs' ends started (titles, compactions). */
const settle = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => {
		for (let i = 0; i < 3; i++) {
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			await instance.threads.settled();
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
	});

const row = (stub: DurableObjectStub, id: number) => inside(stub, (instance) => instance.conversations.row(id));

describe("the conversation index", () => {
	it("pages a compacted chat's history as its snapshot's view has it: from the real store's head marker", async () => {
		const stub = agent("threads-history-compacted");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
		// Answers, the thread's title and the compaction's summary all come from here.
		faux.setResponses(Array.from({ length: 12 }, () => fauxAssistantMessage("## Goal\nAn answer.")));
		const ask = async (text: string) => {
			const submitted = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text });
			await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		};
		await ask("one ".repeat(40));
		await ask("two ".repeat(40));
		await settle(stub);
		const whole = () =>
			runInDurableObject(stub, async (instance) => {
				const inner = instance as unknown as { harness: Parameters<typeof watchEvents>[0] };
				const stream = await watchEvents(inner.harness, thread.id, BACKGROUND_CONTEXT);
				void stream.stop();
				return stream.snapshot.entries.map((entry) => ({ id: entry.id as unknown as number, head: entry.head as unknown as number | undefined }));
			});
		await runInDurableObject(stub, async (instance) => {
			const inner = instance as unknown as { threads: { keeping: Set<object> }; harness: { conversation(id: number, context: unknown): Promise<{ compact(options: undefined, context: unknown): Promise<unknown> }>; waitForTask(task: unknown, context: unknown): Promise<unknown> } };
			// Keep next to nothing, so these few short entries are worth a compaction.
			const keep = { tokens: 1 };
			inner.threads.keeping.add(keep);
			try {
				const conversation = await inner.harness.conversation(thread.id, BACKGROUND_CONTEXT);
				await inner.harness.waitForTask(await conversation.compact(undefined, BACKGROUND_CONTEXT), BACKGROUND_CONTEXT);
			} finally {
				inner.threads.keeping.delete(keep);
			}
		});
		await ask("three");
		await settle(stub);
		const view = await whole();
		// Compacted: the view starts with its marker, newer by id than what follows it.
		expect(view[0]!.head).toBeDefined();
		for (const before of [999999, ...view.map((entry) => entry.id), view[0]!.id + 1, 1]) {
			const page = await call(stub, `/conversations/${thread.id}/entries?before=${before}`);
			const marker = before === view[0]!.id ? [] : [view[0]!.id];
			const rest = before === view[0]!.id ? [] : view.slice(1).filter((entry) => entry.id < before).map((entry) => entry.id);
			expect(page.body.entries.map((e: { id: number }) => e.id), `before ${before}`).toEqual([...marker, ...rest]);
			expect(page.body.more).toBe(false);
		}
	});

	it("pages a chat's history before an entry, for any chat a client may open", async () => {
		const stub = agent("threads-history");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
		faux.setResponses([fauxAssistantMessage("First answer."), fauxAssistantMessage("Second answer.")]);
		for (const text of ["one", "two"]) {
			const submitted = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text });
			await call(stub, `/wait?submission=${submitted.body.submissionId}`);
		}
		await settle(stub);
		const all = await call(stub, `/conversations/${thread.id}/entries?before=999999`);
		expect(all.status).toBe(200);
		expect(all.body.more).toBe(false);
		const ids = all.body.entries.map((e: { id: number }) => e.id);
		expect(ids.length).toBeGreaterThanOrEqual(4);
		expect(JSON.stringify(all.body.entries)).toContain("Second answer.");
		// Before the last: the rest, oldest first.
		const before = await call(stub, `/conversations/${thread.id}/entries?before=${ids.at(-1)}`);
		expect(before.body.entries.map((e: { id: number }) => e.id)).toEqual(ids.slice(0, -1));
		// The main chat is 1; an unknown chat or a bad entry id is refused.
		expect((await call(stub, "/conversations/1/entries?before=5")).status).toBe(200);
		expect((await call(stub, "/conversations/987654/entries?before=5")).status).toBe(404);
		expect((await call(stub, `/conversations/${thread.id}/entries?before=x`)).status).toBe(400);
		expect((await call(stub, `/conversations/${thread.id}/entries?before=5`, "POST", {})).status).toBe(404);
	});

	it("creates, lists, renames, pins and deletes threads; a deleted one is gone from the list and can't be opened", async () => {
		const stub = agent("threads-crud");
		const first = await call(stub, "/conversations", "POST", { kind: "thread" });
		expect(first.status).toBe(201);
		// A new thread starts on the main chat's model, the one the picker shows.
		expect(first.body).toMatchObject({ kind: "thread", title: "", model: { provider: "faux", modelId: "chat" }, pinned: false, busy: false });
		const second = await call(stub, "/conversations", "POST", { kind: "thread", model: { provider: "faux", modelId: "other" }, thinkingLevel: "low" });
		expect(second.body).toMatchObject({ model: { provider: "faux", modelId: "other" }, thinkingLevel: "low" });
		expect((await call(stub, "/conversations", "POST", { kind: "nope" })).status).toBe(400);
		expect((await call(stub, "/conversations", "POST", { kind: "thread", model: { provider: "nope", modelId: "x" } })).body.error).toContain("not available");

		// Newest first; a pinned one above them.
		expect((await call(stub, "/conversations")).body.conversations.map((c: { id: number }) => c.id)).toEqual([second.body.id, first.body.id]);
		await call(stub, `/conversations/${first.body.id}`, "PATCH", { pinned: true, title: "  Trip   plans " });
		const listed = (await call(stub, "/conversations")).body.conversations;
		expect(listed.map((c: { id: number }) => c.id)).toEqual([first.body.id, second.body.id]);
		expect(listed[0]).toMatchObject({ title: "Trip plans", pinned: true });
		expect(await row(stub, first.body.id)).toMatchObject({ titleAuto: false });
		expect((await call(stub, `/conversations/${first.body.id}`, "PATCH", { title: " " })).status).toBe(400);

		// A thread's own model, set by name; the main chat keeps its.
		const configured = await call(stub, `/configure?conversation=${first.body.id}`, "POST", { model: { provider: "faux", modelId: "other" } });
		expect(configured.body.model).toEqual({ provider: "faux", modelId: "other" });
		expect((await call(stub, "/configure", "POST", {})).body.model).toEqual({ provider: "faux", modelId: "chat" });

		expect((await call(stub, `/conversations/${second.body.id}`, "DELETE")).body).toEqual({ deleted: true });
		expect((await call(stub, "/conversations")).body.conversations.map((c: { id: number }) => c.id)).toEqual([first.body.id]);
		expect((await call(stub, `/conversations/${second.body.id}`, "PATCH", { title: "x" })).status).toBe(404);
		// Deleting it again finishes a delete cut short (test/agents.test.ts), until the purge takes it.
		expect((await call(stub, `/conversations/${second.body.id}`, "DELETE")).body).toEqual({ deleted: true });
		expect((await call(stub, `/submit?conversation=${second.body.id}`, "POST", { text: "hi" })).status).toBe(404);
		// Queued for the purge (docs/threads.md §7); its rows stay until then.
		expect(await inside(stub, (_instance, state) => state.storage.kv.get(PURGE_PENDING_KEY))).toEqual([second.body.id]);
		expect(await row(stub, second.body.id)).toMatchObject({ deletedAt: expect.any(Number) });
		expect(await inside(stub, (instance) => [instance.parks(second.body.id), instance.parks(first.body.id), instance.parks(1)])).toEqual([false, true, true]);
		expect(await inside(stub, (instance) => [instance.conversationUrl(second.body.id), instance.conversationUrl(first.body.id), instance.conversationUrl(1)])).toEqual(["/", `/#c/${first.body.id}`, "/"]);
	});

	it("lets clients and routes reach the main chat and the user's threads only, never a helper's or job's conversation", async () => {
		const stub = agent("threads-narrow");
		const side = await inside(stub, async (instance) => {
			const conversation = await instance.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "chat" } } }, BACKGROUND_CONTEXT);
			return conversation.id as number;
		});
		expect((await call(stub, `/submit?conversation=${side}`, "POST", { text: "hi" })).status).toBe(404);
		expect((await call(stub, `/context?conversation=${side}`)).status).toBe(404);
		expect((await call(stub, "/context?conversation=main")).status).toBe(200);
		await expect(inside(stub, (instance) => instance.conversationFor(side))).rejects.toThrow("unknown conversation");
		expect(await inside(stub, async (instance) => (await instance.conversationFor(1)).id)).toBe(1);
	});
});

describe("a thread's runs", () => {
	it("answers in the thread, names it, indexes its words for search, and counts its spend as the thread's, leaving memory alone", async () => {
		const stub = agent("threads-run");
		const optchatRows = () =>
			inside(stub, (_instance, state) => {
				const tables = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'optchat_%'").toArray();
				return Object.fromEntries(tables.map(({ name }) => [name, state.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${name}`).one().n]));
			});
		const before = await optchatRows();
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });

		faux.setResponses([fauxAssistantMessage("Paris is the capital of France.")]);
		titler.setResponses([fauxAssistantMessage('Title: "France\'s capital city."')]);
		const submitted = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text: "What is the capital of France?" });
		expect(submitted.body.conversationId).toBe(thread.id);
		expect((await call(stub, `/wait?submission=${submitted.body.submissionId}`)).body.status).toBe("done");
		await settle(stub);

		expect(JSON.stringify((await call(stub, `/context?conversation=${thread.id}`)).body)).toContain("Paris is the capital");
		expect((await call(stub, "/context")).body).toEqual([]);
		const after = await row(stub, thread.id);
		expect(after).toMatchObject({ title: "France's capital city", titleAuto: true });
		expect(after.updatedAt).toBeGreaterThanOrEqual(after.createdAt);
		expect(after.indexedTo).toBeGreaterThan(0);
		expect(await inside(stub, (instance) => instance.threads.watching(thread.id))).toBe(false);

		const corpus = await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT role, text FROM pt_thread_text WHERE conversation_id = ? ORDER BY entry_id", thread.id).toArray());
		expect(corpus).toEqual([
			{ role: "user", text: "What is the capital of France?" },
			{ role: "assistant", text: "Paris is the capital of France." },
		]);
		const found = (await call(stub, "/conversations?q=PARIS")).body.results;
		expect(found).toEqual([expect.objectContaining({ conversationId: thread.id, title: "France's capital city", snippet: "Paris is the capital of France." })]);
		expect((await call(stub, "/conversations?q=berlin")).body.results).toEqual([]);

		// The thread's answer and its title are the thread's spend; nothing went to the main chat or memory.
		const usage = await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT source, model, conversation_id FROM usage_calls WHERE source != 'memory' ORDER BY model").toArray());
		expect(usage).toEqual([
			{ source: "thread", model: "faux/chat", conversation_id: thread.id },
			{ source: "thread", model: "titler/haiku", conversation_id: thread.id },
		]);
		expect(await optchatRows()).toEqual(before);

		// The user's own title is never replaced by a made one.
		await call(stub, `/conversations/${thread.id}`, "PATCH", { title: "Mine" });
		faux.setResponses([fauxAssistantMessage("Lyon is second.")]);
		const next = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text: "And the second city?" });
		await call(stub, `/wait?submission=${next.body.submissionId}`);
		await settle(stub);
		expect(await row(stub, thread.id)).toMatchObject({ title: "Mine" });
		expect((await call(stub, "/conversations?q=lyon")).body.results).toHaveLength(1);
	});

	it("keeps following a thread's run across a restart, and titles it from the first message when no model can", { timeout: 60_000 }, async () => {
		let stub = agent("threads-restart");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
		const asked = "Tell me about France and its capital city at great length, with all the history you know";
		faux.setResponses([fauxAssistantMessage("Paris has a long history. ".repeat(40)), fauxAssistantMessage("Paris, after the restart.")]);
		titler.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "no credit" })]);
		const { body } = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text: asked, requestId: "r1" });
		await new Promise((resolve) => setTimeout(resolve, 300)); // mid-stream
		await abortAllDurableObjects();
		stub = agent("threads-restart");

		// The alarm runs the interrupted request again; only the restored watcher sees the run end (no client is watching).
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect((await call(stub, `/wait?submission=${body.submissionId}`)).body.status).toBe("done");
		await settle(stub);
		expect(await row(stub, thread.id)).toMatchObject({ title: `${asked.slice(0, 59).trimEnd()}…` });
		const corpus = await inside(stub, (_instance, state) => state.storage.sql.exec<{ text: string }>("SELECT text FROM pt_thread_text WHERE conversation_id = ?", thread.id).toArray());
		expect(corpus.map((r) => r.text)).toContain("Paris, after the restart.");
	});

	it("compacts a thread whose last request came near its model's window, keeping what fits a small window", async () => {
		const stub = agent("threads-compact");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread", model: { provider: "faux", modelId: "small" } });
		const prompts: string[] = [];
		const answer = (text: string) => (context: unknown) => {
			prompts.push(JSON.stringify(context));
			return fauxAssistantMessage(text);
		};
		faux.setResponses([answer("Hello."), answer("Noted."), answer("## Goal\nRead a long note.")]);
		titler.setResponses([fauxAssistantMessage("Long note"), fauxAssistantMessage("Long note")]);
		// The whole chat is far below pi-durable's 20k kept word for word, which would leave nothing to summarize.
		for (const text of ["hi", `Here is a long note: ${"words to keep in mind ".repeat(1800)}`]) {
			const { body } = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text });
			await call(stub, `/wait?submission=${body.submissionId}`);
			await settle(stub);
		}
		// The third request was the summary, with the conversation's own model.
		expect(prompts).toHaveLength(3);
		expect(prompts[2]).toContain("context summarization assistant");
		const context = await inside(stub, async (instance) => {
			const conversation = await instance.harness.conversation(thread.id, BACKGROUND_CONTEXT);
			return (await conversation.context(BACKGROUND_CONTEXT)).entries.map((e: { kind: string; model?: { content?: unknown }[] }) => ({ kind: e.kind, text: JSON.stringify(e.model?.[0]?.content ?? "") }));
		});
		// The context starts at the summary now, and "hi" is behind it.
		expect(context[0].kind).toBe("pi.compaction");
		expect(context.some((e: { text: string }) => e.text.includes('"hi"'))).toBe(false);
		expect(await inside(stub, (instance) => instance.threads.keepRecentTokens())).toBe(20_000);
		// The answers are the thread's spend in the ledger; the summary's is in the thread's own totals (pi.usage) only,
		// since pi-durable's compaction has no response hook (docs/threads.md §6).
		expect(await inside(stub, (_instance, state) => state.storage.sql.exec("SELECT source FROM usage_calls WHERE model = 'faux/small'").toArray().map((r) => r.source))).toEqual(["thread", "thread"]);
		const totals = await inside(stub, (instance) => instance.harness.snapshot(UsageDoc, thread.id, BACKGROUND_CONTEXT));
		expect(Object.keys(totals.models)).toEqual(["faux/small"]);

		// A run's end handled again (after a restart) doesn't compact again over the same request.
		await inside(stub, async (instance) => instance.threads.compactIfLong(await instance.harness.conversation(thread.id, BACKGROUND_CONTEXT)));
		expect(prompts).toHaveLength(3);
	});

	it("keeps watching a run that starts while an idle thread's last run end is being handled", async () => {
		const stub = agent("threads-idle-race");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
		faux.setResponses([fauxAssistantMessage("Unseen."), fauxAssistantMessage(`A long answer. ${"More of it. ".repeat(80)}`)]);
		titler.setResponses([fauxAssistantMessage("Race")]);
		// A run nobody watched (sent past the watcher), then its end handled slowly.
		await inside(stub, async (instance) => {
			const conversation = await instance.harness.conversation(thread.id, BACKGROUND_CONTEXT);
			await conversation.submit({ type: "input", content: "first" }, BACKGROUND_CONTEXT);
			await conversation.waitForIdle(BACKGROUND_CONTEXT);
			const indexText = instance.conversations.indexText.bind(instance.conversations);
			let first = true;
			instance.conversations.indexText = async (c: unknown) => {
				if (first) {
					first = false;
					await new Promise((resolve) => setTimeout(resolve, 150));
				}
				return indexText(c);
			};
			void instance.threads.watch(thread.id);
		});
		const { body } = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text: "second" });
		expect((await call(stub, `/wait?submission=${body.submissionId}`)).body.status).toBe("done");
		await settle(stub);
		const corpus = await inside(stub, (_instance, state) => state.storage.sql.exec<{ text: string }>("SELECT text FROM pt_thread_text WHERE conversation_id = ? ORDER BY entry_id", thread.id).toArray());
		expect(corpus.map((r) => r.text)).toEqual(["first", "Unseen.", "second", expect.stringContaining("A long answer.")]);
		expect(await inside(stub, (instance) => instance.threads.watching(thread.id))).toBe(false);
	});

	it("handles at startup a run that ended before the instance before could handle its end", { timeout: 60_000 }, async () => {
		let stub = agent("threads-unhandled");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
		faux.setResponses([fauxAssistantMessage("Answered before the restart.")]);
		titler.setResponses([fauxAssistantMessage("Restart")]);
		// The run ends, and its end is never handled: the instance stops first.
		await inside(stub, (instance) => {
			instance.conversations.indexText = () => new Promise(() => {});
		});
		const { body } = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text: "Answer, then restart" });
		expect((await call(stub, `/wait?submission=${body.submissionId}`)).body.status).toBe("done");
		await abortAllDurableObjects();
		stub = agent("threads-unhandled");
		await call(stub, "/conversations");
		await settle(stub);
		const corpus = await inside(stub, (_instance, state) => state.storage.sql.exec<{ text: string }>("SELECT text FROM pt_thread_text WHERE conversation_id = ? ORDER BY entry_id", thread.id).toArray());
		expect(corpus.map((r) => r.text)).toEqual(["Answer, then restart", "Answered before the restart."]);
		expect(await row(stub, thread.id)).toMatchObject({ title: "Restart" });
		expect(await inside(stub, (instance) => instance.threads.watching(thread.id))).toBe(false);
	});
});

describe("a thread's run ends, raced", () => {
	/** Hold the first `indexText` until `instance.openIndex()`; record the pushed answers in `instance.pushed`. */
	const holdFirstIndex = (stub: DurableObjectStub) =>
		inside(stub, (instance) => {
			instance.pushed = [];
			instance.pushAnswer = async (conversationId: number, text: string) => void instance.pushed.push([conversationId, text]);
			const held = new Promise<void>((resolve) => {
				instance.openIndex = resolve;
			});
			const indexText = instance.conversations.indexText.bind(instance.conversations);
			let first = true;
			instance.conversations.indexText = async (c: unknown, upTo?: number) => {
				if (first) {
					first = false;
					await held;
				}
				return indexText(c, upTo);
			};
		});
	const pushed = (stub: DurableObjectStub) => inside(stub, (instance) => instance.pushed);

	it("pushes each run's own answer once, though the next run ends while the first one's end is handled", async () => {
		const stub = agent("threads-bounded");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
		faux.setResponses([fauxAssistantMessage("Answer A."), fauxAssistantMessage("Answer B.")]);
		titler.setResponses([fauxAssistantMessage("Bounded")]);
		await holdFirstIndex(stub);
		const a = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text: "A?" });
		await call(stub, `/wait?submission=${a.body.submissionId}`);
		const b = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text: "B?" });
		expect((await call(stub, `/wait?submission=${b.body.submissionId}`)).body.status).toBe("done");
		await inside(stub, (instance) => instance.openIndex());
		await settle(stub);
		expect(await pushed(stub)).toEqual([
			[thread.id, "Answer A."],
			[thread.id, "Answer B."],
		]);
		const after = await row(stub, thread.id);
		expect(after.handledTo).toBe(after.indexedTo);
	});

	it("pushes nothing for a thread deleted while its run's end is handled", async () => {
		const stub = agent("threads-deleted-push");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
		faux.setResponses([fauxAssistantMessage("Secret answer.")]);
		await holdFirstIndex(stub);
		const { body } = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text: "Tell me" });
		await call(stub, `/wait?submission=${body.submissionId}`);
		expect((await call(stub, `/conversations/${thread.id}`, "DELETE")).status).toBe(200);
		await inside(stub, (instance) => instance.openIndex());
		await settle(stub);
		expect(await pushed(stub)).toEqual([]);
		expect(await row(stub, thread.id)).toMatchObject({ handledTo: 0 });
	});

	it("handles again after a restart a run end whose compaction never started", { timeout: 60_000 }, async () => {
		let stub = agent("threads-checkpoint");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread", model: { provider: "faux", modelId: "small" } });
		faux.setResponses([fauxAssistantMessage("Hello."), fauxAssistantMessage("Noted."), fauxAssistantMessage("## Goal\nRead a long note.")]);
		titler.setResponses([fauxAssistantMessage("Long note")]);
		const hi = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text: "hi" });
		await call(stub, `/wait?submission=${hi.body.submissionId}`);
		await settle(stub);
		// The long note's run ends and is indexed, but the instance stops before its compaction starts.
		await inside(stub, (instance) => {
			instance.threads.compactIfLong = () => new Promise(() => {});
		});
		const note = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text: `Here is a long note: ${"words to keep in mind ".repeat(1800)}` });
		await call(stub, `/wait?submission=${note.body.submissionId}`);
		await new Promise((resolve) => setTimeout(resolve, 100));
		const before = await row(stub, thread.id);
		expect(before.indexedTo).toBeGreaterThan(before.handledTo);
		await abortAllDurableObjects();
		stub = agent("threads-checkpoint");
		await call(stub, "/conversations");
		await settle(stub);
		const kinds = await inside(stub, async (instance) => {
			const conversation = await instance.harness.conversation(thread.id, BACKGROUND_CONTEXT);
			return (await conversation.context(BACKGROUND_CONTEXT)).entries.map((e: { kind: string }) => e.kind);
		});
		expect(kinds[0]).toBe("pi.compaction");
		const after = await row(stub, thread.id);
		expect(after.handledTo).toBe(after.indexedTo);
	});

	it("starts one compaction for two run ends that both find the thread long", async () => {
		const stub = agent("threads-one-compaction");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread", model: { provider: "faux", modelId: "small" } });
		faux.setResponses([fauxAssistantMessage("Hello."), fauxAssistantMessage("Noted."), fauxAssistantMessage("## Goal\nRead a long note."), fauxAssistantMessage("## Goal\nAgain.")]);
		titler.setResponses([fauxAssistantMessage("Long note")]);
		// Both runs end without compacting; then two ends' compactions race over the long one.
		await inside(stub, (instance) => {
			instance.threads.compactIfLong = async () => {};
		});
		for (const text of ["hi", `Here is a long note: ${"words to keep in mind ".repeat(1800)}`]) {
			const { body } = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text });
			await call(stub, `/wait?submission=${body.submissionId}`);
			await settle(stub);
		}
		const compactions = await inside(stub, async (instance) => {
			delete instance.threads.compactIfLong; // the prototype's again
			const conversation = await instance.harness.conversation(thread.id, BACKGROUND_CONTEXT);
			await Promise.all([instance.threads.compactIfLong(conversation), instance.threads.compactIfLong(conversation)]);
			await instance.threads.settled();
			const page = await conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT);
			return page.items.filter((entry: { kind: string }) => entry.kind === "pi.compaction").length;
		});
		expect(compactions).toBe(1);
	});

	it("holds the run ends found at startup until every watcher is attached", async () => {
		const stub = agent("threads-held");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
		faux.setResponses([fauxAssistantMessage("Unseen.")]);
		titler.setResponses([fauxAssistantMessage("Held")]);
		await inside(stub, async (instance) => {
			// A run nobody watched, then a startup's restore.
			const conversation = await instance.harness.conversation(thread.id, BACKGROUND_CONTEXT);
			await conversation.submit({ type: "input", content: "first" }, BACKGROUND_CONTEXT);
			await conversation.waitForIdle(BACKGROUND_CONTEXT);
			await instance.threads.restore();
			await new Promise((resolve) => setTimeout(resolve, 100));
		});
		expect(await row(stub, thread.id)).toMatchObject({ handledTo: 0, indexedTo: 0 });
		await inside(stub, (instance) => instance.threads.release());
		await settle(stub);
		const after = await row(stub, thread.id);
		expect(after.handledTo).toBeGreaterThan(0);
		expect(after).toMatchObject({ title: "Held" });
	});
});

describe("a thread's run ends, across restarts and old builds", () => {
	it("adds handled_to to a table made before it existed, and checkpoints runs' ends with it", { timeout: 60_000 }, async () => {
		let stub = agent("threads-old-schema");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
		await inside(stub, (_instance, state) => state.storage.sql.exec("ALTER TABLE pt_conversations DROP COLUMN handled_to"));
		await abortAllDurableObjects();
		stub = agent("threads-old-schema");
		faux.setResponses([fauxAssistantMessage("Answered on the old table.")]);
		titler.setResponses([fauxAssistantMessage("Old table")]);
		const { body } = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text: "Still there?" });
		expect((await call(stub, `/wait?submission=${body.submissionId}`)).body.status).toBe("done");
		await settle(stub);
		const after = await row(stub, thread.id);
		expect(after.indexedTo).toBeGreaterThan(0);
		expect(after.handledTo).toBe(after.indexedTo);
	});

	it("marks a run's end handled only once its answer is pushed", async () => {
		const stub = agent("threads-push-first");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread" });
		faux.setResponses([fauxAssistantMessage("Pushed answer.")]);
		titler.setResponses([fauxAssistantMessage("Push first")]);
		// The push hangs until `instance.openPush()`.
		await inside(stub, (instance) => {
			instance.pushed = [];
			const held = new Promise<void>((resolve) => {
				instance.openPush = resolve;
			});
			instance.pushAnswer = async (conversationId: number, text: string) => {
				await held;
				instance.pushed.push([conversationId, text]);
			};
		});
		const { body } = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text: "Push it" });
		expect((await call(stub, `/wait?submission=${body.submissionId}`)).body.status).toBe("done");
		await new Promise((resolve) => setTimeout(resolve, 200)); // not settle: the run's end waits on the push
		const before = await row(stub, thread.id);
		expect(before.indexedTo).toBeGreaterThan(0);
		expect(before.handledTo).toBe(0);
		await inside(stub, (instance) => instance.openPush());
		await settle(stub);
		expect(await inside(stub, (instance) => instance.pushed)).toEqual([[thread.id, "Pushed answer."]]);
		const after = await row(stub, thread.id);
		expect(after.handledTo).toBe(after.indexedTo);
	});

	it("resumes after a restart a compaction that hadn't picked its cut, keeping what fits a small window", { timeout: 60_000 }, async () => {
		let stub = agent("threads-resumed-compaction");
		const { body: thread } = await call(stub, "/conversations", "POST", { kind: "thread", model: { provider: "faux", modelId: "small" } });
		const prompts: string[] = [];
		const answer = (text: string) => (context: unknown) => {
			prompts.push(JSON.stringify(context));
			return fauxAssistantMessage(text);
		};
		faux.setResponses([answer("Hello."), answer("Noted."), answer("## Goal\nRead a long note.")]);
		titler.setResponses([fauxAssistantMessage("Long note")]);
		// The compaction stops in its first phase (once it chose its cut, before it commits it): the instance stops there.
		let reached = false;
		const extension = CodingTools as { hooks?: unknown };
		extension.hooks = [
			{
				task: "pi.compaction",
				handlers: {
					beforeCompact: () => {
						reached = true;
						return new Promise(() => {});
					},
				},
			},
		];
		try {
			for (const text of ["hi", `Here is a long note: ${"words to keep in mind ".repeat(1800)}`]) {
				const { body } = await call(stub, `/submit?conversation=${thread.id}`, "POST", { text });
				await call(stub, `/wait?submission=${body.submissionId}`);
				if (text === "hi") await settle(stub);
			}
			for (let i = 0; i < 100 && !reached; i++) await new Promise((resolve) => setTimeout(resolve, 20));
			expect(reached).toBe(true);
		} finally {
			delete extension.hooks;
		}
		expect(prompts).toHaveLength(2);
		await abortAllDurableObjects();
		stub = agent("threads-resumed-compaction");
		await call(stub, "/conversations");
		await settle(stub);
		// The summary was asked for: the cut kept what fits the small window, not pi-durable's 20k, the whole chat.
		expect(prompts).toHaveLength(3);
		expect(prompts[2]).toContain("context summarization assistant");
		const kinds = await inside(stub, async (instance) => {
			const conversation = await instance.harness.conversation(thread.id, BACKGROUND_CONTEXT);
			return (await conversation.context(BACKGROUND_CONTEXT)).entries.map((e: { kind: string }) => e.kind);
		});
		expect(kinds[0]).toBe("pi.compaction");
		expect(await inside(stub, async (instance) => (await instance.harness.snapshot(LiveDoc, thread.id, BACKGROUND_CONTEXT))?.compactions ?? [])).toEqual([]);
		expect(await inside(stub, (instance) => instance.threads.keepRecentTokens())).toBe(20_000);
	});
});

describe("thread helpers", () => {
	it("compacts below the window less a reserve, or below a share of it for a small window", () => {
		expect(compactionThreshold(200_000)).toBe(140_000);
		expect(compactionThreshold(128_000)).toBe(80_000);
		expect(compactionThreshold(32_000)).toBe(22_400);
	});

	it("cleans a model's title", () => {
		expect(cleanTitle('Title: "Paris trip plans."\nmore')).toBe("Paris trip plans");
		expect(cleanTitle("**Fixing the build**")).toBe("Fixing the build");
		// Markdown inside the title, too: its words, never its marks.
		expect(cleanTitle("Planning the **Kyoto** trip with [Ana](https://x.example)")).toBe("Planning the Kyoto trip with Ana");
	});

	it("cuts a search snippet around the match, in words, or as written where only the formatting held it", () => {
		const long = `${"Some words before. ".repeat(12)}Then **Kyoto** plans.`;
		expect(snippetOf(long, "kyoto")).toContain("Then Kyoto plans.");
		// Only a link's address matches: the snippet is the words as written around it, the match in it.
		const linked = `${"Some words before. ".repeat(12)}See [the doc](https://docs.example/kyoto-trip).`;
		expect(snippetOf(linked, "kyoto-trip")).toContain("kyoto-trip");
	});
});
