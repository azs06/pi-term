// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { instructionsMarkdown, notesMarkdown, quotedMarkdown } from "../../public/app/lib/markdown.ts";
import { app } from "../../public/app/store/app.ts";
import { plainFirstLine, plainWords } from "../../public/app/lib/plain.ts";
import { peek } from "../../public/app/ui/transcript/text.ts";
import { receive } from "../../public/app/store/conversation.ts";
import { CodeEditor } from "../../public/app/ui/common/CodeEditor.tsx";
import { loadLanguage, mountCodeMirror } from "../../public/app/ui/common/codemirror.ts";
import { enterEdit, linkEdit, MarkdownEditor, prefixEdit, wrapEdit } from "../../public/app/ui/common/MarkdownEditor.tsx";
import { Row } from "../../public/app/ui/transcript/Rows.tsx";

// Words the app quotes rather than trusts (an agent's report or message, a thought, a card's text) were drawn as plain
// text, so an agent's `**bold**` and `- ` lists showed as written. They are drawn from their Markdown now, with nothing
// in them that reaches out: no raw HTML, no images, and a link only to one of the integration's own hosts.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REPORT = [
	"Done. I search **AI / LLM** and **forward deployed** roles.",
	"",
	"How it changes each day:",
	"- **Searches:** rotate across all three lanes.",
	"- **Labelling:** each job is tagged **Full-stack**, **AI** or **FDE**.",
].join("\n");

function elements(html: string): Element[] {
	const template = document.createElement("template");
	template.innerHTML = html;
	return [...template.content.querySelectorAll("*")];
}

describe("quoted Markdown", () => {
	it("draws bold, lists and headings, never their marks", () => {
		const html = quotedMarkdown(`${REPORT}\n\n## Next\nline one\nline two`);
		const tags = elements(html).map((el) => el.localName);
		expect(tags).toContain("strong");
		expect(tags).toContain("ul");
		expect(tags).toContain("h2");
		// A single line break stays one, as the plain text kept it.
		expect(tags).toContain("br");
		expect(html).not.toContain("**");
	});

	it("shows raw HTML as written and an image as its words, loading nothing", () => {
		const html = quotedMarkdown(`<b>hi</b> <img src="https://evil.example/x.png"> ![chart](https://evil.example/c.png) <span class="file-share" data-file-id="x"><button>Share</button></span>`);
		const tags = elements(html).map((el) => el.localName);
		for (const tag of ["b", "img", "span", "button"]) expect(tags, tag).not.toContain(tag);
		expect(html).toContain("&lt;b&gt;hi&lt;/b&gt;");
		expect(html).toContain("chart");
	});

	it("keeps a link live only to the hosts given, the rest as its words", () => {
		const text = "See [the thread](https://news.ycombinator.com/item?id=1), [a blog](https://blog.example.com/x), https://news.ycombinator.com/item?id=2, [js](javascript:alert(1)) and [ported](https://news.ycombinator.com:8443/x).";
		const links = elements(quotedMarkdown(text, ["news.ycombinator.com"])).filter((el) => el.localName === "a");
		expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://news.ycombinator.com/item?id=1", "https://news.ycombinator.com/item?id=2"]);
		for (const a of links) expect(a.getAttribute("target")).toBe("_blank");
		const none = quotedMarkdown(text);
		expect(elements(none).filter((el) => el.localName === "a")).toEqual([]);
		expect(none).toContain("the thread");
		expect(none).toContain("a blog");
	});

	it("links to the address it checked, never the spelling written (which a page resolves against itself)", () => {
		const links = elements(quotedMarkdown("[x](https:news.ycombinator.com/item?id=3) [y](HTTPS://NEWS.YCOMBINATOR.COM/a)", ["news.ycombinator.com"])).filter((el) => el.localName === "a");
		expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://news.ycombinator.com/item?id=3", "https://news.ycombinator.com/a"]);
		// A setup chip's fragment is no host's: words, never a chip.
		const chip = quotedMarkdown("[Set up X](#settings/connectors/x)", ["news.ycombinator.com"]);
		expect(elements(chip).filter((el) => el.localName === "a")).toEqual([]);
		// A backslash the checker reads as the path's start, and a browser might read as a user's name, is the checked path.
		for (const text of ["[x](https://good.com\\@evil.com/)", "[x](https://good.com\\\\@evil.com/)", "[x](https://good.com%5C@evil.com/)"]) {
			for (const link of elements(quotedMarkdown(text, ["good.com"])).filter((el) => el.localName === "a")) expect(new URL(link.getAttribute("href") ?? "").hostname, text).toBe("good.com");
		}
	});

	it("draws no share or app control, even for a link to one of the app's own files", () => {
		const html = quotedMarkdown(`[doc](${location.origin}/files/abcdefghijklmnopqrstuv/doc.pdf)`, [location.hostname]);
		expect(elements(html).filter((el) => el.matches(".file-share, button"))).toEqual([]);
	});

	it("keeps a project's instructions' single line breaks, drawn apart from notes of the same words", () => {
		expect(instructionsMarkdown("one\ntwo")).toContain("<br>");
		expect(notesMarkdown("one\ntwo")).not.toContain("<br>");
		expect(notesMarkdown("\0ione\ntwo")).not.toBe(instructionsMarkdown("one\ntwo"));
	});

	it("leaves a checked link where it was checked, not moved to a former address's current one", () => {
		app.setState((s) => ({ session: { ...s.session, formerUrls: { "https://news.ycombinator.com": "https://elsewhere.example" } } }));
		try {
			const link = elements(quotedMarkdown("[x](https://news.ycombinator.com/item?id=9)", ["news.ycombinator.com"])).find((el) => el.localName === "a");
			expect(link?.getAttribute("href")).toBe("https://news.ycombinator.com/item?id=9");
		} finally {
			app.setState((s) => ({ session: { ...s.session, formerUrls: {} } }));
		}
	});
});

