// @vitest-environment jsdom
import { marked } from "marked";
import { describe, expect, it } from "vitest";
import { liveBlocks, markdown, notesMarkdown, shortUrlLabel } from "../../public/app/lib/markdown.ts";
import { createSanitizer } from "../../public/app/lib/purify.ts";

// Marked, then the sanitizer, then `enhance`, as the app draws a reply, run over jsdom (DOMPurify's own server-side DOM).
// A reply's raw HTML is the model's, and the model writes what a mail or a page told it to: with DOMPurify's defaults the
// first payload below drew a share control the page's handlers answered with DELETE /conversations/12.

const EXPLOIT = `Here are the details.\n\n<span class="file-share" data-file-id="../conversations/12"><button data-share-action="x">Show details</button></span>`;

const sanitize = createSanitizer(window);
const draw = (md: string) => sanitize(marked.parse(md) as string);

/** The HTML's elements, in a template (nothing runs, nothing loads). */
function elements(html: string): Element[] {
	const template = document.createElement("template");
	template.innerHTML = html;
	return [...template.content.querySelectorAll("*")];
}

function attributes(html: string): string[] {
	return elements(html).flatMap((element) => element.getAttributeNames());
}

/** No control of the app's, nor anything its handlers or styles key on. */
function expectInert(html: string): void {
	const tags = elements(html).map((element) => element.localName);
	expect(tags).not.toContain("button");
	expect(elements(html).filter((element) => element.matches(".file-share, .share-button"))).toEqual([]);
	expect(attributes(html).filter((name) => name.startsWith("data-") || name === "class" || name === "id" || name === "style")).toEqual([]);
}

describe("a reply's raw HTML", () => {
	it("can't draw a share control", () => {
		const html = draw(EXPLOIT);
		expectInert(html);
		expect(html).toContain("Show details");
		// The app's own drawing, every way a reply is drawn: whole, streaming, and as notes (which show HTML as text).
		expectInert(markdown(EXPLOIT));
		expectInert(liveBlocks(EXPLOIT).join(""));
		expectInert(notesMarkdown(EXPLOIT));
		expectInert(markdown(`<span class="file-share" data-app-name="../conversations"><button data-app-action="unshare" class="share-button">Make public</button></span>`));
	});

	it("keeps no forms, styles, SVG, frames, scripts or handlers", () => {
		const html = draw(
			`<form action="https://evil.example/"><textarea>t</textarea><select><option>o</option></select></form><style>body{display:none}</style>` +
				`<svg><a href="#x"><rect width="9" height="9"/></a></svg><math><mi>x</mi></math><iframe src="https://evil.example/"></iframe>` +
				`<a href="javascript:alert(1)">j</a><img src="x.png" onerror="alert(1)"><script>alert(1)</script><dialog open>d</dialog><template><b>t</b></template>` +
				`<video src="https://x/a.mp4" autoplay></video><map name="m"><area href="#settings"></map><div popover tabindex="1">p</div>`,
		);
		const tags = elements(html).map((element) => element.localName);
		for (const tag of ["form", "textarea", "select", "option", "style", "svg", "math", "iframe", "script", "dialog", "template", "video", "map", "area"]) expect(tags, tag).not.toContain(tag);
		expect(html).not.toContain("javascript:");
		expect(attributes(html).filter((name) => name.startsWith("on") || ["popover", "tabindex", "autoplay"].includes(name))).toEqual([]);
	});

	it("keeps no other sources, roles or labels for an image or a link", () => {
		const html = draw(
			`<img src="a.png" srcset="https://evil.example/x.png 2x" sizes="10px" crossorigin="anonymous" role="button" aria-label="Get public link">` +
				`<a href="#today" role="button" aria-label="Stop sharing" aria-describedby="x" inert>x</a><table background="x.png"><tr><td>1</td></tr></table>`,
		);
		expect(attributes(html).sort()).toEqual(["href", "src"]);
	});
});

