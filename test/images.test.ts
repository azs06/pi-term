import { env } from "cloudflare:workers";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { beforeEach, describe, expect, it } from "vitest";
import { imageMakers, setAgentDepsFactory } from "../src/agent-do.ts";
import type { Env } from "../src/index.ts";
import { geminiMaker, imageFileName, type ImageMaker, openAiMaker, openRouterMaker, sniffImage, workersAiMakers } from "../src/images/extension.ts";

const faux = fauxProvider({ provider: "faux", models: [{ id: "tools" }] });
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 4, 5]);
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

let makers: ImageMaker[];
let asked: { id: string; prompt: string; width: number; height: number }[];

const maker = (id: string, make: () => Promise<{ bytes: Uint8Array; mimeType: string }>): ImageMaker => ({
	id,
	label: `${id} label`,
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
		expect(sent[1].url).toContain("/models/gemini-nano-banana-2.1:generateContent");
		expect(sent[1].headers.get("x-goog-api-key")).toBe("g-key");
		expect(sent[1].body.generationConfig).toEqual({ responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: "16:9" } });

		expect(await openRouterMaker("or-key", answer({ data: [{ b64_json: b64(PNG), media_type: "image/png" }] })).make(request)).toEqual({ bytes: PNG, mimeType: "image/png" });
		expect(sent[2]).toMatchObject({ url: "https://openrouter.ai/api/v1/images", body: { model: "black-forest-labs/flux-3-image", aspect_ratio: "16:9" } });

		await expect(openAiMaker("sk-o", answer({ error: { message: "billing hard limit reached" } }, 400)).make(request)).rejects.toThrow("HTTP 400: {\"error\":{\"message\":\"billing hard limit");
		await expect(geminiMaker("g", answer({ candidates: [{ content: { parts: [{ text: "I can't draw that" }] } }] })).make(request)).rejects.toThrow("no image");
	});

	it("enables nano-banana from GEMINI_API_KEY when IMAGES_GEMINI_API_KEY is unset", () => {
		const ids = (partial: Record<string, unknown>) => imageMakers(partial as unknown as Env).map((m) => m.id);
		expect(ids({})).toEqual([]);
		expect(ids({ GEMINI_API_KEY: "   " })).toEqual([]);
		expect(ids({ GEMINI_API_KEY: "g-chat-key" })).toEqual(["nano-banana"]);
		expect(ids({ IMAGES_GEMINI_API_KEY: "g-img-key", GEMINI_API_KEY: "g-chat-key" })).toEqual(["nano-banana"]);
	});

	it("names files from the prompt", () => {
		expect(imageFileName("  Logo: \"PI TERM\" — neon!", "image/jpeg")).toBe("logo-pi-term-neon.jpg");
		expect(imageFileName("日本", "image/webp")).toBe("image.webp");
		expect(sniffImage(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe("image/webp");
	});
});
