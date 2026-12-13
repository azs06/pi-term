// @vitest-environment jsdom
import { ARTIFACTS_ICON, FILE_ICON, GLOBE_ICON } from "../../public/app/ui/common/icons.ts";
import { marked } from "marked";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installContentHandlers, liveBlocks, markdown, notesMarkdown, shortUrlLabel, syncArtifactLinks } from "../../public/app/lib/markdown.ts";
import { app } from "../../public/app/store/app.ts";
import { qk, queryClient } from "../../public/app/store/queries.ts";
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
});

describe("a task list's box", () => {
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

	it("tags an embed the server named a machine for with its path, so one that can't load says so", () => {
		const src = `/file?runner=work&path=${encodeURIComponent("/tmp/shot (1).png")}`;
		const image = elements(markdown(`![shot](${src})`)).find((element) => element.localName === "img") as HTMLImageElement | undefined;
		expect(image?.getAttribute("src")).toBe(src);
		expect(image?.dataset.machinePath).toBe("/tmp/shot (1).png");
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
		expect(links[1]?.className).toBe("");
		expect(links[1]?.textContent).toBe("full docs");
		expect(links[2]?.textContent).toBe("youtube.com/watch?v=abc123");
		expect(links[3]?.textContent).toBe("youtube.com/watch?v=xyz789");
		expect(links[2]?.textContent).not.toBe(links[3]?.textContent);
	});
});