describe("a line that can't draw Markdown (a preview, a peek, a row's summary)", () => {
	it("shows its words, never its marks", () => {
		const words = plainWords(`${REPORT}\n\n## Next\n[the thread](https://x.example) ![chart](c.png) \`npm test\`\n\n\`\`\`ts\nconst a = 1;\n\`\`\``);
		for (const mark of ["**", "- ", "##", "](", "![", "`"]) expect(words, mark).not.toContain(mark);
		expect(words).toContain("Searches: rotate");
		expect(words).toContain("the thread chart npm test");
	});

	it("keeps what isn't Markdown's: underscores in a name, a lone star, a path's tilde, an ampersand", () => {
		expect(plainWords("snake_case and __init__.py, 2*3, ~/workspace/a.gif, Tom & Jerry")).toBe("snake_case and init.py, 2*3, ~/workspace/a.gif, Tom & Jerry");
	});

	it("peeks at a card's first line of words", () => {
		expect(peek("\n- [ ] **Call** [Ana](https://x.example)\n- more")).toBe("Call Ana");
		expect(peek("> # Quoted head\nrest")).toBe("Quoted head");
		expect(plainFirstLine("1) first\n2) second")).toBe("first");
		// As the card's body shows them: HTML as written, code as written, a reference as its character.
		expect(peek("<widget> is the name")).toBe("<widget> is the name");
		expect(peek("`&lt;` means less, Tom &amp; Jerry")).toBe("&lt; means less, Tom & Jerry");
	});
});

describe("quoted words in the transcript", () => {
	let host: HTMLDivElement;
	let root: Root;
	beforeEach(() => {
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
	});
	afterEach(() => {
		act(() => root.unmount());
		host.remove();
	});

	it("draws an agent's report card, a note and a thought from their Markdown", () => {
		receive(
			{
				type: "snapshot",
				snapshot: {
					entries: [
						{ id: 1, kind: "pt.mention-answer", data: { name: "Remote jobs", agentId: "a1", text: REPORT, at: Date.now() } },
						{ id: 2, kind: "pt.capture", data: { text: "Buy **milk**\n- eggs", at: Date.now() } },
					],
				},
			},
			{ sync: true },
		);
		act(() => root.render(createElement("ol", null, createElement(Row, { id: "1" }), createElement(Row, { id: "2" }))));
		const body = host.querySelector(".item.report .report-body");
		expect(body?.querySelectorAll("li")).toHaveLength(2);
		expect(body?.querySelector("strong")?.textContent).toBe("AI / LLM");
		expect(body?.textContent).not.toContain("**");
		expect(host.querySelector(".item.report .report-name")?.textContent).toBe("Remote jobs");
		expect(host.querySelector(".item.report .report-title")?.textContent).toBe("Remote jobs answered");
		const note = host.querySelector(".item.capture .card-text");
		expect(note?.querySelector("strong")?.textContent).toBe("milk");
		expect(note?.querySelector("li")?.textContent).toBe("eggs");
	});
});

