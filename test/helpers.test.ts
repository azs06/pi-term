import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { helperTiming } from "../src/helpers/extension.ts";

const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
const cheap = fauxProvider({ provider: "cheap", models: [{ id: "small" }, { id: "pricey", cost: { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 } }] });
let helperModel: string;

beforeEach(() => {
	helperModel = "small";
	main.setResponses([]);
	cheap.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(main.provider);
		models.setProvider(cheap.provider);
		return { models, model: { provider: "faux", modelId: "tools" }, jobModel: { provider: "cheap", modelId: helperModel } };
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));

type Message = { role: string; content: unknown; isError?: boolean };
const textOf = (m: Message | undefined) => (Array.isArray(m?.content) ? (m.content as { text?: string }[]).map((p) => p.text ?? "").join("") : String(m?.content ?? ""));

async function ask(stub: DurableObjectStub, text: string) {
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text }) })).json()) as { submissionId: number };
	await stub.fetch(`https://agent/wait?submission=${submissionId}`);
}

it("hands a task to a helper on the small model and returns only its answer", async () => {
	const seen: { helperPrompt?: string; toolResult?: Message } = {};
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("helper", { task: "Find the capital of France. Answer with the city only." })], { stopReason: "toolUse" }),
		(context) => {
			seen.toolResult = (context.messages as unknown as Message[]).findLast((m) => m.role === "toolResult");
			return fauxAssistantMessage("It's Paris.");
		},
	]);
	cheap.setResponses([
		(context) => {
			seen.helperPrompt = textOf((context.messages as unknown as Message[]).findLast((m) => m.role === "user"));
			return fauxAssistantMessage("Paris");
		},
	]);
	const stub = agent("helper-answer");
	await ask(stub, "capital of France? use a helper");
	expect(seen.helperPrompt).toBe("Find the capital of France. Answer with the city only.");
	expect(seen.toolResult?.isError).toBeFalsy();
	expect(textOf(seen.toolResult)).toMatch(/^Paris\n\(helper spent \$0\.0000\)$/);
	// The main chat's context has the answer, not the helper's conversation.
	const context = JSON.stringify((await (await stub.fetch("https://agent/context")).json()) as unknown);
	expect(context).toContain("It's Paris.");
});

it("runs helpers called in one turn at once", async () => {
	let running = 0;
	let most = 0;
	const slow = (answer: string) => async () => {
		running++;
		most = Math.max(most, running);
		await new Promise((resolve) => setTimeout(resolve, 150));
		running--;
		return fauxAssistantMessage(answer);
	};
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("helper", { task: "one" }), fauxToolCall("helper", { task: "two" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	cheap.setResponses([slow("1"), slow("2")]);
	await ask(agent("helper-parallel"), "two helpers");
	expect(most).toBe(2);
});

it("stops a helper that runs past its time limit, and says so", async () => {
	helperTiming.runMs = 100;
	let result: Message | undefined;
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("helper", { task: "take forever" })], { stopReason: "toolUse" }),
		(context) => {
			result = (context.messages as unknown as Message[]).findLast((m) => m.role === "toolResult");
			return fauxAssistantMessage("ok");
		},
	]);
	cheap.setResponses([
		async () => {
			await new Promise((resolve) => setTimeout(resolve, 2_000));
			return fauxAssistantMessage("too late");
		},
	]);
	try {
		await ask(agent("helper-timeout"), "go");
	} finally {
		helperTiming.runMs = 10 * 60_000;
	}
	expect(result?.isError).toBe(true);
	expect(textOf(result)).toContain("The helper was stopped: it ran longer than");
});

it("asks the user before a helper's outward action", async () => {
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("helper", { task: "push the branch", machine: true })], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	cheap.setResponses([
		fauxAssistantMessage([fauxToolCall("bash", { command: "git push origin pi/x" })], { stopReason: "toolUse" }),
		(context) => {
			const last = (context.messages as unknown as Message[]).findLast((m) => m.role === "toolResult");
			return fauxAssistantMessage(textOf(last).includes("denied") ? "The push was denied." : "pushed");
		},
	]);
	const stub = agent("helper-approval");
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "go" }) })).json()) as { submissionId: number };
	let pending: { id: string; what: string }[] = [];
	for (let i = 0; i < 200 && pending.length === 0; i++) {
		pending = ((await (await stub.fetch("https://agent/approvals")).json()) as { pending: typeof pending }).pending;
		if (pending.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
	}
	expect(pending).toMatchObject([{ what: "Push code" }]);
	await stub.fetch(`https://agent/approvals/${pending[0].id}`, { method: "POST", body: JSON.stringify({ approve: false }) });
	await stub.fetch(`https://agent/wait?submission=${submissionId}`);
});

it("runs a background helper without waiting, and brings its answer back as a message", async () => {
	const seen: string[] = [];
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("helper", { task: "Count the moons of Mars.", background: true, title: "moons" })], { stopReason: "toolUse" }),
		(context) => {
			seen.push(textOf((context.messages as unknown as Message[]).findLast((m) => m.role === "toolResult")));
			return fauxAssistantMessage("It's running.");
		},
		(context) => {
			seen.push(textOf((context.messages as unknown as Message[]).findLast((m) => m.role === "user")));
			return fauxAssistantMessage("Mars has two moons.");
		},
	]);
	cheap.setResponses([
		async () => {
			await new Promise((resolve) => setTimeout(resolve, 300));
			return fauxAssistantMessage("Two: Phobos and Deimos.");
		},
	]);
	const stub = agent("helper-background");
	await ask(stub, "how many moons does Mars have? look it up in the background");
	expect(seen[0]).toMatch(/^Started background helper /);
	// The sidebar lists it while it runs, without its conversation.
	const running = (await (await stub.fetch("https://agent/helpers")).json()) as { runs: Record<string, unknown>[] };
	expect(running.runs).toEqual([expect.objectContaining({ title: "moons", task: "Count the moons of Mars.", machine: expect.any(Boolean), startedAt: expect.any(Number) })]);
	expect(running.runs[0]).not.toHaveProperty("conversationId");
	for (let i = 0; i < 200 && seen.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 25));
	expect(seen[1]).toContain('[Background helper "moons" finished.');
	expect(seen[1]).toContain("Two: Phobos and Deimos.");
	for (let i = 0; i < 40; i++) {
		if (!((await (await stub.fetch("https://agent/helpers")).json()) as { runs: unknown[] }).runs.length) break;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	expect(((await (await stub.fetch("https://agent/helpers")).json()) as { runs: unknown[] }).runs).toEqual([]);
});
