import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, LiveDoc, UsageDoc } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { compactionByModel, compactsAt, MAX_STEPS } from "../src/conversations/compaction.ts";
import { type AgentEvent, watchEvents } from "../src/conversations/events.ts";
import { userReaction } from "../src/reactions.ts";

/**
 * "small" compacts at 28k tokens (70% of its window) and keeps 10k word for word. The faux provider counts four
 * characters a token, and a first request twice (as input and as cache write): a thread's prompt and tools with a short
 * message come to ~13k, and LONG (20k) takes any chat over the limit.
 */
const faux = fauxProvider({ provider: "faux", models: [{ id: "small", contextWindow: 40_000 }, { id: "medium", contextWindow: 80_000 }, { id: "big", contextWindow: 1_000_000 }] });
/** The job model, which names chats; its own provider, so its answers never mix with the chat's. */
const titler = fauxProvider({ provider: "titler", models: [{ id: "haiku" }] });
const LONG = "words to keep in mind ".repeat(3_640);
const SUMMARY = "## Goal\nWhat came before, in short.";

/** Each request to the chat's model, as it was sent. */
let prompts: string[] = [];
const isSummary = (prompt: string) => prompt.includes("context summarization assistant");
const reply = (message: string | ReturnType<typeof fauxAssistantMessage>) => (context: unknown) => {
	prompts.push(JSON.stringify(context));
	return typeof message === "string" ? fauxAssistantMessage(message) : message;
};

