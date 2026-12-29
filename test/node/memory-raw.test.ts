import { expect, it } from "vitest";
import { origin } from "../../src/memory/log.ts";
import { cutMiddle } from "../../src/memory/summarize.ts";
import { bytes } from "../../src/memory/view.ts";

it("cuts a message in its middle, within the limit and between characters", () => {
	expect(cutMiddle("short", 100)).toBe("short");
	for (const letter of ["a", "é", "আ", "😀"])
		for (let limit = 60; limit < 70; limit++) {
			const cut = cutMiddle(`S${letter.repeat(200)}E`, limit);
			expect(bytes(cut)).toBeLessThanOrEqual(limit);
			expect(cut).toMatch(new RegExp(`^S(${letter})+ … \\(cut: zoom it\\) … (${letter})+E$`, "u"));
		}
});

it("tells whose words a message is", () => {
	expect(origin({ kind: "user", text: "(live ticker, posted on its own; " })).toBe("user");
	expect(origin({ kind: "talk", text: "Done." })).toBe("reply");
	expect(origin({ kind: "tool", text: "bash {}" })).toBe("call");
	expect(origin({ kind: "echo", text: "(failed) no such file" })).toBe("outside");
	expect(origin({ kind: "note", text: "Likes tea." })).toBe("said");
});
