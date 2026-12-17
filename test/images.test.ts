import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { imageMakers, setAgentDepsFactory } from "../src/agent-do.ts";
import type { Env } from "../src/index.ts";
import { geminiMaker, imageFileName, type ImageMaker, imagesExtension, openAiMaker, openRouterMaker, sniffImage, workersAiMakers } from "../src/images/extension.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 4, 5]);
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

let makers: ImageMaker[];
let asked: { id: string; prompt: string; width: number; height: number }[];

const maker = (id: string, make: () => Promise<{ bytes: Uint8Array; mimeType: string }>, options?: { default?: boolean }): ImageMaker => ({
	id,
	label: `${id} label`,
	...(options?.default === undefined ? {} : { default: options.default }),
	make: async ({ prompt, width, height }) => {
		asked.push({ id, prompt, width, height });
		return make();
	},
});

beforeEach(() => {
	asked = [];
	makers = [
		maker("broken", async () => Promise.reject(new Error("out of neurons"))),
		maker("good", async () => ({ bytes: PNG, mimeType: "image/png" })),
	];
	setAgentDepsFactory(() => {
		const models = createModels();
		models.setProvider(faux.provider);
		return { models, model: { provider: "faux", modelId: "tools" }, images: makers };
	});
});

async function toolResult(args: Record<string, string | boolean>, agent: string) {
	let seen: { content: { type: string; text?: string; mimeType?: string }[]; isError?: boolean } | undefined;
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("generate_image", args)], { stopReason: "toolUse" }),
		(context) => {
			seen = (context.messages as { role: string }[]).findLast((m) => m.role === "toolResult") as typeof seen;
			return fauxAssistantMessage("done");
		},
	]);
	const stub = env.AGENT.get(env.AGENT.idFromName(agent));
	const { submissionId } = (await (await stub.fetch("https://agent/submit", { method: "POST", body: JSON.stringify({ text: "go" }) })).json()) as { submissionId: number };
	await stub.fetch(`https://agent/wait?submission=${submissionId}`);
	return { text: seen?.content.map((c) => c.text ?? "").join("") ?? "", content: seen?.content ?? [], isError: seen?.isError };
}

