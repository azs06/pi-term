import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { checkCss, definedProperties } from "../../scripts/css-guard.ts";

// The styleguide (styleguide/) shows the app's own components: its examples may only use classes the app's stylesheet
// defines, and its own shell draws with the design system's tokens like the app.
const dir = "styleguide";
const appCss = readFileSync("public/app/style.css", "utf8") + readFileSync("public/app/tokens.css", "utf8");
const shell = readFileSync(`${dir}/styleguide.css`, "utf8");
const pages = readdirSync(dir).filter((f) => f.endsWith(".html") && !["specimen.html", "mockup.html"].includes(f));

/** Every class a stylesheet's selectors name. */
const classesIn = (css: string) => new Set([...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/\.(-?[a-z_][\w-]*)/gi)].map((m) => m[1]!));
const app = classesIn(appCss);
// …and the classes the app's components render (some, like approval-command-shell, carry no rule of their own).
const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : /\.tsx?$/.test(e.name) ? [`${d}/${e.name}`] : []));
for (const f of walk("public/app/ui"))
	for (const m of readFileSync(f, "utf8").matchAll(/className=(\{[^\n]*\}|"[^"]*")/g))
		for (const lit of m[1]!.matchAll(/["`]([^"`]*)["`]/g)) for (const c of lit[1]!.split(/\s+/)) if (/^[a-z][\w-]*$/.test(c)) app.add(c);
const own = classesIn(shell);

it.each(pages)("%s loads the app's stylesheet, then the guide's, and the guide's script", (page) => {
	const html = readFileSync(`${dir}/${page}`, "utf8");
	const at = (s: string) => html.indexOf(s);
	expect(at('href="../public/app/style.css"')).toBeGreaterThan(0);
	expect(at('href="styleguide.css"')).toBeGreaterThan(at('href="../public/app/style.css"'));
	expect(html).toContain('<script src="styleguide.js"></script>');
});

it.each(pages)("%s uses only classes the app (or the guide's shell, sg-*) defines", (page) => {
	const html = readFileSync(`${dir}/${page}`, "utf8");
	const used = new Set([...html.matchAll(/class="([^"$]*)"/g)].flatMap((m) => m[1]!.split(/\s+/).filter(Boolean)));
	const unknown = [...used].filter((c) => !app.has(c) && !(c.startsWith("sg-") && own.has(c)) && c !== "sg");
	expect(unknown).toEqual([]);
});

it("the guide's shell draws only with the design system's tokens", () => {
	const defined = definedProperties([appCss, shell]);
	expect(checkCss(shell, { defined }).map((p) => `styleguide.css:${p.line} ${p.why}: ${p.text}`)).toEqual([]);
});
