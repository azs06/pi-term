import { type ConversationId, defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { fileName, randomId } from "../files/shares.ts";
import { MAX_PHOTO_CHARS } from "../photos.ts";

/**
 * Image generation. The relayed ChatGPT-subscription models can't make images here: pi-ai sends them only function
 * tools (never OpenAI's hosted image_generation tool) and an assistant message has no image content. So the Worker
 * draws them itself, with Workers AI (the AI binding, no key) and whichever image APIs have a key set, and saves the
 * picture as a shared file (R2, like share_file), so it works while the Mac is asleep and shows in the chat and the
 * Artifacts page.
 */

export type Aspect = "square" | "landscape" | "portrait";
export type ImageSize = { readonly width: number; readonly height: number };
export type ImageRequest = ImageSize & { readonly prompt: string; readonly aspect: Aspect; readonly signal?: AbortSignal };
export type Image = { readonly bytes: Uint8Array; readonly mimeType: string };

export type ImageMaker = {
	readonly id: string;
	/** Shown to the agent: the model, and what it is good at. */
	readonly label: string;
	/** When false, only used when explicitly named in `model` (skipped in default fallback). Default true. */
	readonly default?: boolean;
	make(request: ImageRequest): Promise<Image>;
};

export const ASPECTS = { square: { width: 1024, height: 1024 }, landscape: { width: 1344, height: 768 }, portrait: { width: 768, height: 1344 } } as const satisfies Record<Aspect, ImageSize>;
const RATIOS: Record<Aspect, string> = { square: "1:1", landscape: "16:9", portrait: "9:16" };

/** A picture over this is refused rather than stored; real ones are a few MB at most. */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** How long one model may take before the next is tried. */
const MAKE_TIMEOUT_MS = 120_000;

export function base64ToBytes(data: string): Uint8Array {
	const binary = atob(data.replace(/^data:[^,]*,/, ""));
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** The type the bytes say they are (models don't all say), or undefined when they are not a picture. */
export function sniffImage(bytes: Uint8Array): string | undefined {
	const starts = (...sig: number[]) => sig.every((b, i) => bytes[i] === b);
	if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
	if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
	if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
	return undefined;
}

const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

/** Whatever a Workers AI image model answered (`{image: base64}`, a stream, or bytes) as a checked picture. */
async function workersAiImage(output: unknown): Promise<Image> {
	let bytes: Uint8Array;
	if (output instanceof ReadableStream) bytes = new Uint8Array(await new Response(output).arrayBuffer());
	else if (output instanceof ArrayBuffer) bytes = new Uint8Array(output);
	else if (output instanceof Uint8Array) bytes = output;
	else if (typeof (output as { image?: unknown })?.image === "string") bytes = base64ToBytes((output as { image: string }).image);
	else throw new Error("the model returned no image");
	const mimeType = sniffImage(bytes);
	if (mimeType === undefined) throw new Error("the model's answer is not a PNG, JPEG or WebP image");
	return { bytes, mimeType };
}

/** FLUX.2 on Workers AI takes its input as multipart form data. */
async function multipart(fields: Record<string, string>): Promise<{ body: ReadableStream; contentType: string }> {
	const form = new FormData();
	for (const [name, value] of Object.entries(fields)) form.append(name, value);
	const encoded = new Response(form);
	return { body: encoded.body!, contentType: encoded.headers.get("content-type")! };
}

/** Workers AI's image models, in the order tried. Billed in neurons on the account (10,000 a day free); no key. */
export function workersAiMakers(ai: Ai): ImageMaker[] {
	const run = (model: string, inputs: unknown, signal?: AbortSignal) => (ai.run as (model: string, inputs: unknown, options?: { signal?: AbortSignal }) => Promise<unknown>)(model, inputs, { signal });
	const flux2 = (model: string) => async ({ prompt, width, height, signal }: ImageRequest) =>
		workersAiImage(await run(model, { multipart: await multipart({ prompt, width: String(width), height: String(height) }) }, signal));
	return [
		{ id: "flux-2-klein-4b", label: "FLUX.2 [klein] 4B (Workers AI, ~$0.001): good everyday quality, fast", make: flux2("@cf/black-forest-labs/flux-2-klein-4b") },
		{
			id: "flux-1-schnell",
			label: "FLUX.1 [schnell] (Workers AI, <$0.001): cheapest, always square, weaker on text",
			make: async ({ prompt, signal }) => workersAiImage(await run("@cf/black-forest-labs/flux-1-schnell", { prompt, steps: 8 }, signal)),
		},
		{ id: "flux-2-klein-9b", label: "FLUX.2 [klein] 9B (Workers AI, ~$0.015): finer detail than 4B", make: flux2("@cf/black-forest-labs/flux-2-klein-9b") },
		{
			id: "lucid-origin",
			label: "Leonardo Lucid Origin (Workers AI, ~$0.03): text in the image, posters, photoreal",
			make: async ({ prompt, width, height, signal }) => workersAiImage(await run("@cf/leonardo/lucid-origin", { prompt, width, height }, signal)),
		},
	];
}

async function failure(response: Response): Promise<Error> {
	const body = (await response.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 200);
	return new Error(`HTTP ${response.status}${body ? `: ${body}` : ""}`);
}

function decoded(data: unknown): Image {
	if (typeof data !== "string" || data === "") throw new Error("the answer has no image");
	const bytes = base64ToBytes(data);
	const mimeType = sniffImage(bytes);
	if (mimeType === undefined) throw new Error("the answer is not a PNG, JPEG or WebP image");
	return { bytes, mimeType };
}

/** OpenAI's Images API with the user's API key (a ChatGPT subscription can't make images through pi-term). */
export function openAiMaker(key: string, fetcher: typeof fetch = fetch): ImageMaker {
	const sizes: Record<Aspect, string> = { square: "1024x1024", landscape: "1536x1024", portrait: "1024x1536" };
	return {
		id: "gpt-image",
		label: "OpenAI GPT Image 2.5 Flare (your OpenAI key, ~$0.05): best at following the prompt and exact text",
		async make({ prompt, aspect, signal }) {
			const response = await fetcher("https://api.openai.com/v1/images/generations", {
				method: "POST",
				headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
				body: JSON.stringify({ model: "gpt-image-2.5-flare", prompt, size: sizes[aspect], quality: "medium", output_format: "png", n: 1 }),
				signal,
			});
			if (!response.ok) throw await failure(response);
			return decoded(((await response.json()) as { data?: { b64_json?: string }[] }).data?.[0]?.b64_json);
		},
	};
}

/** Google's Nano Banana 3 (Gemini API) with the user's key; paid tier only, and every picture carries a SynthID mark. */
export function geminiMaker(key: string, fetcher: typeof fetch = fetch): ImageMaker {
	return {
		id: "nano-banana",
		label: "Google Nano Banana 3 (your Gemini key, ~$0.03): strong photoreal and scene understanding",
		async make({ prompt, aspect, signal }) {
			const response = await fetcher("https://generativelanguage.googleapis.com/v1beta/models/gemini-nano-banana-3:generateContent", {
				method: "POST",
				headers: { "x-goog-api-key": key, "content-type": "application/json" },
				body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseModalities: ["TEXT", "IMAGE"], imageConfig: { aspectRatio: RATIOS[aspect] } } }),
				signal,
			});
			if (!response.ok) throw await failure(response);
			const answer = (await response.json()) as { candidates?: { content?: { parts?: { inlineData?: { data?: string } }[] } }[] };
			return decoded(answer.candidates?.[0]?.content?.parts?.find((part) => part.inlineData?.data)?.inlineData?.data);
		},
	};
}