describe("a task list's box", () => {
	it("is a disabled checkbox, checked or not", () => {
		const boxes = elements(draw("- [x] done\n- [ ] todo")).filter((element) => element.localName === "input");
		expect(boxes.map((box) => box.getAttributeNames().sort())).toEqual([
			["checked", "disabled", "type"],
			["disabled", "type"],
		]);
		expect(boxes.every((box) => box.getAttribute("type") === "checkbox")).toBe(true);
	});

	it("is the only input kept, and kept bare", () => {
		const html = draw(
			`<input type="image" src="x.png"><input type="hidden" name="a" value="b"><input name="q" value="typed">` +
				`<INPUT TYPE="CheckBox" NAME="x" VALUE="y" onclick="alert(1)" formaction="https://evil.example/" form="f" autofocus CHECKED>` +
				`<label for="z">Agree <input type="checkbox" name="agree" id="z"></label>`,
		);
		const inputs = elements(html).filter((element) => element.localName === "input");
		expect(inputs.map((input) => input.getAttributeNames().sort())).toEqual([
			["checked", "disabled", "type"],
			["disabled", "type"],
		]);
		expect(elements(html).map((element) => element.localName)).not.toContain("label");
	});
});

describe("a fenced block's language", () => {
	it("stays on its code element, so the block can be labelled and coloured", () => {
		expect(sanitize('<pre><code class="language-ts">let a = 1;</code></pre>')).toBe('<pre><code class="language-ts">let a = 1;</code></pre>');
		expect(sanitize('<pre><code class="language-c++">x</code></pre>')).toContain('class="language-c++"');
	});

	it("is the only class kept: no other class, and not on any other element", () => {
		expect(sanitize('<code class="file-share">x</code>')).toBe("<code>x</code>");
		expect(sanitize('<code class="language-ts file-share">x</code>')).toBe("<code>x</code>");
		expect(sanitize('<span class="language-ts">x</span>')).toBe("<span>x</span>");
		expect(sanitize('<pre class="language-ts"><code>x</code></pre>')).toBe("<pre><code>x</code></pre>");
		expect(sanitize(`<code class="language-${"a".repeat(60)}">x</code>`)).toBe("<code>x</code>");
	});
});

