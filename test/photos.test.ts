import { describe, expect, it } from "vitest";
import { MAX_PHOTOS, photoInput, validPhotos } from "../src/photos.ts";

const jpeg = { data: "aGVsbG8=", mimeType: "image/jpeg" };

describe("photos from the app", () => {
	it("accepts up to four JPEG/PNG/WebP/GIF photos in base64, nothing else", () => {
		expect(validPhotos(undefined)).toEqual([]);
		expect(validPhotos([jpeg])).toEqual([jpeg]);
		expect(() => validPhotos(Array.from({ length: MAX_PHOTOS + 1 }, () => ({ ...jpeg })))).toThrow("at most");
		expect(() => validPhotos([{ ...jpeg, mimeType: "image/svg+xml" }])).toThrow("JPEG");
		expect(() => validPhotos([{ ...jpeg, data: "not base64!" }])).toThrow("base64");
		expect(() => validPhotos([{ ...jpeg, data: "A".repeat(800_000) }, { ...jpeg, data: "A".repeat(800_000) }])).toThrow("too large together");
		expect(() => validPhotos("x")).toThrow();
	});

	/** A registry with one model that sees images and one that doesn't; the describer answers with fixed text. */
	function models(described: string[]) {
		const all: Record<string, { id: string; name: string; input: string[] }> = {
			"deepseek/deepseek-flash": { id: "deepseek-flash", name: "DeepSeek V4.1 Flash", input: ["text"] },
			"anthropic/claude-haiku-5-5": { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", input: ["text", "image"] },
		};
		return {
			getModel: (provider: string, id: string) => all[`${provider}/${id}`],
			completeSimple: async (_model: unknown, context: { messages: { content: { type: string }[] }[] }) => {
				expect(context.messages[0].content[0].type).toBe("image");
				return { stopReason: "stop", content: [{ type: "text", text: described.shift() ?? "" }] };
			},
		} as never;
	}

	it("sends photos as they are to a model that sees images", async () => {
		const content = await photoInput("what is this?", [jpeg], { models: models([]), model: { provider: "anthropic", modelId: "claude-haiku-5-5" }, describer: { provider: "anthropic", modelId: "claude-haiku-5-5" } });
		expect(content).toEqual([{ type: "text", text: "what is this?" }, { type: "image", ...jpeg }]);
	});

	it("adds a description from the vision model when the answering model can't see images", async () => {
		const content = await photoInput("total?", [jpeg, jpeg], {
			models: models(["A receipt: COFFEE 4.50, TOTAL 4.50", ""]),
			model: { provider: "deepseek", modelId: "deepseek-flash" },
			describer: { provider: "anthropic", modelId: "claude-haiku-5-5" },
		});
		const [first, ...images] = content as { type: string; text?: string }[];
		expect(first.text).toContain("total?\n\n[Photo 1, described by Claude Haiku 5.5 because DeepSeek V4.1 Flash can't see images: A receipt: COFFEE 4.50, TOTAL 4.50]");
		expect(first.text).toContain("[Photo 2: could not be described");
		expect(images).toHaveLength(2);
	});
});
