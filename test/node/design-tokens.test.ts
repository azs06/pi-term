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

// The debts the guard doesn't fail yet (scripts/css-guard.ts debts()), pinned so they can only fall. Adding one fails
// here; removing one fails too, until its pin is lowered to the new count, so the pin never goes stale and the debt
// can't creep back.
it("style.css's known debts only fall", async () => {
	const { debts } = await import("../../scripts/css-guard.ts");
	const now = debts(await readFile("public/app/style.css", "utf8"));
	const pins = { colorMix: 102, opacity: 34, repeatedSelectors: 106 };
	const how = {
		colorMix: "a color-mix() tint, use a role (--color-tint-hover, --color-tint-active, a fill or a border role)",
		opacity: "an opacity between 0 and 1 on a control or words, use --color-text-muted, -faint or the disabled roles",
		repeatedSelectors: "a selector defined again in the same context, add to its first rule instead",
	};
	for (const k of Object.keys(pins) as (keyof typeof pins)[]) {
		const say = now[k] > pins[k] ? `${now[k] - pins[k]} more than pinned. For ${how[k]}` : `${pins[k] - now[k]} fewer: lower the pin for ${k} to ${now[k]}`;
		expect(now[k], say).toBe(pins[k]);
	}
});

// Reduced motion (tokens.css): the transition durations become all but zero, and every animation is off. That holds
// only while every transition reads one of those durations: a loop's (blink, spin, pulse) or a face's would keep moving.
it("reduced motion reaches every transition", async () => {
	const { REDUCED_DURATIONS } = await import("../../scripts/design-tokens.ts");
	const tokens = await readFile("public/app/tokens.css", "utf8");
	const block = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(tokens)?.[1] ?? "";
	for (const d of REDUCED_DURATIONS) expect(block, `--duration-${d}`).toContain(`--duration-${d}: 0.01ms;`);
	expect(block).toMatch(/\*,\s*\*::before,\s*\*::after \{\s*animation: none !important;/);
	const css = (await readFile("public/app/style.css", "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
	const reduced = new Set(REDUCED_DURATIONS.map((d) => `--duration-${d}`));
	const custom = new Map([...css.matchAll(/(--[\w-]+):\s*([^;{}]+);/g)].map((m) => [m[1]!, m[2]!]));
	const reads = (v: string): string[] => [...v.matchAll(/var\((--[\w-]+)/g)].flatMap((m) => (m[1]!.startsWith("--duration-") || m[1]!.startsWith("--face-") || m[1]!.startsWith("--delay-") ? [m[1]!] : reads(custom.get(m[1]!) ?? "")));
	const stray = [...css.matchAll(/(?<![\w-])transition(?:-duration)?:\s*([^;{}]+);/g)].flatMap((m) => reads(m[1]!).filter((t) => !reduced.has(t)).map((t) => `${t} in transition: ${m[1]!.trim()}`));
	expect(stray).toEqual([]);
});