beforeEach(() => {
	prompts = [];
	faux.setResponses([]);
	titler.setResponses(Array.from({ length: 6 }, () => fauxAssistantMessage("A title")));
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		models.setProvider(titler.provider);
		return { models, model: { provider: "faux", modelId: "small" }, jobModel: { provider: "titler", modelId: "haiku" } };
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

const settle = (stub: DurableObjectStub) =>
	inside(stub, async (instance) => {
		for (let i = 0; i < 3; i++) {
			await instance.harness.waitForIdle(BACKGROUND_CONTEXT);
			await instance.threads.settled();
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
	});

async function ask(stub: DurableObjectStub, id: number, text: string) {
	const submitted = await call(stub, `/submit?conversation=${id}`, "POST", { text });
	expect(submitted.status).toBe(200);
	const settled = (await call(stub, `/wait?submission=${submitted.body.submissionId}`)).body;
	await settle(stub);
	return settled;
}

const newThread = async (stub: DurableObjectStub, modelId = "small") => (await call(stub, "/conversations", "POST", { kind: "thread", model: { provider: "faux", modelId } })).body.id as number;

/** The chat's whole transcript, oldest first. */
const transcriptOf = (stub: DurableObjectStub, id: number) =>
	inside(stub, async (instance) => {
		const page = await (await instance.harness.conversation(id, BACKGROUND_CONTEXT)).entries({}, 200, undefined, BACKGROUND_CONTEXT);
		return (page.items as any[]).filter((entry) => entry.kind !== "pi.system").toReversed();
	});
const kindsOf = async (stub: DurableObjectStub, id: number) => (await transcriptOf(stub, id)).map((entry) => entry.kind);

const ledger = (stub: DurableObjectStub) => inside(stub, (_instance, state) => state.storage.sql.exec("SELECT source, conversation_id AS chat FROM usage_calls WHERE model = 'faux/small' ORDER BY at, rowid").toArray());

describe("the limit", () => {
	it("is 400k tokens, or 70% of a smaller window", () => {
		expect(compactsAt(1_000_000)).toBe(400_000);
		expect(compactsAt(2_000_000)).toBe(400_000);
		expect(compactsAt(500_000)).toBe(350_000);
		expect(compactsAt(272_000)).toBe(190_400);
		expect(compactsAt(32_000)).toBe(22_400);
	});

	it("is each model's in pi-durable's terms, with nothing compacted in the background", () => {
		const models = [
			{ provider: "anthropic", id: "claude-sonnet-5-6", contextWindow: 1_000_000 },
			{ provider: "local", id: "tiny", contextWindow: 32_000 },
			{ provider: "local", id: "unknown", contextWindow: 0 },
		];
		expect(compactionByModel(models)).toEqual({
			"anthropic/claude-sonnet-5-6": { reserveTokens: 600_000, keepRecentTokens: 20_000, backgroundTokens: 0 },
			"local/tiny": { reserveTokens: 9_600, keepRecentTokens: 8_000, backgroundTokens: 0 },
		});
	});
});

describe("a chat over its model's limit", () => {
	it("is compacted before its next request, which then goes out from the summary; the transcript stays whole", async () => {
		const stub = agent("compaction-between-runs");
		const id = await newThread(stub);
		faux.setResponses([reply("Hello."), reply("Hello again."), reply(SUMMARY), reply("Noted.")]);
		await ask(stub, id, "hi there");
		await ask(stub, id, "hi once more");
		// Under the limit: nothing but the answers.
		expect(prompts).toHaveLength(2);

		const events: AgentEvent[] = [];
		await inside(stub, async (instance) => {
			const stream = await watchEvents(instance.harness, id as never, BACKGROUND_CONTEXT);
			stream.start(async (batch) => void events.push(...batch));
		});
		expect(await ask(stub, id, `Here is a long note: ${LONG}`)).toMatchObject({ status: "done" });
		expect(prompts).toHaveLength(4);
		expect(isSummary(prompts[2]!)).toBe(true);
		expect(prompts[2]).toContain("hi once more");
		// The answer's request: the summary in place of what came before, and the note word for word.
		expect(prompts[3]).toContain("What came before, in short.");
		expect(prompts[3]).toContain("Here is a long note");
		expect(prompts[3]).not.toContain("hi once more");

		// It is one entry of the transcript, in its place, and whoever watches sees the run wait for it.
		expect(await kindsOf(stub, id)).toEqual(["pi.user", "pi.assistant", "pi.user", "pi.assistant", "pi.user", "pi.compaction", "pi.assistant"]);
		const types = events.map((event) => (event.type === "message_end" ? event.entry.kind : event.type)).filter((type) => ["run_start", "run_end", "compaction_start", "compaction_end", "pi.compaction", "pi.assistant"].includes(type));
		expect(types).toEqual(["run_start", "compaction_start", "pi.compaction", "compaction_end", "pi.assistant", "run_end"]);

		// The next message starts from the summary too, and what it holds is not compacted again for being over the limit.
		faux.setResponses([reply("Still here.")]);
		await ask(stub, id, "and now?");
		expect(prompts).toHaveLength(5);
		expect(prompts[4]).toContain("What came before, in short.");

		// Every message can still be read back in the app, before the summary and after.
		const { body: page } = await call(stub, `/conversations/${id}/entries?before=999999`);
		expect(page.more).toBe(false);
		expect(page.entries.filter((entry: any) => entry.kind !== "pi.system").map((entry: any) => entry.id)).toEqual((await transcriptOf(stub, id)).map((entry) => entry.id));
		expect(JSON.stringify(page.entries)).toContain("hi there");
	});

	it("is compacted in the middle of a run, which goes on from the summary", async () => {
		const stub = agent("compaction-mid-run");
		const id = await newThread(stub);
		faux.setResponses([
			reply(fauxAssistantMessage([fauxText(LONG), fauxToolCall("react", { emoji: "👀" })], { stopReason: "toolUse" })),
			reply(SUMMARY),
			// Its user's message is behind the summary by now, and still the one it reacts to.
			reply(fauxAssistantMessage([fauxToolCall("react", { emoji: "🎉" })], { stopReason: "toolUse" })),
			reply("Done."),
		]);
		expect(await ask(stub, id, "Do the long thing")).toMatchObject({ status: "done" });
		expect(prompts.map(isSummary)).toEqual([false, true, false, false]);
		expect(prompts[2]).toContain("What came before, in short.");
		expect(prompts[2]).not.toContain("Do the long thing");
		const entries = await transcriptOf(stub, id);
		expect(entries.map((entry) => entry.kind)).toEqual(["pi.user", "pi.assistant", "pi.tool-result", "pi.compaction", "pi.assistant", "pi.tool-result", "pi.assistant"]);
		const reactions = entries.filter((entry) => entry.kind === "pi.tool-result").map((entry) => entry.model[0].details);
		expect(reactions).toEqual([
			{ entry: entries[0].id, emoji: "👀", on: true },
			{ entry: entries[0].id, emoji: "🎉", on: true },
		]);
	});

	it("is a helper's as well, also one of the main chat's, whose own context stays small", async () => {
		// Its model is the jobs' one. (One started in a thread would have the thread's setting anyway.)
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(faux.provider);
			return { models, model: { provider: "faux", modelId: "big" }, jobModel: { provider: "faux", modelId: "small" } };
		});
		const stub = agent("compaction-helper");
		faux.setResponses([
			reply(fauxAssistantMessage([fauxToolCall("helper", { task: "Look up the tide." })], { stopReason: "toolUse" })),
			// Half as long again: a helper's own prompt and tools are under a thousand tokens.
			reply(fauxAssistantMessage([fauxText(LONG + LONG.slice(LONG.length / 2)), fauxToolCall("no_such_tool", {})], { stopReason: "toolUse" })),
			reply(SUMMARY),
			reply("High at noon."),
			reply("The helper says high at noon."),
		]);
		expect(await ask(stub, 1, "ask a helper about the tide")).toMatchObject({ status: "done" });
		expect(prompts.map(isSummary)).toEqual([false, false, true, false, false]);
		expect(prompts[2]).toContain("Look up the tide.");
		expect(prompts[3]).toContain("What came before, in short.");
		// The chat that asked has only the answer.
		expect(prompts[4]).toContain("High at noon.");
		expect(prompts[4]).not.toContain("What came before, in short.");
		expect(await kindsOf(stub, 1)).not.toContain("pi.compaction");
		// The summary is in the ledger as the helper's answers are.
		expect((await ledger(stub)).map((row) => row.source)).toEqual(["side", "side", "side"]);
	});

	it("lets the user react to a reply that is behind the summary", async () => {
		const stub = agent("compaction-user-reaction");
		const id = await newThread(stub);
		faux.setResponses([reply("Hello."), reply(SUMMARY), reply("Noted.")]);
		await ask(stub, id, "hi there");
		await ask(stub, id, LONG);
		const entries = await transcriptOf(stub, id);
		expect(entries.map((entry) => entry.kind)).toContain("pi.compaction");
		await inside(stub, async (instance) => userReaction(await instance.harness.conversation(id, BACKGROUND_CONTEXT), entries[1].id, "👍", true, undefined, BACKGROUND_CONTEXT, true));
		expect((await transcriptOf(stub, id)).at(-1)).toMatchObject({ kind: "pt.reaction", data: { entry: entries[1].id, emoji: "👍", on: true } });
	});

	it("keeps going on a model whose window holds more, up to that one's own limit", async () => {
		const stub = agent("compaction-big-window");
		const id = await newThread(stub, "big");
		faux.setResponses([reply("Hello."), reply("Noted."), reply("Noted too.")]);
		for (const text of ["hi there", LONG, LONG]) await ask(stub, id, text);
		expect(prompts.map(isSummary)).toEqual([false, false, false]);
	});

	it("puts the summary's cost in the ledger as the chat's own", async () => {
		const stub = agent("compaction-ledger");
		const id = await newThread(stub);
		faux.setResponses([reply("Hello."), reply(SUMMARY), reply("Noted.")]);
		await ask(stub, id, "hi there");
		await ask(stub, id, LONG);
		expect(await ledger(stub)).toEqual([
			{ source: "thread", chat: id },
			{ source: "thread", chat: id },
			{ source: "thread", chat: id },
		]);
		expect(Object.keys((await inside(stub, (instance) => instance.harness.snapshot(UsageDoc, id, BACKGROUND_CONTEXT))).models)).toEqual(["faux/small"]);
	});

	it("says so when the summary fails, and tries again at the next message", async () => {
		const stub = agent("compaction-fails");
		const id = await newThread(stub);
		faux.setResponses([reply("Hello."), reply(fauxAssistantMessage("", { stopReason: "error", errorMessage: "no credit left" }))]);
		await ask(stub, id, "hi there");
		const failed = await ask(stub, id, LONG);
		expect(failed).toMatchObject({ status: "unanswered", reason: "model_error" });
		expect(failed.detail).toContain("no credit left");
		expect(await kindsOf(stub, id)).toEqual(["pi.user", "pi.assistant", "pi.user"]);

		faux.setResponses([reply(SUMMARY), reply("Noted.")]);
		expect(await ask(stub, id, "try again")).toMatchObject({ status: "done" });
		expect((await kindsOf(stub, id)).slice(-2)).toEqual(["pi.compaction", "pi.assistant"]);
	});

	it("finishes after a restart: the summary, whose cost is still the chat's, then the answer", { timeout: 60_000 }, async () => {
		let stub = agent("compaction-restart");
		const id = await newThread(stub);
		faux.setResponses([reply("Hello."), reply(SUMMARY), reply("Noted.")]);
		await ask(stub, id, "hi there");
		// The compaction stops in its first phase, before it commits what it summarizes: the instance stops there.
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
			await call(stub, `/submit?conversation=${id}`, "POST", { text: LONG });
			for (let i = 0; i < 100 && !reached; i++) await new Promise((resolve) => setTimeout(resolve, 20));
			expect(reached).toBe(true);
		} finally {
			delete extension.hooks;
		}
		await abortAllDurableObjects();
		stub = agent("compaction-restart");
		await call(stub, "/conversations");
		await settle(stub);
		expect(prompts.map(isSummary)).toEqual([false, true, false]);
		expect(await kindsOf(stub, id)).toEqual(["pi.user", "pi.assistant", "pi.user", "pi.compaction", "pi.assistant"]);
		expect(await inside(stub, async (instance) => (await instance.harness.snapshot(LiveDoc, id, BACKGROUND_CONTEXT))?.compactions ?? [])).toEqual([]);
		// The summary was this instance's first call for the chat: no request of the chat's had said whose session it is.
		expect(await ledger(stub)).toEqual([
			{ source: "thread", chat: id },
			{ source: "thread", chat: id },
			{ source: "thread", chat: id },
		]);
	});
});