describe("the Markdown field's edits", () => {
	it("wraps the selection, takes the marks off again, and offers a placeholder with none", () => {
		expect(wrapEdit("a word here", 2, 6, "**", "bold")).toEqual({ from: 2, to: 6, text: "**word**", start: 4, end: 8 });
		expect(wrapEdit("a **word** here", 4, 8, "**", "bold")).toEqual({ from: 2, to: 10, text: "word", start: 2, end: 6 });
		expect(wrapEdit("ab", 1, 1, "_", "italic")).toEqual({ from: 1, to: 1, text: "_italic_", start: 2, end: 8 });
	});

	it("gives each selected line a list marker, numbers counting up, and takes them off when all have one", () => {
		expect(prefixEdit("one\ntwo", 0, 7, "- ").text).toBe("- one\n- two");
		expect(prefixEdit("- one\n- two", 0, 11, "- ").text).toBe("one\ntwo");
		expect(prefixEdit("one\ntwo\nthree", 0, 13, "numbered").text).toBe("1. one\n2. two\n3. three");
		expect(prefixEdit("- one\n- two", 0, 11, "numbered").text).toBe("1. one\n2. two");
		// Only the lines the selection touches.
		expect(prefixEdit("keep\nthis\nkeep", 6, 6, "> ")).toMatchObject({ from: 5, to: 9, text: "> this" });
		// At the very start, before a break: that first, empty line.
		expect(prefixEdit("\nhello", 0, 0, "- ")).toMatchObject({ from: 0, to: 0, text: "- " });
	});

	it("carries a list on at Enter, and ends it on an empty item", () => {
		expect(enterEdit("- one", 5, 5)).toEqual({ from: 5, to: 5, text: "\n- ", start: 8, end: 8 });
		expect(enterEdit("1. one", 6, 6)?.text).toBe("\n2. ");
		expect(enterEdit("  - [x] done", 12, 12)?.text).toBe("\n  - [ ] ");
		expect(enterEdit("- one\n- ", 8, 8)).toEqual({ from: 6, to: 8, text: "", start: 6, end: 6 });
		expect(enterEdit("plain", 5, 5)).toBeUndefined();
	});

	it("makes a link of the selection, or of a selected address", () => {
		expect(linkEdit("see docs", 4, 8)).toEqual({ from: 4, to: 8, text: "[docs](url)", start: 11, end: 14 });
		expect(linkEdit("https://x.dev", 0, 13)).toEqual({ from: 0, to: 13, text: "[](https://x.dev)", start: 1, end: 1 });
	});
});

describe("the Markdown field", () => {
	let host: HTMLDivElement;
	let root: Root;
	beforeEach(() => {
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
	});
	afterEach(() => {
		act(() => root.unmount());
		host.remove();
	});

	function Field({ start }: { start: string }) {
		const [value, setValue] = useState(start);
		return createElement(MarkdownEditor, { value, "aria-label": "Notes", onChange: (event) => setValue(event.currentTarget.value) });
	}

	it("previews what it holds as its page draws it, and keeps the field for Save to read", () => {
		act(() => root.render(createElement(Field, { start: "Some **bold** words\n- an item" })));
		const [write, preview] = [...host.querySelectorAll<HTMLButtonElement>(".md-editor-tab")];
		act(() => preview?.click());
		expect(host.querySelector(".md-editor-preview strong")?.textContent).toBe("bold");
		expect(host.querySelector(".md-editor-preview li")?.textContent).toBe("an item");
		expect(host.querySelector<HTMLTextAreaElement>("textarea")?.hidden).toBe(true);
		expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("Some **bold** words\n- an item");
		act(() => write?.click());
		expect(host.querySelector(".md-editor-preview")).toBeNull();
		expect(host.querySelector<HTMLTextAreaElement>("textarea")?.hidden).toBe(false);
	});

	it("goes back to Write when the field is found wrong, and answers Escape in Preview", () => {
		let escaped = 0;
		const Wrong = ({ invalid }: { invalid: boolean }) =>
			createElement(MarkdownEditor, { value: "x", "aria-invalid": invalid ? "true" : undefined, onChange() {}, onKeyDown: (event) => event.key === "Escape" && escaped++ });
		act(() => root.render(createElement(Wrong, { invalid: false })));
		const preview = host.querySelectorAll<HTMLButtonElement>(".md-editor-tab")[1];
		act(() => preview?.click());
		act(() => preview?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
		expect(escaped).toBe(1);
		act(() => root.render(createElement(Wrong, { invalid: true })));
		expect(host.querySelector<HTMLTextAreaElement>("textarea")?.hidden).toBe(false);
		// Preview waits while it is wrong: another Save's focus lands on a field that is shown.
		expect(preview?.disabled).toBe(true);
		act(() => preview?.click());
		expect(host.querySelector<HTMLTextAreaElement>("textarea")?.hidden).toBe(false);
	});

	it("makes no edit past the field's limit", () => {
		act(() => root.render(createElement(MarkdownEditor, { value: "abcd", maxLength: 5, onChange() {} })));
		const field = host.querySelector("textarea") as HTMLTextAreaElement;
		field.setSelectionRange(0, 4);
		act(() => host.querySelector<HTMLButtonElement>('.md-editor-tool[aria-label="Bold"]')?.click());
		expect(field.value).toBe("abcd");
	});

	it("moves along the toolbar with the arrow keys, one Tab stop for all of it", () => {
		act(() => root.render(createElement(MarkdownEditor, { value: "", onChange() {} })));
		const tools = [...host.querySelectorAll<HTMLButtonElement>(".md-editor-tool")];
		expect(tools.filter((b) => b.tabIndex === 0)).toHaveLength(1);
		tools[0]?.focus();
		act(() => tools[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
		expect(document.activeElement?.getAttribute("aria-label")).toBe("Italic");
		expect(tools[1]?.tabIndex).toBe(0);
	});

	it("bolds the selection with the toolbar and with ⌘B / Ctrl+B, as typing would change it", () => {
		act(() => root.render(createElement(Field, { start: "make this bold" })));
		const field = host.querySelector("textarea") as HTMLTextAreaElement;
		field.setSelectionRange(5, 9);
		act(() => host.querySelector<HTMLButtonElement>('.md-editor-tool[aria-label="Bold"]')?.click());
		expect(field.value).toBe("make **this** bold");
		expect([field.selectionStart, field.selectionEnd]).toEqual([7, 11]);
		act(() => {
			field.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true }));
		});
		expect(field.value).toBe("make this bold");
	});

	it("opens in Preview with initialMode='preview' and uses icon Edit/Preview (or Source/Preview when readOnly) tabs", () => {
		act(() => root.render(createElement(MarkdownEditor, { value: "# Hello\n\nWorld", initialMode: "preview", onChange() {} })));
		const [editTab, previewTab] = [...host.querySelectorAll<HTMLButtonElement>(".md-editor-tab")];
		expect(editTab?.getAttribute("aria-label")).toBe("Edit");
		expect(editTab?.getAttribute("aria-selected")).toBe("false");
		expect(previewTab?.getAttribute("aria-label")).toBe("Preview");
		expect(previewTab?.getAttribute("aria-selected")).toBe("true");
		expect(host.querySelector(".md-editor-preview h1")?.textContent).toBe("Hello");
		expect(host.querySelector(".md-editor-tools")).toBeNull();

		act(() => editTab?.click());
		expect(editTab?.getAttribute("aria-selected")).toBe("true");
		expect(host.querySelectorAll(".md-editor-tool").length).toBeGreaterThan(0);

		act(() => root.render(createElement(MarkdownEditor, { value: "# Hello", initialMode: "preview", readOnly: true, onChange() {} })));
		expect(host.querySelector(".md-editor-tab")?.getAttribute("aria-label")).toBe("Source");
		expect(host.querySelector(".md-editor-tools")).toBeNull();
	});
});