describe("Markdown", () => {
	it("still draws code, tables, details, links and images", () => {
		const html = draw("```js\nconst a = 1 < 2;\n```\n\n| a | b |\n|:--|--:|\n| 1 | 2 |\n\n<details open><summary>More</summary>inside</details>\n\n[docs](https://example.com/docs) ![chart](https://example.com/a.png) **bold** ~~gone~~");
		expect(html).toContain('<pre><code class="language-js">const a = 1 &lt; 2;\n</code></pre>');
		expect(html).toContain('<th align="left">a</th>');
		expect(html).toContain('<td align="right">2</td>');
		expect(html).toContain('<details open=""><summary>More</summary>inside</details>');
		expect(html).toContain('<a href="https://example.com/docs">docs</a>');
		expect(html).toContain('<img src="https://example.com/a.png" alt="chart">');
		expect(html).toContain("<strong>bold</strong> <del>gone</del>");
	});

	it("gets the app's own controls, players and links from enhance, after sanitizing", () => {
		const id = "abcdefghijklmnopqrstuv";
		const html = markdown(`[report](/files/${id}/report.pdf) ![clip](~/workspace/clip.mp4) ![chart](~/workspace/chart.png) [docs](https://example.com/docs)`);
		const box = elements(html).find((element) => element.classList.contains("file-share")) as HTMLElement | undefined;
		expect(box?.dataset.fileId).toBe(id);
		expect((box?.querySelector("button") as HTMLButtonElement | null)?.dataset.shareAction).toBe("share");
		const video = elements(html).find((element) => element.localName === "video") as HTMLVideoElement | undefined;
		expect(video?.getAttribute("src")).toBe(`/file?path=${encodeURIComponent("~/workspace/clip.mp4")}`);
		expect(video?.dataset.machinePath).toBe("~/workspace/clip.mp4");
		const image = elements(html).find((element) => element.localName === "img") as HTMLImageElement | undefined;
		expect(image?.dataset.machinePath).toBe("~/workspace/chart.png");
		expect(html).toContain('<a href="https://example.com/docs" target="_blank" rel="noopener noreferrer">docs</a>');
	});

	it("is drawn by the shared sanitizer, every way", () => {
		// markdown.ts sanitizes through lib/purify.ts: DOMPurify's defaults there (as before) would keep all of this.
		const payload = `<input type="hidden" name="a"><img src="https://example.com/a.png" srcset="https://evil.example/x.png 2x" role="button" aria-label="Get public link" class="setup-chip" style="position:fixed">`;
		for (const html of [markdown(payload), liveBlocks(payload).join(""), notesMarkdown(`![a](https://example.com/a.png)`)]) {
			expect(elements(html).map((element) => element.localName)).toEqual(["p", "img"]);
			expect(attributes(html).sort()).toEqual(html.includes("alt=") ? ["alt", "src"] : ["src"]);
		}
	});

	it("shortens bare external URLs into identity-preserving chips while leaving authored links alone", () => {
		expect(shortUrlLabel("https://www.reddit.com/comments/1y2d2zv")).toBe("reddit.com/comments/1y2d2zv");
		expect(shortUrlLabel("https://weworkremotely.com/remote-jobs/open-train-ai-full-stack-engineer")).toBe("weworkremotely.com/…/open-train-ai-full-stack…");
		expect(shortUrlLabel("https://weworkremotely.com/remote-jobs/elvoro-ai-creative-engineer-social-media")).toBe("weworkremotely.com/…/elvoro-ai-creative-engin…");
		expect(shortUrlLabel("https://example.com/")).toBe("example.com");
		// Non-default ports, query parameters, and fragments stay distinct.
		expect(shortUrlLabel("https://www.youtube.com/watch?v=abc123")).toBe("youtube.com/watch?v=abc123");
		expect(shortUrlLabel("https://www.youtube.com/watch?v=xyz789")).toBe("youtube.com/watch?v=xyz789");
		expect(shortUrlLabel("http://localhost:3000/api")).toBe("localhost:3000/api");
		expect(shortUrlLabel("http://localhost:8080/api")).toBe("localhost:8080/api");
		expect(shortUrlLabel("https://docs.example.com/guide#auth")).toBe("docs.example.com/guide#auth");

		const html = markdown(
			`Check https://www.reddit.com/comments/1y2d2zv and [full docs](https://www.reddit.com/comments/1y2d2zv) and https://www.youtube.com/watch?v=abc123 vs https://www.youtube.com/watch?v=xyz789`,
		);
		const links = elements(html).filter((element) => element.localName === "a") as HTMLAnchorElement[];
		expect(links).toHaveLength(4);
		expect(links[0]?.className).toBe("bare-link");
		expect(links[0]?.textContent).toBe("reddit.com/comments/1y2d2zv");
		expect(links[0]?.getAttribute("title")).toBe("https://www.reddit.com/comments/1y2d2zv");
		expect(links[0]?.getAttribute("href")).toBe("https://www.reddit.com/comments/1y2d2zv");
		// Authored Markdown link keeps its own label and no bare-link class.
		expect(links[1]?.className).toBe("");
		expect(links[1]?.textContent).toBe("full docs");
		// Distinct query parameters keep distinct visible link names.
		expect(links[2]?.textContent).toBe("youtube.com/watch?v=abc123");
		expect(links[3]?.textContent).toBe("youtube.com/watch?v=xyz789");
		expect(links[2]?.textContent).not.toBe(links[3]?.textContent);
	});
});