/** OpenRouter's Images API with the user's key: one key for many models; a failed picture is not charged. */
export function openRouterMaker(key: string, fetcher: typeof fetch = fetch): ImageMaker {
	return {
		id: "flux-3",
		label: "FLUX 3 Image via OpenRouter (your OpenRouter key, ~$0.05): sharp detail, text and layouts",
		async make({ prompt, aspect, signal }) {
			const response = await fetcher("https://openrouter.ai/api/v1/images", {
				method: "POST",
				headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
				body: JSON.stringify({ model: "black-forest-labs/flux-3-image", prompt, n: 1, resolution: "1K", aspect_ratio: RATIOS[aspect], output_format: "png" }),
				signal,
			});
			if (!response.ok) throw await failure(response);
			return decoded(((await response.json()) as { data?: { b64_json?: string }[] }).data?.[0]?.b64_json);
		},
	};
}

const Parameters = Type.Object({
	prompt: Type.String({ minLength: 1, maxLength: 4000, description: "What to draw: subject, setting, style, light, and any exact text to show in quotes" }),
	aspect: Type.Optional(Type.Union([Type.Literal("square"), Type.Literal("landscape"), Type.Literal("portrait")], { description: "Shape (default square)" })),
	model: Type.Optional(Type.String({ description: "A model id from the list in this tool's description; omit to use the default models in order" })),
	look: Type.Optional(Type.Boolean({ description: "Also show you the picture, to check it before replying (costs context; default false)" })),
});

export function imageFileName(prompt: string, mimeType: string): string {
	const slug = prompt.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 48).replace(/-+$/, "") || "image";
	return fileName(`${slug}.${EXTENSIONS[mimeType] ?? "png"}`);
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

/** The paid image model paired with a chat model provider, if any (for per-agent image gen settings). */
export function providerImageModel(provider: string): "nano-banana" | "gpt-image" | undefined {
	if (provider === "google") return "nano-banana";
	if (provider === "openai-api" || provider === "openai") return "gpt-image";
	return undefined;
}

function formatModelsSection(makers: readonly ImageMaker[]): string {
	const defaultMakers = makers.filter((maker) => maker.default !== false);
	const onDemandMakers = makers.filter((maker) => maker.default === false);
	const formatList = (items: readonly ImageMaker[]) => items.map((maker) => `- ${maker.id}: ${maker.label}`).join("\n");
	if (defaultMakers.length > 0 && onDemandMakers.length > 0) {
		return `Default models, tried in this order when \`model\` is omitted; if one fails the next is tried:\n${formatList(defaultMakers)}\nOn-demand models (only pass \`model\` for these when the user asks for them or asks for a paid/higher-tier model):\n${formatList(onDemandMakers)}`;
	}
	if (defaultMakers.length === 0 && onDemandMakers.length > 0) {
		return `On-demand models (no default image model is configured; pass \`model\` explicitly when the user asks for one of these):\n${formatList(onDemandMakers)}`;
	}
	return `Models, tried in this order unless you name one; if one fails the next is tried:\n${formatList(makers)}`;
}

