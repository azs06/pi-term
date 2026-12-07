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
	expect(checks.length).toBe(1156);
	expect(failed.map((c) => `${c.what}: ${c.ratio.toFixed(2)}:1 < ${c.min}`)).toEqual([]);
});

// The guard (scripts/css-guard.ts runGuard, printed by scripts/design-audit.ts --check): style.css and the CSS the
// app injects draw only with the tokens, no colour or px font size of their own.
it("style.css draws only with the design system's tokens", async () => {
	expect(await runGuard()).toEqual([]);
});

// A colour role nothing reads is checked for contrast but draws nothing, so the spec's claims about it go untested on
// screen. Every --color-* role tokens.css declares is read (var(--color-x) in style.css, anything under public/, or
// tokens.css's own disabled block, which maps roles onto the disabled ones),
// or reserved here, on purpose:
//   - the meaning families (accent, success, danger, warning, merged) are an API: each has the same steps (text, bg,
//     border, solid, their hovers, on-), so a new badge or button reaches for a step that exists, even if none does yet;
//   - raised is .surface-raised's ground, the value its --color-bg takes; a rule paints bg on it, not raised;
//   - chart-2 is a second series, for the day a chart has two.
it("every colour role is read somewhere, or reserved on purpose", async () => {
	const { readdirSync } = await import("node:fs");
	const tokens = await readFile("public/app/tokens.css", "utf8");
	const roles = [...new Set([...tokens.matchAll(/(--color-[\w-]+)\s*:/g)].map((m) => m[1]!))];
	const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : /\.(css|tsx?|js|html)$/.test(e.name) ? [`${d}/${e.name}`] : []));
	const src = (await Promise.all(walk("public").map((f) => readFile(f, "utf8")))).join("\n");
	const reserved = (r: string) => /^--color-(?:on-)?(?:accent|success|danger|warning|merged)(?:-|$)/.test(r) || ["--color-raised", "--color-chart-2"].includes(r);
	const unread = roles.filter((r) => !new RegExp(`var\\(\\s*${r}\\s*[,)]`).test(src) && !reserved(r));
	expect(roles.length).toBeGreaterThan(60);
	expect(unread).toEqual([]);
});

// The debt the guard doesn't fail yet (scripts/css-guard.ts debts()), over style.css and the CSS the app injects,
// pinned so it can only fall. Adding one fails here; removing one fails too, until its pin is lowered to the new
// count, so the pin never goes stale and the debt can't creep back. (An equal trade, one removed and one added, passes:
// review catches that, not this.)
it("style.css's known debts only fall", async () => {
	const { debts, injectedCss } = await import("../../scripts/css-guard.ts");
	const { readdirSync } = await import("node:fs");
	const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : /\.(tsx?|js)$/.test(e.name) ? [`${d}/${e.name}`] : []));
	const injected = (await Promise.all(walk("public").map((f) => readFile(f, "utf8")))).flatMap((src) => injectedCss(src).map((b) => b.text));
	// Each stylesheet on its own: an injected block lives in its own shadow root, so its selectors are its own.
	const now = { repeatedSelectors: 0 };
	for (const css of [(await import("../../scripts/css-guard.ts")).stylesheet().text, ...injected]) for (const [k, n] of Object.entries(debts(css))) now[k as keyof typeof now] += n;
	const pins = { repeatedSelectors: 54 };
	const how = {
		repeatedSelectors: "a selector defined again in the same context, add to its first rule instead",
	};
	for (const k of Object.keys(pins) as (keyof typeof pins)[]) {
		const say = now[k] > pins[k] ? `${now[k] - pins[k]} more than pinned. For ${how[k]}` : `${pins[k] - now[k]} fewer: lower the pin for ${k} to ${now[k]}`;
		expect(now[k], say).toBe(pins[k]);
	}
});

