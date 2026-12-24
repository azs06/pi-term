/** Which models the pickers offer: Settings → Models (`/models`), and an agent's own list (`pickerModels`). */
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain JS module shared with the browser
import { modelGroups } from "../public/app/state.js";
import { MODEL_CHOICES, setAgentDepsFactory } from "../src/agent-do.ts";
import type { ServerToClient } from "../src/clients.ts";

const claude = fauxProvider({ provider: "anthropic", models: [{ id: "claude-sonnet-5-6" }, { id: "claude-haiku-5-5" }] });
const gemini = fauxProvider({ provider: "google", models: [{ id: "gemini-4-neon" }, { id: "gemini-3.8-flash" }] });
/** The job model, which names threads; its own provider, so its answers never mix with the chat's. */
const titler = fauxProvider({ provider: "titler", models: [{ id: "small" }] });
/** Relayed through the Mac's ChatGPT login: always listed, whatever keys there are. */
const SOL = "openai/gpt-6.1-sol";
const LUNA = "openai/gpt-6-luna";
const SONNET = "anthropic/claude-sonnet-5-6";
const HAIKU = "anthropic/claude-haiku-5-5";
const NEON = "google/gemini-4-neon";
const FLASH = "google/gemini-3.8-flash";

/** Whether this deployment has Gemini's key: without it, a restart has no Gemini model. */
let withGemini = true;

beforeEach(() => {
	withGemini = true;
	claude.setResponses([]);
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(claude.provider);
		models.setProvider(titler.provider);
		if (withGemini) models.setProvider(gemini.provider);
		return { models, model: { provider: "anthropic", modelId: "claude-sonnet-5-6" }, jobModel: { provider: "titler", modelId: "small" }, advisorModel: { provider: "anthropic", modelId: "claude-sonnet-5-6" } };
	});
});

const agent = (name: string) => env.AGENT.get(env.AGENT.idFromName(name));
const inside = runInDurableObject as unknown as <T>(stub: DurableObjectStub, fn: (instance: any, state: DurableObjectState) => T | Promise<T>) => Promise<T>;

