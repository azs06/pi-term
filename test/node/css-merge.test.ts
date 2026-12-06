import { expect, it } from "vitest";
import { family, important, merge, mergeFiles, orphans, specificity } from "../../scripts/css-merge.ts";

// The selector merge (scripts/css-merge.ts) only rewrites what can't change which declaration wins.
const out = (css: string) => merge(css).css.replace(/\s+/g, " ").trim();

it("keeps an earlier !important over a later plain declaration", () => {
	expect(out(".a { color: red !important; }\n.b { margin: 0; }\n.a { color: blue; }\n")).toBe(".a { color: red !important; } .b { margin: 0; }");
	expect(out(".a { color: red !important; }\n.a { color: blue; }\n")).toBe(".a { color: red !important; }");
	expect(important("color: red !important /* keep */;")).toBe(true);
	expect(important("color: red /* !important */;")).toBe(false);
});

it("folds a later definition into the first, and drops what it overrides", () => {
	expect(out(".a { color: red; padding: 0; }\n.b { margin: 0; }\n.a { color: blue; }\n")).toBe(".a { padding: 0; color: blue; } .b { margin: 0; }");
});

it("doesn't fold past a rule of the same specificity that sets the same family", () => {
	expect(out(".a { padding: 0; color: red; }\n.b { padding-left: 4px; }\n.a { padding: 8px; }\n")).toBe(".a { color: red; } .b { padding-left: 4px; } .a { padding: 8px; }");
	expect(out(".a { width: 1px; }\n.b { inline-size: 4px; }\n.a { width: 8px; }\n")).toContain(".b { inline-size: 4px; } .a { width: 8px; }");
	expect(out(".a { color: red; }\n.b { all: unset; }\n.a { color: blue; }\n")).toContain(".b { all: unset; } .a { color: blue; }");
	// A different specificity wins or loses whatever the order: it doesn't block.
	expect(out(".a { padding: 0; color: red; }\n#b { padding: 4px; }\n.a { padding: 8px; }\n")).toBe(".a { color: red; padding: 8px; } #b { padding: 4px; }");
});

it("keeps a fallback the later value may need", () => {
	expect(out(".a { height: 100vh; }\n.a { height: 100dvh; }\n")).toBe(".a { height: 100vh; height: 100dvh; }");
});

it("leaves no empty at-rule, keeps the line after a brace, and leaves a comment above a rule that went", () => {
	const css = "@media (min-width: 720px) {\n\t/* the first */\n\t.a {\n\t\tcolor: red;\n\t}\n\t/* the second */\n\t.a {\n\t\tcolor: blue;\n\t}\n}\n@media (max-width: 640px) {\n\t.b {\n\t\tcolor: red;\n\t}\n}\n@media (max-width: 640px) {\n\t/* banner */\n\t.b {\n\t\tcolor: blue;\n\t}\n}\n";
	const { css: merged } = merge(css);
	expect(merged).not.toMatch(/\{\s*\}/);
	expect(merged).not.toMatch(/\{[ \t]+\S/);
	expect(merged).toContain("/* the first */");
	expect(merged).toContain("/* the second */");
	expect(orphans.map(([sel]) => sel)).toContain(".a");
});

it("weighs selectors as browsers do", () => {
	expect(specificity("a:before")).toBe(specificity("a::before"));
	expect(specificity("li:nth-child(2 of .x)")).toBe(specificity(".y.x") + specificity("li"));
	expect(specificity(":where(.a) .b")).toBe(specificity(".b"));
	expect(family("min-width")).toBe(family("min-inline-size"));
	expect(family("word-wrap")).toBe(family("overflow-wrap"));
});

it("ends what it moves with a ;, keeps a same-line comment with its declaration, and leaves @keyframes alone", () => {
	expect(out(".a { top: 0 }\n.a { left: 0; }\n")).toBe(".a { top: 0; left: 0; }");
	expect(out(".a { color: red; /* why red */ margin: 0; }\n.a { margin: 1px; }\n")).toBe(".a { color: red; /* why red */ margin: 1px; }");
	const frames = "@keyframes spin { from { opacity: 0; } }\n@keyframes spin { to { opacity: 1; } }\n";
	expect(merge(frames).css).toBe(frames);
	expect(out(".a { margin-trim: block; }\n.a { margin: 0; }\n")).toBe(".a { margin-trim: block; margin: 0; }");
});

it("folds across files as one stylesheet, each keeping its rules", () => {
	const { texts } = mergeFiles([".a { color: red; padding: 0; }\n", ".b { margin: 0; }\n.a { color: blue; }\n"]);
	expect(texts.map((t) => t.replace(/\s+/g, " ").trim())).toEqual([".a { padding: 0; color: blue; }", ".b { margin: 0; }"]);
});

it("refuses nested CSS", () => {
	expect(() => merge(".a { color: red; .b { color: blue; } }")).toThrow(/nested/);
});
