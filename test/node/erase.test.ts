import { expect, it } from "vitest";
import { contentStrings, FORGOTTEN, MIN_SCRUB, needle, redactMessage } from "../../src/memory/erase.ts";

it("redacts each kind of message, keeping what ties it to the rest", () => {
	expect(redactMessage({ role: "user", content: [{ type: "text", text: "secret" }], timestamp: 5 })).toEqual({ role: "user", content: FORGOTTEN, timestamp: 5 });
	const assistant = redactMessage({
		role: "assistant",
		provider: "openai",
		content: [
			{ type: "thinking", thinking: "reasoning about the secret", thinkingSignature: "sig" },
			{ type: "text", text: "the secret is x" },
			{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "echo secret" } },
		],
	});
	expect(assistant).toEqual({
		role: "assistant",
		provider: "openai",
		content: [
			{ type: "text", text: FORGOTTEN },
			{ type: "toolCall", id: "call_1", name: "bash", arguments: {} },
		],
	});
	expect(redactMessage({ role: "toolResult", toolCallId: "call_1", content: [{ type: "text", text: "secret" }], details: { secret: 1 }, isError: false })).toEqual({
		role: "toolResult",
		toolCallId: "call_1",
		content: [{ type: "text", text: FORGOTTEN }],
		isError: false,
	});
});

it("collects long content strings, not identifiers or short words", () => {
	const long = "x".repeat(MIN_SCRUB);
	const strings = contentStrings([
		{ role: "assistant", content: [{ type: "toolCall", id: "call_with_a_very_long_identifier_value", name: "bash", arguments: { command: long } }] },
		{ role: "user", content: "ok" },
	]);
	expect([...strings]).toEqual([long]);
	expect(needle('say "hi"\n')).toBe('say \\"hi\\"\\n');
});
