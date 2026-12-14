import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { checkCss, declarations, definedProperties, stylesheet } from "../../scripts/css-guard.ts";

// The styleguide (styleguide/) shows the app's own components: its examples may only use classes the app's stylesheet
// defines, and its own shell draws with the design system's tokens like the app.
const dir = "styleguide";
const appCss = stylesheet().text + readFileSync("public/app/tokens.css", "utf8");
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
	// The tokens too, so a fallback for one that is always defined fails here as in the app.
	const tokens = new Set(declarations(readFileSync("public/app/tokens.css", "utf8")).map((d) => d.prop).filter((p) => p.startsWith("--")));
	expect(checkCss(shell, { defined, tokens }).map((p) => `styleguide.css:${p.line} ${p.why}: ${p.text}`)).toEqual([]);
});

// Every page, the specimen and mockup too: a var(--x) without a fallback names a property that the stylesheets the
// page loads (style.css brings tokens.css by @import), or the page's own <style> and style="", declare. A renamed
// token otherwise draws nothing, silently.
const all = readdirSync(dir).filter((f) => f.endsWith(".html"));
const sheets: Record<string, string> = {
	"../public/app/style.css": appCss,
	"../public/app/tokens.css": readFileSync("public/app/tokens.css", "utf8"),
	"styleguide.css": shell,
};
it.each(all)("%s reads only variables something it loads declares", (page) => {
	const html = readFileSync(`${dir}/${page}`, "utf8");
	const linked = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]!).filter((h) => !h.startsWith("http"));
	for (const h of linked) expect(sheets, `${page} links ${h}`).toHaveProperty([h]);
	const inline = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]!);
	const attrs = [...html.matchAll(/style="([^"]*)"/g)].map((m) => `x { ${m[1]} }`);
	const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
	const defined = definedProperties([...linked.map((h) => sheets[h]!), ...inline, ...attrs], scripts);
	const read = [...html.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)].map((m) => m[1]!);
	expect([...new Set(read.filter((v) => !defined.has(v)))]).toEqual([]);
});

it("keeps the chat samples and their printed sizes in sync with the chat token", () => {
	const tokens = new Map(declarations(readFileSync("public/app/tokens.css", "utf8")).map((d) => [d.prop, d.value]));
	const chat = tokens.get("--type-chat")!.replace(/var\((--[\w-]+)\)/g, (_, name: string) => tokens.get(name) ?? "");
	const [, weight, size, ratio] = chat.match(/^(\d+) (\d+)px\/([\d.]+) /)!;
	const spec = `${weight} ${size}/${Number(size) * Number(ratio)}`;
	for (const page of ["foundations", "specimen"]) {
		const html = readFileSync(`${dir}/${page}.html`, "utf8");
		expect(html.match(/\["chat", "[^"]+", "([^"]+)"/)?.[1], page).toBe(spec);
	}
	const mockup = readFileSync(`${dir}/mockup.html`, "utf8");
	for (const selector of [".bubble", ".reply"]) {
		expect(mockup.split(selector + " {")[1]?.split("}")[0]).toContain("font: var(--type-chat)");
	}
});
