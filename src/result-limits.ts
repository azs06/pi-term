import { defineExtension, GenerationTask, hook, type ToolExecutionResult, ToolTask } from "@earendil-works/pi-durable";
import { hydrateToolImages, MAX_REQUEST_IMAGE_CHARS, MAX_STORED_IMAGE_CHARS, offloadToolImages, type ToolImageStore } from "./tool-images.ts";

/**
 * The most base64 a tool result's images may hold together when stored inline (or one image row in `pt_tool_images`).
 * A Durable Object's SQLite refuses a value over 2 MB: this leaves 190 KB for the result's text, which the harness
 * bounds at 50 KB, its diagnostics and details. Higher than a message's photos get (src/photos.ts), so that a
 * screenshot that was stored before still is.
 */
export const MAX_RESULT_IMAGE_CHARS = MAX_STORED_IMAGE_CHARS;

const sizeOf = (chars: number) => `${((chars * 0.75) / (1024 * 1024)).toFixed(1)} MB`;

/**
 * `result` with its images left out, each for a line saying so, when together they are too large to store; undefined
 * when they fit. pi-durable's `read` returns an image whole, up to the model's own limit (4.5 MB of base64), which is
 * more than a row holds: storing such a result fails the commit, and a failed commit closes the whole session.
 */
export function withoutOversizedImages(result: ToolExecutionResult): ToolExecutionResult | undefined {
	const output = result.output ?? [];
	const chars = output.reduce((sum, block) => sum + (block.type === "image" ? block.data.length : 0), 0);
	if (chars <= MAX_RESULT_IMAGE_CHARS) return undefined;
	const note = (mimeType: string, size: number) =>
		`(An image (${mimeType}, ${sizeOf(size)}) is not shown: this result's images come to ${sizeOf(chars)}, and a result keeps at most ${sizeOf(MAX_RESULT_IMAGE_CHARS)} of them. ` +
		"To look at it, make a smaller copy first (resize or crop it, or save it as JPEG) and read that.)";
	const structured = result.structuredOutput as { type?: unknown; data?: unknown; mimeType?: unknown } | undefined;
	const structuredImage = typeof structured === "object" && structured !== null && structured.type === "image" && typeof structured.data === "string";
	return {
		...result,
		output: output.map((block) => (block.type === "image" ? { type: "text" as const, text: note(block.mimeType, block.data.length) } : block)),
		// `read` gives the image as its value too (a string or an image, by its schema): the line stands in for it.
		...(structuredImage ? { structuredOutput: note(String(structured.mimeType), (structured.data as string).length) } : {}),
	};
}

/**
 * Result limits + out-of-band tool-image storage (`pt_tool_images`).
 *
 * - `afterTool`: for top-level calls (`call.parent === undefined`), moves each image `<= MAX_RESULT_IMAGE_CHARS` into
 *   `pt_tool_images` (one row per image) with refs in `result.details`, then runs `withoutOversizedImages` as the
 *   safety net (catching nested calls or any single image exceeding the 2 MB SQLite row limit).
 * - `beforeRequest`: hydrates tool-result images from `pt_tool_images` statelessly (must be registered AFTER `memory`
 *   and `agent-profile` so earlier runs dropped by memory view or `shortenOldResults` are never hydrated).
 */
export function resultLimitsExtension(store?: ToolImageStore, maxRequestImageChars = MAX_REQUEST_IMAGE_CHARS) {
	return defineExtension({
		name: "result-limits",
		hooks: [
			hook(ToolTask, {
				afterTool(call, result, api) {
					let next = result;
					// Skip nested calls (call.parent set): their results return to the calling script, not the chat transcript.
					if (store !== undefined && call.parent === undefined) {
						const offloaded = offloadToolImages(store, Number(api.conversationId), next);
						if (offloaded !== undefined) next = offloaded;
					}
					const limited = withoutOversizedImages(next);
					if (limited !== undefined) return limited;
					return next === result ? undefined : next;
				},
			}),
			...(store === undefined
				? []
				: [
						hook(GenerationTask, {
							beforeRequest(request, api) {
								const messages = hydrateToolImages(store, Number(api.conversationId), request.messages, maxRequestImageChars);
								return messages === undefined ? undefined : { messages };
							},
						}),
					]),
		],
	});
}

export const resultLimits = resultLimitsExtension();