const makerSignature = (makers: readonly ImageMaker[]) => makers.map((maker) => `${maker.id}:${maker.default !== false}`).join(",");

export function imagesExtension(makers: readonly ImageMaker[] | ((conversationId?: ConversationId) => readonly ImageMaker[]), bucket: R2Bucket, baseUrl: string) {
	const base = baseUrl.replace(/\/$/, "");
	const resolve = typeof makers === "function" ? makers : () => makers;
	const baseMakers = resolve(undefined);
	const baseSig = makerSignature(baseMakers);
	const generateImage = defineTool({
		name: "generate_image",
		description:
			`Draw a picture from a text prompt and save it to the user's files (it works whether or not a machine is awake). It returns a Markdown image to put in your reply, which shows the picture in the chat. Write a full, specific prompt; put words that must appear in the image in quotes. ${formatModelsSection(baseMakers)}`,
		parameters: Parameters,
		async execute(args, api, context) {
			const out = (text: string, isError = false) => ({ output: [{ type: "text" as const, text }], ...(isError && { isError: true }) });
			const active = resolve(api.conversationId);
			if (active.length === 0) return out("No image models are enabled for this agent.", true);
			const defaultMakers = active.filter((maker) => maker.default !== false);
			if (args.model === undefined && defaultMakers.length === 0) {
				return out(`No default image model is configured. Pass \`model\` explicitly to use one of: ${active.map((m) => m.id).join(", ")}.`, true);
			}
			const chosen = args.model === undefined ? defaultMakers : active.filter((maker) => maker.id === args.model);
			if (chosen.length === 0) return out(`There is no image model "${args.model}". Choose one of: ${active.map((m) => m.id).join(", ")}.`, true);
			const aspect = args.aspect ?? "square";
			const failures: string[] = [];
			for (const maker of chosen) {
				const signal = AbortSignal.any([AbortSignal.timeout(MAKE_TIMEOUT_MS), ...(context.abortSignal ? [context.abortSignal] : [])]);
				let image: Image;
				try {
					image = await maker.make({ prompt: args.prompt, aspect, ...ASPECTS[aspect], signal });
					if (image.bytes.byteLength === 0) throw new Error("the image is empty");
					if (image.bytes.byteLength > MAX_IMAGE_BYTES) throw new Error(`the image is over ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
				} catch (error) {
					if (context.abortSignal?.aborted) return out("Stopped.", true);
					failures.push(`${maker.id}: ${(error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 300)}`);
					continue;
				}
				const id = randomId();
				const name = imageFileName(args.prompt, image.mimeType);
				try {
					// R2 keeps 2 KB of custom metadata: 300 characters of the prompt fit even at 4 bytes each.
					await bucket.put(`files/${id}/${name}`, image.bytes, {
						httpMetadata: { contentType: image.mimeType },
						customMetadata: { sharedAt: new Date().toISOString(), generatedBy: maker.id, prompt: args.prompt.slice(0, 300) },
					});
				} catch (error) {
					return out(`${maker.id} drew it, but it could not be saved: ${error instanceof Error ? error.message : String(error)}`, true);
				}
				const url = `${base}/files/${id}/${encodeURIComponent(name)}`;
				const alt = args.prompt.replace(/[[\]\n]/g, " ").slice(0, 120);
				const tried = failures.length === 0 ? "" : `\n(Tried first, and failed: ${failures.join("; ")}.)`;
				// A transcript row holds 2 MB, like a photo's (src/photos.ts): a larger picture is saved but not shown to the model.
				const data = args.look ? bytesToBase64(image.bytes) : "";
				const shown = data.length > 0 && data.length <= MAX_PHOTO_CHARS;
				const unseen = args.look && !shown ? "\n(It is too large to show you here; it was saved.)" : "";
				const text = `Drew it with ${maker.id}. Put this in your reply to show it:\n![${alt}](${url})${tried}${unseen}`;
				return {
					output: [{ type: "text" as const, text }, ...(shown ? [{ type: "image" as const, data, mimeType: image.mimeType }] : [])],
					details: { url, model: maker.id, size: image.bytes.byteLength },
				};
			}
			return out(`Could not draw it. ${failures.join("; ")}`, true);
		},
	});
	return defineExtension({
		name: "images",
		tools: [generateImage],
		sections: [
			section("images", ({ conversationId }) => {
				const active = resolve(conversationId);
				if (makerSignature(active) === baseSig) return undefined;
				if (active.length === 0) return "Image generation: no image models are enabled for this agent.";
				return `Image generation models for this agent (overrides the general list in generate_image):\n${formatModelsSection(active)}`;
			}),
		],
	});
}