describe("the main chat", () => {
	/** One tool round of ~12k tokens: more than is kept word for word, so two of them leave the first to summarize. */
	const PART = LONG.slice(0, 48_000);
	beforeEach(() => {
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(faux.provider);
			models.setProvider(titler.provider);
			// No model writes memory's summaries here: a run doesn't wait long for them.
			return { models, model: { provider: "faux", modelId: "small" }, jobModel: { provider: "titler", modelId: "haiku" } };
		});
	});
	const tool = (text: string) => fauxAssistantMessage([fauxText(text), fauxToolCall("react", { emoji: "👀" })], { stopReason: "toolUse" });
	type Sent = { role: string; content: unknown; toolsAdded?: unknown[] };
	const sent = (prompt: string) => (JSON.parse(prompt) as { messages: Sent[] }).messages;

	it("is compacted within a long run, which keeps its instructions, tools, memory view and the user's request word for word", async () => {
		const stub = agent("compaction-main-mid-run");
		faux.setResponses([
			reply("Hello."),
			reply(tool(`first part ${PART}`)),
			reply(tool(`second part ${PART}`)),
			reply(SUMMARY),
			reply(tool(`third part ${PART}`)),
			reply("## Goal\nThe second summary."),
			reply("All done."),
			reply("Still here."),
		]);
		await ask(stub, 1, "an earlier message");
		expect(await ask(stub, 1, "Do the long thing for me")).toMatchObject({ status: "done" });
		expect(prompts.map(isSummary)).toEqual([false, false, false, true, false, true, false]);

		for (const [at, summary, part] of [[4, "What came before, in short.", "first part"], [6, "The second summary.", "second part"]] as const) {
			const messages = sent(prompts[at]!);
			expect(messages[0]!.role).toBe("system");
			expect(messages[0]!.toolsAdded!.length).toBeGreaterThan(10);
			expect(messages.filter((message) => message.role === "system")).toHaveLength(1);
			// The view of what came before the run, with the request; then the summary, in place of the run's older part.
			expect(JSON.stringify(messages[1])).toContain("an earlier message");
			expect(JSON.stringify(messages[1])).toContain("</chat>");
			expect(JSON.stringify(messages[1])).toContain("Do the long thing for me");
			expect(JSON.stringify(messages[1])).toContain(summary);
			// One message of the user's: some providers refuse two in a row.
			expect(messages[2]!.role).toBe("assistant");
			expect(prompts[at]).not.toContain(part);
		}
		expect((await kindsOf(stub, 1)).filter((kind) => kind === "pi.compaction")).toHaveLength(2);
		// Memory keeps what was said, not the summaries of it.
		const { body: memory } = await call(stub, "/memory?view");
		expect(memory.view).toContain("Do the long thing for me");
		expect(memory.view).not.toContain("The second summary.");

		// The next run starts from the view alone.
		await ask(stub, 1, "and now?");
		expect(prompts).toHaveLength(8);
		expect(prompts[7]).toContain("</chat>");
		expect(prompts[7]).not.toContain("The second summary.");
		expect((await ledger(stub)).every((row) => row.chat === 1)).toBe(true);
	});

	it("doesn't pay for a summary at every step when the user's message is very long", async () => {
		const stub = agent("compaction-main-long-message");
		expect((await call(stub, "/configure", "POST", { model: { provider: "faux", modelId: "medium" } })).status).toBe(200);
		// ~36k tokens, of a 56k limit (the prompt and tools are ~15k): sent whole beside the summary, it would keep every
		// later request over the limit.
		const pasted = `Start of the log. ${"log line ".repeat(16_000)} End of the log.`;
		const step = () => reply(tool("x".repeat(20_000)));
		// Whatever is asked: a summary gets one, and the first eight others a tool call.
		let steps = 0;
		const next = (context: unknown) => (isSummary(JSON.stringify(context)) ? reply(SUMMARY)(context) : ++steps <= 8 ? step()(context) : reply("Done.")(context));
		faux.setResponses(Array.from({ length: 20 }, () => next));
		expect(await ask(stub, 1, pasted)).toMatchObject({ status: "done" });
		const summaries = prompts.map(isSummary);
		expect(summaries).toContain(true);
		// Sent whole, it takes four: one before every step from the first on.
		expect(summaries.filter(Boolean).length, JSON.stringify(summaries)).toBeLessThanOrEqual(2);
		const last = JSON.stringify(sent(prompts.at(-1)!)[1]);
		expect(last).toContain("Start of the log.");
		expect(last).toContain("End of the log.");
		expect(last).toContain("characters of this message left out here");
	});

	it("pays for no summary at a run's first request, however long the run before was", async () => {
		const stub = agent("compaction-main-between-runs");
		faux.setResponses([reply(`Here it is: ${LONG}`), reply("Second."), reply("Third.")]);
		await ask(stub, 1, "write a lot");
		expect(await ask(stub, 1, "thanks")).toMatchObject({ status: "done" });
		expect(await ask(stub, 1, LONG)).toMatchObject({ status: "done" });
		expect(prompts.map(isSummary)).toEqual([false, false, false]);
		expect(await kindsOf(stub, 1)).not.toContain("pi.compaction");
	});

	it("uses the limit of the model chosen for it", async () => {
		const stub = agent("compaction-main-model");
		expect((await call(stub, "/configure", "POST", { model: { provider: "faux", modelId: "big" } })).status).toBe(200);
		faux.setResponses([reply(tool(PART)), reply(tool(PART)), reply("Done."), reply(tool(PART)), reply(tool(PART)), reply(SUMMARY), reply("Done again.")]);
		await ask(stub, 1, "on the big one");
		expect(prompts.map(isSummary)).toEqual([false, false, false]);
		expect((await call(stub, "/configure", "POST", { model: { provider: "faux", modelId: "small" } })).status).toBe(200);
		expect(await ask(stub, 1, "on the small one")).toMatchObject({ status: "done" });
		expect(prompts.map(isSummary)).toEqual([false, false, false, false, false, true, false]);
	});

	it("goes on from the summary after a restart", { timeout: 60_000 }, async () => {
		let stub = agent("compaction-main-restart");
		let waiting = false;
		faux.setResponses([
			reply(tool(PART)),
			reply(tool(PART)),
			reply(SUMMARY),
			() => {
				waiting = true;
				return new Promise<never>(() => {});
			},
		]);
		await call(stub, "/submit", "POST", { text: "Do it across a restart" });
		for (let i = 0; i < 200 && !waiting; i++) await new Promise((resolve) => setTimeout(resolve, 20));
		expect(waiting).toBe(true);
		await abortAllDurableObjects();
		faux.setResponses([reply("Finished.")]);
		stub = agent("compaction-main-restart");
		await call(stub, "/conversations");
		await settle(stub);
		const last = sent(prompts.at(-1)!);
		expect(last[0]!.role).toBe("system");
		expect(JSON.stringify(last[1])).toContain("Do it across a restart");
		expect(JSON.stringify(last[1])).toContain("What came before, in short.");
		expect((await kindsOf(stub, 1)).at(-1)).toBe("pi.assistant");
	});

	it("blanks the summary when what it covers is forgotten", { timeout: 60_000 }, async () => {
		const stub = agent("compaction-main-forget");
		faux.setResponses([reply(tool(PART)), reply(tool(PART)), reply("## Goal\nThe user keeps a spare key under the blue pot."), reply("Done.")]);
		await ask(stub, 1, "My spare key is hidden beneath the blue flower pot.");
		expect(JSON.stringify(await transcriptOf(stub, 1))).toContain("under the blue pot");
		expect((await call(stub, "/memory/forget", "POST", { id: 0, n: 1 })).status).toBe(200);
		let text = "";
		for (let i = 0; i < 100; i++) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			text = await transcriptOf(agent("compaction-main-forget"), 1).then((entries) => JSON.stringify(entries), () => "blue pot");
			if (!text.includes("blue flower pot") && !text.includes("blue pot")) break;
		}
		expect(text).not.toContain("blue flower pot");
		expect(text).not.toContain("under the blue pot");
		expect(text).toContain("pi.compaction");
	});
});