describe("CodeEditor", () => {
	let host: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		host = document.createElement("div");
		document.body.appendChild(host);
		root = createRoot(host);
	});
	afterEach(() => {
		act(() => root.unmount());
		host.remove();
	});

	it("mounts CodeMirror 6 cleanly, syncs edits and wrap/language updates, and resolves lazy language grammars", async () => {
		const changes: string[] = [];
		const handle = mountCodeMirror({
			parent: host,
			value: '{\n  "ok": true\n}',
			name: "old-probe.json",
			wrap: false,
			editable: true,
			ariaLabel: "old-probe.json",
			onChange: (next) => changes.push(next),
		});
		expect(host.querySelector(".cm-editor")).not.toBeNull();
		expect(host.querySelector(".cm-gutters")).not.toBeNull();
		expect(host.querySelector(".cm-content")?.textContent).toContain('"ok": true');
		handle.setValue('{\n  "ok": false\n}');
		expect(host.querySelector(".cm-content")?.textContent).toContain('"ok": false');
		expect(changes).toEqual([]);
		handle.setWrap(true);
		handle.setEditable(false);
		expect(await loadLanguage("old-probe.json")).not.toEqual([]);
		expect(await loadLanguage("app.tsx")).not.toEqual([]);
		expect(await loadLanguage("plain.txt")).toEqual([]);
		handle.destroy();
		expect(host.querySelector(".cm-editor")).toBeNull();
	});

	it("opens CodeEditor in Edit mode by default with language metadata and toggles to Preview", async () => {
		function Harness() {
			const [value, setValue] = useState('{\n  "ok": true\n}');
			return createElement(CodeEditor, { name: "old-probe.json", value, onChange: setValue });
		}
		await act(async () => {
			root.render(createElement(Harness));
			await Promise.resolve();
		});
		expect(host.querySelector(".code-editor-meta")?.textContent).toBe("JSON · 3 lines");
		const [editTab, previewTab] = [...host.querySelectorAll<HTMLButtonElement>(".md-editor-tab")];
		expect(editTab?.getAttribute("aria-selected")).toBe("true");
		expect(host.querySelector(".cm-editor")).not.toBeNull();

		act(() => previewTab?.click());
		expect(previewTab?.getAttribute("aria-selected")).toBe("true");
		expect(host.querySelector(".cm-editor")).toBeNull();
		expect(host.querySelector(".file-code-table")).not.toBeNull();
	});
});
