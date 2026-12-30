import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it, vi } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { MEMORY_HEAD_KIND, rewriteCompactedRequest, trimMainContext } from "../src/memory/extension.ts";
import type { LogMessage } from "../src/memory/log.ts";
import { accountRefusal } from "../src/stand-ins.ts";
import { DEFAULT_MEMORY_OPTIONS, Memory, type MemoryOptions, messageDate, recallMoment } from "../src/memory/memory.ts";

type Msg = { role: string; content: unknown; sections?: Record<string, string> };

const main = fauxProvider({ provider: "faux", models: [{ id: "main", contextWindow: 4_000 }] });
/**
 * A fresh compactor provider per test. Agents from earlier tests keep running (some retry failing jobs forever), and a
 * shared provider would let them consume this test's scripted responses.
 */
let compactor = fauxProvider({ provider: "fauxc-0", models: [{ id: "c" }] });
let compactorCount = 0;

let memoryOptions: Partial<MemoryOptions>;
let requests: Msg[][];

beforeEach(() => {
	requests = [];
	compactor = fauxProvider({ provider: `fauxc-${++compactorCount}`, models: [{ id: "c" }] });
	const ownCompactor = compactor;
	memoryOptions = { compactor: { provider: ownCompactor.provider.id, modelId: "c" }, retryMs: 100 };
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(main.provider);
		models.setProvider(ownCompactor.provider);
		return { models, model: { provider: "faux", modelId: "main" }, memory: memoryOptions };
	});
});

const reply = (text: string | ReturnType<typeof fauxToolCall>[], stopReason?: "toolUse") => (context: { messages: unknown[] }) => {
	requests.push(JSON.parse(JSON.stringify(context.messages)));
	return fauxAssistantMessage(text as never, stopReason ? { stopReason } : undefined);
};

async function ask(stub: DurableObjectStub, text: string) {
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text }) })).json()) as {
		submissionId: number;
	};
	return (await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()) as { status: string; detail?: string };
}

/** Wait until every message is summarized: a turn doesn't. */
const summarized = (stub: DurableObjectStub) =>
	vi.waitFor(async () => expect(((await (await stub.fetch("https://agent/memory")).json()) as { unbuilt: number }).unbuilt).toBe(0), 5_000);
/** `ask`, once memory has caught up. */
async function askSummarized(stub: DurableObjectStub, text: string) {
	await summarized(stub);
	return ask(stub, text);
}

const textOf = (message: Msg) => JSON.stringify(message.content);
const viewBlocks = (request: Msg[]) => {
	const blocks = (request.find((m) => m.role === "user")!.content as { text: string }[]).map((block) => block.text);
	return blocks.slice(0, blocks.findIndex((text) => text.endsWith("</chat>")) + 1);
};
const viewOf = (request: Msg[]) => viewBlocks(request).join("");

it("gives every step of a run the identical view, and logs tool calls and results", async () => {
	main.setResponses([reply("Noted."), reply([fauxToolCall("date", { id: 0 })], "toolUse"), reply("It was today.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-steps"));
	await ask(stub, "Remember that I like tea.");
	expect((await ask(stub, "When did I say that?")).status).toBe("done");

	const [, step1, step2] = requests;
	expect(viewOf(step1)).toBe(viewOf(step2)); // byte-identical within the run: the prefix stays cached
	expect(step2.map((m) => m.role)).toEqual(["system", "user", "assistant", "toolResult"]);
	// date(0) answered from the log, in the user's zone (TIMEZONE, Asia/Dhaka in tests)
	expect(textOf(step2[3])).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+06:00/);

	const memory = (await (await stub.fetch("https://agent/memory?view")).json()) as { view: string; messages: number };
	expect(memory.messages).toBe(6); // user, talk, user, tool, echo, talk
	expect(memory.view).toContain('|tool: date {"id":0}');
});

it("dates a message in the user's zone: 01:30 in Dhaka is the next day, though still the day before in UTC", () => {
	const at = Date.UTC(2026, 10, 23, 19, 30, 45, 750);
	expect(messageDate(at, "Asia/Dhaka")).toBe("2026-11-24T01:30:45.750+06:00");
	expect(messageDate(at, "UTC")).toBe("2026-11-23T19:30:45.750+00:00");
	expect(messageDate(Date.UTC(2026, 6, 15, 14, 0, 5, 7), "America/New_York")).toBe("2026-07-15T10:00:05.007-04:00");
	// As it is given, it names the same moment to the millisecond: recall takes it back unchanged.
	for (const zone of ["Asia/Dhaka", "UTC", "America/New_York", "Asia/Kathmandu"]) expect(recallMoment(messageDate(at, zone), "UTC"), zone).toBe(at);
	// The second of Amman's two 00:30s on 2021-10-29 too: the offset tells them apart.
	const second = Date.parse("2021-10-28T22:30:00.250Z");
	expect(messageDate(second, "Asia/Amman")).toBe("2021-10-29T00:30:00.250+02:00");
	expect(recallMoment(messageDate(second, "Asia/Amman"), "Asia/Amman")).toBe(second);
});