async function call(stub: DurableObjectStub, path: string, method = "GET", body?: unknown) {
	const response = await stub.fetch(`https://agent${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
	return { status: response.status, body: (await response.json()) as any };
}

const turn = (stub: DurableObjectStub, models: unknown) => call(stub, "/models", "PATCH", { models });
const switches = (body: any) => Object.fromEntries(body.models.map((model: any) => [model.value, model.off !== true]));
const offered = async (stub: DurableObjectStub) => switches((await call(stub, "/models")).body);
const allOn = { [SOL]: true, [LUNA]: true, [SONNET]: true, [HAIKU]: true, [NEON]: true, [FLASH]: true };

async function answerIn(stub: DurableObjectStub, conversationId: number, answer: string) {
	claude.setResponses([fauxAssistantMessage(answer)]);
	const { submissionId } = (await call(stub, `/submit?conversation=${conversationId}`, "POST", { text: "Still there?" })).body;
	expect((await call(stub, `/wait?submission=${submissionId}`)).body.status).toBe("done");
	return JSON.stringify((await call(stub, `/context?conversation=${conversationId}`)).body);
}

async function openClient(stub: DurableObjectStub) {
	const response = await stub.fetch("https://agent/client", { headers: { upgrade: "websocket" } });
	const socket = response.webSocket!;
	socket.accept();
	const received: ServerToClient[] = [];
	socket.addEventListener("message", (event) => received.push(JSON.parse(event.data as string) as ServerToClient));
	const next = async <T extends ServerToClient["type"]>(type: T, match: (frame: Extract<ServerToClient, { type: T }>) => boolean = () => true) => {
		for (let i = 0; i < 200; i++) {
			const found = received.find((frame): frame is Extract<ServerToClient, { type: T }> => frame.type === type && match(frame as Extract<ServerToClient, { type: T }>));
			if (found) return found;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		throw new Error(`no such ${type} frame`);
	};
	return { socket, received, next };
}

const scout = { name: "Reddit scout", purpose: "Find app ideas on r/SideProject", model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, extensions: ["web", "reminders"] };

describe("Settings → Models", () => {
	it("turns models off and on, each on its own, and keeps it over a restart", { timeout: 60_000 }, async () => {
		let stub = agent("models-switch");
		expect(await offered(stub)).toEqual(allOn);
		const first = await turn(stub, { [HAIKU]: false, [NEON]: false });
		expect(first.status).toBe(200);
		expect(switches(first.body)).toEqual({ ...allOn, [HAIKU]: false, [NEON]: false });
		// Another device's switch names only its own model, so it doesn't turn the others back on.
		expect(switches((await turn(stub, { [FLASH]: false })).body)).toEqual({ ...allOn, [HAIKU]: false, [NEON]: false, [FLASH]: false });
		await turn(stub, { [HAIKU]: true });
		await abortAllDurableObjects();
		stub = agent("models-switch");
		expect(await offered(stub)).toEqual({ ...allOn, [NEON]: false, [FLASH]: false });
	});

	it("has a model that a later build or a new key adds on", { timeout: 60_000 }, async () => {
		withGemini = false;
		let stub = agent("models-added");
		expect(switches((await turn(stub, { [HAIKU]: false })).body)).toEqual({ [SOL]: true, [LUNA]: true, [SONNET]: true, [HAIKU]: false });
		withGemini = true;
		await abortAllDurableObjects();
		stub = agent("models-added");
		expect(await offered(stub)).toEqual({ ...allOn, [HAIKU]: false });
	});

	it("sends every open app the list again", async () => {
		const stub = agent("models-open-apps");
		const client = await openClient(stub);
		const before = await client.next("snapshot");
		expect(before.choices?.some((choice) => choice.off)).toBe(false);
		await turn(stub, { [NEON]: false });
		const frame = await client.next("runners", (each) => each.choices?.some((choice) => choice.off) === true);
		expect(frame.choices?.filter((choice) => choice.off).map((choice) => choice.value)).toEqual([NEON]);
		client.socket.close();
	});

	it("refuses a model it doesn't have, anything but on or off, and turning the last one off, and then changes nothing", async () => {
		const stub = agent("models-refused");
		const refused: [unknown, RegExp][] = [
			[{ "anthropic/claude-1": false }, /unknown model anthropic\/claude-1/],
			[{ [HAIKU]: false, "anthropic/claude-1": false }, /unknown model/],
			[{ [HAIKU]: "off" }, /must be true \(on\) or false \(off\)/],
			[[HAIKU], /^models must be/],
			[null, /^models must be/],
			[undefined, /^models must be/],
			[Object.fromEntries(Object.keys(allOn).map((value) => [value, false])), /at least one model must stay on/],
		];
		for (const [models, why] of refused) {
			const answer = await turn(stub, models);
			expect([answer.status, answer.body.error], JSON.stringify(models)).toEqual([400, expect.stringMatching(why)]);
		}
		expect((await stub.fetch("https://agent/models", { method: "PATCH", body: "{" })).status).toBe(400);
		expect(await offered(stub)).toEqual(allOn);
	});

	it("changes no one's model: the main chat and an agent on ones turned off still answer with them", async () => {
		const stub = agent("models-in-use");
		const made = (await call(stub, "/agents", "POST", scout)).body;
		await turn(stub, { [SONNET]: false, [HAIKU]: false });
		expect(await answerIn(stub, 1, "Main, on Sonnet.")).toContain("Main, on Sonnet.");
		expect(await answerIn(stub, made.conversationId, "The scout, on Haiku.")).toContain("The scout, on Haiku.");
		const rows = await inside(stub, (instance) => instance.summaries());
		expect(rows.map((row: any) => `${row.model.provider}/${row.model.modelId}`)).toEqual([SONNET, HAIKU]);
		expect((await call(stub, `/agents/${made.id}`)).body).toMatchObject({ model: scout.model, status: "active" });
	});

	it("leaves them out of the advisor's choices, but for its default and the one it is on", async () => {
		const stub = agent("models-advisor");
		const values = (body: any) => body.choices.map((choice: any) => choice.value);
		await call(stub, "/advisor-model", "PUT", { model: { provider: "google", modelId: "gemini-4-neon" } });
		await turn(stub, { [SONNET]: false, [HAIKU]: false, [NEON]: false, [SOL]: false });
		expect(values((await call(stub, "/advisor-model")).body)).toEqual([SONNET, LUNA, NEON, FLASH]);
		expect(values((await call(stub, "/advisor-model", "DELETE")).body)).toEqual([SONNET, LUNA, FLASH]);
	});

	it("lists every model the app has, under a name rather than a provider's id", () => {
		const groups: { name: string; models: unknown[] }[] = modelGroups(MODEL_CHOICES.map((choice) => ({ value: `${choice.provider}/${choice.modelId}`, label: choice.label, viaMac: false })), []);
		expect(groups.flatMap((group) => group.models)).toHaveLength(MODEL_CHOICES.length);
		const ids = new Set(MODEL_CHOICES.map((choice) => choice.provider));
		expect(groups.map((group) => group.name).filter((name) => ids.has(name))).toEqual([]);
	});
});

describe("an agent's own list of models", () => {
	it("is given when it is made or edited, may have one that is off in Settings, and null goes back to Settings", { timeout: 60_000 }, async () => {
		let stub = agent("models-agent");
		await turn(stub, { [NEON]: false });
		const made = (await call(stub, "/agents", "POST", { ...scout, pickerModels: [NEON, SONNET, NEON] })).body;
		expect(made.pickerModels).toEqual([NEON, SONNET]);
		// An edit of something else keeps it, and so does a restart.
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { purpose: "Find better ideas" })).body.pickerModels).toEqual([NEON, SONNET]);
		await abortAllDurableObjects();
		stub = agent("models-agent");
		expect((await call(stub, `/agents/${made.id}`)).body.pickerModels).toEqual([NEON, SONNET]);
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { pickerModels: [FLASH] })).body.pickerModels).toEqual([FLASH]);
		// Its model is its own business: not on the list, and kept.
		expect((await call(stub, `/agents/${made.id}`)).body.model).toEqual(scout.model);
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { pickerModels: null })).body).not.toHaveProperty("pickerModels");
		expect((await call(stub, "/agents", "POST", { ...scout, name: "Plain" })).body).not.toHaveProperty("pickerModels");
	});

	it("is on the agent's sidebar row, where its chat's picker reads it, only while it has one", async () => {
		const stub = agent("models-agent-row");
		const made = (await call(stub, "/agents", "POST", scout)).body;
		const client = await openClient(stub);
		const row = (list: readonly any[]) => list.find((each) => each.agent?.id === made.id)?.agent;
		expect(row((await client.next("summaries")).list)).not.toHaveProperty("pickerModels");
		await call(stub, `/agents/${made.id}`, "PATCH", { pickerModels: [SONNET, FLASH] });
		expect(row((await client.next("summaries", (frame) => row(frame.list)?.pickerModels !== undefined)).list).pickerModels).toEqual([SONNET, FLASH]);
		client.received.length = 0;
		await call(stub, `/agents/${made.id}`, "PATCH", { pickerModels: null });
		expect(row((await client.next("summaries")).list)).not.toHaveProperty("pickerModels");
		client.socket.close();
	});

	it("refuses an empty one, one that isn't a list, and a model this deployment doesn't have", async () => {
		const stub = agent("models-agent-refused");
		const made = (await call(stub, "/agents", "POST", { ...scout, pickerModels: [SONNET] })).body;
		for (const [pickerModels, why] of [
			[[], /its model list needs at least one model/],
			[SONNET, /pickerModels must be a list/],
			[[SONNET, "anthropic/claude-1"], /its model list has one that isn't available: anthropic\/claude-1/],
			// One the registry has, but not one the app offers.
			[["titler/small"], /its model list has one that isn't available: titler\/small/],
		] as const) {
			const answer = await call(stub, `/agents/${made.id}`, "PATCH", { pickerModels });
			expect([answer.status, answer.body.error], JSON.stringify(pickerModels)).toEqual([400, expect.stringMatching(why)]);
		}
		expect((await call(stub, `/agents/${made.id}`)).body.pickerModels).toEqual([SONNET]);
	});

	it("drops a model that is gone since when the list is saved again, rather than refuse it", { timeout: 60_000 }, async () => {
		let stub = agent("models-agent-gone");
		const made = (await call(stub, "/agents", "POST", { ...scout, pickerModels: [NEON, HAIKU] })).body;
		withGemini = false;
		await abortAllDurableObjects();
		stub = agent("models-agent-gone");
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { pickerModels: [NEON, HAIKU, SONNET] })).body.pickerModels).toEqual([HAIKU, SONNET]);
	});

	it("is kept by the edits PiTerm makes to an agent itself: a skill it saved, an extension this build lacks", { timeout: 60_000 }, async () => {
		let stub = agent("models-agent-own-edits");
		const made = (await call(stub, "/agents", "POST", { ...scout, skillMode: "selected", skills: [], pickerModels: [SONNET] })).body;
		await inside(stub, (instance, state) => {
			instance.assignSkillToAgent(made.conversationId, "standup");
			expect(instance.agents.get(made.id)).toMatchObject({ skills: ["standup"], pickerModels: [SONNET] });
			state.storage.sql.exec("UPDATE pt_agents SET extensions = ? WHERE id = ?", JSON.stringify(["web", "gone-tool"]), made.id);
		});
		await abortAllDurableObjects();
		stub = agent("models-agent-own-edits");
		expect((await call(stub, `/agents/${made.id}`)).body).toMatchObject({ extensions: ["web"], pickerModels: [SONNET] });
	});

	it("is added to a table made before it, every agent on the list in Settings", { timeout: 60_000 }, async () => {
		let stub = agent("models-agent-migration");
		const made = (await call(stub, "/agents", "POST", scout)).body;
		await inside(stub, (_instance, state) => void state.storage.sql.exec("ALTER TABLE pt_agents DROP COLUMN picker_models"));
		await abortAllDurableObjects();
		stub = agent("models-agent-migration");
		const again = (await call(stub, `/agents/${made.id}`)).body;
		expect(again).toMatchObject({ id: made.id, name: "Reddit scout" });
		expect(again).not.toHaveProperty("pickerModels");
		expect((await call(stub, `/agents/${made.id}`, "PATCH", { pickerModels: [FLASH] })).body.pickerModels).toEqual([FLASH]);
	});
});