// Reduced motion (tokens.css): the transition durations become all but zero, and every animation is off. That holds
// only while every transition, its duration and its delay, reads one of those durations: a loop's (blink, spin,
// pulse), a face's or a delay token would keep moving or waiting. Custom properties are followed wherever they are
// declared (style.css or tokens.css, every declaration of each), and no style.css rule may redefine a duration (the
// guard fails a token redefined outside tokens.css).
it("reduced motion reaches every transition", async () => {
	const { REDUCED_DURATIONS } = await import("../../scripts/design-tokens.ts");
	const { declarations } = await import("../../scripts/css-guard.ts");
	const tokens = await readFile("public/app/tokens.css", "utf8");
	const block = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(tokens)?.[1] ?? "";
	for (const d of REDUCED_DURATIONS) expect(block, `--duration-${d}`).toContain(`--duration-${d}: 0.01ms;`);
	expect(block).toMatch(/\*,\s*\*::before,\s*\*::after \{\s*animation: none !important;/);
	const css = (await import("../../scripts/css-guard.ts")).stylesheet().text;
	const decls = [...declarations(tokens), ...declarations(css)];
	const custom = new Map<string, string[]>();
	for (const d of decls) if (d.prop.startsWith("--")) custom.set(d.prop, [...(custom.get(d.prop) ?? []), d.value]);
	const reduced = new Set(REDUCED_DURATIONS.map((d) => `--duration-${d}`));
	const timing = /^--(?:duration|face|delay)-/;
	const reads = (v: string, seen = new Set<string>()): string[] =>
		[...v.matchAll(/var\(\s*(--[\w-]+)/g)].flatMap((m) => {
			const name = m[1]!;
			if (timing.test(name)) return [name];
			if (seen.has(name)) return [];
			seen.add(name);
			return (custom.get(name) ?? []).flatMap((x) => reads(x, seen));
		});
	const stray = declarations(css)
		.filter((d) => /^transition(?:-duration|-delay)?$/.test(d.prop))
		.flatMap((d) => reads(d.value).filter((t) => !reduced.has(t)).map((t) => `${t} in ${d.prop}: ${d.value}`));
	expect(stray).toEqual([]);
	expect(declarations(css).filter((d) => d.prop.startsWith("--duration-")).map((d) => d.prop), "style.css redefines no duration").toEqual([]);
});

// What floats owns its surface: a dialog is .surface-raised because Dialog makes it so, not because each call site
// remembers to (a whole-screen viewer says surface="page"); and only the sidebar sits on the drawer's layer.
it("dialogs own their surface, and only the sidebar is on the drawer's layer", async () => {
	const { readdirSync } = await import("node:fs");
	const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : e.name.endsWith(".tsx") ? [`${d}/${e.name}`] : []));
	const own = [];
	for (const f of walk("public/app/ui")) {
		const src = await readFile(f, "utf8");
		// The tag up to its own closing ">", not the ">" of an arrow function inside a prop.
		for (const m of src.matchAll(/<Dialog\b(?:=>|[^>])*>/g)) if (/className=(?:"[^"]*|\{[^}]*)\bsurface-raised\b/.test(m[0])) own.push(f);
	}
	expect(own, "a <Dialog> call site that adds surface-raised itself").toEqual([]);
	// What Dialog renders: test/node/app-dialog.test.ts.
	const { declarations } = await import("../../scripts/css-guard.ts");
	const drawer = declarations((await import("../../scripts/css-guard.ts")).stylesheet().text)
		.filter((d) => d.prop === "z-index" && /--z-drawer/.test(d.value))
		.map((d) => d.selector);
	expect(drawer.every((sel) => /sidebar/.test(sel)), drawer.join(" | ")).toBe(true);
});

// The contributor page explains every message the guard can print, so a failing check says what to do.
it("the contributor page explains every message the guard prints", async () => {
	const guard = await readFile("scripts/css-guard.ts", "utf8");
	const page = await readFile("docs/design-contributing.md", "utf8");
	const messages = [...new Set([...guard.matchAll(/say\("([^"]+)"\)/g)].map((m) => m[1]!))];
	expect(messages.length).toBeGreaterThan(15);
	expect(messages.filter((m) => !page.includes(m))).toEqual([]);
	// The messages built from a template: each one's fixed words.
	const built = [...guard.matchAll(/say\(`([^`]+)`\)/g)].map((m) => m[1]!.split(/\$\{[^}]*\}/).map((w) => w.trim()).filter((w) => w.length > 8)).flat();
	expect(built.length).toBeGreaterThan(1);
	expect(built.filter((w) => !page.includes(w))).toEqual([]);
	expect(page).toContain("is defined nowhere");
});

// style.css is imports only: the layer order, tokens.css, the layered components, then its parts, each under 2,500 lines.
it("style.css imports its parts, each a readable size", async () => {
	const { readdirSync } = await import("node:fs");
	const css = await readFile("public/app/style.css", "utf8");
	const rules = css.replace(/\/\*[\s\S]*?\*\//g, "").trim().split("\n").filter(Boolean);
	expect(rules[0]).toBe("@layer base, components;");
	expect(rules[1]).toBe('@import "./tokens.css";');
	const components = readdirSync("public/app/style/components").filter((f) => f.endsWith(".css"));
	const parts = readdirSync("public/app/style").filter((f) => f.endsWith(".css")).sort();
	// base.css first (the element resets), then each component, then every part once, in their numbered order.
	const order = ["base.css", ...components.filter((f) => f !== "base.css").sort()];
	expect(rules.slice(2)).toEqual([...order.map((f) => `@import "./style/components/${f}";`), ...parts.map((f) => `@import "./style/${f}";`)]);
	// Each component file is one @layer block, its braces closing only at the file's end: base.css in the base layer,
	// the rest in components. No !important inside: a layered one would beat every page's.
	for (const f of order) {
		const text = (await readFile(`public/app/style/components/${f}`, "utf8")).replace(/\/\*[\s\S]*?\*\//g, "").trim();
		expect(text.startsWith(`@layer ${f === "base.css" ? "base" : "components"} {`), f).toBe(true);
		let depth = 0;
		const closesAt = [...text].findIndex((c) => (c === "{" ? (depth++, false) : c === "}" ? --depth === 0 : false));
		expect(closesAt, `${f}: one block, nothing after it`).toBe(text.length - 1);
		expect(/!\s*important/i.test(text), `${f}: !important`).toBe(false);
	}
	for (const f of parts) expect((await readFile(`public/app/style/${f}`, "utf8")).split("\n").length, f).toBeLessThan(2500);
});