it("reads recall's since and until in the user's zone, and an exact moment when the text has an offset", () => {
	// Stored dates are moments: the zone only decides which moment a bare date names, so nothing stored changes.
	expect(recallMoment("2026-11-24", "Asia/Dhaka")).toBe(Date.parse("2026-11-23T18:00:00Z"));
	expect(recallMoment("2026-11-24", "UTC")).toBe(Date.parse("2026-11-24T00:00:00Z"));
	expect(recallMoment("2026-11-24 09:30", "Asia/Dhaka")).toBe(Date.parse("2026-11-24T03:30:00Z"));
	expect(recallMoment("2026-11-24T09:30", "Asia/Dhaka")).toBe(Date.parse("2026-11-24T03:30:00Z"));
	// A zone with summer time: the same wall clock is a different offset in July.
	expect(recallMoment("2026-07-15 15:00", "Europe/London")).toBe(Date.parse("2026-07-15T14:00:00Z"));
	expect(recallMoment("2026-11-24T09:30Z", "Asia/Dhaka")).toBe(Date.parse("2026-11-24T09:30:00Z"));
	expect(recallMoment("2026-11-24 09:30+06:00", "UTC")).toBe(Date.parse("2026-11-24T03:30:00Z"));
	for (const bad of ["Oct 14", "2026-02-30", "2026-11-24 25:00", "2026-11-24 09:61", "", "yesterday"]) expect(recallMoment(bad, "Asia/Dhaka"), bad).toBeNaN();
});

it("sends a folded view in two blocks, the settled one unchanged from turn to turn until the next fold", async () => {
	// ~230 bytes a turn, and lines over 512 bytes summarized short: a fold about every three turns.
	memoryOptions = { ...memoryOptions, view: 1_200, floor: 500 };
	compactor.setResponses(Array.from({ length: 100 }, () => () => fauxAssistantMessage("user: asked numbered questions; talk: answered each")));
	main.setResponses(Array.from({ length: 14 }, (_, k) => reply(`Answer ${k}.`)));
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-settled"));
	for (let k = 0; k < 14; k++) expect((await askSummarized(stub, `Question ${k}? ${"Some detail. ".repeat(15)}`)).status).toBe("done");

	const views = requests.map(viewBlocks);
	for (const blocks of views) expect(blocks.join("")).toMatch(/^<chat>\n[\s\S]*<\/chat>$/);
	const split = views.filter((blocks) => blocks.length === 2);
	expect(split.length).toBeGreaterThan(5);
	// Between folds the next turn's settled block is the same text: what the provider can serve from its cache.
	const reused = views.filter((blocks, k) => k > 0 && blocks.length === 2 && blocks[0] === views[k - 1][0]).length;
	expect(reused).toBeGreaterThan(2);
	expect(views.at(-1)!.join("")).toContain("|user: Question 12?");
});