describe("generate_image", () => {
	it("falls through a failing model, stores the picture as a shared file, and hands back Markdown to show it", async () => {
		const { text, isError, content } = await toolResult({ prompt: "A red fox in snow, watercolor", aspect: "landscape" }, "images-chain");
		expect(isError).toBeFalsy();
		expect(asked.map((a) => a.id)).toEqual(["broken", "good"]);
		expect(asked[1]).toMatchObject({ width: 1344, height: 768 });
		expect(text).toContain("Drew it with good");
		expect(text).toContain("broken: out of neurons");
		expect(content.some((c) => c.type === "image")).toBe(false);
		const url = /!\[[^\]]*\]\((https:\/\/pi\.soikat\.dev\/files\/([A-Za-z0-9_-]{22})\/([^)]+))\)/.exec(text);
		expect(url?.[3]).toBe("a-red-fox-in-snow-watercolor.png");
		const object = await env.FILES!.get(`files/${url![2]}/${url![3]}`);
		expect(object?.httpMetadata?.contentType).toBe("image/png");
		expect(object?.customMetadata).toMatchObject({ generatedBy: "good", prompt: "A red fox in snow, watercolor" });
		const long = await toolResult({ prompt: "狐".repeat(1000) }, "images-long");
		expect(long.isError).toBeFalsy();
		expect(new Uint8Array(await object!.arrayBuffer())).toEqual(PNG);
	});

	it("uses only the model asked for, shows the picture to the model when it looks, and refuses an unknown one", async () => {
		const chosen = await toolResult({ prompt: "a cat", model: "good", look: true }, "images-chosen");
		expect(asked.map((a) => a.id)).toEqual(["good"]);
		expect(chosen.content.find((c) => c.type === "image")?.mimeType).toBe("image/png");

		makers[1] = maker("good", async () => ({ bytes: new Uint8Array([...PNG, ...new Uint8Array(1_100_000)]), mimeType: "image/png" }));
		const large = await toolResult({ prompt: "a cat", model: "good", look: true }, "images-large");
		expect(large.content.some((c) => c.type === "image")).toBe(false);
		expect(large.text).toContain("too large to show you here");

		const unknown = await toolResult({ prompt: "a cat", model: "dall-e-2" }, "images-unknown");
		expect(unknown.isError).toBe(true);
		expect(unknown.text).toContain("broken, good");
	});

	it("reports every failure when no model can draw it", async () => {
		makers.splice(1, 1, maker("also-broken", async () => ({ bytes: new Uint8Array(), mimeType: "image/png" })));
		const { text, isError } = await toolResult({ prompt: "a cat" }, "images-none");
		expect(isError).toBe(true);
		expect(text).toBe("Could not draw it. broken: out of neurons; also-broken: the image is empty");
	});

	it("is not offered without any image model", async () => {
		makers = [];
		const { text, isError } = await toolResult({ prompt: "a cat" }, "images-off");
		expect(isError).toBe(true);
		expect(text).toContain("Tool generate_image is not available");
		expect(asked).toEqual([]);
	});

	it("skips on-demand models on default calls unless explicitly named, and never silently bills them when no default exists", async () => {
		makers = [
			maker("cheap", async () => ({ bytes: PNG, mimeType: "image/png" })),
			maker("paid", async () => ({ bytes: JPEG, mimeType: "image/jpeg" }), { default: false }),
		];
		const def = await toolResult({ prompt: "a cat" }, "images-ondemand-default");
		expect(def.isError).toBeFalsy();
		expect(asked.map((a) => a.id)).toEqual(["cheap"]);
		expect(def.text).toContain("Drew it with cheap");

		asked = [];
		makers = [
			maker("broken", async () => Promise.reject(new Error("out of neurons"))),
			maker("paid", async () => ({ bytes: JPEG, mimeType: "image/jpeg" }), { default: false }),
		];
		const failedDefault = await toolResult({ prompt: "a cat" }, "images-ondemand-no-fallback");
		expect(failedDefault.isError).toBe(true);
		expect(asked.map((a) => a.id)).toEqual(["broken"]);
		expect(failedDefault.text).toBe("Could not draw it. broken: out of neurons");

		asked = [];
		const explicit = await toolResult({ prompt: "a cat", model: "paid" }, "images-ondemand-explicit");
		expect(explicit.isError).toBeFalsy();
		expect(asked.map((a) => a.id)).toEqual(["paid"]);
		expect(explicit.text).toContain("Drew it with paid");

		const ext = imagesExtension(makers, env.FILES!, "https://pi.soikat.dev");
		const desc = ext.tools?.[0]?.description ?? "";
		expect(desc).toContain("Default models");
		expect(desc).toContain("On-demand models");

		// Per-conversation section is omitted when active matches base, and emitted when overridden.
		const scoped = imagesExtension((cid) => (cid === (99 as never) ? [makers[0]!] : makers), env.FILES!, "https://pi.soikat.dev");
		const sec = scoped.sections?.[0];
		expect(sec?.render({ conversationId: 1 as never } as never, undefined as never)).toBeUndefined();
		const overridden = sec?.render({ conversationId: 99 as never } as never, undefined as never);
		expect(overridden).toContain("Image generation models for this agent");
		expect(overridden).toContain("broken");
		expect(overridden).not.toContain("paid");

		// With only on-demand makers and no default model, default call refuses rather than billing silently.
		asked = [];
		makers = [maker("paid", async () => ({ bytes: JPEG, mimeType: "image/jpeg" }), { default: false })];
		const onlyOnDemandDefault = await toolResult({ prompt: "a cat" }, "images-ondemand-only-default");
		expect(onlyOnDemandDefault.isError).toBe(true);
		expect(onlyOnDemandDefault.text).toContain("No default image model is configured");
		expect(asked).toEqual([]);

		const onlyOnDemandExplicit = await toolResult({ prompt: "a cat", model: "paid" }, "images-ondemand-only-explicit");
		expect(onlyOnDemandExplicit.isError).toBeFalsy();
		expect(asked.map((a) => a.id)).toEqual(["paid"]);
	});

	it("honors tri-state per-agent imageGen setting for Gemini and GPT agents without breaking keyed defaults", async () => {
		const googleFaux = fauxProvider({ provider: "google", models: [{ id: "gemini-4-neon" }] });
		const openaiFaux = fauxProvider({ provider: "openai-api", models: [{ id: "gpt-6.1-sol" }] });
		makers = [
			maker("flux-2-klein-4b", async () => ({ bytes: PNG, mimeType: "image/png" })),
			maker("nano-banana", async () => ({ bytes: JPEG, mimeType: "image/jpeg" }), { default: false }),
			maker("gpt-image", async () => ({ bytes: JPEG, mimeType: "image/jpeg" })),
		];
		setAgentDepsFactory(() => {
			const models = createModels();
			models.setProvider(faux.provider);
			models.setProvider(googleFaux.provider);
			models.setProvider(openaiFaux.provider);
			return { models, model: { provider: "faux", modelId: "tools" }, images: makers };
		});

		const stub = env.AGENT.get(env.AGENT.idFromName("images-per-agent"));
		const listed = (await (await stub.fetch("https://agent/agents")).json()) as { imageModels: string[]; defaultImageModels: string[] };
		expect(listed.imageModels).toEqual(["flux-2-klein-4b", "nano-banana", "gpt-image"]);
		expect(listed.defaultImageModels).toEqual(["flux-2-klein-4b", "gpt-image"]);

		const createRes = await stub.fetch("https://agent/agents", {
			method: "POST",
			body: JSON.stringify({
				name: "Gemini Artist",
				purpose: "Make visuals",
				model: { provider: "google", modelId: "gemini-4-neon" },
				extensions: ["images"],
			}),
		});
		expect(createRes.status).toBe(201);
		const created = (await createRes.json()) as { id: string; conversationId: number; imageGen?: boolean };
		expect(created.imageGen).toBeUndefined();

		const runAgentTool = async (provider: typeof googleFaux, conversationId: number, args: Record<string, string>) => {
			let seen: { content: { type: string; text?: string }[]; isError?: boolean } | undefined;
			provider.setResponses([
				fauxAssistantMessage([fauxToolCall("generate_image", args)], { stopReason: "toolUse" }),
				(context) => {
					seen = (context.messages as { role: string }[]).findLast((m) => m.role === "toolResult") as typeof seen;
					return fauxAssistantMessage("done");
				},
			]);
			const { submissionId } = (await (await stub.fetch(`https://agent/submit?conversation=${conversationId}`, { method: "POST", body: JSON.stringify({ text: "go" }) })).json()) as { submissionId: number };
			await stub.fetch(`https://agent/wait?submission=${submissionId}&conversation=${conversationId}`);
			return { text: seen?.content.map((c) => c.text ?? "").join("") ?? "", isError: seen?.isError };
		};

		// Unset imageGen inherits the deployment list: Workers AI default, nano-banana callable on-demand.
		asked = [];
		const inheritDefault = await runAgentTool(googleFaux, created.conversationId, { prompt: "a fox" });
		expect(inheritDefault.isError).toBeFalsy();
		expect(asked.map((a) => a.id)).toEqual(["flux-2-klein-4b"]);

		asked = [];
		const inheritExplicit = await runAgentTool(googleFaux, created.conversationId, { prompt: "a fox", model: "nano-banana" });
		expect(inheritExplicit.isError).toBeFalsy();
		expect(asked.map((a) => a.id)).toEqual(["nano-banana"]);

		// Explicitly disabling imageGen hides nano-banana from this Gemini agent.
		const disabledRes = await stub.fetch(`https://agent/agents/${created.id}`, {
			method: "PATCH",
			body: JSON.stringify({ imageGen: false }),
		});
		expect(((await disabledRes.json()) as { imageGen?: boolean }).imageGen).toBe(false);

		asked = [];
		const offExplicit = await runAgentTool(googleFaux, created.conversationId, { prompt: "a fox", model: "nano-banana" });
		expect(offExplicit.isError).toBe(true);
		expect(offExplicit.text).toContain('There is no image model "nano-banana"');

		// Enabling imageGen promotes nano-banana to this Gemini agent's default.
		const enabledRes = await stub.fetch(`https://agent/agents/${created.id}`, {
			method: "PATCH",
			body: JSON.stringify({ imageGen: true }),
		});
		expect(enabledRes.status).toBe(200);
		expect(((await enabledRes.json()) as { imageGen?: boolean }).imageGen).toBe(true);

		asked = [];
		const onDefault = await runAgentTool(googleFaux, created.conversationId, { prompt: "a fox" });
		expect(onDefault.isError).toBeFalsy();
		expect(asked.map((a) => a.id)).toEqual(["nano-banana"]);

		// Switching to GPT with explicit imageGen: true preserves true (re-enable after provider switch).
		const switchedOnRes = await stub.fetch(`https://agent/agents/${created.id}`, {
			method: "PATCH",
			body: JSON.stringify({ model: { provider: "openai-api", modelId: "gpt-6.1-sol" }, imageGen: true }),
		});
		expect(((await switchedOnRes.json()) as { imageGen?: boolean }).imageGen).toBe(true);

		asked = [];
		const gptOn = await runAgentTool(openaiFaux, created.conversationId, { prompt: "a fox" });
		expect(gptOn.isError).toBeFalsy();
		expect(asked.map((a) => a.id)).toEqual(["gpt-image"]);

		// Switching model from chat (/configure -> followModel) across provider families resets imageGen to unset (inherit).
		const confRes = await stub.fetch(`https://agent/configure?conversation=${created.conversationId}`, {
			method: "POST",
			body: JSON.stringify({ model: { provider: "google", modelId: "gemini-4-neon" } }),
		});
		expect(confRes.status).toBe(200);
		const afterConfigure = (await (await stub.fetch(`https://agent/agents/${created.id}`)).json()) as { imageGen?: boolean };
		expect(afterConfigure.imageGen).toBeUndefined();

		// Existing/new GPT agent with unset imageGen inherits a deployment-default gpt-image (no regression).
		const gptAgentRes = await stub.fetch("https://agent/agents", {
			method: "POST",
			body: JSON.stringify({
				name: "GPT Artist",
				purpose: "Make visuals",
				model: { provider: "openai-api", modelId: "gpt-6.1-sol" },
				extensions: ["images"],
			}),
		});
		const gptAgent = (await gptAgentRes.json()) as { id: string; conversationId: number; imageGen?: boolean };
		expect(gptAgent.imageGen).toBeUndefined();

		asked = [];
		const gptInherited = await runAgentTool(openaiFaux, gptAgent.conversationId, { prompt: "a fox", model: "gpt-image" });
		expect(gptInherited.isError).toBeFalsy();
		expect(asked.map((a) => a.id)).toEqual(["gpt-image"]);

		// Turning imageGen off on the GPT agent overrides even a keyed deployment default.
		await stub.fetch(`https://agent/agents/${gptAgent.id}`, {
			method: "PATCH",
			body: JSON.stringify({ imageGen: false }),
		});
		asked = [];
		const gptDisabled = await runAgentTool(openaiFaux, gptAgent.conversationId, { prompt: "a fox", model: "gpt-image" });
		expect(gptDisabled.isError).toBe(true);
		expect(gptDisabled.text).toContain('There is no image model "gpt-image"');
	});
});

