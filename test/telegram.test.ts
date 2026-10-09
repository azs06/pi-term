import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { setAgentDepsFactory } from "../src/agent-do.ts";
import { chunks, incomingText, secretMatches, Telegram } from "../src/telegram.ts";

describe("telegram helpers", () => {
	it("hears only text from the user's own private chat", () => {
		const message = (chat: Record<string, unknown>, extra: Record<string, unknown>) => ({ update_id: 7, message: { chat, ...extra } });
		expect(incomingText(message({ id: 42, type: "private" }, { text: "hi" }), "42")).toEqual({ updateId: 7, text: "hi" });
		expect(incomingText(message({ id: 43, type: "private" }, { text: "hi" }), "42")).toBeUndefined();
		expect(incomingText(message({ id: 42, type: "group" }, { text: "hi" }), "42")).toBeUndefined();
		expect(incomingText(message({ id: 42, type: "private" }, { photo: [{}] }), "42")).toEqual({ updateId: 7, other: "photo" });
		expect(incomingText({ update_id: 1 }, "42")).toBeUndefined();
	});
	it("splits long text on line breaks, and checks the secret exactly", () => {
		const parts = chunks(`${"a".repeat(3000)}\n${"b".repeat(3000)}`);
		expect(parts.map((p) => p.length)).toEqual([3000, 3000]);
		expect(chunks("x".repeat(9000)).map((p) => p.length)).toEqual([4000, 4000, 1000]);
		expect(secretMatches("s3cret", "s3cret")).toBe(true);
		expect(secretMatches("s3cres", "s3cret")).toBe(false);
		expect(secretMatches(null, "s3cret")).toBe(false);
	});
});

describe("talking through Telegram", () => {
	const main = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
	let sent: { chat_id: string; text: string }[];

	beforeEach(() => {
		sent = [];
		const fake = (async (_url: string, init: RequestInit) => {
			sent.push(JSON.parse(String(init.body)));
			return Response.json({ ok: true });
		}) as unknown as typeof fetch;
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(main.provider);
			return { models, model: { provider: "faux", modelId: "tools" }, telegram: new Telegram({ token: "t", chatId: "42", fetch: fake }) };
		});
	});

	type Listener = { telegramUpdate(update: unknown): Promise<void> };
	const until = async (check: () => boolean) => {
		for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
	};

	it("answers a message from the user's chat back in Telegram, once per update", async () => {
		main.setResponses([fauxAssistantMessage("Paris.")]);
		const stub = env.AGENT.get(env.AGENT.idFromName("telegram")) as unknown as Listener & DurableObjectStub;
		const update = { update_id: 9, message: { chat: { id: 42, type: "private" }, text: "Capital of France?" } };
		await stub.telegramUpdate(update);
		await stub.telegramUpdate(update);
		await until(() => sent.length > 0);
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(sent).toEqual([{ chat_id: "42", text: "Paris.", link_preview_options: { is_disabled: true } }]);

		await stub.telegramUpdate({ update_id: 10, message: { chat: { id: 42, type: "private" }, voice: {} } });
		expect(sent.at(-1)?.text).toContain("Send the voice message from the pi-term app");
	});
});
