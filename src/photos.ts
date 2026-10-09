import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import type { ModelRef } from "@earendil-works/pi-durable";

/**
 * Photos sent from the app with a message. They go to the model with the text; a model that can't see images (DeepSeek)
 * would only get "(image omitted)", so then a vision model describes each photo first and the description goes along
 * as text. The photos stay in the message either way, so a later switch to a vision model sees them too.
 */

export type Photo = { readonly data: string; readonly mimeType: string };

export const MAX_PHOTOS = 4;
/** Base64 characters per photo (about 1.5 MB); the app shrinks photos well below this before sending. */
export const MAX_PHOTO_CHARS = 2_000_000;
const TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

/** The photos of a client message, checked; throws on anything else. */
export function validPhotos(input: unknown): Photo[] {
	if (input === undefined) return [];
	if (!Array.isArray(input) || input.length > MAX_PHOTOS) throw new Error(`at most ${MAX_PHOTOS} photos`);
	return input.map((photo) => {
		const { data, mimeType } = (photo ?? {}) as Partial<Photo>;
		if (typeof mimeType !== "string" || !TYPES.has(mimeType)) throw new Error("photos must be JPEG, PNG, WebP, or GIF");
		if (typeof data !== "string" || data.length === 0 || data.length > MAX_PHOTO_CHARS || !/^[A-Za-z0-9+/]+=*$/.test(data)) throw new Error("a photo is too large or not base64");
		return { data, mimeType };
	});
}

const DESCRIBE =
	"You describe a photo for an assistant who cannot see it. Say what it shows, precisely and briefly; copy any text in it word for word (receipts, signs, screens, handwriting). No preamble.";

export type PhotoDeps = {
	readonly models: MutableModels;
	/** The model that will answer. */
	readonly model: ModelRef;
	/** A vision model to describe photos with when the answering model can't see them; none: send them as they are. */
	readonly describer?: ModelRef;
};

/** The message content for text with photos. */
export async function photoInput(text: string, photos: readonly Photo[], deps: PhotoDeps): Promise<string | (TextContent | ImageContent)[]> {
	if (photos.length === 0) return text;
	const images: ImageContent[] = photos.map((p) => ({ type: "image", data: p.data, mimeType: p.mimeType }));
	const answering = deps.models.getModel(deps.model.provider, deps.model.modelId);
	const describer = deps.describer && deps.models.getModel(deps.describer.provider, deps.describer.modelId);
	const sees = answering === undefined || answering.input.includes("image");
	if (sees || describer === undefined || !describer.input.includes("image")) return [{ type: "text", text }, ...images];
	const descriptions = await Promise.all(
		images.map(async (image, index) => {
			try {
				const reply = await deps.models.completeSimple(describer, {
					systemPrompt: DESCRIBE,
					messages: [{ role: "user", content: [image], timestamp: Date.now() }],
				});
				const said = reply.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
				if (reply.stopReason === "error" || said === "") throw new Error(reply.errorMessage ?? "no description");
				return `[Photo ${index + 1}, described by ${describer.name ?? describer.id} because ${answering.name ?? answering.id} can't see images: ${said}]`;
			} catch (error) {
				return `[Photo ${index + 1}: could not be described (${error instanceof Error ? error.message : String(error)}); ask the user what it shows or to switch to a model that sees images]`;
			}
		}),
	);
	return [{ type: "text", text: [text, ...descriptions].filter(Boolean).join("\n\n") }, ...images];
}
