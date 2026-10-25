import { expect, it } from "vitest";
import { patternList, suggestedName } from "../../public/app/ui/settings/types.ts";

it("suggests a connector's name from its server's host", () => {
	expect(suggestedName("https://mcp.linear.app/sse")).toBe("linear");
	expect(suggestedName("https://api.github.com/mcp")).toBe("github");
	expect(suggestedName("https://mail.example.com/mcp")).toBe("example");
	expect(suggestedName("https://localhost:8080/mcp")).toBe("localhost");
	// A name starts with a letter: what leads it otherwise goes.
	expect(suggestedName("https://9to5.example")).toBe("to5");
	expect(suggestedName("not a url")).toBe("");
});

it("reads a comma-separated list", () => {
	expect(patternList(" main, release/* ,, dev ")).toEqual(["main", "release/*", "dev"]);
	expect(patternList("")).toEqual([]);
});
