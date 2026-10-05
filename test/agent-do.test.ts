import { abortAllDurableObjects, runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "slow" }], tokensPerSecond: 40 });
const LONG = "The capital of France is Paris. ".repeat(20);

beforeEach(() => {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "slow" } };
	});
});

async function call(stub: DurableObjectStub, path: string, init?: RequestInit) {
	const response = await stub.fetch(`https://agent${path}`, init);
	return { status: response.status, body: (await response.json()) as any };
}

it("answers a prompt durably", async () => {
	faux.setResponses([fauxAssistantMessage("Paris.")]);
	const stub = env.AGENT.get(env.AGENT.idFromName("answer"));
	const { body } = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text: "Capital of France?" }) });
	const settled = await call(stub, `/wait?submission=${body.submissionId}`);
	expect(settled.body.status).toBe("done");
	const messages = (await call(stub, "/context")).body;
	expect(messages.at(-1).role).toBe("assistant");
	expect(JSON.stringify(messages.at(-1).content)).toContain("Paris");

	// Once idle, nothing is pending and the alarm chain stops, so the object can sleep.
	const inspection = (await call(stub, "/inspect")).body;
	expect(inspection.tasks).toHaveLength(0);
	expect(inspection.submissions).toHaveLength(0);
	await runDurableObjectAlarm(stub); // drain the alarm set by /submit
	expect(await runDurableObjectAlarm(stub)).toBe(false);
});

it("resumes an interrupted generation after a crash", { timeout: 60_000 }, async () => {
	faux.setResponses([fauxAssistantMessage(LONG), fauxAssistantMessage("Paris, after resume.")]);
	const before = faux.state.callCount;
	let stub = env.AGENT.get(env.AGENT.idFromName("evict"));
	const { body } = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text: "Capital of France?", requestId: "q1" }) });
	await new Promise((resolve) => setTimeout(resolve, 300)); // mid-stream
	await abortAllDurableObjects(); // hard crash: in-memory state and in-flight requests are gone
	stub = env.AGENT.get(env.AGENT.idFromName("evict")); // the old stub is broken by the abort

	// A retried submit with the same requestId finds the same submission instead of asking twice.
	const again = await call(stub, "/submit", { method: "POST", body: JSON.stringify({ text: "Capital of France?", requestId: "q1" }) });
	expect(again.body.submissionId).toBe(body.submissionId);

	expect(await runDurableObjectAlarm(stub)).toBe(true);
	const settled = await call(stub, `/wait?submission=${body.submissionId}`);
	expect(settled.body.status).toBe("done");
	expect(faux.state.callCount - before).toBe(2); // the interrupted request was resent once
	const messages = (await call(stub, "/context")).body;
	expect(JSON.stringify(messages.at(-1).content)).toContain("after resume");
	expect((await call(stub, "/inspect")).body.tasks).toHaveLength(0);
});
