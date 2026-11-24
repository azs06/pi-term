import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { type MemoryOptions, messageDate, recallMoment } from "../src/memory/memory.ts";

type Msg = { role: string; content: unknown; sections?: Record<string, string> };

const main = fauxProvider({ provider: "faux", models: [{ id: "main", contextWindow: 4_000 }] });
/**
 * A fresh compactor provider per test. Agents from earlier tests keep running (some retry failing jobs forever), and a
 * shared provider would let them consume this test's scripted responses.
 */
let compactor = fauxProvider({ provider: "fauxc-0", models: [{ id: "c" }] });
let compactorCount = 0;

let memoryOptions: Partial<MemoryOptions>;
/** Every request the main model received, as plain messages. */
let requests: Msg[][];

beforeEach(() => {
	requests = [];
	compactor = fauxProvider({ provider: `fauxc-${++compactorCount}`, models: [{ id: "c" }] });
	const ownCompactor = compactor;
	memoryOptions = { compactor: { provider: ownCompactor.provider.id, modelId: "c" }, retryMs: 100, settleMs: 5_000 };
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(main.provider);
		models.setProvider(ownCompactor.provider);
		return { models, model: { provider: "faux", modelId: "main" }, memory: memoryOptions };
	});
});

/** A scripted main-model reply that records the request it answered. */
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

const textOf = (message: Msg) => JSON.stringify(message.content);
/** The view's blocks: the first user message's text blocks up to the one closing the chat. */
const viewBlocks = (request: Msg[]) => {
	const blocks = (request.find((m) => m.role === "user")!.content as { text: string }[]).map((block) => block.text);
	return blocks.slice(0, blocks.findIndex((text) => text.endsWith("</chat>")) + 1);
};
const viewOf = (request: Msg[]) => viewBlocks(request).join("");

it("shows earlier turns only through the view, as summary lines with ids", async () => {
	main.setResponses([reply("Paris is the capital of France."), reply("You asked about France.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-turns"));
	expect((await ask(stub, "What is the capital of France?")).status).toBe("done");
	expect((await ask(stub, "What did I ask before?")).status).toBe("done");

	const second = requests[1];
	expect(second.map((m) => m.role)).toEqual(["system", "user"]); // no raw history: one system, one user message
	const view = viewOf(second);
	expect(view).toBe("<chat>\n0+1|user: What is the capital of France?\n1+1|talk: Paris is the capital of France.\n</chat>");
	expect(textOf(second[1])).toContain("What did I ask before?"); // the new message follows the view
	// The prompt is the OptChat one, with the zoom and date tools.
	const system = JSON.stringify(second[0]);
	expect(system).toContain("You keep no memory between turns");
	expect(system).toContain('"name":"zoom"');
	expect(system).toContain('"name":"date"');
	expect(system).toContain('"name":"recall"');
});

it("gives every step of a run the identical view, and logs tool calls and results", async () => {
	main.setResponses([reply("Noted."), reply([fauxToolCall("date", { id: 0 })], "toolUse"), reply("It was today.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-steps"));
	await ask(stub, "Remember that I like tea.");
	expect((await ask(stub, "When did I say that?")).status).toBe("done");

	const [, step1, step2] = requests;
	expect(viewOf(step1)).toBe(viewOf(step2)); // byte-identical within the run: the prefix stays cached
	expect(step2.map((m) => m.role)).toEqual(["system", "user", "assistant", "toolResult"]);
	// date(0) answered from the log, in the user's zone (TIMEZONE, Asia/Dhaka in tests)
	expect(textOf(step2[3])).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2} \(Asia\/Dhaka\)/);

	const memory = (await (await stub.fetch("https://agent/memory?view")).json()) as { view: string; messages: number };
	expect(memory.messages).toBe(6); // user, talk, user, tool, echo, talk
	expect(memory.view).toContain('|tool: date {"id":0}');
});

it("dates a message in the user's zone: 01:30 in Dhaka is the next day, though still the day before in UTC", () => {
	const at = Date.UTC(2026, 10, 23, 19, 30);
	expect(messageDate(at, "Asia/Dhaka")).toBe("2026-11-24 01:30 (Asia/Dhaka)");
	expect(messageDate(at, "UTC")).toBe("2026-11-23 19:30 (UTC)");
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
	for (let k = 0; k < 14; k++) expect((await ask(stub, `Question ${k}? ${"Some detail. ".repeat(15)}`)).status).toBe("done");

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
	await ask(stub, "What comes first?");

	// Memory's default: no reasoning, then high for the fourth and last try.
	expect(reasoning).toEqual([undefined, undefined, undefined, "high"]);
	expect(viewOf(requests[1])).toContain(`0+1|user: plan ${"x".repeat(550)}`);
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
	await ask(stub, "What comes first?");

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

it("goes ahead with placeholders when the compactor cannot keep up, instead of waiting forever", async () => {
	memoryOptions = { ...memoryOptions, settleMs: 300 };
	compactor.setResponses(Array.from({ length: 50 }, () => () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "compactor down" })));
	main.setResponses([reply("Ok."), reply("Still here.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("memory-settle"));
	await ask(stub, `A long message: ${"words ".repeat(200)}`);
	const started = Date.now();
	expect((await ask(stub, "Are you there?")).status).toBe("done");
	expect(Date.now() - started).toBeLessThan(4_000);
	expect(viewOf(requests[1])).toContain("0+1|(not summarized yet: zoom it)");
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
	memoryOptions = { ...memoryOptions, retryMs: 50, stallMs: 300, settleMs: 200 };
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