describe("public link capsule", () => {
	beforeAll(() => { installContentHandlers(); });
	const originalFetch = globalThis.fetch;
	const originalClipboard = navigator.clipboard;

	afterEach(() => {
		document.body.innerHTML = "";
		globalThis.fetch = originalFetch;
		Object.defineProperty(navigator, "clipboard", { value: originalClipboard, configurable: true });
		vi.restoreAllMocks();
	});

	const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

	it("transitions an app link from trigger pill through private, public, update, and stop states", async () => {
		const responses: Record<string, unknown>[] = [
			{ version: 2 },
			{ publicUrl: "https://pi-artifacts.soikat.dev/p/bicycle/", publicVersion: 1, version: 2 },
			{ publicUrl: "https://pi-artifacts.soikat.dev/p/bicycle/", publicVersion: 2, version: 2 },
			{ version: 2 },
		];
		const fetchMock = vi.fn(async () => new Response(JSON.stringify(responses.shift()), { status: 200 }));
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		const writeText = vi.fn(async () => {});
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

		const id = "abcdefghijklmnopqrstuv";
		const fileHtml = markdown(`[report](/files/${id}/report.pdf)`);
		const fileBox = elements(fileHtml).find((el) => el.classList.contains("file-share")) as HTMLElement;
		expect(fileBox.querySelector("button.share-button svg.share-icon")).not.toBeNull();

		document.body.innerHTML = `<div class="body"><span class="file-share" data-app-name="bicycle"><button type="button" class="share-button" data-app-action="status"><span>Public link</span></button></span></div>`;
		const box = document.querySelector<HTMLElement>(".file-share")!;

		box.querySelector<HTMLButtonElement>("button[data-app-action='status']")!.click();
		await flush();
		expect(box.querySelector(".share-capsule")?.getAttribute("role")).toBe("group");
		expect(box.querySelector(".share-capsule .share-status")?.textContent).toBe("Private");
		const makePublic = box.querySelector<HTMLButtonElement>("button[data-app-action='share']")!;
		expect(makePublic.textContent).toBe("Make public");

		makePublic.click();
		await flush();
		expect(writeText).toHaveBeenCalledWith("https://pi-artifacts.soikat.dev/p/bicycle/");
		const liveLink = box.querySelector<HTMLAnchorElement>("a.share-live-link")!;
		expect(liveLink.href).toBe("https://pi-artifacts.soikat.dev/p/bicycle/");
		expect(liveLink.textContent).toBe("Publicv1");
		const updateBtn = box.querySelector<HTMLButtonElement>("button[data-app-action='share']")!;
		expect(updateBtn.textContent).toBe("Update to v2");
		expect(box.querySelector(".share-copied")?.textContent).toBe("Copied");

		updateBtn.click();
		await flush();
		expect(box.querySelector("a.share-live-link")?.textContent).toBe("Publicv2");
		expect(box.querySelector("button[data-app-action='share']")).toBeNull();

		const stopBtn = box.querySelector<HTMLButtonElement>("button[data-app-action='unshare']")!;
		expect(stopBtn.getAttribute("aria-label")).toBe("Stop sharing");
		stopBtn.click();
		await flush();
		expect(box.querySelector(".share-capsule .share-status")?.textContent).toBe("Private");
	});

	it("locks all mutation buttons with aria-disabled while an update is in flight so Stop cannot race", async () => {
		let resolveUpdate!: (response: Response) => void;
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify({ publicUrl: "https://pi-artifacts.soikat.dev/p/bicycle/", publicVersion: 1, version: 2 }), { status: 200 }))
			.mockImplementationOnce(
				() =>
					new Promise<Response>((resolve) => {
						resolveUpdate = resolve;
					}),
			);
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });

		document.body.innerHTML = `<div class="body"><span class="file-share" data-app-name="bicycle"><button type="button" class="share-button" data-app-action="status"><span>Public link</span></button></span></div>`;
		const box = document.querySelector<HTMLElement>(".file-share")!;

		box.querySelector<HTMLButtonElement>("button[data-app-action='status']")!.click();
		await flush();

		const updateBtn = box.querySelector<HTMLButtonElement>("button[data-app-action='share']")!;
		const stopBtn = box.querySelector<HTMLButtonElement>("button[data-app-action='unshare']")!;
		updateBtn.focus();
		updateBtn.click();

		expect(updateBtn.getAttribute("aria-disabled")).toBe("true");
		expect(stopBtn.getAttribute("aria-disabled")).toBe("true");
		expect(box.getAttribute("aria-busy")).toBe("true");
		expect(document.activeElement).toBe(updateBtn);
		stopBtn.click();
		expect(fetchMock).toHaveBeenCalledTimes(2);

		resolveUpdate(new Response(JSON.stringify({ publicUrl: "https://pi-artifacts.soikat.dev/p/bicycle/", publicVersion: 2, version: 2 }), { status: 200 }));
		await flush();

		expect(box.hasAttribute("aria-busy")).toBe(false);
		expect(box.querySelector("a.share-live-link")?.textContent).toBe("Publicv2");
		expect(document.activeElement).toBe(box.querySelector("a.share-live-link"));
		expect(document.getElementById("share-live-region")?.textContent).toContain("v2");
	});

	it("does not yank focus back if the user tabs away while a share request is pending", async () => {
		let resolveShare!: (response: Response) => void;
		globalThis.fetch = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					resolveShare = resolve;
				}),
		) as unknown as typeof fetch;
		Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => {}) }, configurable: true });

		const id = "abcdefghijklmnopqrstuv";
		document.body.innerHTML = `<div class="body"><span class="file-share" data-file-id="${id}"><button type="button" class="share-button" data-share-action="share"><span>Get public link</span></button></span><button type="button" id="outside">Outside</button></div>`;
		const box = document.querySelector<HTMLElement>(".file-share")!;
		const trigger = box.querySelector<HTMLButtonElement>("button[data-share-action='share']")!;
		const outside = document.getElementById("outside") as HTMLButtonElement;

		trigger.focus();
		trigger.click();
		outside.focus();

		resolveShare(new Response(JSON.stringify({ public: true, url: "https://pi.example/files/public/abc" }), { status: 200 }));
		await flush();

		expect(box.querySelector<HTMLAnchorElement>("a.share-live-link")?.href).toBe("https://pi.example/files/public/abc");
		expect(document.activeElement).toBe(outside);

		globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ public: false }), { status: 200 })) as unknown as typeof fetch;
		const stopBtn = box.querySelector<HTMLButtonElement>("button[data-share-action='unshare']")!;
		stopBtn.focus();
		stopBtn.click();
		await flush();
		expect(box.querySelector("button[data-share-action='share']")?.textContent).toBe("Make public");
		expect(document.activeElement).toBe(box.querySelector("button[data-share-action='share']"));
	});

	it("surfaces selectable URL on clipboard failure, handles non-JSON errors, and retries cleanly", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify({ publicUrl: "https://pi-artifacts.soikat.dev/p/bicycle/", publicVersion: 1, version: 1 }), { status: 200 }))
			.mockResolvedValueOnce(new Response("<html>502 Bad Gateway</html>", { status: 502 }))
			.mockResolvedValueOnce(new Response(JSON.stringify({ version: 1 }), { status: 200 }));
		globalThis.fetch = fetchMock as unknown as typeof fetch;
		Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => Promise.reject(new Error("denied"))) }, configurable: true });

		document.body.innerHTML = `<div class="body"><span class="file-share" data-app-name="bicycle"><button type="button" class="share-button" data-app-action="status"><span>Public link</span></button></span></div>`;
		const box = document.querySelector<HTMLElement>(".file-share")!;

		box.querySelector<HTMLButtonElement>("button[data-app-action='status']")!.click();
		await flush();

		const copyBtn = [...box.querySelectorAll<HTMLButtonElement>("button.share-act")].find((b) => b.textContent?.includes("Copy"))!;
		copyBtn.click();
		await flush();
		expect(copyBtn.textContent).toBe("Copy failed");
		expect(copyBtn.classList.contains("share-error")).toBe(true);
		const fallback = box.querySelector<HTMLInputElement>("input.share-url-fallback")!;
		expect(fallback.value).toBe("https://pi-artifacts.soikat.dev/p/bicycle/");
		expect(document.getElementById("share-live-region")?.textContent).toContain("Could not copy");

		const stopBtn = box.querySelector<HTMLButtonElement>("button[data-app-action='unshare']")!;
		stopBtn.focus();
		stopBtn.click();
		await flush();
		expect(stopBtn.hasAttribute("aria-disabled")).toBe(false);
		expect(stopBtn.textContent).toBe("Stop sharing · retry");
		expect(stopBtn.getAttribute("aria-label")).toBe("Retry: Stop sharing");
		expect(document.activeElement).toBe(stopBtn);
		expect(box.querySelector(".share-error-note")?.textContent).toBe("Failed: HTTP 502");

		stopBtn.click();
		await flush();
		expect(box.querySelector(".share-error-note")).toBeNull();
		expect(box.querySelector(".share-capsule .share-status")?.textContent).toBe("Private");
	});
	it("opens the original app and copies only the approved public version without publishing", async () => {
		const before = app.getState().session;
		const writeText = vi.fn(async () => {});
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		globalThis.fetch = vi.fn();
		try {
			app.setState({ session: { ...before, appsUrl: "https://apps.example" } });
			document.body.innerHTML = markdown("https://apps.example/jobber-data/");
			const card = document.querySelector<HTMLElement>(".artifact-link")!;
			const toggle = card.querySelector<HTMLButtonElement>(".link-access")!;
			const copy = card.querySelector<HTMLButtonElement>(".link-copy")!;
			expect(card.querySelector(".artifact-open")?.getAttribute("href")).toBe("https://apps.example/jobber-data/");
			expect(toggle.textContent).toBe("");
			expect(toggle.getAttribute("aria-label")).toBe("Actions for jobber-data");
			const item = { kind: "app", name: "jobber-data", version: 12, publicVersion: 11, publicUrl: "https://apps.example/p/jobber-data/" };
			queryClient.setQueryData(qk.gallery, [item]);
			expect(toggle.getAttribute("aria-label")).toContain("Public v11");
			expect(card.querySelector(".artifact-open path")?.getAttribute("d")).toBe(GLOBE_ICON);
			expect(card.querySelector(".artifact-menu a")).toBeNull();
			expect(card.querySelector(".artifact-menu[popover=auto]")?.contains(copy)).toBe(true);
			expect(copy.textContent).toBe("Copy public link");
			copy.click();
			expect(writeText).toHaveBeenLastCalledWith(item.publicUrl);
			expect(toggle.getAttribute("aria-expanded")).toBe("false");
			expect(card.querySelector("[data-app-action=share]")?.textContent).toContain("Update to v12");
			queryClient.setQueryData(qk.gallery, [{ ...item, publicUrl: null, publicVersion: null }]);
			expect(copy.textContent).toBe("Copy private link");
			expect(card.querySelector(".artifact-open path")?.getAttribute("d")).toBe(ARTIFACTS_ICON);
			copy.click();
			expect(writeText).toHaveBeenLastCalledWith("https://apps.example/jobber-data/");
			expect(globalThis.fetch).not.toHaveBeenCalled();
		} finally {
			app.setState({ session: before });
			queryClient.removeQueries({ queryKey: qk.gallery });
		}
	});

	it("keeps external links inline, copies full addresses and leaves internal routes alone", async () => {
		const url = "https://example.com/jobs/very-long-list-of-opportunities/openings?filter=remote#details";
		const writeText = vi.fn(async () => {});
		Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
		document.body.innerHTML = markdown(`${url} [Settings](#settings) [guide](https://example.com/guide)`);
		expect(document.querySelectorAll(".inline-destination")).toHaveLength(2);
		expect(document.querySelector(".artifact-link")).toBeNull();
		document.querySelector<HTMLButtonElement>(".link-copy")!.click();
		expect(writeText).toHaveBeenCalledWith(url);
		writeText.mockRejectedValueOnce(new Error("denied"));
		document.querySelectorAll<HTMLButtonElement>(".link-copy")[1]!.click();
		await flush();
		expect(document.querySelector<HTMLInputElement>(".link-fallback")?.value).toBe("https://example.com/guide");
	});

	it("reads file visibility from the gallery and preserves the filename for both URLs", () => {
		const id = "abcdefghijklmnopqrstuv";
		const publicUrl = location.origin + `/s/${id}/scan%20report.pdf`;
		try {
			queryClient.setQueryData(qk.gallery, [{ kind: "file", id, publicUrl }]);
			document.body.innerHTML = markdown(`${location.origin}/files/${id}/scan%20report.pdf and ${publicUrl}`);
			syncArtifactLinks(document);
			const cards = document.querySelectorAll(".artifact-link");
			expect(cards).toHaveLength(2);
			for (const card of cards) {
				expect(card.querySelector(".artifact-open")?.textContent).toContain("scan report.pdf");
				expect(card.querySelector(".artifact-menu .link-copy")?.textContent).toBe("Copy public link");
				expect(card.querySelector(".artifact-menu a")).toBeNull();
				expect(card.querySelector(".artifact-open path")?.getAttribute("d")).toBe(GLOBE_ICON);
			}
			queryClient.setQueryData(qk.gallery, []);
			for (const card of cards) {
				expect(card.querySelector(".artifact-open path")?.getAttribute("d")).toBe(FILE_ICON);
				expect(card.querySelector(".file-share")?.hasAttribute("data-public-url")).toBe(false);
			}
		} finally {
			queryClient.removeQueries({ queryKey: qk.gallery });
		}
	});

});

