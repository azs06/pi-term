import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { family, foldFiles, foldIntoLast, important, merge, mergeFiles, orphans, specificity } from "../../scripts/css-merge.ts";
import { classMeets, mayMeet, subject } from "../../scripts/css-classes.ts";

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

it("folds into the last definition where nothing between ties, and keeps what would cross a tie", () => {
	const fold = (css: string, meet?: (a: string, b: string) => boolean) => foldIntoLast(css, new Set(), meet).css.replace(/\s+/g, " ").trim();
	expect(fold(".a { color: red; padding: 0; }\n.b { margin: 0; }\n.a { color: blue; }\n")).toBe(".b { margin: 0; } .a { padding: 0; color: blue; }");
	// A rule of the same weight between that sets the same thing: moved past it, the earlier would win.
	expect(fold(".a { background: red; }\n.b { background: blue; }\n.a { color: blue; }\n")).toBe(".a { background: red; } .b { background: blue; } .a { color: blue; }");
	// Unless no element can carry both (the markup says .a and .b never meet).
	expect(fold(".a { background: red; }\n.b { background: blue; }\n.a { color: blue; }\n", () => false)).toBe(".b { background: blue; } .a { background: red; color: blue; }");
	// What a later definition overrides is dead, and goes.
	expect(fold(".a { color: red; }\n.b { color: blue; }\n.a { color: green; }\n")).toBe(".b { color: blue; } .a { color: green; }");
	// A comment directly above goes with the rule; a banner set off by a blank line stays.
	expect(foldIntoLast("/* banner */\n\n/* why */\n.a { padding: 0; }\n.b { margin: 0; }\n.a { color: blue; }\n").css).toContain("/* banner */");
	expect(foldIntoLast("/* why */\n.a { padding: 0; }\n.b { margin: 0; }\n.a { color: blue; }\n").css.indexOf("/* why */")).toBeGreaterThan(foldIntoLast("/* why */\n.a { padding: 0; }\n.b { margin: 0; }\n.a { color: blue; }\n").css.indexOf(".b"));
});

it("folds across files without losing a file's first rule or its marker", () => {
	const { texts } = foldFiles([".a { padding: 4px; }\n.x { color: red; }\n", ".a { color: blue; }\n"]);
	expect(texts.map((t) => t.replace(/\s+/g, " ").trim())).toEqual([".x { color: red; }", ".a { padding: 4px; color: blue; }"]);
});

it("reads which classes meet on one element from the markup", () => {
	expect(subject(".row:hover > .icon.big::before")).toEqual({ classes: ["icon", "big"], pseudo: "before" });
	expect(subject(":is(.a, .b) .c:not(.d)")).toEqual({ classes: ["c"], pseudo: "" });
	const meets = classMeets("public");
	expect(meets.meet("agent-avatar", "approval-tile"), "ApprovalCards renders them together").toBe(true);
	expect(meets.meet("approval", "approval-gone")).toBe(true);
	expect(mayMeet(meets, ".a::before", ".a")).toBe(false);
	// A class in a className of four or more words is named too; and the markup says which element it is on.
	expect(meets.mentioned.has("tag-code")).toBe(true);
	expect(meets.tags.get("approval-file-pill")?.has("span")).toBe(true);
	expect(mayMeet(meets, ".approval-file-pill", "button.ghost"), "only ever on a span").toBe(false);
	expect(mayMeet(meets, "h1", "button")).toBe(false);
	// When the subject has no class, `>` parents must meet and a statically-scanned container's direct children only
	// carry its markup's classes; unknown/library ancestor classes (e.g. .hljs) are never rejected.
	expect(mayMeet(meets, ".segmented > button", ".save-pill > button")).toBe(false);
	expect(mayMeet(meets, ".segmented > button", ".agent-form > nav.segmented.agent-tabs > button")).toBe(true);
	expect(mayMeet(meets, ".segmented > button", ".files-node-btn")).toBe(false);
	expect(mayMeet(meets, ".segmented > button", "button:disabled")).toBe(true);
	// Soundness regressions on real markup: comments inside tags/JSX, library ancestors, :is() with types, innerHTML, prefixes.
	expect(mayMeet(meets, ".md-editor > div", ".md-editor-bar")).toBe(true);
	expect(mayMeet(meets, ".session-row > span", ".session-text")).toBe(true);
	expect(mayMeet(meets, ".hljs button", "button.ghost")).toBe(true);
	expect(mayMeet(meets, ".foo:is(button, a)", "button.foo")).toBe(true);
	expect(mayMeet(meets, ".md-editor-preview > :first-child", ".tag")).toBe(true);
	expect(mayMeet(meets, ".device-abc button", "button")).toBe(true);
});

