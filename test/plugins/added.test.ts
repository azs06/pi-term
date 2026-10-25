import { env } from "cloudflare:workers";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../../src/agent-do.ts";
import { mergeSystemMessages } from "../../src/memory/extension.ts";
import { PLUGINS } from "../../src/plugins/registry.ts";
import type { Plugin } from "../../src/plugins/types.ts";
import { addPlugins, fakePlugin, useBy } from "./fake.ts";

// No integration is on until the user adds it in Settings: with none added, what Main's model is given (its prompt's
// sections and every tool's declaration) is exactly what a build with no integrations at all gives it.

const faux = fauxProvider({ provider: "faux", models: [{ id: "chat" }] });

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));

/**
 * What Main's model is sent for one turn, on a deployment hosting `plugins`: its tools' declarations and its prompt's
 * sections. `before`: what the user does in Settings first.
 */
async function mainSees(name: string, plugins: readonly Plugin[], before: (stub: DurableObjectStub) => Promise<void> = async () => {}): Promise<{ tools: unknown; sections: Record<string, string> }> {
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
	await before(stub);
	const submitted = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "hello" }) })).json()) as { submissionId: string };
	await stub.fetch(`https://agent/wait?submission=${submitted.submissionId}`);
	if (seen === undefined) throw new Error("Main's model was never asked");
	return seen;
}

describe("integrations not added", () => {
	it("give Main's model the same prompt and tools, byte for byte, as a build with none", { timeout: 60_000 }, async () => {
		const none = await mainSees("added-none-hosted", []);
		// This build's registry, and a test plugin with every kind of tool and a watch.
		const hosted = await mainSees("added-none-added", [...PLUGINS, fakePlugin()]);
		expect((none.tools as { name: string }[]).map((tool) => tool.name)).toEqual(expect.arrayContaining(["agents", "schedule"]));
		expect(Object.keys(none.sections).length).toBeGreaterThan(5);
		// A build with none says nothing of them in the tools that would take one (as before there were any).
		for (const tool of none.tools as { name: string }[]) if (tool.name === "agents" || tool.name === "schedule") expect(JSON.stringify(tool)).not.toMatch(/integration|watch_plugin/i);
		expect(JSON.stringify(hosted.tools)).toBe(JSON.stringify(none.tools));
		expect(Object.keys(hosted.sections)).toEqual(Object.keys(none.sections));
		for (const key of Object.keys(none.sections)) expect([key, hosted.sections[key]]).toEqual([key, none.sections[key]]);
	});

	it("name only the ones added once one is, and none again once it is removed", { timeout: 60_000 }, async () => {
		const none = await mainSees("added-one-hosted", []);
		const one = await mainSees("added-one-added", [...PLUGINS, fakePlugin({ kind: "none" })], (stub) => addPlugins(stub, "fake"));
		expect(one.sections.agents).toContain("Fake (fake)");
		expect(one.sections.agents).not.toMatch(/Hacker News|\bX \(x/);
		const agents = (one.tools as { name: string; parameters: { properties: { extensions: { description: string } } } }[]).find((tool) => tool.name === "agents")!;
		expect(agents.parameters.properties.extensions.description).toContain("or integration id");
		// Main's own (Used by: Main, the default): its tools are Main's, and codemode declares its reads; nothing to ask a scout.
		const names = (one.tools as { name: string }[]).map((tool) => tool.name);
		expect(names).toEqual(expect.arrayContaining(["fake_items", "fake_fetch"]));
		expect(names.filter((name) => !name.startsWith("fake_"))).toEqual((none.tools as { name: string }[]).map((tool) => tool.name));
		expect(JSON.stringify((one.tools as { name: string }[]).find((tool) => tool.name === "codemode"))).toContain("fake_items");
		expect(JSON.stringify(agents)).not.toContain("by integration");
		// Given to a scout: none of its tools in Main, which may ask for it by name instead.
		const scouted = await mainSees("added-one-scouted", [...PLUGINS, fakePlugin({ kind: "none" })], async (stub) => {
			await addPlugins(stub, "fake");
			await useBy(stub, "shared", "fake");
		});
		const scoutedNames = (scouted.tools as { name: string }[]).map((tool) => tool.name);
		expect(scoutedNames).toEqual((none.tools as { name: string }[]).map((tool) => tool.name));
		expect(JSON.stringify((scouted.tools as { name: string }[]).find((tool) => tool.name === "codemode"))).toBe(JSON.stringify((none.tools as { name: string }[]).find((tool) => tool.name === "codemode")));
		expect(JSON.stringify((scouted.tools as { name: string }[]).find((tool) => tool.name === "agents"))).toContain("by integration");
		const removed = await mainSees("added-one-removed", [...PLUGINS, fakePlugin({ kind: "none" })], async (stub) => {
			await addPlugins(stub, "fake");
			await stub.fetch("https://pi.example/plugins/fake/remove", { method: "POST" });
		});
		expect(JSON.stringify(removed.tools)).toBe(JSON.stringify(none.tools));
		expect(removed.sections).toEqual(none.sections);
	});
});