it("matches a fresh render at every stream boundary and after a rewrite", () => {
	for (const source of [
		"First **one**.\n\n## Two\n\nThree.\n\n- A\n\n- B\n\nEnd",
		"Intro\n\n```js\nconst x = 1;\n\nalert(x);\n```\n\nDone",
		"Read [docs].\n\nMore\n\n[docs]: https://example.com/",
		"Intro\n\n<details>\n\nBody\n\n</details>\n\nDone",
		"Intro\r\n\r\nSecond\r\n\r\nThird",
		"Start\n\n" + EXPLOIT,
	]) {
		const cache = {};
		for (let i = 1; i <= source.length; i++) {
			const part = source.slice(0, i);
			expect(liveBlocks(part, cache), part).toEqual(liveBlocks(part));
		}
		expect(liveBlocks("Different\n\ntext", cache)).toEqual(liveBlocks("Different\n\ntext"));
	}
});

it("lexes only the growing tail of a multi-paragraph reply", () => {
	const cache = {};
	liveBlocks("First paragraph.\n\nSecond", cache);
	const lexer = vi.spyOn(marked, "lexer");
	try {
		liveBlocks("First paragraph.\n\nSecond paragraph.", cache);
		expect(lexer).toHaveBeenCalledWith("Second paragraph.");
	} finally {
		lexer.mockRestore();
	}
});