it("gives a line still too long after its tries one more at high reasoning, and keeps the shortest", async () => {
	const long = `Here is my plan in detail: ${"we migrate the database, then the API, then the clients. ".repeat(20)}`;
	const reasoning: (string | undefined)[] = [];
	const tooLong = (n: number) => (_context: unknown, options: { reasoning?: string } | undefined) => {
		reasoning.push(options?.reasoning);
		return fauxAssistantMessage(`user: plan ${"x".repeat(n)}`);
	};
	compactor.setResponses([tooLong(900), tooLong(700), tooLong(600), tooLong(550)]);
	main.setResponses([reply("Sounds good."), reply("Database first.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-last-try"));
	await ask(stub, long);
	await askSummarized(stub, "What comes first?");

	// Memory's default: no reasoning, then high for the fourth and last try.
	expect(reasoning).toEqual([undefined, undefined, undefined, "high"]);
	expect(viewOf(requests[1])).toContain(`0+1|user: plan ${"x".repeat(550)}`);
});

it("sends each agent's own compactor session id with every compactor call, retries too, and none without one", async () => {
	const long = `Here is my plan in detail: ${"we migrate the database, then the API, then the clients. ".repeat(20)}`;
	const sessions: (string | undefined)[] = [];
	const summary = (text: string) => (_context: unknown, options: { sessionId?: string } | undefined) => {
		sessions.push(options?.sessionId);
		return fauxAssistantMessage(text);
	};
	const tooLong = summary(`user: plan ${"x".repeat(600)}`);
	const fits = summary("user: plan to migrate the database, then the API, then the clients");
	const chat = async (name: string) => {
		const stub = env.AGENT.get(env.AGENT.idFromName(name));
		await ask(stub, long);
		await askSummarized(stub, "What comes first?");
		return env.AGENT.idFromName(name).toString();
	};
	memoryOptions = { ...memoryOptions, compactorSessionId: "pi-term-memory" };
	compactor.setResponses([tooLong, fits]);
	main.setResponses([reply("Sounds good."), reply("Database first.")]);
	const first = await chat("memory-session-a");
	expect(sessions).toEqual([`pi-term-memory-${first}`, `pi-term-memory-${first}`]);

	compactor.setResponses([fits]);
	main.setResponses([reply("Sounds good."), reply("Database first.")]);
	const second = await chat("memory-session-b");
	expect(second).not.toBe(first);
	expect(sessions.at(-1)).toBe(`pi-term-memory-${second}`);

	memoryOptions = { ...memoryOptions, compactorSessionId: undefined };
	compactor.setResponses([fits]);
	main.setResponses([reply("Sounds good."), reply("Database first.")]);
	await chat("memory-session-none");
	expect(sessions).toHaveLength(4);
	expect(sessions.at(-1)).toBeUndefined();
});

it("compresses long messages with the compactor, enforcing the size with cut-at-limit feedback", async () => {
	const long = `Here is my plan in detail: ${"we migrate the database, then the API, then the clients. ".repeat(20)}`;
	const feedback: string[] = [];
	compactor.setResponses([
		() => fauxAssistantMessage(`user: plan ${"x".repeat(600)}`), // over 512 bytes: must be retried
		(context) => {
			feedback.push(JSON.stringify(context.messages.at(-1)));
			return fauxAssistantMessage("user: plan to migrate the database, then the API, then the clients");
		},
	]);
	main.setResponses([reply("Sounds good."), reply("Database first.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-compactor"));
	await ask(stub, long);
	await askSummarized(stub, "What comes first?");

	expect(feedback[0]).toContain("the limit is 512");
	expect(feedback[0]).toContain("| ← LIMIT");
	expect(viewOf(requests[1])).toContain("0+1|user: plan to migrate the database, then the API, then the clients");
	expect(viewOf(requests[1])).not.toContain("we migrate the database, then the API, then the clients. we migrate");
});

it("compacts the view on request, folding summarized lines down to half the floor", async () => {
	// A budget the turns never reach: without the request the view would not fold.
	memoryOptions = { ...memoryOptions, view: 100_000, floor: 600 };
	compactor.setResponses(Array.from({ length: 100 }, () => () => fauxAssistantMessage("user: asked a question; talk: answered it")));
	main.setResponses(Array.from({ length: 8 }, (_, k) => reply(`Answer ${k}.`)));
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-compact"));
	for (let k = 0; k < 8; k++) expect((await ask(stub, `Question ${k}? ${"Some detail. ".repeat(15)}`)).status).toBe("done");
	const stats = async () => (await (await stub.fetch("https://agent/memory")).json()) as { lines: number; bytes: number; unbuilt: number };
	for (let k = 0; k < 50 && (await stats()).unbuilt > 0; k++) await new Promise((resolve) => setTimeout(resolve, 100));
	const before = await stats();

	const result = (await (await stub.fetch("https://agent/memory/compact", { method: "POST" })).json()) as { before: number; after: number; lines: number };
	expect(result.before).toBe(before.bytes);
	expect(result.after).toBeLessThan(result.before);
	expect(result.after).toBeLessThanOrEqual(300);
	expect(result.lines).toBeLessThan(before.lines);
	expect((await stats()).lines).toBe(result.lines);
});

it("zooms a line back to the whole message", async () => {
	const long = `Exact spec: ${"field-a=1; field-b=2; ".repeat(40)}END`;
	compactor.setResponses([() => fauxAssistantMessage("user: gave an exact spec of fields a and b")]);
	main.setResponses([reply("Stored."), reply([fauxToolCall("zoom", { id: 0, n: 1 })], "toolUse"), reply("Here it is.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-zoom"));
	await ask(stub, long);
	await ask(stub, "Repeat my exact spec.");
	const toolResult = requests[2].find((m) => m.role === "toolResult")!;
	expect(textOf(toolResult)).toContain("0+0|user: Exact spec:");
	expect(textOf(toolResult)).toContain("END");
});

/** Never answers, until its call is given up. */
const hang = (_context: unknown, options: { signal?: AbortSignal } | undefined) =>
	new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) =>
		options!.signal!.addEventListener("abort", () => resolve(fauxAssistantMessage("", { stopReason: "aborted", errorMessage: "timed out" })), { once: true }),
	);
const filler = (bytes: number) => "words ".repeat(bytes / 6);

it("answers at once while the compactor hangs, with the messages it has not summarized, the same at every step", async () => {
	compactor.setResponses(Array.from({ length: 50 }, () => hang));
	const question = `All moved. ${filler(9_000)} Shall I delete the old branch?`;
	main.setResponses([reply(question), reply([fauxToolCall("date", { id: 0 })], "toolUse"), reply("Deleted.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-behind"));
	await ask(stub, `Move the files. ${filler(900)}`);
	const started = Date.now();
	expect((await ask(stub, "yes")).status).toBe("done");
	expect(Date.now() - started).toBeLessThan(2_000);
	const view = viewOf(requests[1]);
	expect(view).toContain("0+1|user: Move the files. words");
	expect(view).toMatch(/1\+1\|talk: All moved\. words.* … \(cut: zoom it\) … .*words {2}Shall I delete the old branch\?/);
	expect(viewOf(requests[2])).toBe(view);
});

it("answers at once when every provider refuses the account", async () => {
	compactor.setResponses(Array.from({ length: 50 }, () => () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "402: Insufficient Balance" })));
	main.setResponses([reply("Ok."), reply("Still here.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-refused"));
	await ask(stub, `One: ${filler(900)}`);
	const started = Date.now();
	expect((await ask(stub, "Two")).status).toBe("done");
	expect(Date.now() - started).toBeLessThan(2_000);
	expect(viewOf(requests[1])).toContain("0+1|user: One: words");
});

it("passes a hung model over for the next one, and keeps a line it has when only the last try hangs", async () => {
	memoryOptions = { ...memoryOptions, callMs: 300 };
	const { first } = withSpare("user: from the spare");
	first.setResponses([hang]);
	main.setResponses([reply("Ok.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-hung"));
	await ask(stub, long("One"));
	await summarized(stub);
	const viewNow = async (of: DurableObjectStub) => ((await (await of.fetch("https://agent/memory?view")).json()) as { view: string }).view;
	expect(await viewNow(stub)).toContain("0+1|user: from the spare");

	const tooLong = (n: number) => () => fauxAssistantMessage(`user: plan ${"x".repeat(n)}`);
	first.setResponses([tooLong(900), tooLong(700), tooLong(800), hang]);
	main.setResponses([reply("Ok.")]);
	const other = env.AGENT.get(env.AGENT.idFromName("memory-hung-last"));
	await ask(other, long("One"));
	await summarized(other);
	expect(await viewNow(other)).toContain(`0+1|user: plan ${"x".repeat(700)}\n`);
});

it("shows what has no summary by whose words it is, whatever piles up after it", async () => {
	main.setResponses([]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-raw"));
	await stub.fetch("https://agent/memory");
	const view = async (messages: LogMessage[]) =>
		(runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => Promise<string>) => Promise<string>)(stub, async (_instance, state) => {
			state.storage.sql.exec("DELETE FROM optchat_messages");
			state.storage.sql.exec("DELETE FROM optchat_runs");
			state.storage.sql.exec("DELETE FROM optchat_nodes");
			state.storage.sql.exec("DELETE FROM optchat_meta WHERE key = 'view'");
			const memory = new Memory(state.storage, () => ({ entries: async () => ({ items: [] }) }) as never, () => createModels(), { ...DEFAULT_MEMORY_OPTIONS, view: 1e9, retryMs: 1e6 }, () => {});
			memory.store.appendMessages(messages.map((message) => ({ message, entry: 1, date: 0 })), 1);
			const again = new Memory(state.storage, () => ({ entries: async () => ({ items: [] }) }) as never, () => createModels(), { ...DEFAULT_MEMORY_OPTIONS, view: 1e9, retryMs: 1e6 }, () => {});
			return (await again.runView(1, 2)).join("");
		});
	const say = (kind: LogMessage["kind"], text: string): LogMessage => ({ kind, text });
	const report = say("talk", `(scheduled job "Digest", reported on its own) ${filler(6_000)}`);
	const order = say("user", `Never push to main. ${filler(600)}`);

	const piled = await view([order, say("talk", `Understood. ${filler(600)} Anything else?`), ...Array.from({ length: 6 }, () => report)]);
	expect(piled).toContain("0+1|user: Never push to main.");
	expect(piled).toContain("Anything else?");

	const outside = await view([
		order,
		say("tool", `bash ${JSON.stringify({ command: `echo ${filler(3_000)}` })}`),
		say("echo", `SECRET-ECHO ${filler(900)}`),
		say("talk", `(GitHub notice, posted on its own; names) SECRET-GITHUB ${filler(900)}`),
		say("talk", `(live ticker, posted on its own; scores) SECRET-TICKER ${filler(900)}`),
		say("echo", "short result"),
		say("echo", `(answer from the user's agent Rex (rex), which they tagged in their message; not from the user) Found it. ${filler(6_000)} Fix it?`),
	]);
	expect(outside).not.toContain("SECRET");
	expect(outside.match(/not summarized yet/g)).toHaveLength(3);
	expect(outside).toContain("5+1|echo: short result");
	expect(outside).toMatch(/not from the user\) Found it\..*Fix it\?/);
	expect(outside.split("\n").find((line) => line.startsWith("1+1|"))!.length).toBeLessThan(520);

	const many = await view(Array.from({ length: 60 }, (_, k) => say((["user", "talk", "tool"] as const)[k % 3], `${k} ${filler(3_000)}`)));
	expect(many.length).toBeLessThan(24_000 + 60 * 50);
});

/** `compactor` refuses for want of credit; `spare` answers `text`. */
function withSpare(text: string) {
	const spare = fauxProvider({ provider: `fauxs-${compactorCount}`, models: [{ id: "s" }] });
	const first = compactor;
	const refuse = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: '402: {"message":"Insufficient Balance"}' });
	first.setResponses(Array.from({ length: 50 }, () => refuse));
	spare.setResponses(Array.from({ length: 50 }, () => () => fauxAssistantMessage(text)));
	memoryOptions = { ...memoryOptions, retryMs: 10_000, compactorFallbacks: [{ provider: spare.provider.id, modelId: "s" }] };
	setAgentDepsFactory(() => {
		const models = createModels();
		for (const each of [main, first, spare]) models.setProvider(each.provider);
		return { models, model: { provider: "faux", modelId: "main" }, memory: memoryOptions };
	});
	return { first, spare };
}
const long = (what: string) => `${what}: ${"words ".repeat(200)}`;