describe("which chats compact", () => {
	const compacts = (stub: DurableObjectStub, id: number) => inside(stub, async (instance) => (await instance.harness.snapshot(AgentDoc, id, BACKGROUND_CONTEXT))?.compaction?.enabled === true);

	it("every chat and agent, one made before this too once the agent starts again, the main chat included", { timeout: 60_000 }, async () => {
		let stub = agent("compaction-which");
		const thread = await newThread(stub);
		const made = await call(stub, "/agents", "POST", { name: "Scout", avatar: "🔭", purpose: "Find ideas", model: { provider: "faux", modelId: "small" }, extensions: ["web"] });
		expect(made.status).toBe(201);
		const chats = [thread, made.body.conversationId as number];
		for (const id of chats) expect(await compacts(stub, id), `chat ${id}`).toBe(true);
		chats.push(1);
		expect(await compacts(stub, 1)).toBe(true);

		await inside(stub, async (instance) => {
			for (const id of chats) await (await instance.harness.conversation(id, BACKGROUND_CONTEXT)).configure({ compaction: null }, BACKGROUND_CONTEXT);
		});
		for (const id of chats) expect(await compacts(stub, id), `chat ${id}`).toBe(false);
		await abortAllDurableObjects();
		stub = agent("compaction-which");
		await call(stub, "/conversations");
		for (const id of chats) expect(await compacts(stub, id), `chat ${id}`).toBe(true);
	});
});

