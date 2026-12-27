import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { frame, frames, MAX_REQUEST, MEDIA, MODEL } from "../src/runtime/protocol.ts";

it("keeps Main's tools and empty-reply retry in the harness across remote generations", async () => {
	const local = fauxProvider({ provider: "anthropic", models: [{ id: MODEL }] });
	const requests: unknown[][] = [];
	const responses = [
		fauxAssistantMessage("First reply."),
		fauxAssistantMessage([fauxToolCall("remind", { action: "list" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([]),
		fauxAssistantMessage("Nothing pending."),
	];
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(local.provider);
		return {
			models, model: { provider: "anthropic", modelId: MODEL }, memory: { settleMs: 0 }, fallbacks: [],
			runtime: {
				origin: "https://runtime.invalid", token: "t".repeat(32),
				fetch: async (_url, init) => {
					const lines = [];
					for await (const line of frames(init!.body as ReadableStream<Uint8Array>, MAX_REQUEST)) lines.push(line);
					requests.push(lines);
					const message = { ...responses.shift()!, provider: "anthropic", model: MODEL, api: models.getModel("anthropic", MODEL)!.api };
					return new Response(frame({ type: "final", message }), { headers: { "Content-Type": MEDIA } });
				},
			},
		};
	});
	const stub = env.AGENT.get(env.AGENT.idFromName("runtime-main"));
	for (const text of ["Hello", "What is pending?"]) {
		const sent = await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text }) });
		const { submissionId } = await sent.json<{ submissionId: string }>();
		const done = await stub.fetch(`https://agent/wait?submission=${submissionId}`);
		const status = await done.json();
		expect(status).toMatchObject({ status: "done" });
	}
	expect(local.state.callCount).toBe(0);
	expect(requests).toHaveLength(4);
	expect(JSON.stringify(requests[1])).toContain("First reply.");
	expect(requests[2].at(-1)).toMatchObject({ role: "toolResult", toolName: "remind", isError: false });
	expect(requests[3].at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("Your last reply was empty") });
	const history = await (await stub.fetch("https://agent/context")).text();
	expect(history).toContain("Nothing pending.");
	expect(history).not.toContain("Your last reply was empty");
});
