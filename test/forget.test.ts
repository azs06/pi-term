import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { FORGOTTEN } from "../src/memory/erase.ts";

const main = fauxProvider({ provider: "faux", models: [{ id: "main" }] });
let compactorCount = 0;

beforeEach(() => {
	// Every line here is short enough to be its own summary, so the compactor model is never called.
	const compactor = fauxProvider({ provider: `forget-c-${++compactorCount}`, models: [{ id: "c" }] });
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(main.provider);
		models.setProvider(compactor.provider);
		return { models, model: { provider: "faux", modelId: "main" }, memory: { compactor: { provider: compactor.provider.id, modelId: "c" }, retryMs: 100 } };
	});
});

const SECRET = "the vault code is 4-8-15-16-23-42, keep it safe";

async function ask(stub: DurableObjectStub, text: string) {
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text }) })).json()) as { submissionId: number };
	return (await (await stub.fetch(`https://agent/wait?submission=${submissionId}`)).json()) as { status: string };
}

async function post(stub: DurableObjectStub, path: string, body: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method: "POST", body: JSON.stringify(body) });
	return { status: response.status, body: (await response.json()) as any };
}

/** The memory view once every line is summarized again. */
async function settledView(stub: DurableObjectStub): Promise<string> {
	for (let attempt = 0; attempt < 100; attempt++) {
		const { view } = (await (await stub.fetch("https://agent/memory?view")).json()) as { view: string };
		if (!view.includes("not summarized yet")) return view;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("memory never settled");
}

/** Every row of pi-durable's and OptChat's tables, as one string. */
function everything(stub: DurableObjectStub): Promise<string> {
	return runInDurableObject(stub, (_instance, state) => {
		const tables = [...state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf%'")].map((row) => row.name);
		return tables.map((table) => JSON.stringify([...state.storage.sql.exec(`SELECT * FROM ${table}`)])).join("\n");
	});
}

it("erases a message and a later reply that quoted it, from the transcript, records, and memory", async () => {
	main.setResponses([fauxAssistantMessage(`Saved: "${SECRET}".`), fauxAssistantMessage("Thanks!"), fauxAssistantMessage("Sunny.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("forget-erase"));
	await ask(stub, SECRET);
	await ask(stub, "Thanks!");
	await ask(stub, "Weather?");
	expect(await settledView(stub)).toContain(SECRET);
	expect(await everything(stub)).toContain(SECRET);

	const forgot = await post(stub, "/memory/forget", { id: 0, n: 1 });
	expect(forgot.status).toBe(200);
	expect(forgot.body).toMatchObject({ entries: 2, messages: 2, quoting: 1 }); // the user message, and the reply quoting it

	expect(await everything(stub)).not.toContain(SECRET); // transcript, submissions, tasks, revisions, memory: all gone
	const view = await settledView(stub);
	expect(view).not.toContain(SECRET);
	expect(view).toContain(`0+1|user: ${FORGOTTEN}`);
	expect(view).toContain(`1+1|talk: ${FORGOTTEN}`);
	expect(view).toContain("user: Weather?"); // the rest is untouched

	// Short texts are erased only in the forgotten entries: the other "Thanks!" stays.
	await post(stub, "/memory/forget", { id: 2, n: 1 });
	const after = await settledView(stub);
	expect(after).toContain(`2+1|user: ${FORGOTTEN}`);
	expect(after).toContain("3+1|talk: Thanks!");

	const context = (await (await stub.fetch("https://agent/context")).json()) as { role: string; content: unknown }[];
	expect(JSON.stringify(context)).not.toContain(SECRET);
	expect(context.find((m) => m.role === "user")?.content).toBe(FORGOTTEN);

	const audit = (await (await stub.fetch("https://agent/memory/forgotten")).json()) as { action: string; by: string; detail: unknown }[];
	expect(audit.map((row) => [row.action, row.by])).toEqual([
		["forget", "user"],
		["forget", "user"],
	]);
	expect(JSON.stringify(audit)).not.toContain("vault");

	const runViews = await runInDurableObject(stub, (_instance, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM optchat_runs").one().n);
	expect(runViews).toBe(0);
});

it("lets the agent forget earlier messages but not the turn in progress", async () => {
	const stub = env.AGENT.get(env.AGENT.idFromName("forget-agent"));
	main.setResponses([fauxAssistantMessage("Noted.")]);
	await ask(stub, `Remember ${SECRET}.`);
	let results: string[] = [];
	main.setResponses([
		fauxAssistantMessage([fauxToolCall("forget", { id: 2, n: 1 })], { stopReason: "toolUse" }), // this turn's own message
		fauxAssistantMessage([fauxToolCall("forget", { id: 0, n: 2 })], { stopReason: "toolUse" }),
		(context) => {
			results = (context.messages as { role: string; content: { text?: string }[] }[]).filter((m) => m.role === "toolResult").map((m) => m.content[0]?.text ?? "");
			return fauxAssistantMessage("Done.");
		},
	]);
	expect((await ask(stub, "Forget the code I gave you.")).status).toBe("done");
	expect(results[0]).toContain("turn in progress");
	expect(results[1]).toContain("Forgot 2 messages");
	expect(await settledView(stub)).not.toContain(SECRET);
	const audit = (await (await stub.fetch("https://agent/memory/forgotten")).json()) as { by: string }[];
	expect(audit.map((row) => row.by)).toEqual(["agent"]);
});

it("replaces a summary line and refuses what is not a line", async () => {
	main.setResponses([fauxAssistantMessage("Hello."), fauxAssistantMessage("Hi again.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("forget-correct"));
	await ask(stub, "Hi");
	await ask(stub, "Hey");
	await settledView(stub);
	expect((await post(stub, "/memory/correct", { id: 0, n: 1, text: "user: said hello (corrected)" })).status).toBe(200);
	expect(await settledView(stub)).toContain("0+1|user: said hello (corrected)");
	expect((await post(stub, "/memory/correct", { id: 1, n: 2, text: "x" })).body.error).toContain("not a line");
	expect((await post(stub, "/memory/forget", { id: 0, n: 99 })).body.error).toContain("memory holds messages");
});

it("keeps summarizing after forgetting a message under a coarse line", async () => {
	const compactor = fauxProvider({ provider: `forget-c-${++compactorCount}`, models: [{ id: "c" }] });
	// A small view budget folds older messages into coarse lines (levels 2 and up), as in a long-lived chat.
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(main.provider);
		models.setProvider(compactor.provider);
		return { models, model: { provider: "faux", modelId: "main" }, memory: { compactor: { provider: compactor.provider.id, modelId: "c" }, retryMs: 100, view: 120 } };
	});
	const stub = env.AGENT.get(env.AGENT.idFromName("forget-coarse"));
	for (let k = 0; k < 8; k++) {
		main.setResponses([fauxAssistantMessage(`reply ${k}`)]);
		await ask(stub, k === 2 ? SECRET : `note ${k}`);
	}
	const before = await settledView(stub);
	expect(before).toMatch(/^0\+(4|8|16)\|/m); // the forgotten message sits under a coarse line
	expect(before).toContain(SECRET);

	expect((await post(stub, "/memory/forget", { id: 4, n: 1 })).body.messages).toBe(1);
	const after = await settledView(stub); // would never settle if a coarse unbuilt line held the compactor back
	expect(after).not.toContain(SECRET);

	main.setResponses([fauxAssistantMessage("still here")]);
	await ask(stub, "a message after the forget");
	expect(await settledView(stub)).toContain("still here");
	const memory = (await (await stub.fetch("https://agent/memory")).json()) as { unbuilt: number };
	expect(memory.unbuilt).toBe(0);
});
