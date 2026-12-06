import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { generate } from "../../scripts/design-tokens.ts";

// The design system's tokens (docs/design-system.md) are generated: tokens.css is what the script writes now, and
// every colour pair the roles draw, on each surface (page, sidebar, graphite, raised) in both themes, meets its contrast.
it("public/app/tokens.css is the generator's output", async () => {
	expect(await readFile("public/app/tokens.css", "utf8")).toBe(generate().css);
});

it("every generated colour pair meets its contrast", () => {
	const { checks, failed } = generate();
	// The exact count, so a refactor can't drop checks unnoticed: update it when roles or surfaces change.
	expect(checks.length).toBe(954);
	expect(failed.map((c) => `${c.what}: ${c.ratio.toFixed(2)}:1 < ${c.min}`)).toEqual([]);
});

// The guard (scripts/design-audit.ts --check): style.css draws only with the tokens, no colour or px font size of its own.
it("style.css draws only with the design system's tokens", async () => {
	const { execFile } = await import("node:child_process");
	const { promisify } = await import("node:util");
	const { stdout } = await promisify(execFile)(process.execPath, ["scripts/design-audit.ts", "--check"]);
	expect(stdout).toContain("draws only with the design system's tokens");
});
