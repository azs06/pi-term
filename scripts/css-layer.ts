/**
 * What a component's layered rules newly lose to: every rule in the parts (unlayered) that weighs no more than the
 * component's rule, sets the same property family, and could match one of its elements (by the classes and elements
 * the app's markup puts together, scripts/css-classes.ts). An unlayered rule beats a layered one whatever their
 * weights; a heavier page rule won before the move too, so only these can change what draws. Run when a rule moves
 * into the components layer: each pair listed must have won before (a later rule of the same weight) or be meant to
 * (a page placing the component its way); anything else goes back to the end of the parts.
 *
 *   node scripts/css-layer.ts [component.css...]   lists, for each component rule, the page rules that override it
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { classMeets, mayMeet } from "./css-classes.ts";
import { stylesheet } from "./css-guard.ts";
import { decls, family, leafRules, specificity } from "./css-merge.ts";

export type Override = { component: string; prop: string; page: string; where: string };

function splitList(sel: string): string[] {
	const out = [""];
	let depth = 0;
	for (const c of sel) {
		if (c === "(") depth++;
		else if (c === ")") depth--;
		if (c === "," && depth === 0) out.push("");
		else out[out.length - 1] += c;
	}
	return out.map((x) => x.trim()).filter(Boolean);
}

/** For each declaration of the components layer in `componentCss`, the unlayered rules of `pageCss` that override it. */
export function overrides(componentCss: string, pageCss: string, meet: (a: string, b: string) => boolean): Override[] {
	const out: Override[] = [];
	const page = leafRules(pageCss).filter((r) => !/@layer\b/.test(r.context));
	const where = (at: number) => {
		const before = pageCss.slice(0, at);
		const m = [...before.matchAll(/\/\*part ([^*]+)\*\//g)].at(-1);
		return m ? `${m[1]}:${before.slice(m.index!).split("\n").length - 1}` : "";
	};
	const pageDecls = page.map((r) => ({ r, ds: decls(pageCss.slice(r.open + 1, r.close)).filter((d) => d.prop) }));
	for (const c of leafRules(componentCss).filter((r) => /@layer components\b/.test(r.context))) {
		const mine = splitList(c.prelude);
		for (const d of decls(componentCss.slice(c.open + 1, c.close)).filter((x) => x.prop)) {
			const f = family(d.prop);
			for (const { r, ds } of pageDecls) {
				if (!ds.some((x) => family(x.prop) === f || x.prop === "all")) continue;
				// Only a page rule that weighs no more than the component's could have lost to it before the move: a
				// heavier one won then too, so the layer changes nothing there.
				if (!mine.some((a) => splitList(r.prelude).some((b) => specificity(b) <= specificity(a) && meet(a, b)))) continue;
				out.push({ component: c.prelude, prop: d.prop, page: `${r.context ? `${r.context} ⟩ ` : ""}${r.prelude}`, where: where(r.open) });
			}
		}
	}
	return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const meets = classMeets("public");
	const meet = (a: string, b: string) => mayMeet(meets, a, b);
	const { parts } = stylesheet();
	// Each part after a marker, so an override names its file and line.
	const pageCss = parts.filter((p) => !p.file.includes("components/")).map((p) => `/*part ${p.file.replace("style/", "")}*/\n${p.text}`).join("\n");
	const files = process.argv.slice(2);
	const comps = files.length ? files.map((f) => readFileSync(f, "utf8")) : parts.filter((p) => p.file.includes("components/")).map((p) => p.text);
	const found = comps.flatMap((c) => overrides(c, pageCss, meet));
	const by = new Map<string, Set<string>>();
	for (const o of found) {
		const k = `${o.component}  [${o.prop}]`;
		by.set(k, (by.get(k) ?? new Set()).add(`${o.page}  (${o.where})`));
	}
	for (const [k, pages] of by) console.log(`${k}\n${[...pages].map((p) => `    ← ${p}`).join("\n")}`);
	console.log(`${found.length} overrides of ${by.size} component declarations`);
}
