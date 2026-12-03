import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { MAX_RESULT_IMAGE_CHARS, resultLimits, withoutOversizedImages } from "../src/result-limits.ts";

const image = (chars: number, mimeType = "image/png") => ({ type: "image" as const, data: "A".repeat(chars), mimeType });

it("leaves a result alone while its images fit a transcript row", () => {
	expect(withoutOversizedImages({ output: [{ type: "text", text: "hi" }] })).toBeUndefined();
	expect(withoutOversizedImages({})).toBeUndefined();
	expect(withoutOversizedImages({ output: [image(MAX_RESULT_IMAGE_CHARS)] })).toBeUndefined();
});

it("replaces images that are together too large to store with a line each, in the output and in read's own value", () => {
	const big = image(MAX_RESULT_IMAGE_CHARS + 1);
	const kept = { severity: "info" as const, code: "image", message: "Read image file [image/png]." };
	const result = withoutOversizedImages({ output: [big], structuredOutput: big, diagnostics: [kept], details: { n: 1 } })!;
	expect(result.output).toEqual([{ type: "text", text: expect.stringContaining("An image (image/png, 1.4 MB) is not shown") }]);
	expect(result.structuredOutput).toEqual(expect.stringContaining("is not shown"));
	expect(result).toMatchObject({ diagnostics: [kept], details: { n: 1 } });
	// Several that only together are too large all go; the text beside them stays, in place.
	const half = image(MAX_RESULT_IMAGE_CHARS / 2 + 1, "image/jpeg");
	const several = withoutOversizedImages({ output: [{ type: "text", text: "two shots" }, half, half], structuredOutput: { rows: 2 } })!;
	expect(several.output!.map((block) => block.type)).toEqual(["text", "text", "text"]);
	expect(several.output![0]).toEqual({ type: "text", text: "two shots" });
	expect(several.structuredOutput).toEqual({ rows: 2 });
	// What is left is small: the reason it was replaced.
	expect(JSON.stringify(result).length).toBeLessThan(2000);
});

it("is an afterTool hook of every agent's", () => {
	const afterTool = (resultLimits.hooks![0].handlers as { afterTool: (call: unknown, result: unknown) => unknown }).afterTool;
	expect(afterTool({}, { output: [{ type: "text", text: "ok" }] })).toBeUndefined();
	expect(afterTool({}, { output: [image(MAX_RESULT_IMAGE_CHARS + 1)] })).toMatchObject({ output: [{ type: "text" }] });
});

it("guards a real limit: the Durable Object's SQLite refuses a value over 2 MB, and takes what the guard lets through", async () => {
	const stub = env.STORAGE_PROBE.get(env.STORAGE_PROBE.idFromName("result-limits"));
	await runInDurableObject(stub, (_instance, state) => {
		state.storage.sql.exec("CREATE TABLE IF NOT EXISTS probe (v TEXT)");
		// A row as full as the guard allows: the images, and the most text the harness keeps beside them.
		const row = (chars: number) => JSON.stringify({ role: "toolResult", content: [{ type: "text", text: "x".repeat(50 * 1024) }, image(chars)], details: { note: "y".repeat(50 * 1024) } });
		expect(() => state.storage.sql.exec("INSERT INTO probe (v) VALUES (?)", row(MAX_RESULT_IMAGE_CHARS))).not.toThrow();
		// What pi-durable's read returns without the guard: an image of up to 4.5 MB of base64.
		expect(() => state.storage.sql.exec("INSERT INTO probe (v) VALUES (?)", row(2.2 * 1024 * 1024))).toThrow(/too big/i);
	});
});