describe("Workers AI image models", () => {
	it("reads base64 JSON, streams and bytes, sends FLUX.2 as multipart, and rejects non-images", async () => {
		const calls: { model: string; inputs: Record<string, unknown> }[] = [];
		const answers: Record<string, unknown> = {
			"@cf/black-forest-labs/flux-2-klein-4b": { image: b64(PNG) },
			"@cf/leonardo/lucid-origin": new Response(JPEG).body,
			"@cf/black-forest-labs/flux-1-schnell": { image: b64(new TextEncoder().encode("<html>")) },
		};
		const ai = { run: async (model: string, inputs: Record<string, unknown>) => (calls.push({ model, inputs }), answers[model]) } as unknown as Ai;
		const [klein, schnell, , lucid] = workersAiMakers(ai);
		const request = { prompt: "a fox", aspect: "portrait", width: 768, height: 1344 } as const;

		expect(await klein.make(request)).toEqual({ bytes: PNG, mimeType: "image/png" });
		const { body, contentType } = calls[0].inputs.multipart as { body: ReadableStream; contentType: string };
		const form = await new Response(body, { headers: { "content-type": contentType } }).formData();
		expect(Object.fromEntries(form)).toEqual({ prompt: "a fox", width: "768", height: "1344" });

		expect(await lucid.make(request)).toEqual({ bytes: JPEG, mimeType: "image/jpeg" });
		expect(calls[1].model).toBe("@cf/leonardo/lucid-origin");
		expect(calls[1].inputs).toEqual({ prompt: "a fox", width: 768, height: 1344 });

		await expect(schnell.make(request)).rejects.toThrow("not a PNG, JPEG or WebP");
	});

	it("calls the keyed APIs with the shape asked for and reads their base64 answers", async () => {
		const sent: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
		const answer = (body: unknown, status = 200) => async (url: RequestInfo | URL, init?: RequestInit) => {
			sent.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
			return Response.json(body, { status });
		};
		const request = { prompt: "a fox", aspect: "landscape", width: 1344, height: 768 } as const;

		expect(await openAiMaker("sk-o", answer({ data: [{ b64_json: b64(PNG) }] })).make(request)).toEqual({ bytes: PNG, mimeType: "image/png" });
		expect(sent[0]).toMatchObject({ url: "https://api.openai.com/v1/images/generations", body: { model: "gpt-image-2.5-flare", prompt: "a fox", size: "1536x1024" } });
		expect(sent[0].headers.get("authorization")).toBe("Bearer sk-o");

		const parts = [{ text: "Here you go" }, { inlineData: { mimeType: "image/jpeg", data: b64(JPEG) } }];
		expect(await geminiMaker("g-key", answer({ candidates: [{ content: { parts } }] })).make(request)).toEqual({ bytes: JPEG, mimeType: "image/jpeg" });
		expect(sent[1].url).toContain("/models/gemini-nano-banana-3:generateContent");
		expect(sent[1].headers.get("x-goog-api-key")).toBe("g-key");
		expect(sent[1].body.generationConfig).toEqual({ responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "16:9" } });

		expect(await openRouterMaker("or-key", answer({ data: [{ b64_json: b64(PNG), media_type: "image/png" }] })).make(request)).toEqual({ bytes: PNG, mimeType: "image/png" });
		expect(sent[2]).toMatchObject({ url: "https://openrouter.ai/api/v1/images", body: { model: "black-forest-labs/flux-3-image", aspect_ratio: "16:9" } });

		await expect(openAiMaker("sk-o", answer({ error: { message: "billing hard limit reached" } }, 400)).make(request)).rejects.toThrow("HTTP 400: {\"error\":{\"message\":\"billing hard limit");
		await expect(geminiMaker("g", answer({ candidates: [{ content: { parts: [{ text: "I can't draw that" }] } }] })).make(request)).rejects.toThrow("no image");
	});

	it("registers chat-key image models as on-demand and honors IMAGES_DEFAULT_MODEL and IMAGES_DISABLED", () => {
		const fakeAi = { run: async () => ({}) } as unknown as Ai;
		const summary = (partial: Record<string, unknown>) => imageMakers(partial as unknown as Env).map((m) => ({ id: m.id, default: m.default !== false }));
		expect(summary({})).toEqual([]);
		expect(summary({ GEMINI_API_KEY: "   ", OPENAI_API_KEY: "  " })).toEqual([]);
		expect(summary({ GEMINI_API_KEY: "g-chat-key", OPENAI_API_KEY: "sk-chat", AI: fakeAi })).toEqual([
			{ id: "flux-2-klein-4b", default: true },
			{ id: "flux-1-schnell", default: true },
			{ id: "flux-2-klein-9b", default: true },
			{ id: "lucid-origin", default: true },
			{ id: "gpt-image", default: false },
			{ id: "nano-banana", default: false },
		]);
		expect(summary({ IMAGES_GEMINI_API_KEY: "g-img-key", GEMINI_API_KEY: "g-chat-key", IMAGES_OPENAI_API_KEY: "sk-img", OPENAI_API_KEY: "sk-chat", AI: fakeAi })).toEqual([
			{ id: "gpt-image", default: true },
			{ id: "nano-banana", default: true },
			{ id: "flux-2-klein-4b", default: true },
			{ id: "flux-1-schnell", default: true },
			{ id: "flux-2-klein-9b", default: true },
			{ id: "lucid-origin", default: true },
		]);
		expect(summary({ GEMINI_API_KEY: "g-chat-key", AI: fakeAi, IMAGES_DEFAULT_MODEL: "nano-banana" })).toEqual([
			{ id: "nano-banana", default: true },
			{ id: "flux-2-klein-4b", default: true },
			{ id: "flux-1-schnell", default: true },
			{ id: "flux-2-klein-9b", default: true },
			{ id: "lucid-origin", default: true },
		]);
		expect(summary({ GEMINI_API_KEY: "g-chat-key", OPENAI_API_KEY: "sk-chat", AI: fakeAi, IMAGES_DISABLED: " nano-banana , GPT-IMAGE ", IMAGES_DEFAULT_MODEL: "nano-banana" })).toEqual([
			{ id: "flux-2-klein-4b", default: true },
			{ id: "flux-1-schnell", default: true },
			{ id: "flux-2-klein-9b", default: true },
			{ id: "lucid-origin", default: true },
		]);
	});

	it("names files from the prompt", () => {
		expect(imageFileName("  Logo: \"PI TERM\" — neon!", "image/jpeg")).toBe("logo-pi-term-neon.jpg");
		expect(imageFileName("日本", "image/webp")).toBe("image.webp");
		expect(sniffImage(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe("image/webp");
	});
});