it("summarizes with the next model at once when the first is out of credit, passes the first over, and goes back to it once it answers", async () => {
	memoryOptions = { ...memoryOptions, refusedMs: 1_500 };
	const { first, spare } = withSpare("user: sent a long message");
	main.setResponses([reply("Ok."), reply("Still here."), reply("And here."), reply("Bye.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-fallback"));
	const started = Date.now();
	await ask(stub, long("One"));
	expect((await askSummarized(stub, long("Two"))).status).toBe("done");
	expect(viewOf(requests[1])).toContain("0+1|user: sent a long message");
	expect((await askSummarized(stub, "Three")).status).toBe("done");
	expect(Date.now() - started).toBeLessThan(5_000); // not one retryMs
	expect(first.state.callCount).toBeLessThan(spare.state.callCount + 1);

	// Topped up: the first is asked again once its time is over.
	first.setResponses(Array.from({ length: 50 }, () => () => fauxAssistantMessage("user: from the first again")));
	await new Promise((resolve) => setTimeout(resolve, 1_600));
	await summarized(stub);
	const before = spare.state.callCount;
	await ask(stub, long("Four"));
	await vi.waitFor(async () => expect(((await (await stub.fetch("https://agent/memory?view")).json()) as { view: string }).view).toContain("from the first again"), 3_000);
	expect(spare.state.callCount).toBe(before);
});

it("tells an account's refusal from a passing failure", () => {
	expect(accountRefusal('402: {"message":"Insufficient Balance"}')).toBe(true);
	expect(accountRefusal("You exceeded your current quota, please check your plan and billing details")).toBe(true);
	expect(accountRefusal("401 Unauthorized")).toBe(true);
	for (const whose of ["", "workspace "]) expect(accountRefusal(`400: You have reached your specified ${whose}API usage limits.`)).toBe(true);
	expect(accountRefusal('429: {"type":"GoUsageLimitError","message":"Monthly usage limit reached"}')).toBe(true);
	for (const passing of ["429: rate limited", "500: internal error, request 402", "fetch failed"]) expect(accountRefusal(passing)).toBe(false);
});

it("keeps answering when the transcript far exceeds the model's context window (compaction is off)", async () => {
	compactor.setResponses(Array.from({ length: 50 }, () => () => fauxAssistantMessage("user: a long message")));
	main.setResponses(Array.from({ length: 6 }, (_, k) => reply(`Reply ${k}.`)));
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-window"));
	for (let k = 0; k < 6; k++) {
		// ~3,000 tokens each against a 4,000-token window: the raw transcript overflows after two turns.
		const settled = await ask(stub, `Turn ${k}: ${"lorem ipsum dolor sit amet ".repeat(450)}`);
		expect(settled.status, settled.detail).toBe("done");
	}
	expect(requests).toHaveLength(6);
});

it("rebuilds the log and tree from the transcript, from where memory started", async () => {
	main.setResponses([reply("First answer."), reply([fauxToolCall("zoom", { id: 0, n: 1 })], "toolUse"), reply("Second answer.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-rebuild"));
	await ask(stub, "First question.");
	await ask(stub, "Second question.");
	const before = (await (await stub.fetch("https://agent/memory?view")).json()) as { view: string; messages: number };
	const rebuilt = (await (await stub.fetch("https://agent/memory/rebuild", { method: "POST" })).json()) as { messages: number };
	expect(rebuilt.messages).toBe(before.messages);
	const after = (await (await stub.fetch("https://agent/memory?view")).json()) as { view: string };
	expect(after.view).toBe(before.view);
	expect(after.view).toContain("|echo: (zoom output: lines already in memory)");
	expect(after.view).not.toContain("0+0|user");
});

const later = (ms: number, text: string) => () =>
	new Promise<ReturnType<typeof fauxAssistantMessage>>((resolve) => setTimeout(() => resolve(fauxAssistantMessage(text)), ms));

it("ignores a compactor job from before a rebuild, so no node is built twice", async () => {
	const long = `Plan: ${"migrate everything carefully, step by step. ".repeat(20)}`;
	// The pre-rebuild job finishes first, while the rebuilt tree's job for the same node is still running.
	compactor.setResponses([later(300, "user: OLD summary"), later(900, "user: NEW summary"), later(10, "user: DUPLICATE")]);
	main.setResponses([reply("ok")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-rebuild-race"));
	await ask(stub, long);
	const calls = compactor.state.callCount;
	await stub.fetch("https://agent/memory/rebuild", { method: "POST" });
	await new Promise((resolve) => setTimeout(resolve, 1_500));
	const memory = (await (await stub.fetch("https://agent/memory?view")).json()) as { view: string };
	expect(memory.view).toContain("0+1|user: NEW summary");
	expect(compactor.state.callCount - calls).toBe(1); // only the rebuilt job ran after the rebuild; no duplicate
});

it("stops retrying a compactor that keeps failing, and resumes on new activity", async () => {
	memoryOptions = { ...memoryOptions, retryMs: 50, stallMs: 300 };
	const failing = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider down" });
	compactor.setResponses(Array.from({ length: 200 }, () => failing));
	main.setResponses([reply("ok"), reply("still ok")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-stall"));
	await ask(stub, `Long: ${"words ".repeat(200)}`);
	await new Promise((resolve) => setTimeout(resolve, 700)); // past the stall window
	const stalledAt = compactor.state.callCount;
	await new Promise((resolve) => setTimeout(resolve, 500));
	expect(compactor.state.callCount).toBe(stalledAt); // no retries while stalled: nothing keeps the object awake
	await ask(stub, "Hello again"); // new activity resumes it
	expect(compactor.state.callCount).toBeGreaterThan(stalledAt);
});

it("recalls earlier messages by their words, leaving out the run underway, and logs only that it ran", async () => {
	main.setResponses([
		reply("Pushed pi/live-ticker."),
		reply([fauxToolCall("recall", { query: "BRANCH" })], "toolUse"),
		reply([fauxToolCall("recall", { query: "branch", since: "Oct 14" })], "toolUse"),
		reply([fauxToolCall("recall", { query: "branch", until: "2026-02-30" })], "toolUse"),
		reply("You pushed pi/live-ticker."),
	]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-recall"));
	await ask(stub, "Push the ticker branch to origin.");
	expect((await ask(stub, "Which branch did I push?")).status).toBe("done");

	const result = textOf(requests[2].at(-1)!);
	expect(result).toContain("1 message match");
	expect(result).toMatch(/0\+1\|user \d{4}-\d{2}-\d{2} \d{2}:\d{2}: Push the ticker branch to origin\./);
	// This run's own message holds the word too, but the run is already in the request.
	expect(result).not.toContain("Which branch");
	// Dates are ISO only: anything else would be guessed at.
	expect(textOf(requests[3].at(-1)!)).toContain("Not a date: Oct 14.");
	expect(textOf(requests[4].at(-1)!)).toContain("Not a date: 2026-02-30."); // not rolled over to March

	const memory = (await (await stub.fetch("https://agent/memory?view")).json()) as { view: string };
	expect(memory.view).toContain("(recall output: messages already in memory)");
	expect(memory.view).not.toMatch(/echo: .*0\+1\|user/);
});

it("finds a message by since and until to the millisecond, by the date it was shown with, and at a midnight that repeats or is skipped", async () => {
	main.setResponses([reply("Noted.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-recall-bounds"));
	await ask(stub, "The zebra marker.");
	const inside = <T,>(fn: (instance: any, state: DurableObjectState) => T) => (runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T) => Promise<T>)(stub, fn);
	for (let tries = 0; (await inside((_i, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM optchat_messages").one().n)) < 1; tries++) {
		if (tries > 100) throw new Error("the message was never logged");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	// Message 0 dated `iso`; recall in `timeZone` (the deployment's, Asia/Dhaka in tests, unless given).
	const dated = (iso: string) => inside((_i, state) => void state.storage.sql.exec("UPDATE optchat_messages SET date = ? WHERE i = 0", Date.parse(iso)));
	const recall = (filter: { since?: string; until?: string }, timeZone = "Asia/Dhaka") =>
		inside((instance) => {
			instance.memory.options = { ...instance.memory.options, timeZone };
			return instance.memory.recall("zebra", filter) as string;
		});
	const found = (result: string) => result.includes("0+1|user");

	// 09:30:20 in Dhaka: on either side of a cutoff seconds or a fraction of one away.
	await dated("2026-11-24T03:30:20.000Z");
	expect(found(await recall({ until: "2026-11-24 09:30:45.750" }))).toBe(true);
	expect(found(await recall({ until: "2026-11-24 09:30:20" }))).toBe(false);
	expect(found(await recall({ since: "2026-11-24 09:30:20" }))).toBe(true);
	expect(found(await recall({ since: "2026-11-24 09:30:20.001" }))).toBe(false);
	expect(await recall({ since: "2026-11-24 09:30:99" })).toContain("Not a date: 2026-11-24 09:30:99.");

	// What date and recall show is taken back as it is: date's to the millisecond, a recall line's to the minute.
	await dated("2026-11-24T03:30:20.750Z");
	const shown = await inside((instance) => instance.memory.date(0) as string);
	expect(shown).toBe("2026-11-24T09:30:20.750+06:00");
	expect(found(await recall({ since: shown }))).toBe(true);
	expect(found(await recall({ until: shown }))).toBe(false);
	const line = (await recall({ since: "2026-11-24" })).match(/0\+1\|user ([^:]+:\d{2}):/)![1];
	expect(line).toBe("2026-11-24 09:30");
	expect(recallMoment(line, "Asia/Dhaka")).toBe(Date.parse("2026-11-24T03:30:00Z"));

	// Amman's first 00:30 on 2021-10-29 (21:30Z), before clocks went back an hour: that day's, not the day before's.
	await dated("2021-10-28T21:30:00Z");
	expect(found(await recall({ since: "2021-10-29" }, "Asia/Amman"))).toBe(true);
	expect(found(await recall({ until: "2021-10-29" }, "Asia/Amman"))).toBe(false);
	// Beirut's 2026-03-29 began at 01:00 (22:00Z): clocks skipped its midnight.
	await dated("2026-03-28T22:00:00Z");
	expect(found(await recall({ since: "2026-03-29" }, "Asia/Beirut"))).toBe(true);
	expect(found(await recall({ until: "2026-03-29" }, "Asia/Beirut"))).toBe(false);
	await dated("2026-03-28T21:59:59.999Z");
	expect(found(await recall({ since: "2026-03-29" }, "Asia/Beirut"))).toBe(false);
	expect(found(await recall({ until: "2026-03-29" }, "Asia/Beirut"))).toBe(true);
});

it("trims Main's active pi-durable context with a silent head marker while keeping OptChat view, tool rounds, and react working", async () => {
	main.setResponses([
		reply("First reply."),
		reply("Second reply."),
		reply("Third reply."),
		reply("Fourth reply."),
		reply([fauxToolCall("date", { id: 0 }), fauxToolCall("react", { emoji: "👍", id: 0 })], "toolUse"),
		reply("Done after trim."),
	]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-trim-head"));
	for (const prompt of ["Turn one", "Turn two", "Turn three", "Turn four"]) {
		expect((await ask(stub, prompt)).status).toBe("done");
	}
	const inside = <T,>(fn: (instance: any) => Promise<T> | T) =>
		(runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any) => Promise<T> | T) => Promise<T>)(stub, fn);

	const beforeTrim = (await (await stub.fetch("https://agent/context")).json()) as Msg[];
	expect(beforeTrim.filter((m) => m.role === "user").length).toBe(4);

	// Trim with a small test threshold so the active context drops older turns while preserving the latest one.
	const trimmed = await inside((instance) => trimMainContext(instance.root, BACKGROUND_CONTEXT, { maxEntries: 4, keepEntries: 3 }));
	expect(trimmed).toBe(true);

	const afterTrim = (await (await stub.fetch("https://agent/context")).json()) as Msg[];
	expect(afterTrim.filter((m) => m.role === "user").length).toBeLessThan(4);
	expect(JSON.stringify(afterTrim)).toContain("Turn four");
	expect(JSON.stringify(afterTrim)).not.toContain("Turn one");

	// Full transcript still holds the head marker and every older entry, and `beforeRequest` + `react` never call `root.context()`.
	const hasHead = await inside(async (instance) => {
		const page = await instance.root.entries({}, 50, undefined, BACKGROUND_CONTEXT);
		instance.__testContextCalls = 0;
		const orig = instance.root.context.bind(instance.root);
		instance.root.context = (...args: unknown[]) => {
			instance.__testContextCalls++;
			return orig(...args);
		};
		return page.items.some((entry: { kind: string }) => entry.kind === MEMORY_HEAD_KIND);
	});
	expect(hasHead).toBe(true);

	// Multi-step tool round after trimming: both `date` and `react` on entry 0 (which is behind the head marker!) succeed,
	// and the OptChat view still carries Turn one while `beforeRequest` never touches `root.context()`.
	expect((await ask(stub, "Check turn one")).status).toBe("done");
	const [step1, step2] = requests.slice(-2);
	expect(viewOf(step1)).toBe(viewOf(step2));
	expect(viewOf(step1)).toContain("Turn one");
	expect(step2.map((m) => m.role)).toEqual(["system", "user", "assistant", "toolResult", "toolResult"]);
	expect(textOf(step2[4])).toContain("Reacted 👍.");
	expect(await inside((instance) => instance.__testContextCalls as number)).toBe(0);
});

it("skips trimming while a run is busy so queued follow-ups never lose their system prompt or tools", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-trim-busy-queued"));
	const inside = <T,>(fn: (instance: any) => Promise<T> | T) =>
		(runInDurableObject as unknown as (stub: DurableObjectStub, fn: (instance: any) => Promise<T> | T) => Promise<T>)(stub, fn);

	let releaseFirst!: () => void;
	const holdFirst = new Promise<void>((resolve) => (releaseFirst = resolve));
	let firstStarted!: () => void;
	const waitFirstStarted = new Promise<void>((resolve) => (firstStarted = resolve));

	main.setResponses([
		reply("Earlier one."),
		reply("Earlier two."),
		async (context: { messages: unknown[] }) => {
			requests.push(JSON.parse(JSON.stringify(context.messages)));
			firstStarted();
			await holdFirst;
			return fauxAssistantMessage("Finished long run.");
		},
		reply("Answered queued follow-up."),
	]);

	expect((await ask(stub, "Seed one")).status).toBe("done");
	expect((await ask(stub, "Seed two")).status).toBe("done");

	// Start a run and queue a follow-up message behind it; while busy, `trimMainContext` without `allowBusy` must skip.
	const firstSubmit = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "Long run" }) })).json()) as { submissionId: number };
	await waitFirstStarted;
	const queuedSubmit = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "Queued follow-up" }) })).json()) as { submissionId: number };

	const trimmedWhileBusy = await inside((instance) => trimMainContext(instance.root, BACKGROUND_CONTEXT, { maxEntries: 2, keepEntries: 1 }));
	expect(trimmedWhileBusy).toBe(false);

	releaseFirst();
	const firstDone = (await (await stub.fetch(`https://agent/wait?submission=${firstSubmit.submissionId}`)).json()) as { status: string };
	const queuedDone = (await (await stub.fetch(`https://agent/wait?submission=${queuedSubmit.submissionId}`)).json()) as { status: string };
	expect(firstDone.status).toBe("done");
	expect(queuedDone.status).toBe("done");

	// Both the busy run and the queued follow-up kept their full system prompt and tools.
	for (const req of requests.slice(-2)) {
		const system = req[0] as Msg & { toolsAdded?: unknown[] };
		expect(system.role).toBe("system");
		expect(Object.keys(system.sections ?? {}).length).toBeGreaterThan(0);
		expect((system.toolsAdded ?? []).length).toBeGreaterThan(0);
	}
});

it("puts a compacted run's first message, its photos, the summary and a message sent meanwhile in one user message", () => {
	const text = (value: string) => ({ type: "text" as const, text: value });
	const photo = { type: "image" as const, data: "AA==", mimeType: "image/png" };
	const user = (content: string | (typeof photo | ReturnType<typeof text>)[]) => ({ role: "user" as const, content, timestamp: 1 });
	const system = { role: "system" as const, content: "Be brief.", timestamp: 0 };
	const answer = fauxAssistantMessage("On it.");
	const sent = rewriteCompactedRequest([system, user([text("the summary")]), user("also this"), answer], user([text("look at this"), photo]), ["<chat>\n</chat>"]);
	expect(sent.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
	expect(sent[1].content).toEqual([text("<chat>\n</chat>"), text("look at this"), photo, text("the summary"), text("also this")]);
});