it("stays sound on comments, dynamic classNames, mixed child expressions, dangerouslySetInnerHTML, refs, prefixes, and :is()", () => {
	const dir = mkdtempSync(join(tmpdir(), "css-classes-"));
	try {
		writeFileSync(
			join(dir, "Sample.tsx"),
			`export function Sample({ cond, icon, cls, extra, html, boxRef, id }: any) {
				const pref = "device-" + id;
				return (
					<div>
						<div
							className="md-editor"
							// line comment inside opening tag
							/* block comment inside opening tag */
							data-ok="1"
						>
							<div className="md-editor-bar" />
						</div>
						<a className="session-row">
							{/* apostrophe doesn't break balanced() */}
							<span className="session-text">hi</span>
						</a>
						<div className="rich" dangerouslySetInnerHTML={{ __html: html }} />
						<div className="ref-box" ref={boxRef} />
						<div className="mixed">{cond ? <b className="bold" /> : icon}</div>
						<div className="plain"><span className="leaf" /></div>
						<div className="other-box"><span className="other-leaf" /></div>
						<button className={\`tpl-btn \${extra}\`} />
						<button className={cx("helper-btn", extra)} />
						<button className={cls} />
						<button className="ghost" />
						<button className="foo" />
					</div>
				);
			}`,
		);
		writeFileSync(join(dir, "dom.ts"), `export function init(el: HTMLElement) { el.className = "js-parent"; }\n`);
		const meets = classMeets(dir);
		// Comments in opening tags and JSX comments with apostrophes still scan children.
		expect(mayMeet(meets, ".md-editor > div", ".md-editor-bar")).toBe(true);
		expect(mayMeet(meets, ".session-row > span", ".session-text")).toBe(true);
		// Unknown/library ancestor classes and prefix-built classes are never rejected.
		expect(mayMeet(meets, ".hljs button", "button.ghost")).toBe(true);
		expect(mayMeet(meets, ".device-abc button", "button")).toBe(true);
		expect(meets.named("device-abc")).toBe(true);
		// :is() does not merge a type onto a preceding compound or rewrite combinators after >, +, ~.
		expect(mayMeet(meets, ".foo:is(button, a)", "button.foo")).toBe(true);
		expect(mayMeet(meets, "div > :is(.plain .leaf)", ".leaf")).toBe(true);
		expect(mayMeet(meets, ".plain > :is(.other-box .leaf)", ".leaf")).toBe(true);
		// dangerouslySetInnerHTML, ref, mixed JSX/non-JSX children, and JS-only parents are wildChildren.
		expect(mayMeet(meets, ".rich > :first-child", ".other-leaf")).toBe(true);
		expect(mayMeet(meets, ".ref-box > :first-child", ".other-leaf")).toBe(true);
		expect(mayMeet(meets, ".mixed > span", ".other-leaf")).toBe(true);
		expect(mayMeet(meets, ".js-parent > span", ".other-leaf")).toBe(true);
		// Dynamic classNames (template with ${...}, helper cx(...)) are wild and meet any class.
		expect(meets.wild.has("tpl-btn")).toBe(true);
		expect(meets.wild.has("helper-btn")).toBe(true);
		expect(mayMeet(meets, ".plain > button", ".tpl-btn")).toBe(true);
		expect(mayMeet(meets, ".plain > button", ".helper-btn")).toBe(true);
		expect(mayMeet(meets, ".plain > span", ".unknown-lib-class")).toBe(true);
		// Plain static container still rejects an unrelated statically-placed sibling class.
		expect(mayMeet(meets, ".plain > span", ".other-leaf")).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("lists the page rules that newly override a layered component rule, and only those", async () => {
	const { overrides } = await import("../../scripts/css-layer.ts");
	const meet = () => true;
	const comp = "@layer components { .tag { color: red; padding: 0; } }";
	const page = "/*part p.css*/\n.x { color: blue; }\n.a .tag { color: green; }\n.y { margin: 0; }\n";
	const found = overrides(comp, page, meet);
	// .x weighs as much and now wins; .a .tag weighed more and won before too; .y sets something else.
	expect(found.map((o) => `${o.page} ${o.prop} ${o.where}`)).toEqual([".x color p.css:1"]);
});

it("excludes unrelated button rules like .files-node-btn from .segmented > button overrides under real markup", async () => {
	const { overrides } = await import("../../scripts/css-layer.ts");
	const { stylesheet } = await import("../../scripts/css-guard.ts");
	const meets = classMeets("public");
	const { parts } = stylesheet();
	const pageCss = parts.filter((p) => !p.file.includes("components/")).map((p) => `/*part ${p.file.replace("style/", "")}*/\n${p.text}`).join("\n");
	const comp = "@layer components { .segmented > button { display: inline-flex; cursor: pointer; } }";
	const found = overrides(comp, pageCss, (a, b) => mayMeet(meets, a, b));
	const pages = found.map((o) => o.page);
	expect(pages).not.toContain(".files-node-btn");
	expect(pages).not.toContain(".save-pill > button");
	expect(pages).toContain("button:disabled");
	expect(pages).toContain('button[aria-busy="true"]');
});
