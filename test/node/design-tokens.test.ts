import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { runGuard } from "../../scripts/css-guard.ts";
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

// The guard (scripts/css-guard.ts runGuard, printed by scripts/design-audit.ts --check): style.css and the CSS the
// app injects draw only with the tokens, no colour or px font size of their own.
it("style.css draws only with the design system's tokens", async () => {
	expect(await runGuard()).toEqual([]);
});

// A colour role nothing reads is checked for contrast but draws nothing, so the spec's claims about it go untested on
// screen. Every --color-* role tokens.css declares is read (var(--color-x) in style.css or anything under public/),
// or reserved here, on purpose:
//   - the meaning families (accent, success, danger, warning, merged) are an API: each has the same steps (text, bg,
//     border, solid, their hovers, on-), so a new badge or button reaches for a step that exists, even if none does yet;
//   - raised is .surface-raised's ground, the value its --color-bg takes; a rule paints bg on it, not raised;
//   - chart-2 is a second series, for the day a chart has two.
it("every colour role is read somewhere, or reserved on purpose", async () => {
	const { readdirSync } = await import("node:fs");
	const tokens = await readFile("public/app/tokens.css", "utf8");
	const roles = [...new Set([...tokens.matchAll(/(--color-[\w-]+)\s*:/g)].map((m) => m[1]!))];
	const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : /\.(css|tsx?|js|html)$/.test(e.name) && e.name !== "tokens.css" ? [`${d}/${e.name}`] : []));
	const src = (await Promise.all(walk("public").map((f) => readFile(f, "utf8")))).join("\n");
	const reserved = (r: string) => /^--color-(?:on-)?(?:accent|success|danger|warning|merged)(?:-|$)/.test(r) || ["--color-raised", "--color-chart-2"].includes(r);
	const unread = roles.filter((r) => !new RegExp(`var\\(\\s*${r}\\s*[,)]`).test(src) && !reserved(r));
	expect(roles.length).toBeGreaterThan(60);
	expect(unread).toEqual([]);
});
