import { expect, it } from "vitest";
import { contentStrings, FORGOTTEN, MIN_SCRUB, needle, quotes, redactEntry, redactMessage, scrub } from "../../src/memory/erase.ts";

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

it("redacts a whole entry, payload and context edits included, keeping its identity", () => {
	const entry = redactEntry({
		id: 7,
		conversationId: 1,
		kind: "pi.tool-result",
		model: [{ role: "toolResult", toolCallId: "c", content: [{ type: "text", text: "secret output" }] }],
		data: { diagnostics: [{ severity: "info", code: "machine", message: "Ran on the secret machine" }] },
		edits: [{ entryId: 3, message: { role: "user", content: "secret again" } }],
	});
	expect(entry).toMatchObject({ id: 7, conversationId: 1, kind: "pi.tool-result" });
	expect(JSON.stringify(entry)).not.toContain("secret");
	expect(JSON.stringify(entry)).toContain('"severity":"info"');
});

it("scrubs content strings only, never identifiers or numbers", () => {
	const long = "a forgotten sentence that is long enough";
	const row = { id: long, toolCallId: `${long}-call`, n: 123456789012345678901234, text: `before ${long} after`, nested: [{ content: long }] };
	const out = scrub(row, [long]) as typeof row;
	expect(out.id).toBe(long);
	expect(out.toolCallId).toBe(`${long}-call`);
	expect(out.n).toBe(row.n);
	expect(out.text).toBe(`before ${FORGOTTEN} after`);
	expect(out.nested[0].content).toBe(FORGOTTEN);
	expect(quotes({ id: long }, [long])).toBe(false);
	expect(quotes({ args: { command: `echo "${long}"` } }, [long])).toBe(true);
});
