import { expect, it } from "vitest";
import { ERROR_WHOLE_MAX, errorHead } from "../../public/app/ui/transcript/text.ts";

it("folds a long error to the clause it starts with", () => {
	const text = "Provider is not configured: deepseek (also tried: openai/gpt-6.1-sol: OpenAI (via your Mac) is unavailable: no connected runner relays it (the Mac may be asleep))";
	expect(errorHead(text)).toBe("Provider is not configured");
	// Cut at a bracket or a sentence's end too.
	expect(errorHead(`The request timed out (after 120 s, while the model was still thinking about ${"it ".repeat(20)})`)).toBe("The request timed out");
	expect(errorHead(`Rate limited. ${"Try again later, the provider said so. ".repeat(4)}`)).toBe("Rate limited");
	expect(errorHead("Something failed\nstack trace line 1\nstack trace line 2")).toBe("Something failed");
});

it("shows a short error whole, with no fold", () => {
	expect(errorHead("Aborted")).toBeUndefined();
	expect(errorHead("Provider is not configured: deepseek")).toBeUndefined();
	expect(errorHead("x".repeat(ERROR_WHOLE_MAX))).toBeUndefined();
});

it("shows a long error whole when no clause of a fitting length stands for it", () => {
	// No break at all.
	expect(errorHead("y".repeat(ERROR_WHOLE_MAX + 40))).toBeUndefined();
	// A head too long for one line.
	expect(errorHead(`${"word ".repeat(16)}: ${"more ".repeat(20)}`)).toBeUndefined();
	// A head too short to say anything.
	expect(errorHead(`E: ${"detail ".repeat(20)}`)).toBeUndefined();
	// A JSON body, whose first clause is data.
	expect(errorHead(`{"error": {"type": "overloaded", "message": "${"busy ".repeat(20)}"}}`)).toBeUndefined();
	expect(errorHead(`[{"code": 500, "detail": "${"down ".repeat(20)}"}]`)).toBeUndefined();
});