describe("a run's step limit", () => {
	const limit = (stub: DurableObjectStub, id: number) => inside(stub, async (instance) => (await instance.harness.snapshot(AgentDoc, id, BACKGROUND_CONTEXT))?.maxTurns as number | undefined);

	it("every chat and agent has it, one made before this too once the agent starts again, the main chat included", { timeout: 60_000 }, async () => {
		let stub = agent("steps-which");
		const thread = await newThread(stub);
		const made = await call(stub, "/agents", "POST", { name: "Scout", avatar: "🔭", purpose: "Find ideas", model: { provider: "faux", modelId: "small" }, extensions: ["web"] });
		const chats = [thread, made.body.conversationId as number, 1];
		for (const id of chats) expect(await limit(stub, id), `chat ${id}`).toBe(MAX_STEPS);

		await inside(stub, async (instance) => {
			for (const id of chats) await (await instance.harness.conversation(id, BACKGROUND_CONTEXT)).configure({ maxTurns: null }, BACKGROUND_CONTEXT);
		});
		for (const id of chats) expect(await limit(stub, id), `chat ${id}`).toBeUndefined();
		await abortAllDurableObjects();
		stub = agent("steps-which");
		await call(stub, "/conversations");
		for (const id of chats) expect(await limit(stub, id), `chat ${id}`).toBe(MAX_STEPS);
	});

	it("stops a run that goes round and round, and says so in the chat", { timeout: 60_000 }, async () => {
		const stub = agent("steps-stop");
		const thread = await newThread(stub, "big");
		// The limit's own number is the harness's to count: a small one here.
		await inside(stub, async (instance) => (await instance.harness.conversation(thread, BACKGROUND_CONTEXT)).configure({ maxTurns: 3 }, BACKGROUND_CONTEXT));
		faux.setResponses(Array.from({ length: 6 }, () => reply(fauxAssistantMessage([fauxToolCall("react", { emoji: "👀" })], { stopReason: "toolUse" }))));
		const settled = await ask(stub, thread, "Go on for ever");
		expect(prompts.filter((prompt) => !isSummary(prompt))).toHaveLength(3);
		expect(JSON.stringify(settled)).toContain("turn_limit");
	});
});
