import { env } from "cloudflare:workers";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../../src/agent-do.ts";
import { mergeSystemMessages } from "../../src/memory/extension.ts";
import { hn } from "../../src/plugins/hn/manifest.ts";
import type { Plugin } from "../../src/plugins/types.ts";
import { fakePlugin } from "./fake.ts";

// No integration is on until the user adds it in Settings: with none added, what Main's model is given (its prompt's
// sections and every tool's declaration) is exactly what a build with no integrations at all gives it.

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));

/** What Main's model is sent for one turn, on a deployment hosting `plugins`: its tools' declarations and its prompt's sections. */
async function mainSees(name: string, plugins: readonly Plugin[]): Promise<{ tools: unknown; sections: Record<string, string> }> {
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "chat" }, plugins, pluginFetch: (async () => Response.json({})) as unknown as typeof fetch };
	});
	let seen: { tools: unknown; sections: Record<string, string> } | undefined;
	faux.setResponses([
		(context: any) => {
			const system = (context.messages as Message[]).filter((message): message is SystemMessage => message.role === "system");
			seen = { tools: JSON.parse(JSON.stringify(getCurrentTools(context.messages as Message[]))), sections: (mergeSystemMessages(system)?.sections ?? {}) as Record<string, string> };
			return fauxAssistantMessage("Hi.");
		},
	]);
	const stub = agent(name);
	const submitted = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "hello" }) })).json()) as { submissionId: string };
	await stub.fetch(`https://agent/wait?submission=${submitted.submissionId}`);
	if (seen === undefined) throw new Error("Main's model was never asked");
	return seen;
}

describe("integrations not added", () => {
	it("give Main's model the same prompt and tools, byte for byte, as a build with none", { timeout: 60_000 }, async () => {
		const none = await mainSees("added-none-hosted", []);
		const hosted = await mainSees("added-none-added", [hn, fakePlugin()]);
		expect((none.tools as { name: string }[]).map((tool) => tool.name)).toEqual(expect.arrayContaining(["agents", "schedule"]));
		expect(Object.keys(none.sections).length).toBeGreaterThan(5);
		expect(JSON.stringify(hosted.tools)).toBe(JSON.stringify(none.tools));
		expect(Object.keys(hosted.sections)).toEqual(Object.keys(none.sections));
		for (const key of Object.keys(none.sections)) expect([key, hosted.sections[key]]).toEqual([key, none.sections[key]]);
	});
});
