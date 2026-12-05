import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { generate } from "../../scripts/design-tokens.ts";

// The design system's tokens (docs/design-system.md) are generated: tokens.css is what the script writes now, and
// every colour pair the roles draw, on the page, the sidebar and graphite in both themes, meets its contrast.
it("public/app/tokens.css is the generator's output", async () => {
	expect(await readFile("public/app/tokens.css", "utf8")).toBe(generate().css);
});

it("every generated colour pair meets its contrast", () => {
	const { checks, failed } = generate();
	expect(checks.length).toBeGreaterThan(400);
	expect(failed.map((c) => `${c.what}: ${c.ratio.toFixed(2)}:1 < ${c.min}`)).toEqual([]);
});
