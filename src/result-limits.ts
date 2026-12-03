import { defineExtension, hook, type ToolExecutionResult, ToolTask } from "@earendil-works/pi-durable";

/**
 * The most base64 a tool result's images may hold together. A result is one transcript row, and a row holds 2 MB (a
 * Durable Object's SQLite refuses a larger value): this leaves 190 KB for the result's text, which the harness bounds
 * at 50 KB, its diagnostics and details. Higher than a message's photos get (src/photos.ts), so that a screenshot that
 * was stored before still is.
 */
export const MAX_RESULT_IMAGE_CHARS = 1_900_000;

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

/** For every agent: no tool result is stored with more image data than a row holds (`withoutOversizedImages`). */
export const resultLimits = defineExtension({
	name: "result-limits",
	hooks: [hook(ToolTask, { afterTool: (_call, result) => withoutOversizedImages(result) })],
});
