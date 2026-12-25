import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (path: string) => readFileSync(`public/app/${path}`, "utf8");

// The moving background is placed by a rule for each button: a section with none left it on General (Git, the fifth).
it("has a place for the moving background under each of Settings' sections", () => {
	const page = read("ui/settings/SettingsPage.tsx");
	const list = /const SECTIONS[^=]*= \[([\s\S]*?)\n\];/.exec(page)![1]!;
	const sections = list.match(/^\t\[/gm)!.length;
	expect(sections).toBeGreaterThan(1);
	const css = read("style/components/segmented.css");
	const placed = [...css.matchAll(/([^{}]*\.settings-sections[^{}]*):has\(> button:nth-child\((\d+)\)[^{]*::before \{\s*transform: translateX\(calc\((\d+)%/g)].map((rule) => [Number(rule[2]), Number(rule[3])]);
	expect(placed).toEqual(Array.from({ length: sections - 1 }, (_, i) => [i + 2, (i + 1) * 100]));
});
